'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { bindingKey, workspaceState, readEvents, publishRevision } = require('./storage.cjs');

const legacyPrompt = /^\/(?:rk-agent-improvement|(?:agent-improvement:)?agent-improvement)(?:\s|$)/i;
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const keyPattern = /^[0-9a-f][0-9a-f-]{7,62}$/;

const taskName = 'RocKit · Журнал улучшений';
const backgroundPrefix = '/rk-agent-improvement background ';

function taskKey(task) {
  if (typeof task.prompt !== 'string' || !task.prompt.startsWith(backgroundPrefix)) return null;
  const key = task.prompt.slice(backgroundPrefix.length).trim();
  return keyPattern.test(key) ? key.toLowerCase() : null;
}

function dedicated(task) {
  return uuid.test(task.sessionId) && task.sessionMode === 'persistent' && task.recurring;
}

function binding(events) {
  const state = events.findLast(event => event.type === 'schedule');
  // Запись с активным владельцем — действующий клейм даже без ключа (журнал мог быть потерян).
  return state && (state.key || state.owner) ? state : { enabled: false };
}

// Запуск по расписанию допускается только в служебной сессии этой копии при действующем ключе.
function scheduledAccess(events, key) {
  const state = binding(events);
  if (!state.enabled) return { status: 'disabled' };
  if (state.key !== key) return { status: 'rebind-required' };
  const eligible = uuid.test(state.sessionId) && state.sessionId === process.env.QWEN_CODE_SESSION_ID;
  return { status: eligible ? 'eligible' : 'outside-task-session' };
}

// Владение задачей: точный ключ этой копии в промпте либо запись в её журнале.
// Остальные задачи скилла — чужие или устаревшие; их показывают, но не изменяют.
function classify(tasks, state, key) {
  const mine = new Map();
  for (const task of tasks) {
    if (!dedicated(task)) continue;
    const own = taskKey(task) === key ||
      (Boolean(state.taskId) && task.id === state.taskId && taskKey(task) === state.key);
    if (own) mine.set(task.id, task);
  }
  const others = tasks.filter(task => !mine.has(task.id) &&
    (taskKey(task) !== null || legacyPrompt.test((task.prompt ?? '').trim())));
  return { mine: [...mine.values()], others };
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
    const { events } = readEvents(directory);
    const previous = binding(events);
    if (previous.owner) {
      try { process.kill(previous.owner, 0); }
      catch (error) {
        if (error.code !== 'ESRCH') throw new Error('schedule-owner-unverified');
        previous.owner = null;
      }
      if (previous.owner) throw new Error('schedule-busy');
    }
    const state = {
      key: previous.key, taskId: previous.taskId, sessionId: previous.sessionId,
      cron: previous.cron, endpoint: previous.endpoint,
      enabled: action === 'enable' && previous.enabled === true, owner: process.pid
    };
    if (publishRevision(directory, 'schedule', state)) return state;
  }
  throw new Error('schedule-busy');
}

function release(directory, state) {
  for (let i = 0; i < 4; i++) {
    const { events } = readEvents(directory);
    if (binding(events).owner !== process.pid) throw new Error('schedule-changed');
    if (publishRevision(directory, 'schedule', { ...state, owner: null })) return;
  }
  throw new Error('schedule-changed');
}

function matches(task, cron) {
  return item => item.id === task.id && item.enabled && dedicated(item) &&
    item.sessionId === task.sessionId && item.cron === cron && item.prompt === task.prompt;
}

async function manage([action, expression, ...extra]) {
  const cron = expression?.trim().replace(/\s+/g, ' ');
  if (!['enable', 'disable', 'status'].includes(action) || extra.length ||
      (action === 'enable' ? !cron || cron.split(' ').length !== 5 : cron !== undefined)) {
    throw new Error('invalid-arguments');
  }
  const cwd = fs.realpathSync(process.cwd());
  const { directory, home } = workspaceState(cwd);
  const key = bindingKey(home, cwd);
  const state = action === 'status' ? binding(readEvents(directory).events) : claim(directory, action);
  try {
    const address = process.env.ROCKIT_GIGACODE_WORKSPACE_URL || state.endpoint;
    if (!address && action === 'status') return { status: 'unknown', remote: 'unknown' };
    if (!address) throw new Error('workspace-endpoint-required');
    const endpoint = new URL(address).href.replace(/\/$/, '');
    const request = api(endpoint);
    const info = await request(new URL(endpoint).pathname === '/' ? '/workspace/agents' : '/agents');
    verifyWorkspace(info?.workspaceCwd, cwd);
    const list = async () => {
      const result = await request('/scheduled-tasks');
      if (!Array.isArray(result.tasks)) throw new Error('invalid-task-inventory');
      return result.tasks;
    };
    const patch = (id, fields) => request('/scheduled-tasks/' + encodeURIComponent(id), 'PATCH', fields);
    const createTask = async () => {
      const created = await request('/scheduled-tasks', 'POST', { name: taskName, prompt: backgroundPrefix + key,
        cron, recurring: true, enabled: false, sessionMode: 'persistent' });
      if (!created.id || created.prompt !== backgroundPrefix + key || !dedicated(created) ||
          created.sessionId === process.env.QWEN_CODE_SESSION_ID) {
        throw new Error('dedicated-session-unavailable');
      }
      return created;
    };
    const tasks = await list();
    const { mine, others } = classify(tasks, state, key);
    const active = mine.filter(task => task.enabled);
    const unbound = active.filter(task => task.id !== state.taskId || state.key !== key).map(task => task.id);
    const otherIds = () => others.map(task => task.id);

    if (action === 'status') {
      const confirmed = state.enabled && state.key === key && active.length === 1 &&
        active[0].id === state.taskId && active[0].sessionId === state.sessionId && active[0].cron === state.cron;
      let status = confirmed ? 'enabled' : 'disabled';
      if (state.enabled && (!confirmed || unbound.length)) status = 'needs-reconciliation';
      return {
        status, ...(active[0] && { cron: active[0].cron }), ...(state.taskId && { taskId: state.taskId }),
        ...(unbound.length && { unbound }), ...(others.length && { others: otherIds() })
      };
    }

    if (state.enabled && !mine.length && state.endpoint && state.endpoint.replace(/\/$/, '') !== endpoint) {
      // Расписание живёт в другой службе: сначала отключите его по прежнему адресу.
      throw new Error('schedule-endpoint-changed');
    }

    if (action === 'disable') {
      for (const task of active) await patch(task.id, { enabled: false });
      if ((await list()).some(task => task.enabled && mine.some(item => item.id === task.id))) {
        throw new Error('disable-unverified');
      }
      Object.assign(state, { endpoint, enabled: false });
      return { status: 'disabled', ...(others.length && { others: otherIds() }) };
    }

    if (active.length > 1) {
      // Две активные свои задачи однозначно не различить: показываем кандидатов и ничего не меняем.
      return { status: 'ambiguous', ids: active.map(task => task.id), ...(others.length && { others: otherIds() }) };
    }
    // Перенастройка ведёт активную задачу из записи журнала; без неё — первую активную свою.
    let task = active.find(item => item.id === state.taskId) ?? active[0] ?? mine[0];
    if (task && taskKey(task) !== key) {
      // Подтверждённая журналом привязка со старым случайным ключом: создаём задачу
      // с устойчивым ключом и гасим прежнюю после проверки новой.
      const replacement = await createTask();
      try {
        if (!replacement.enabled || replacement.cron !== cron) await patch(replacement.id, { cron, enabled: true });
        if (!(await list()).some(matches(replacement, cron))) throw new Error('schedule-unverified');
      } catch (error) {
        // Новая задача не подтверждена: глушим её, прежняя остаётся активной.
        await patch(replacement.id, { enabled: false }).catch(() => {});
        throw error;
      }
      await patch(task.id, { enabled: false });
      const final = await list();
      if (final.some(item => item.id === task.id && item.enabled)) throw new Error('disable-unverified');
      if (!final.some(matches(replacement, cron))) throw new Error('schedule-unverified');
      Object.assign(state, { key, taskId: replacement.id, sessionId: replacement.sessionId, cron, endpoint, enabled: true });
      return { status: 'enabled', taskId: replacement.id, cron };
    }
    if (!task) task = await createTask();
    if (!task.enabled || task.cron !== cron) await patch(task.id, { cron, enabled: true });
    const afterEnable = await list();
    if (!afterEnable.some(matches(task, cron))) throw new Error('schedule-unverified');
    Object.assign(state, { key, taskId: task.id, sessionId: task.sessionId, cron, endpoint, enabled: true });
    return { status: 'enabled', taskId: task.id, cron };
  } finally {
    if (action !== 'status') release(directory, state);
  }
}

module.exports = { manage, scheduledAccess };
if (require.main === module) manage(process.argv.slice(2)).then(
  result => console.log(JSON.stringify(result)),
  error => { console.log(JSON.stringify({ status: 'unavailable', reason: /^[a-z][a-z0-9-]+$/.test(error.message) ? error.message : 'workspace-api-unavailable' })); process.exitCode = 1; }
);
