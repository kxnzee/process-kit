'use strict';

const fs = require('node:fs');
const { recentConversations } = require('./history.cjs');
const { bindingKey, digest, workspaceState, readEvents, publish, publishRevision } = require('./storage.cjs');
const { scheduledAccess } = require('./schedule.cjs');
const handoff = require('./handoff.cjs');

const MAX_INPUT_BYTES = 64 * 1024;
const DECISIONS = ['accepted', 'rejected', 'deferred'];
const OUTCOMES = ['helped', 'no-change', 'worse', 'inconclusive'];

function readInput(file) {
  if (file && !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error('invalid-input');
  const buffer = Buffer.alloc(MAX_INPUT_BYTES + 1);
  const descriptor = file ? fs.openSync(file, 'r') : 0;
  let size = 0;
  try {
    while (size < buffer.length) {
      const bytes = fs.readSync(descriptor, buffer, size, buffer.length - size);
      if (!bytes) break;
      size += bytes;
    }
  } finally {
    if (file) fs.closeSync(descriptor);
  }
  if (size === buffer.length) throw new Error('invalid-input');
  try { return JSON.parse(buffer.toString('utf8', 0, size).replace(/^\uFEFF/, '')); } catch {
    throw new Error('invalid-input');
  }
}

function text(value, limit) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit ||
      /https?:\/\/|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\x60{3}|-----BEGIN |\bBearer\s+\S|\$secret:|\b(?:token|secret|password|api[_-]?key)\s*[:=]/i.test(value)) {
    throw new Error('invalid-text');
  }
  return value.trim();
}

function normalizeSuggestion(value) {
  return value.trim().normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').replace(/[.!?]+$/, '');
}

function proposals(events) {
  const items = new Map();
  for (const event of events) {
    if (event.type === 'review') {
      for (const proposal of event.proposals) {
        items.set(proposal.id, { ...proposal, date: event.at.slice(0, 10), decision: 'pending', application: null, verification: null });
      }
    } else if (event.type === 'decision' && items.has(event.proposalId)) {
      Object.assign(items.get(event.proposalId), {
        decision: event.decision, decisionId: event.id, applicationId: undefined, application: null, verification: null
      });
    } else if (event.type === 'application' || event.type === 'verification') {
      const item = items.get(event.proposalId);
      if (!item || item.decisionId !== event.decisionId) continue;
      if (event.type === 'application') {
        item.applicationId = event.id;
        item.application = { change: event.change, baseline: event.baseline, date: event.at.slice(0, 10) };
        item.verification = null;
      } else if (event.applicationId === item.applicationId) {
        item.verification = { outcome: event.outcome, evidence: event.evidence, date: event.at.slice(0, 10) };
      }
    }
  }
  return [...items.values()].reverse();
}

function lastReview(events) {
  return events.findLast(event => event.type === 'review');
}

function sampleHistory(workspace, runtime, events) {
  const reviews = events.filter(event => event.type === 'review');
  const serviceSessions = new Set(events.filter(event => event.type === 'schedule' && event.sessionId).map(event => event.sessionId));
  const reviewed = new Set(reviews.flatMap(event => event.evidenceIds));
  return recentConversations(workspace, runtime, reviewed, serviceSessions);
}

// Один маршрут для согласия при настройке, ручного разбора и расписания: каждый режим проходит
// свою проверку доступа, дальше выборка, передача субагенту и запись общие.
function sample(state, workspace, events, mode) {
  const { directory, home, runtime } = state;
  if (mode === '--scheduled') {
    const gates = scheduledAccess(events, bindingKey(home, workspace));
    if (gates.status !== 'eligible') return gates;
  }
  const history = sampleHistory(workspace, runtime, events);
  if (history.status !== 'ready') return history;
  if (mode === '--scheduled') {
    const gates = scheduledAccess(readEvents(directory).events, bindingKey(home, workspace));
    if (gates.status !== 'eligible') return gates;
  }
  const evidenceIds = [...new Set(history.conversations.flat().filter(message => message.fresh).map(message => message.id))].sort();
  return {
    ...history, evidenceIds, batchId: digest(evidenceIds),
    previous: proposals(events).slice(0, 12).map(({ id, suggestion, decision, application, verification }) => ({
      id, suggestion, decision, application, verification
    }))
  };
}

function initialAttempt(events) {
  return events.findLast(event => event.type === 'initial-attempt');
}

function onboardingChoice(events) {
  return events.find(event => event.type === 'onboarding-choice')?.choice ??
    events.find(event => event.type === 'onboarding')?.choice;
}

function initialAccess(events, batchId, handle) {
  if (onboardingChoice(events) !== 'now') return false;
  const attempt = initialAttempt(events);
  if (attempt) return Boolean(handle && attempt.handle === handle && attempt.batchId === batchId);
  // An in-flight draft from the previous version is bound to the original batch.
  return events.some(event => event.type === 'onboarding' && event.batchId === batchId);
}

function stage(state, workspace, events, mode) {
  const prepared = sample(state, workspace, events, mode);
  if (prepared.status !== 'ready') {
    if (mode !== '--initial' || prepared.status === 'unavailable') return prepared;
    // Пустая или уже просмотренная история тратит единственное предложение первого разбора.
    publishRevision(state.directory, 'initial-attempt', { batchId: prepared.batchId, completed: true });
    return prepared;
  }
  const staged = handoff.stage(state.directory, mode, prepared);
  if (staged.status !== 'ready') return staged;
  if (mode === '--initial') {
    const claimed = publishRevision(state.directory, 'initial-attempt', {
      handle: staged.handle, batchId: prepared.batchId, completed: false
    });
    if (!claimed) {
      handoff.discard(state.directory, staged.handle);
      return { status: 'sample-changed' };
    }
    const previous = initialAttempt(events);
    if (previous?.handle) handoff.discard(state.directory, previous.handle);
  }
  return staged;
}

function record(state, workspace, mode, input, handle) {
  const { directory, home } = state;
  if (typeof input?.batchId !== 'string' || !/^[a-f0-9]{64}$/.test(input.batchId) ||
      !Array.isArray(input.proposals)) throw new Error('invalid-input');
  const key = bindingKey(home, workspace);
  let { events } = readEvents(directory);
  if (mode === '--initial' && !initialAccess(events, input.batchId, handle)) {
    return { status: 'sample-changed' };
  }
  if (mode === '--scheduled') {
    const access = scheduledAccess(events, key);
    if (access.status !== 'eligible') return access;
  }
  const existing = events.find(event => event.id === `review-${input.batchId}`);
  if (existing) return { status: 'already-recorded', ids: existing.proposals.map(proposal => proposal.id) };

  const prepared = sample(state, workspace, events, mode);
  if (prepared.status !== 'ready') return { status: prepared.status };
  if (prepared.batchId !== input.batchId) return { status: 'sample-changed' };
  const sources = new Set(prepared.conversations.flat().map(message => message.id));
  const known = new Map(proposals(events).reverse().map(item => [normalizeSuggestion(item.suggestion), item]));
  const included = new Set();
  const saved = input.proposals.map((proposal, i) => {
    if (!Array.isArray(proposal?.evidenceIds) || !proposal.evidenceIds.length ||
        new Set(proposal.evidenceIds).size !== proposal.evidenceIds.length ||
        !proposal.evidenceIds.every(id => sources.has(id)) ||
        !proposal.evidenceIds.some(id => prepared.evidenceIds.includes(id))) throw new Error('invalid-evidence');
    const item = {
      id: `${input.batchId.slice(0, 24)}-${i + 1}`,
      observation: text(proposal.observation, 300),
      suggestion: text(proposal.suggestion, 300),
      check: text(proposal.check, 250),
      evidenceIds: proposal.evidenceIds
    };
    const normalized = normalizeSuggestion(item.suggestion);
    if (included.has(normalized)) return null;
    const previous = known.get(normalized);
    if (previous) {
      if (proposal.reconsiders !== previous.id || (!previous.verification && previous.decision !== 'rejected') ||
          !proposal.changedCircumstances) return null;
      item.reconsiders = previous.id;
      item.changedCircumstances = text(proposal.changedCircumstances, 300);
    }
    included.add(normalized);
    return item;
  }).filter(Boolean);
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = readEvents(directory);
    if (mode === '--initial' && !initialAccess(current.events, input.batchId, handle)) return { status: 'sample-changed' };
    const concurrent = current.events.find(event => event.id === `review-${input.batchId}`);
    if (concurrent) return { status: 'already-recorded', ids: concurrent.proposals.map(proposal => proposal.id) };
    if (mode === '--scheduled') {
      const gates = scheduledAccess(current.events, key);
      if (gates.status !== 'eligible') return { status: gates.status };
    }
    if (lastReview(current.events)?.id !== lastReview(events)?.id) return { status: 'sample-changed' };
    if (publishRevision(directory, 'review', {
      mode: { '--initial': 'initial', '--scheduled': 'scheduled', '--consent': 'manual' }[mode],
      evidenceIds: prepared.evidenceIds, proposals: saved
    }, input.batchId)) return { status: 'recorded', ids: saved.map(proposal => proposal.id) };
  }
  return { status: 'sample-changed' };
}

function run(args) {
  const [command, ...options] = args;
  let inputFile;
  if (['apply', 'verify'].includes(command) && options.at(-2) === '--input-file') {
    inputFile = options.pop();
    options.pop();
    if (!inputFile) throw new Error('invalid-arguments');
  }
  const workspace = process.cwd();
  const state = workspaceState(workspace);
  const { directory } = state;
  if (command === 'schedule') return { status: 'use-schedule-command' };
  if (command === 'apply' && options.length === 1) {
    const [proposalId] = options;
    const input = readInput(inputFile);
    const change = text(input?.change, 300);
    const baseline = input?.baseline == null ? null : text(input.baseline, 300);
    for (let attempt = 0; attempt < 3; attempt++) {
      const { events: current, damaged } = readEvents(directory);
      const proposal = proposals(current).find(item => item.id === proposalId);
      if (!proposal) return { status: 'unknown-proposal', ...(damaged.length && { damaged }) };
      if (proposal.decision !== 'accepted') return { status: 'decision-required' };
      if (proposal.application?.change === change && proposal.application.baseline === baseline) {
        return { status: 'recorded', proposalId };
      }
      if (publishRevision(directory, 'application', { proposalId, decisionId: proposal.decisionId, change, baseline })) {
        return { status: 'recorded', proposalId };
      }
    }
    return { status: 'unavailable' };
  }
  if (command === 'verify' && options.length === 2 && OUTCOMES.includes(options[1])) {
    const [proposalId, outcome] = options;
    const input = readInput(inputFile);
    const evidence = text(input?.evidence, 300);
    for (let attempt = 0; attempt < 3; attempt++) {
      const { events: current, damaged } = readEvents(directory);
      const proposal = proposals(current).find(item => item.id === proposalId);
      if (!proposal) return { status: 'unknown-proposal', ...(damaged.length && { damaged }) };
      if (proposal.decision !== 'accepted') return { status: 'decision-required' };
      if (!proposal.application) return { status: 'application-required' };
      if (proposal.verification?.outcome === outcome && proposal.verification.evidence === evidence) {
        return { status: 'recorded', proposalId, outcome };
      }
      if (publishRevision(directory, 'verification', {
        proposalId, decisionId: proposal.decisionId, applicationId: proposal.applicationId, outcome, evidence
      })) return { status: 'recorded', proposalId, outcome };
    }
    return { status: 'unavailable' };
  }

  const { events, damaged } = readEvents(directory);

  if (command === 'discard' && options.length === 1) {
    handoff.discard(directory, options[0]);
    return { status: 'discarded' };
  }
  if (command === 'finish' && options.length === 1) {
    const [handle] = options;
    try {
      const { mode, batchId, file } = handoff.draft(directory, handle);
      const input = readInput(file);
      if (input?.batchId !== batchId) throw new Error('invalid-input');
      const result = record(state, workspace, mode, input, handle);
      if (result.status !== 'recorded') return { status: result.status };
      const saved = readEvents(directory).events.find(event => event.id === 'review-' + batchId)?.proposals ?? [];
      const shown = mode === '--scheduled' ? [] : saved.slice(0, saved.length > 10 ? 5 : 10);
      return { status: 'recorded', total: saved.length, proposals: shown.map(({ evidenceIds, ...proposal }) => proposal) };
    } finally {
      handoff.discard(directory, handle);
    }
  }
  if (command === 'onboarding' && (!options.length || (options.length === 1 && ['later', 'skip', 'now', 'retry'].includes(options[0])))) {
    const old = events.find(event => event.type === 'onboarding');
    const decision = onboardingChoice(events);
    const previous = initialAttempt(events);
    // Older versions spent their one-shot marker before the worker returned.
    // A stranded batch with no recorded choice must obtain consent again.
    if ((old && !old.choice && !old.batchId) || (decision && decision !== 'now') || previous?.completed ||
        events.some(event => event.type === 'review' && (event.mode === 'initial' || event.id === 'review-' + old?.batchId))) {
      return { status: 'already-initialized' };
    }
    if (!options.length) {
      const offered = publish(directory, 'offer', {}, '1');
      return { status: offered ? 'offer' : 'already-offered' };
    }
    if (!events.some(event => event.type === 'offer')) return { status: 'offer-required' };
    const [choice] = options;
    if (choice === 'retry' && !decision) return { status: 'consent-required' };
    if (!decision && !publish(directory, 'onboarding-choice', { choice }, '1')) return { status: 'choice-already-recorded' };
    if (choice === 'skip' || choice === 'later') {
      return { status: decision ? 'choice-already-recorded' : choice };
    }
    handoff.expire(directory);
    if (choice !== 'retry' && previous?.handle && handoff.exists(directory, previous.handle)) {
      return { status: 'in-progress' };
    }
    return stage(state, workspace, events, '--initial');
  }
  if (command === 'delegate' && options.length === 1) {
    if (options[0] === '--initial') return { status: 'consent-required' };
    if (['--scheduled', '--consent'].includes(options[0])) {
      handoff.expire(directory);
      return stage(state, workspace, events, options[0]);
    }
  }
  if (['pending', 'latest'].includes(command) && options.length <= 2) {
    if (options.some(value => !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))) {
      throw new Error('invalid-arguments');
    }
    const [offset = 0, limit] = options.map(Number);
    const all = proposals(events).filter(item => command === 'latest' || item.decision === 'pending');
    const page = all.slice(offset, limit === undefined ? undefined : offset + limit);
    return {
      status: 'ready', total: all.length, offset,
      proposals: page.map(({ decisionId, applicationId, ...proposal }) => proposal),
      ...(damaged.length && { damaged })
    };
  }
  if (command === 'journal' && !options.length) {
    const current = new Map(proposals(events).map(({ decisionId, applicationId, ...item }) => [item.id, item]));
    return {
      status: 'ready',
      reviews: events.filter(event => event.type === 'review').slice(-12).reverse().map(review => ({
        at: review.at, mode: review.mode ?? 'legacy',
        proposals: review.proposals.map(proposal => current.get(proposal.id))
      })),
      ...(damaged.length && { damaged })
    };
  }
  if (command === 'decide' && options.length === 2 && DECISIONS.includes(options[1])) {
    const [proposalId, decision] = options;
    for (let attempt = 0; attempt < 3; attempt++) {
      const { events: current, damaged } = readEvents(directory);
      const session = process.env.QWEN_CODE_SESSION_ID;
      if (session && current.some(event => event.type === 'schedule' && event.sessionId === session)) {
        return { status: 'interactive-decision-required' };
      }
      const proposal = proposals(current).find(item => item.id === proposalId);
      if (!proposal) return { status: 'unknown-proposal', ...(damaged.length && { damaged }) };
      if (decision === proposal.decision) return { status: 'recorded', proposalId, decision };
      if (publishRevision(directory, 'decision', { proposalId, decision })) {
        return { status: 'recorded', proposalId, decision };
      }
    }
    return { status: 'unavailable' };
  }
  throw new Error('invalid-arguments');
}

try {
  console.log(JSON.stringify(run(process.argv.slice(2))));
} catch (error) {
  const known = ['invalid-path', 'invalid-input', 'invalid-text', 'invalid-evidence', 'invalid-state', 'invalid-arguments'];
  console.log(JSON.stringify({ status: known.includes(error.message) ? error.message : 'unavailable' }));
  process.exitCode = 1;
}
