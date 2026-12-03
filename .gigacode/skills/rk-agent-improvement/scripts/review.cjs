'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { recentConversations } = require('./history.cjs');
const { digest, workspaceState, readEvents, publish, publishReviewUpdate } = require('./storage.cjs');
const { IDLE_INTERVAL, idleStatus, markScheduled } = require('./activity.cjs');

const REVIEW_INTERVAL = 12 * 60 * 60 * 1000;
const CHECK_INTERVAL_MINUTES = 10;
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

function asDate(time) {
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function lastReview(events) {
  return events.findLast(event => event.type === 'review');
}

function scheduledStatus(directory, home, events) {
  const enabled = events.findLast(event => event.type === 'schedule')?.enabled === true;
  const lastReviewAt = lastReview(events)?.at ?? null;
  const now = Date.now();
  const { status: activity, finishedAt, idleFrom, untrackedTurns = 0 } = idleStatus(directory, home, now);
  const cooldownUntil = lastReviewAt ? Date.parse(lastReviewAt) + REVIEW_INTERVAL : 0;
  const idleUntil = Number.isFinite(idleFrom) ? idleFrom + IDLE_INTERVAL : null;
  let status = 'eligible';
  if (!enabled) status = 'disabled';
  else if (activity === 'user-active' || activity === 'idle-unknown') status = activity;
  else if (now < cooldownUntil) status = 'too-soon';
  else if (activity === 'idle-too-short') status = activity;
  return {
    status, enabled, activity, untrackedTurns, lastReview: lastReviewAt, lastUserFinishedAt: asDate(finishedAt),
    cooldownUntil: lastReviewAt ? asDate(cooldownUntil) : null,
    earliestCheckAt: activity === 'idle-too-short' || activity === 'idle' ?
      asDate(Math.max(idleUntil, cooldownUntil)) : null,
    checkMinutes: CHECK_INTERVAL_MINUTES, idleMinutes: IDLE_INTERVAL / 60_000,
    reviewIntervalHours: REVIEW_INTERVAL / 3_600_000
  };
}

function sampleHistory(workspace, runtime, reviews) {
  const reviewed = new Set(reviews.flatMap(event => event.evidenceIds));
  return recentConversations(workspace, runtime, reviewed);
}

function prepare(state, workspace, events, mode) {
  const { directory, home, runtime } = state;
  if (mode === '--scheduled') {
    const gates = scheduledStatus(directory, home, events);
    if (gates.status !== 'eligible') return gates;
  }
  const reviews = events.filter(event => event.type === 'review');
  const sample = sampleHistory(workspace, runtime, reviews);
  if (sample.status !== 'ready') return sample;
  if (mode === '--scheduled') {
    const gates = scheduledStatus(directory, home, readEvents(directory));
    if (gates.status !== 'eligible') return gates;
  }
  const evidenceIds = [...new Set(sample.conversations.flat().filter(message => message.fresh).map(message => message.id))].sort();
  return {
    ...sample, evidenceIds, batchId: digest(evidenceIds),
    previous: proposals(events).slice(0, 12).map(({ id, suggestion, decision, application, verification }) => ({
      id, suggestion, decision, application, verification
    }))
  };
}

function record(state, workspace, mode, inputFile) {
  const { directory, home } = state;
  const input = readInput(inputFile);
  if (typeof input?.batchId !== 'string' || !/^[a-f0-9]{64}$/.test(input.batchId) ||
      !Array.isArray(input.proposals)) throw new Error('invalid-input');
  const events = readEvents(directory);
  const existing = events.find(event => event.id === `review-${input.batchId}`);
  if (existing) return { status: 'already-recorded', ids: existing.proposals.map(proposal => proposal.id) };

  const sample = prepare(state, workspace, events, mode);
  if (sample.status !== 'ready') return { status: sample.status };
  if (sample.batchId !== input.batchId) return { status: 'sample-changed' };
  const referenceIds = new Set(sample.conversations.flat().map(message => message.id));
  const saved = input.proposals.map((proposal, i) => {
    if (!Array.isArray(proposal?.evidenceIds) || proposal.evidenceIds.length < 2 ||
        new Set(proposal.evidenceIds).size !== proposal.evidenceIds.length ||
        !proposal.evidenceIds.every(id => referenceIds.has(id)) ||
        !proposal.evidenceIds.some(id => sample.evidenceIds.includes(id))) throw new Error('invalid-evidence');
    return {
      id: `${input.batchId.slice(0, 24)}-${i + 1}`,
      observation: text(proposal.observation, 300),
      suggestion: text(proposal.suggestion, 300),
      check: text(proposal.check, 250),
      evidenceIds: proposal.evidenceIds
    };
  });
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = readEvents(directory);
    const concurrent = current.find(event => event.id === `review-${input.batchId}`);
    if (concurrent) return { status: 'already-recorded', ids: concurrent.proposals.map(proposal => proposal.id) };
    if (mode === '--scheduled') {
      const gates = scheduledStatus(directory, home, current);
      if (gates.status !== 'eligible') return { status: gates.status };
    }
    if (lastReview(current)?.id !== lastReview(events)?.id) return { status: 'sample-changed' };
    const result = publishReviewUpdate(directory, current, 'review', {
      mode: mode === '--scheduled' ? 'scheduled' : 'manual',
      evidenceIds: sample.evidenceIds, proposals: saved
    }, input.batchId);
    if (result) return { status: 'recorded', ids: saved.map(proposal => proposal.id) };
  }
  return { status: 'sample-changed' };
}

function personalReady(workspace) {
  const cli = path.join(workspace, 'tools', 'kit.js');
  if (!fs.existsSync(cli) || !fs.existsSync(path.join(workspace, 'config', 'my', 'config.json'))) return false;
  const result = spawnSync(process.execPath, [cli, 'setup-status'], {
    cwd: workspace, encoding: 'utf8', windowsHide: true, timeout: 5_000
  });
  if (result.status !== 0) return false;
  try { return JSON.parse(result.stdout).personalReady === true; } catch { return false; }
}

function setSchedule(directory, enabled, automatic = false) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = readEvents(directory);
    const previous = current.findLast(event => event.type === 'schedule');
    if (automatic && previous?.enabled === false) return { status: 'disabled' };
    if (enabled === previous?.enabled || publishReviewUpdate(directory, current, 'schedule', { enabled })) {
      return { status: enabled ? 'enabled' : 'disabled' };
    }
  }
  return { status: 'schedule-changed' };
}

function run(args) {
  const [command, ...options] = args;
  let inputFile;
  if (['record', 'apply', 'verify'].includes(command) && options.at(-2) === '--input-file') {
    inputFile = options.pop();
    options.pop();
    if (!inputFile) throw new Error('invalid-arguments');
  }
  const workspace = process.cwd();
  const state = workspaceState(workspace);
  const { home, runtime, directory } = state;
  if (command === 'record' && options.length === 1 && ['--consent', '--scheduled'].includes(options[0])) {
    return record(state, workspace, options[0], inputFile);
  }
  if (command === 'schedule' && options.length === 1 && ['auto', 'enable', 'disable'].includes(options[0])) {
    const automatic = options[0] === 'auto';
    if (automatic && !personalReady(workspace)) return { status: 'not-initialized' };
    return setSchedule(directory, options[0] !== 'disable', automatic);
  }
  if (command === 'apply' && options.length === 1) {
    const [proposalId] = options;
    const input = readInput(inputFile);
    const proposal = proposals(readEvents(directory)).find(item => item.id === proposalId);
    if (!proposal) return { status: 'unknown-proposal' };
    if (proposal.decision !== 'accepted') return { status: 'decision-required' };
    const change = text(input?.change, 300);
    const baseline = input?.baseline == null ? null : text(input.baseline, 300);
    if (proposal.application?.change !== change || proposal.application.baseline !== baseline) {
      publish(directory, 'application', { proposalId, decisionId: proposal.decisionId, change, baseline });
    }
    return { status: 'recorded', proposalId };
  }
  if (command === 'verify' && options.length === 2 && OUTCOMES.includes(options[1])) {
    const [proposalId, outcome] = options;
    const input = readInput(inputFile);
    const proposal = proposals(readEvents(directory)).find(item => item.id === proposalId);
    if (!proposal) return { status: 'unknown-proposal' };
    if (proposal.decision !== 'accepted') return { status: 'decision-required' };
    if (!proposal.application) return { status: 'application-required' };
    const evidence = text(input?.evidence, 300);
    if (proposal.verification?.outcome !== outcome || proposal.verification.evidence !== evidence) {
      publish(directory, 'verification', {
        proposalId, decisionId: proposal.decisionId, applicationId: proposal.applicationId, outcome, evidence
      });
    }
    return { status: 'recorded', proposalId, outcome };
  }
  const events = readEvents(directory);

  if (command === 'prepare' && options.length === 1 && ['--consent', '--scheduled'].includes(options[0])) {
    if (options[0] === '--scheduled') markScheduled(directory);
    return prepare(state, workspace, events, options[0]);
  }
  if (command === 'latest' && options.length <= 2) {
    if (options.some(value => !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))) {
      throw new Error('invalid-arguments');
    }
    const [offset = 0, limit] = options.map(Number);
    const all = proposals(events);
    const page = all.slice(offset, limit === undefined ? undefined : offset + limit);
    return {
      status: 'ready', total: all.length, offset,
      proposals: page.map(({ decisionId, applicationId, ...proposal }) => proposal)
    };
  }
  if (command === 'journal' && !options.length) {
    const delivered = new Set(events.filter(event => event.type === 'delivery').map(event => event.reviewId));
    const current = new Map(proposals(events).map(({ decisionId, applicationId, ...item }) => [item.id, item]));
    return {
      status: 'ready',
      reviews: events.filter(event => event.type === 'review').slice(-12).reverse().map(review => ({
        at: review.at, mode: review.mode ?? 'legacy', delivered: delivered.has(review.id),
        proposals: review.proposals.map(proposal => current.get(proposal.id))
      }))
    };
  }
  if (command === 'status' && !options.length) {
    const gates = scheduledStatus(directory, home, events);
    if (gates.status !== 'eligible') return gates;
    const history = sampleHistory(workspace, runtime, events.filter(event => event.type === 'review'));
    return { ...gates, status: history.status === 'ready' ? 'eligible' : history.status, partial: history.partial };
  }
  if (command === 'decide' && options.length === 2 && DECISIONS.includes(options[1])) {
    const [proposalId, decision] = options;
    const proposal = proposals(events).find(item => item.id === proposalId);
    if (!proposal) return { status: 'unknown-proposal' };
    if (decision !== proposal.decision) publish(directory, 'decision', { proposalId, decision });
    return { status: 'recorded', proposalId, decision };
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
