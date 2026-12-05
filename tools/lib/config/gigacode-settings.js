'use strict';

const { isDeepStrictEqual } = require('node:util');
const SETTINGS_FILE = '.gigacode/settings.json';
// Блоки, которые ведёт место работы, а не уровень репозитория: разрешения вызова пишет сам
// клиент GigaCode, а список серверов доступа правит настройка копии — она вырезает секции
// поставки, закрытые поднятыми подключениями. Эти блоки не переносятся между уровнями, поэтому
// их правка не считается изменением унаследованного файла.
const LOCAL_BLOCKS = ['permissions', 'mcpServers'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function parseSettings(text) {
  if (text == null) return null;
  try {
    const value = JSON.parse(text);
    return object(value) ? value : null;
  } catch {
    return null;
  }
}

function hasClientPermissions(value) {
  return object(value) && Object.hasOwn(value, 'permissions');
}

// The client owns the value. Compare only the shared settings around it.
function clientOwnedOnly(beforeText, afterText) {
  const before = parseSettings(beforeText);
  const after = parseSettings(afterText);
  if (!before || !after || !LOCAL_BLOCKS.some((key) => Object.hasOwn(before, key) || Object.hasOwn(after, key))) return false;
  for (const key of LOCAL_BLOCKS) {
    delete before[key];
    delete after[key];
  }
  return isDeepStrictEqual(before, after);
}

module.exports = { SETTINGS_FILE, LOCAL_BLOCKS, parseSettings, hasClientPermissions, clientOwnedOnly };
