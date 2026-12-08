'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { workspaceState, readEvents, publishReviewUpdate } = require('./storage.cjs');

const legacyPrompt = /^\/(?:rk-agent-improvement|(?:agent-improvement:)?agent-improvement)\s+scheduled$/;
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

const taskName = 'RocKit · Журнал улучшений';
const backgroundPrefix = '/rk-agent-improvement background ';

function taskKey(task) {
  if (!task.prompt?.startsWith(backgroundPrefix)) return null;
  const key = task.prompt.slice(backgroundPrefix.length);
  return uuid.test(key) ? key : null;
}

function dedicated(task) {
  return uuid.test(task.sessionId) && task.sessionMode === 'persistent' && task.recurring;
}

function binding(events) {
  const state = events.findLast(event => event.type === 'schedule');
  return state?.key ? state : { enabled: false };
}

function scheduledAccess(events) {
  const state = binding(events);
  if (!state.enabled) return { status: 'disabled' };
  const eligible = uuid.test(state.sessionId) && state.sessionId === process.env.QWEN_CODE_SESSION_ID;
  return { status: eligible ? 'eligible' : 'outside-task-session' };
}

function api(endpoint) {
  const base = new URL(endpoint);
  if (!['http:', 'https:'].includes(base.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname) ||
      base.username || base.password || base.search || base.hash || !/^\/(?:workspaces\/[\w-]+\/?)?$/.test(base.pathname)) {
    throw new Error('invalid-workspace-endpoint');
  }
  const prefix = base.href.replace(/\/$/, '');
  const headers = { 'Content-Type': 'application/json' };
  if (process.env.ROCKIT_GIGACODE_TOKEN) headers.Authorization = 'Bearer ' + process.env.ROCKIT_GIGACODE_TOKEN;
  return async (route, method = 'GET', body) => {
    const response = await fetch(prefix + route, { method, headers, redirect: 'error', signal: AbortSignal.timeout(10000),
      body: body && JSON.stringify(body) });
    if (response.status === 409 && (await response.json().catch(() => null))?.code === 'task_session_archived') {
      throw new Error('task-session-archived');
    }
    if (!response.ok) throw new Error('workspace-api-' + response.status);
    return response.json();
  };
}

function verifyWorkspace(reportedPath, cwd) {
  if (typeof reportedPath !== 'string' || !path.isAbsolute(reportedPath)) throw new Error('workspace-mismatch');
  let resolved;
  try {
    resolved = fs.realpathSync(reportedPath);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new Error('workspace-mismatch');
    throw new Error('workspace-path-unavailable');
  }
  if (resolved !== cwd) throw new Error('workspace-mismatch');
}

function claim(directory, action) {
  for (let i = 0; i < 4; i++) {
    const events = readEvents(directory);
    const previous = binding(events);
    if (previous.owner) {
      try { process.kill(previous.owner, 0); }
      catch (error) {
        if (error.code !== 'ESRCH') throw new Error('schedule-owner-unverified');
        previous.owner = null;
      }
      if (previous.owner) throw new Error('schedule-busy');
    }
    const state = { key: previous.key || randomUUID(), taskId: previous.taskId, sessionId: previous.sessionId,
      cron: previous.cron, endpoint: previous.endpoint, remoteDisabled: previous.remoteDisabled,
      enabled: action === 'enable' && previous.enabled === true, owner: process.pid };
    if (publishReviewUpdate(directory, events, 'schedule', state)) return state;
  }
  throw new Error('schedule-busy');
}

function release(directory, state) {
  for (let i = 0; i < 4; i++) {
    const events = readEvents(directory);
    if (binding(events).owner !== process.pid) throw new Error('schedule-changed');
    if (publishReviewUpdate(directory, events, 'schedule', { ...state, owner: null })) return;
  }
  throw new Error('schedule-changed');
}

async function manage([action, expression, ...extra]) {
  const cron = expression?.trim().replace(/\s+/g, ' ');
  if (!['enable','disable','status'].includes(action) || extra.length ||
      (action === 'enable' ? !cron || cron.split(' ').length !== 5 : cron !== undefined)) {
    throw new Error('invalid-arguments');
  }
  const cwd = fs.realpathSync(process.cwd());
  const { directory } = workspaceState(cwd);
  const state = action === 'status' ? binding(readEvents(directory)) : claim(directory, action);
  try {
    const address = process.env.ROCKIT_GIGACODE_WORKSPACE_URL || state.endpoint;
    if (!address && action === 'status') return { status: 'unknown', remote: 'unknown' };
    if (!address) throw new Error('workspace-endpoint-required');
    const endpoint = new URL(address).href.replace(/\/$/, '');
    const request = api(endpoint);
    const info = await request(new URL(endpoint).pathname === '/' ? '/workspace/agents' : '/agents');
    verifyWorkspace(info?.workspaceCwd, cwd);
    // The verified workspace inventory survives resetting this copy's local journal.
    const owned = task => taskKey(task) || legacyPrompt.test(task.prompt?.trim());
    const list = async () => {
      const result = await request('/scheduled-tasks');
      if (!Array.isArray(result.tasks)) throw new Error('invalid-task-inventory');
      return result.tasks;
    };
    const patch = (id, fields) => request('/scheduled-tasks/' + encodeURIComponent(id), 'PATCH', fields);
    const tasks = await list();
    const legacy = tasks.filter(task => legacyPrompt.test(task.prompt?.trim()) && task.enabled);
    const managed = tasks.filter(taskKey);
    if (state.endpoint && state.endpoint.replace(/\/$/, '') !== endpoint && !state.remoteDisabled &&
        !managed.some(task => task.id === state.taskId && task.sessionId === state.sessionId)) {
      throw new Error('schedule-endpoint-changed');
    }
    const active = managed.filter(task => task.enabled);
    if (action === 'status') {
      const confirmed = state.enabled && active.length === 1 && active[0].id === state.taskId &&
        uuid.test(state.sessionId) && active[0].sessionId === state.sessionId &&
        active[0].sessionMode === 'persistent' && active[0].recurring && active[0].cron === state.cron;
      let status = confirmed ? 'enabled' : 'disabled';
      if (legacy.length || (active.length > 0 && !confirmed) || (state.enabled && !confirmed)) status = 'needs-reconciliation';
      return { status, legacy: legacy.map(task => task.id), active: active.map(task => task.id), cron: active[0]?.cron };
    }

    if (action === 'disable') {
      for (const task of [...legacy, ...active]) await patch(task.id, { enabled: false });
      if ((await list()).some(task => task.enabled && owned(task))) throw new Error('disable-unverified');
      Object.assign(state, { endpoint, remoteDisabled: true });
      return { status: 'disabled' };
    }

    const usable = managed.filter(task => dedicated(task) && task.sessionId !== process.env.QWEN_CODE_SESSION_ID);
    let task = usable.find(item => item.id === state.taskId) || usable.find(item => item.enabled) || usable[0];
    if (!task) {
      // Only remove inactive, sessionless drafts left by a server without a session bridge.
      for (const draft of managed.filter(item => !item.enabled && item.sessionId === null)) {
        await request('/scheduled-tasks/' + encodeURIComponent(draft.id), 'DELETE');
      }
      const prompt = backgroundPrefix + state.key;
      task = await request('/scheduled-tasks', 'POST', { name: taskName, prompt, cron,
        recurring: true, enabled: false, sessionMode: 'persistent' });
      if (!task.id || task.prompt !== prompt || !dedicated(task) || task.sessionId === process.env.QWEN_CODE_SESSION_ID) {
        throw new Error('dedicated-session-unavailable');
      }
    }
    if (!task.enabled || task.cron !== cron) await patch(task.id, { cron, enabled: true });
    const matches = item => item.id === task.id && item.enabled && dedicated(item) &&
      item.sessionId === task.sessionId && item.cron === cron && item.prompt === task.prompt;
    const afterEnable = await list();
    if (!afterEnable.some(matches)) throw new Error('schedule-unverified');

    // Keep the verified replacement usable even if cleanup has to be retried.
    Object.assign(state, { key: taskKey(task), taskId: task.id, sessionId: task.sessionId, cron,
      endpoint, enabled: true, remoteDisabled: false });
    const obsolete = afterEnable.filter(item => owned(item) && item.enabled && item.id !== task.id);
    for (const item of obsolete) await patch(item.id, { enabled: false });
    if (obsolete.length) {
      const final = await list();
      if (!final.some(matches) || final.some(item => item.enabled && owned(item) && item.id !== task.id)) {
        throw new Error('schedule-unverified');
      }
    }
    return { status: 'enabled', taskId: task.id, cron };
  } finally {
    if (action !== 'status') release(directory, state);
  }
}

module.exports = { manage, binding, scheduledAccess };
if (require.main === module) manage(process.argv.slice(2)).then(
  result => console.log(JSON.stringify(result)),
  error => { console.log(JSON.stringify({ status: 'unavailable', reason: /^[a-z][a-z0-9-]+$/.test(error.message) ? error.message : 'workspace-api-unavailable' })); process.exitCode = 1; }
);
