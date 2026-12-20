'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { validRunFolderName } = require('../core/paths');
const { inside } = require('../core/safe-path');
const { atomic } = require('../runtime/run-storage');
const { savePath } = require('./save-file');

function openRun(cwd, value, action) {
  const raw = String(value || '').replace(/\\/g, '/').replace(/\/$/, '').replace(/\/\.run$/, '');
  const output = path.basename(raw);
  if (!validRunFolderName(output)) throw new Error('Нужен точный output прогона');
  const folder = inside(cwd, 'outputs/' + output);
  if (raw !== output && path.resolve(cwd, raw) !== folder) throw new Error('Путь должен указывать на outputs/<output> этой копии');
  const dir = inside(folder, '.run');
  const state = JSON.parse(fs.readFileSync(inside(dir, 'state.json'), 'utf8'));
  // A calendar summary can be requested after the step has already finished.
  if (action === null) {
    require('../entities/process-facts').assertRunAccess(cwd, state);
    return { cwd, output, dir, state, card: null };
  }
  const card = require('./gigacode-run').run(cwd, 'next', { output });
  if (card.action !== action || !['model', 'execute'].includes(card.operation) || !card.save?.attemptId)
    throw new Error('Сначала begin текущего шага ' + action);
  return { cwd, output, dir, state, card };
}

// Check every destination before writing. Keep the compact save card identical to the CLI input.
function writeInputs({ cwd, dir, card }, name, content, extra = {}) {
  const spec = { ...card.save, content };
  const save = path.basename(savePath(cwd, spec, true));
  const entries = Object.entries({ [name]: content, ...extra, [save]: spec }).map(([key, value]) => {
    const file = 'inputs/' + key;
    const target = inside(dir, file);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Нужен обычный файл без ссылок: ' + file);
    return { file, target, value, indent: key === save ? 0 : 1 };
  });
  fs.mkdirSync(inside(dir, 'inputs'), { recursive: true });
  for (const { target, value, indent } of entries) atomic(target, JSON.stringify(value, null, indent));
  return { spec, files: entries.map(entry => entry.file) };
}

module.exports = { openRun, writeInputs };
