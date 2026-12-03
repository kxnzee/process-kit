'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { digest, publish, readEvents, within, workspaceState, writeJson } = require('./storage.cjs');
const { sessionAbandoned, sessionOwnerStopped, sessionPid } = require('./activity.cjs');

const LIST_VALID_MS = 2 * 60 * 1000;
const JOB_PROMPT = /^\/rk-agent-improvement[ \t]+scheduled$/;
const LEGACY_JOB_PROMPT = /^\/(?:agent-improvement:)?agent-improvement[ \t]+scheduled$/;
const JOB_ROW = /^([a-z0-9]{8}) — [^\r\n]+? \((?:recurring|one-shot)\) \[(session-only|durable)(?:, disabled)?\]: ([^\r\n]*)$/;
const DISPLAY_ROW = /^([a-z0-9]{8}) [^\r\n]+? \[(?:session-only|durable)(?:, disabled)?\](?:: ([^\r\n]*))?$/;

function isImprovement(prompt) {
  return typeof prompt === 'string' && (JOB_PROMPT.test(prompt.trim()) || LEGACY_JOB_PROMPT.test(prompt.trim()));
}

function toolName(event) {
  return typeof event?.tool_name === 'string' ? event.tool_name.toLowerCase().replace(/_/g, '') : '';
}

function readInventory(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function listedJobs(response) {
  const result = response?.llmContent;
  if (typeof result !== 'string') return null;
  const listing = result.replace(/(?:\r?\n)+$/, '');
  if (listing === 'No active cron jobs or loop wakeups.') return [];
  const names = new Map();
  if (typeof response.returnDisplay === 'string') {
    for (const line of response.returnDisplay.split(/\r?\n/)) {
      const row = DISPLAY_ROW.exec(line);
      if (row) names.set(row[1], row[2] ?? '');
    }
  }
  const ids = [];
  for (const line of listing.split(/\r?\n/)) {
    const row = JOB_ROW.exec(line);
    if (!row) return null;
    const [, id, lifetime, description] = row;
    // GigaCode renders a named durable task as "name: prompt" in llmContent.
    const name = lifetime === 'durable' ? names.get(id) : '';
    if (name && !description.startsWith(`${name}: `)) return null;
    const prompt = name ? description.slice(name.length + 2) : description;
    if (isImprovement(prompt)) ids.push(id);
    else if (name === undefined) {
      // Older hook payloads may only have llmContent. Reserve an ambiguous ID conservatively.
      const separator = description.lastIndexOf(': ');
      if (separator !== -1 && isImprovement(description.slice(separator + 2))) ids.push(id);
    }
  }
  return ids;
}

function latestClaim(events) {
  let claim = null;
  for (const event of events) {
    if (event.type === 'cronclaim' && event.generation > (claim?.generation ?? 0)) claim = event;
  }
  return claim;
}

function deny(reason) {
  return { hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason
  } };
}

function observe(event) {
  const phase = event?.hook_event_name;
  const tool = toolName(event);
  const improvement = tool === 'croncreate' && isImprovement(event.tool_input?.prompt);
  const creating = phase === 'PreToolUse' && improvement;
  const relevant = phase === 'Stop' || phase === 'StopFailure' || phase === 'SessionEnd' ||
    (phase === 'PreToolUse' && (improvement || tool === 'cronlist')) ||
    (phase === 'PostToolUse' && (improvement || tool === 'cronlist' || tool === 'crondelete'));
  if (!relevant) return;
  if (creating && LEGACY_JOB_PROMPT.test(event.tool_input.prompt.trim())) {
    return deny('Agent Improvement: для нового расписания используйте /rk-agent-improvement scheduled.');
  }

  if (event.agent_id || typeof event.session_id !== 'string' || !event.session_id ||
      typeof event.cwd !== 'string' || !path.isAbsolute(event.cwd)) {
    if (creating) return deny('Agent Improvement: настройте расписание из основной сессии проекта.');
    return;
  }
  const { directory, home } = workspaceState(event.cwd);
  const control = within(directory, 'cron');
  const session = digest(event.session_id);
  const events = readEvents(control);
  const claim = latestClaim(events);
  const generation = claim?.generation ?? 0;
  const key = String(generation);
  const created = events.find(item => item.id === `croncreated-${key}`);
  const settled = events.some(item => item.id === `cronsettled-${key}`);
  const released = events.some(item => item.id === `cronreleased-${key}`);
  const fromOwner = claim?.session === session || Boolean(claim?.pid && claim.pid === sessionPid(home, session));
  const call = typeof event.tool_use_id === 'string' && event.tool_use_id ? digest(event.tool_use_id) : null;

  if (phase === 'Stop' || phase === 'StopFailure') {
    // A terminal hook lets a later CronList resolve a missing create response.
    if (claim && fromOwner && !created && !settled && !released) publish(control, 'cronsettled', {}, key);
    return;
  }
  if (phase === 'SessionEnd') {
    if (claim && fromOwner && !claim.durable && !released && event.reason === 'prompt_input_exit') {
      publish(control, 'cronreleased', {}, key);
    }
    return;
  }
  if (phase === 'PostToolUse' && tool === 'crondelete') {
    if (created && created.jobId === event.tool_input?.id &&
        event.tool_response?.llmContent === `Cancelled job ${created.jobId}.` && !released) {
      publish(control, 'cronreleased', {}, key);
    }
    return;
  }
  if (phase === 'PostToolUse' && tool === 'croncreate') {
    if (!claim || !fromOwner || !call || claim.call !== call || released) return;
    const jobId = /^Scheduled (?:recurring job|one-shot task) ([a-z0-9]{8})\b/.exec(event.tool_response?.llmContent)?.[1];
    if (jobId) publish(control, 'croncreated', { jobId }, key);
    return;
  }

  const file = within(control, `inventory-${session}.json`);
  if (tool === 'cronlist') {
    if (!call) return;
    if (phase === 'PreToolUse') {
      // Record what was already settled before GigaCode took this inventory.
      const ownerGone = claim && !fromOwner && (sessionOwnerStopped(home, claim.session, claim.pid) ||
        sessionAbandoned(directory, home, claim.session, claim.pid, Date.parse(claim.at)));
      const canReconcile = claim && (created || settled || ownerGone) && (fromOwner || claim.durable || ownerGone);
      writeJson(file, { call, reconciles: canReconcile ? generation : null });
      return;
    }
    const before = readInventory(file);
    if (before?.call !== call) return;
    writeJson(file, { ...before, ids: listedJobs(event.tool_response), at: Date.now() });
    return;
  }

  const inventory = readInventory(file);
  if (!Number.isFinite(inventory?.at) || Date.now() - inventory.at > LIST_VALID_MS) {
    return deny('Agent Improvement: сначала обновите список задач через CronList или /loop list.');
  }
  if (!Array.isArray(inventory.ids)) {
    return deny('Agent Improvement: формат ответа CronList не распознан. Создание задачи заблокировано.');
  }
  if (inventory.ids.length) return deny(`Agent Improvement: расписание уже есть (${inventory.ids.join(', ')}).`);
  if (claim && !released && inventory.reconciles !== generation) {
    return deny('Agent Improvement: расписание уже действует или создаётся. Проверьте список в сессии, где его включили.');
  }
  if (!call) return deny('Agent Improvement: GigaCode не передал идентификатор вызова.');
  const result = publish(control, 'cronclaim', {
    generation: generation + 1, session, pid: sessionPid(home, session), call,
    durable: event.tool_input?.durable === true
  }, String(generation + 1));
  if (!result) return deny('Agent Improvement: другая сессия уже начала создавать расписание.');
  // With no decision, GigaCode keeps its normal approval and creation flow.
}

function observeSafely(event) {
  try {
    return observe(event);
  } catch {
    if (event?.hook_event_name === 'PreToolUse' && toolName(event) === 'croncreate' && isImprovement(event.tool_input?.prompt)) {
      return deny('Agent Improvement: не удалось проверить расписание. Обновите список задач.');
    }
  }
}

module.exports = { observe: observeSafely };
