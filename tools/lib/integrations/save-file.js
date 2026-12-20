'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { inside } = require('../core/safe-path');
const { validRunFolderName } = require('../core/paths');
const { NAME } = require('../entities/process-model');

const attemptId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
// Only the transport file is disposable. The controller owns the artifact and the journal.
function savePath(cwd, spec, byStep = false) {
  if (typeof spec?.output !== 'string' || typeof spec.step !== 'string' || !NAME.test(spec.step) ||
      typeof spec.attemptId !== 'string' || !attemptId.test(spec.attemptId) || !Object.hasOwn(spec, 'content')) return;
  if (!validRunFolderName(spec.output)) return;
  const relative = `outputs/${spec.output}/.run/inputs/save-${byStep ? spec.step : spec.attemptId}.json`;
  return path.join(cwd, relative);
}

function matches(cwd, file, expected) {
  if (!expected || typeof file !== 'string') return false;
  const local = file.split('/').join(path.sep);
  const relative = path.relative(cwd, expected);
  if (local === expected || local === relative) return true;
  // Git may expand a Windows 8.3 working directory. Keep the input path below it exact.
  if (process.platform !== 'win32' || local !== path.join(process.cwd(), relative)) return false;
  return fs.realpathSync.native(process.cwd()) === fs.realpathSync.native(cwd);
}

function savedInput(cwd, file, spec) {
  const target = savePath(cwd, spec);
  if (matches(cwd, file, target)) return target;
  // Existing action helpers use a step name instead of the attempt id.
  const legacy = savePath(cwd, spec, true);
  if (matches(cwd, file, legacy)) return legacy;
}

// Capture the original before save. A failed operation never calls the returned cleanup.
function cleanupAfterSave(cwd, spec, source) {
  try {
    // CLI stdin has no file. An in-process helper may have serialized the same card by step.
    if (source === null) return;
    const file = source ? savedInput(cwd, source.file, spec) : savePath(cwd, spec, true);
    if (!file) return;
    inside(cwd, path.relative(cwd, file));
    const before = fs.lstatSync(file);
    if (!before.isFile() || before.nlink !== 1) return;
    const body = source ? source.body : JSON.stringify(spec);
    if (!source && fs.readFileSync(file, 'utf8') !== body) return;
    return () => {
      try {
        inside(cwd, path.relative(cwd, file));
        const now = fs.lstatSync(file, {throwIfNoEntry:false});
        if (!now) return;
        if (now.dev !== before.dev || now.ino !== before.ino || now.ctimeMs !== before.ctimeMs ||
            !now.isFile() || now.nlink !== 1 || fs.readFileSync(file, 'utf8') !== body) return;
        fs.unlinkSync(file);
      } catch {
        console.error('Результат сохранён. Не удалось удалить служебный JSON. Не повторяйте шаг.');
      }
    };
  } catch { /* An unrecognized input remains a regular caller-owned spec. */ }
}

module.exports = { attemptId, savePath, matches, savedInput, cleanupAfterSave };
