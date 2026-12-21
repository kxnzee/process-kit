'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readGit } = require('../git/read');
const { isDeepStrictEqual } = require('node:util');
const { atomic, hash } = require('../runtime/run-storage');
const { currentTurn, sameTurn } = require('../integrations/gigacode-turn');

function stateFile(cwd, session, hook = false) {
  const dir = readGit(cwd, ['rev-parse', '--absolute-git-dir'], { hook, required: true, operation: 'locate-edit-protection' });
  return path.join(dir, 'rockit-access-' + hash(session) + '.json');
}

// Отсутствие записи нормально. Повреждённая запись не должна разрешать
// повторную правку подключения или мешать редактированию посторонних полей.
const INVALID = Symbol('invalid');
function readState(file, valid) {
  let value;
  try { value = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    if (!(error instanceof SyntaxError)) throw new Error('Не удалось прочитать служебный файл ' + path.basename(file));
  }
  return valid(value) ? value : INVALID;
}

const names = values => Array.isArray(values) && values.every(value => typeof value === 'string');
const validTurn = turn => typeof turn?.session === 'string' && Boolean(turn.session) &&
  (typeof turn.message === 'string' || typeof turn.prompt === 'string');
const validAccess = value => validTurn(value?.turn) && names(value.aliases) && names(value.servers);
const validReviews = rows => Array.isArray(rows) && rows.every(row =>
  row && typeof row === 'object' && !Array.isArray(row) && (row.lastTurn == null || validTurn(row.lastTurn)));

// A connection managed by access apply must not be changed a second time by a
// generic editor in the same model turn. Other fields and later tasks are independent.
function remember(cwd, ...items) {
  const turn = currentTurn(cwd);
  if (!turn) return;
  const file = stateFile(cwd, turn.session);
  const old = readState(file, validAccess);
  const state = sameTurn(old?.turn, turn) ? old : { turn, aliases: [], servers: [] };
  if (old === INVALID) {
    state.protectAll = true;
    console.error('Повреждён служебный файл защиты подключений. До конца хода подключения можно менять только через access apply.');
  }
  state.aliases = [...new Set([...state.aliases, ...items.map(item => item.service)])];
  const servers = items.flatMap(item => [item.defaultServer, item.server, ...item.choices]);
  state.servers = [...new Set([...state.servers, ...servers].filter(Boolean))];
  atomic(file, state);
}

const managed = 'Это подключение обрабатывает access apply. Используйте nextAction последней сверки. Личные разрешения меняет клиент.';
function editDenial(event) {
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
  const permissionsChanged = !personal && !isDeepStrictEqual(before?.permissions, after?.permissions);
  const key = personal ? 'mcpNames' : 'mcpServers';
  if (!permissionsChanged && isDeepStrictEqual(before?.[key], after?.[key])) return false;
  let file;
  try { file = stateFile(cwd, event.session_id, true); } catch (error) { return error.message; }
  let state;
  try { state = readState(file, validAccess); } catch (error) { return error.message; }
  if (state === INVALID) return 'Повреждена запись защиты подключений. Повторите сверку через access apply.';
  if (!permissionsChanged && !state) return false;
  const turn = currentTurn(cwd, event.session_id);
  if (!sameTurn(state?.turn, turn)) {
    if (!permissionsChanged || !turn) return false;
    let reviews;
    try { reviews = readState(path.join(path.dirname(file), 'rockit-feedback-reviews.json'), validReviews); }
    catch (error) { return error.message; }
    if (reviews === INVALID) return 'Повреждена запись проверки обратной связи. Разрешения меняет только клиент.';
    return reviews?.some(row => sameTurn(row.lastTurn, turn)) && managed;
  }
  if (permissionsChanged || state.protectAll) return managed;
  return (personal ? state.aliases : state.servers).some(name =>
    !isDeepStrictEqual(before?.[key]?.[name], after?.[key]?.[name])) && managed;
}

function managedEdit(event) { return Boolean(editDenial(event)); }

if (require.main === module) {
  const event = JSON.parse(fs.readFileSync(0, 'utf8'));
  const reason = event.hook_event_name === 'PreToolUse' && editDenial(event);
  if (reason) {
    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
      permissionDecisionReason: reason } }));
  }
}
module.exports = { remember, managedEdit };
