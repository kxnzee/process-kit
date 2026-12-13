'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const { atomic, hash } = require('../runtime/run-storage');
const { currentTurn, sameTurn } = require('../integrations/gigacode-turn');

function stateFile(cwd, session) {
  const dir = execFileSync('git', ['rev-parse', '--absolute-git-dir'],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  return path.join(dir, 'rockit-access-' + hash(session) + '.json');
}

// A connection managed by access apply must not be changed a second time by a
// generic editor in the same model turn. Other fields and later tasks are independent.
function remember(cwd, item) {
  const turn = currentTurn(cwd);
  if (!turn) return;
  const file = stateFile(cwd, turn.session);
  const old = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  const state = sameTurn(old?.turn, turn) ? old : { turn, aliases: [], servers: [] };
  state.aliases = [...new Set([...state.aliases, item.service])];
  state.servers = [...new Set([...state.servers, item.defaultServer, item.server, ...item.choices].filter(Boolean))];
  atomic(file, state);
}

function managedEdit(event) {
  const input = event.tool_input, cwd = event.cwd;
  if (!cwd || !event.session_id || typeof input?.file_path !== 'string') return false;
  const target = path.resolve(cwd, input.file_path);
  let relative = path.relative(cwd, target).split(path.sep).join('/');
  if (process.platform === 'win32') relative = relative.toLowerCase();
  const personal = relative === 'config/my/config.json';
  if (!personal && relative !== '.gigacode/settings.json') return false;
  if (!fs.existsSync(target)) return false;
  const original = fs.readFileSync(target, 'utf8');
  let replacement = input.content;
  if (typeof input.old_string === 'string' && typeof input.new_string === 'string') {
    replacement = input.replace_all ? original.split(input.old_string).join(input.new_string) :
      original.replace(input.old_string, () => input.new_string);
  }
  if (typeof replacement !== 'string') return false;
  let before, after;
  try { before = JSON.parse(original); after = JSON.parse(replacement); } catch { return false; }
  let file;
  try { file = stateFile(cwd, event.session_id); } catch { return false; }
  const permissionsChanged = !personal && !isDeepStrictEqual(before?.permissions, after?.permissions);
  if (!permissionsChanged && !fs.existsSync(file)) return false;
  const turn = currentTurn(cwd, event.session_id);
  const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  if (!sameTurn(state?.turn, turn)) {
    if (!permissionsChanged || !turn) return false;
    const reviews = path.join(path.dirname(file), 'rockit-feedback-reviews.json');
    return fs.existsSync(reviews) && JSON.parse(fs.readFileSync(reviews, 'utf8')).some(row => sameTurn(row.lastTurn, turn));
  }
  if (permissionsChanged) return true;
  const key = personal ? 'mcpNames' : 'mcpServers';
  return (personal ? state.aliases : state.servers).some(name =>
    !isDeepStrictEqual(before?.[key]?.[name], after?.[key]?.[name]));
}

if (require.main === module) {
  const event = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (event.hook_event_name === 'PreToolUse' && managedEdit(event)) {
    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
      permissionDecisionReason: 'Это подключение обрабатывает access apply. Используйте nextAction последней сверки. Личные разрешения меняет клиент.' } }));
  }
}
module.exports = { remember, managedEdit };
