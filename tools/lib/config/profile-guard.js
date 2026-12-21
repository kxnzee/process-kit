'use strict';

// Не передаём модели лишний адрес из локального профиля даже до первого setup-status.
// Это ограничение диагностических инструментов клиента, не изоляция произвольного кода.
const fs = require('node:fs');
const path = require('node:path');
const { inside } = require('../core/safe-path');
const { FILES, hasLocalUrl } = require('./config');

function readsProfile(input, cwd) {
  const relative = file => path.relative(cwd, path.resolve(cwd, file.replaceAll('\\', '/'))).split(path.sep).join('/').toLowerCase();
  const targets = [input.file_path, input.path, input.filePath, ...(Array.isArray(input.paths) ? input.paths : [])];
  if (targets.some(file => typeof file === 'string' && relative(file) === FILES.my)) return true;
  if (Array.isArray(input.paths) && input.paths.some(file => typeof file === 'string' && /config[\\/]my[\\/].*\*/i.test(file))) return true;
  if (typeof input.pattern === 'string' && (/repositoryUrl|config[\\/]my/i.test(input.pattern) ||
      /config[\\/]my|config\.json/i.test(input.include || '') || relative(input.path || '.') === 'config/my')) return true;
  const command = input.command;
  if (typeof command !== 'string') return false;
  const text = command.replaceAll('\\', '/').replace(/["']/g, '').replace(/\/(?:\.\/)+/g, '/');
  // diff без пути тоже печатает изменения профиля. Сводки и список имён не содержат значений.
  return text.split(/[;&|\n]/).some(part => {
    if (/\bgit\b.*\bdiff\b/i.test(part) && /--(?:name-only|name-status|stat|quiet|numstat)(?:\s|$)/.test(part) &&
        !/(?:--patch|\s-p\b)/.test(part)) return false;
    if (/config\/my\/(?:config\.json\b|\*)|repositoryUrl\b|\bcd\s+\S*config\/my\b/i.test(part)) return true;
    if (/\bgit\b.*\b(?:diff|show|log\s+.*(?:--patch|-p))\b/i.test(part)) {
      const paths = part.split(/\s+--\s+/)[1];
      return !paths || /(?:^|\s)(?:\.|(?:\.\/)?config(?:\/my)?\/?)(?:\s|$)/i.test(paths);
    }
    return /\b(?:rg|grep|findstr|select-string)\b.*\bconfig\/my\b/i.test(part);
  });
}

function denyRead(event) {
  if (event?.hook_event_name !== 'PreToolUse' || !event.cwd || !readsProfile(event.tool_input || {}, event.cwd)) return false;
  let text;
  try {
    text = fs.readFileSync(inside(event.cwd, FILES.my), 'utf8');
  } catch (error) {
    return error.code !== 'ENOENT';
  }
  try { return hasLocalUrl(JSON.parse(text)); }
  catch { return /"repositoryUrl"\s*:/.test(text); }
}

if (require.main === module) {
  const event = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (denyRead(event)) console.log(JSON.stringify({ hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'deny',
    permissionDecisionReason: 'Личный профиль защищён. Для диагностики достаточно summary команды node tools/kit.js setup-status. Назовите только ошибочное поле без его значения. Не повторяйте чтение другим способом.'
  } }));
}
module.exports = { denyRead };
