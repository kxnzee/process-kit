'use strict';

const { execFileSync } = require('node:child_process');

const GIT_TIMEOUT_MS = 30000;
// Из бюджета PreToolUse в 2000 мс оставляем половину на Node, чтение состояния и ответ.
const HOOK_GIT_TIMEOUT_MS = 1000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

class GitReadError extends Error {
  constructor(code, operation) {
    super(code === 'ETIMEDOUT'
      ? 'Проверка рабочей копии не завершилась вовремя.'
      : 'Не удалось проверить рабочую копию.');
    this.issue = code === 'ETIMEDOUT' ? 'git-timeout' : 'git-unavailable';
    this.operation = operation;
  }
}

// Только локальное чтение. Отсутствие результата распознаёт конкретная команда
// по коду выхода. Диагностика Git может содержать адреса и данные доступа.
function readGit(cwd, args, { absent = [], hook = false, maxBuffer = 1024 * 1024, required = false, operation = 'read-workspace' } = {}) {
  let output;
  try {
    output = execFileSync('git', args, {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], killSignal: 'SIGKILL', maxBuffer,
      timeout: hook ? HOOK_GIT_TIMEOUT_MS : GIT_TIMEOUT_MS,
      // GIT_NO_LAZY_FETCH запрещает Git догружать недостающие объекты по сети в частичном клоне.
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' }
    }).trim();
  } catch (error) {
    if (!error.code && absent.includes(error.status)) return null;
    throw new GitReadError(error.code, operation);
  }
  if (required && !output) throw new GitReadError(undefined, operation);
  return output;
}

function workspaceRoot(cwd) {
  return readGit(cwd, ['rev-parse', '--show-toplevel'], { required: true, operation: 'locate-workspace' });
}

function currentBranch(cwd) {
  const ref = readGit(cwd, ['symbolic-ref', '--quiet', 'HEAD'], { absent: [1], required: true, operation: 'read-current-branch' });
  return ref?.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null;
}

module.exports = { readGit, currentBranch, workspaceRoot, GitReadError, GIT_TIMEOUT_MS, GIT_MAX_BUFFER };
