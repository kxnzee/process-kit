'use strict';

const fs = require('node:fs');
const path = require('node:path');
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

// Путь к файлу целиком остаётся обычным: каталог-ссылка наружу открыл бы те же чужие пути, которые
// перенос и проверка отвергают, поэтому льготу даёт только обычное дерево копии. `null` — проверить
// не удалось (отказ файловой системы, а не отсутствие записи): «не прочитано» не тот же случай, что
// «путь не обычный», и вердикта о форме файла здесь нет.
function workingPathShape(cwd, file) {
  if (!cwd || typeof file !== 'string' || !file.length) return false;
  const parts = file.split('/');
  try {
    for (let index = 1; index <= parts.length; index += 1) {
      const entry = fs.lstatSync(path.join(cwd, ...parts.slice(0, index)));
      if (entry.isSymbolicLink()) return false;
      if (index < parts.length && !entry.isDirectory()) return false;
    }
  } catch (error) {
    return error && (error.code === 'ENOENT' || error.code === 'ENOTDIR') ? false : null;
  }
  return true;
}

function plainWorkingPath(cwd, file) { return workingPathShape(cwd, file) === true; }

// Сверка режима исполнителя с режимом в дереве коммита — одна на всех потребителей льготы.
// Наследуемый конфигурационный файл поставки несётся `100644`: при `100755` эта сверка была бы
// ложной на каждой копии Windows, где `core.fileMode=false` не держит бит исполнителя.
function worktreeModeMatchesTree(stat, treeMode) {
  return !!stat && (treeMode === '100755') === !!(stat.mode & 0o111);
}

// Форма файла, при которой правку вообще можно трактовать как правку блоков клиента: путь обычный,
// сам файл обычный, режим в дереве коммита и права исполнителя в рабочем дереве согласованы.
// Ссылку видно только по `lstat` — все четверо потребителей передают именно его, а проверка пути
// не даёт обойти это условие каталогом-ссылкой.
// Различение отдаётся наружу: 'shape' — форма не обычная (это прочитанный факт, вердикт), null —
// форма обычная, 'unreadable' — проверить не удалось. План отвечает на них разными исходами.
function clientBlocksShapeProblem({ treeMode, stat, cwd, file }) {
  if (!['100644', '100755'].includes(treeMode)) return 'shape';
  if (!stat) return 'unreadable';
  if (stat.isSymbolicLink() || !stat.isFile()) return 'shape';
  const shape = workingPathShape(cwd, file);
  if (shape === null) return 'unreadable';
  if (shape === false) return 'shape';
  return worktreeModeMatchesTree(stat, treeMode) ? null : 'shape';
}

function clientBlocksShapeOk(args) { return clientBlocksShapeProblem(args) === null; }

// Правка касается только блоков клиента — и файл при этом обычной формы.
function clientBlocksOnlyEdit({ treeMode, stat, cwd, file, beforeText, afterText }) {
  return clientBlocksShapeOk({ treeMode, stat, cwd, file }) && clientOwnedOnly(beforeText, afterText);
}

module.exports = { SETTINGS_FILE, LOCAL_BLOCKS, parseSettings, hasClientPermissions, clientOwnedOnly, plainWorkingPath, worktreeModeMatchesTree, clientBlocksShapeOk, clientBlocksShapeProblem, clientBlocksOnlyEdit };
