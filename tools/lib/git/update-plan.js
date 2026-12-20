#!/usr/bin/env node
// Read-only release inventory for updating this copy. Does not fetch, merge, commit or push.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { root } = require('../core/paths');
const { inside } = require('../core/safe-path');
const { hash } = require('../runtime/run-storage');
const { SETTINGS_FILE, parseSettings } = require('../config/gigacode-settings');
const { parseFrontmatter } = require('../core/markdown');
const { validReceipt } = require('../entities/process-release');
// Круг перепроверки делят по владению определением — тем же правилом, которым пользуется остальной набор.
const { owner } = require('../entities/process-model');
// Метки выпуска, бегунок git и ссылка общего уровня — один источник на весь набор: план обновления и
// проверка готовности копии должны называть выпуском одно и то же.
const { SHARED_REF, GIT_READ_ONLY, gitRunner, isUnreadable, newestRelease, highestRelease, tagForCommit } = require('./release-tags');
const BUNDLE_FILE = '.gigacode/mcp/localmcp.bundle';
const CONFIG_PATHS = [SETTINGS_FILE, 'config/master/config.json', 'config/team/config.json', 'config/my/EXAMPLE.json'];
const GROUPS = [
  ['actions', /^actions\//], ['adapters', /^adapters\//], ['processes', /^processes\//],
  ['context', /^context\//], ['skills', /^\.gigacode\/skills\//], ['hooks', /^\.gigacode\/hooks\/pre-(?:commit|push)$/],
  ['clientHooks', /^\.gigacode\/hooks\/(?!pre-(?:commit|push)$)/],
  ['references', /^\.gigacode\/references\//],
  ['platform', /^tools\//],
];
// Пустой состав собирается из тех же групп, что и заполненный: ответ без предложения и ответ с
// предложением обязаны иметь одинаковый набор ключей, иначе читатель состава падает именно там, где
// обновления нет. Новый путь в GROUPS больше не требует правки второго литерала.
const emptyChanges = () => ({ bundle: false, settings: { changed: false, mcpServersChanged: false },
  ...Object.fromEntries(GROUPS.map(([group]) => [group, []])), other: [] });
// Человек решает по именам сущностей, а не по заголовкам запросов: состав собирается по сущности
// на файл и получает явную операцию. Добавление и удаление видно из снимков деревьев, которыми
// план и так пользуется, — новых запусков Git это не требует.
const ENTITY_KINDS = [
  ['process', /^processes\/([^/]+)\//], ['action', /^actions\/([^/]+)\//],
  ['adapter', /^adapters\/([^/]+)\//], ['skill', /^\.gigacode\/skills\/([^/]+)\//],
  ['context', /^context\/(master|team|my)\/([^/]+)\//], ['config', /^(?:config\/(?:master|team|my)\/[^/]+|\.gigacode\/settings)\.json$/],
];
// Свидетельство допуска выпуск перечитывает сам: правка самого файла свидетельства не есть
// правка определения и действий от человека не требует.
const RECEIPT_FILE = /^processes\/[^/]+\/publication\.json$/;
// Глагол согласуется с родом и числом названия сущности, иначе строка читается как машинная.
const VERBS = {
  м: { added: 'Добавлен', changed: 'Изменён', removed: 'Удалён' },
  ж: { added: 'Добавлена', changed: 'Изменена', removed: 'Удалена' },
  ср: { added: 'Добавлено', changed: 'Изменено', removed: 'Удалено' },
  мн: { added: 'Добавлены', changed: 'Изменены', removed: 'Удалены' },
};
const LEVEL_WORDS = { master: 'общего уровня', team: 'командного уровня', my: 'личного уровня' };
// Числительное согласуется с существительным: счётчик, прочитанный человеком как «1 файлов»,
// выглядит машинным и подрывает доверие к остальным числам отчёта.
const decline = (count, forms) => {
  const lastTwo = count % 100, lastOne = count % 10;
  if (lastTwo > 4 && lastTwo < 21) return forms[2];
  if (lastOne === 1) return forms[0];
  if (lastOne > 1 && lastOne < 5) return forms[1];
  return forms[2];
};
const fileWord = count => decline(count, ['файл', 'файла', 'файлов']);
const savedWord = count => decline(count, ['сохранение', 'сохранения', 'сохранений']);
const ENTITY_WORDS = {
  process: m => ({ text: `сценарий ${m[1]}`, gender: 'м' }),
  action: m => ({ text: `общее действие ${m[1]}`, gender: 'ср' }),
  adapter: m => ({ text: `описание подключения ${m[1]}`, gender: 'ср' }),
  skill: m => ({ text: `скилл ${m[1]}`, gender: 'м' }),
  // Набор контекста лежит в папке уровня, поэтому его имя — третий сегмент: иначе все наборы
  // одного уровня сливаются в одну строку и называются именем уровня.
  context: m => ({ text: `набор контекста ${m[2]} ${LEVEL_WORDS[m[1]]}`, gender: 'м' }),
};
const CONFIG_NAMES = {
  [SETTINGS_FILE]: { text: 'конфигурационный файл подключений', gender: 'м' },
  'config/master/config.json': { text: 'общие настройки копии', gender: 'мн' },
  'config/team/config.json': { text: 'настройки командного уровня', gender: 'мн' },
  'config/team/EXAMPLE.json': { text: 'пример настроек командного уровня', gender: 'м' },
  'config/my/EXAMPLE.json': { text: 'пример личных настроек', gender: 'м' },
  'config/my/config.json': { text: 'личные настройки копии', gender: 'мн' },
};
// Путей файлов в диалоге не показываем: неизвестный файл настроек называется по имени своего уровня.
function configName(file) {
  if (CONFIG_NAMES[file]) return CONFIG_NAMES[file];
  const level = /^config\/(master|team|my)\/([^/]+)\.json$/.exec(file);
  return { text: `настройки ${LEVEL_WORDS[level[1]]} — ${level[2]}`, gender: 'мн' };
}
function releaseEntities(git, fromCommit, toCommit, changedFiles) {
  const before = treeOf(git, fromCommit), after = treeOf(git, toCommit);
  const found = new Map();
  // Файлы без сущности копии отдаются списком, а не только счётчиком: человек слышит одну строку,
  // а технический разбор по запросу должен иметь перед собой те же файлы, что посчитаны.
  const unlisted = [];
  for (const file of changedFiles) {
    if (RECEIPT_FILE.test(file)) continue;
    const hit = ENTITY_KINDS.map(([kind, pattern]) => ({ kind, match: pattern.exec(file) })).find(item => item.match);
    if (!hit) { if (file !== BUNDLE_FILE) unlisted.push(file); continue; }
    const name = hit.kind === 'config' ? configName(file) : ENTITY_WORDS[hit.kind](hit.match);
    const key = `${hit.kind}\u0000${name.text}`;
    if (!found.has(key)) found.set(key, { kind: hit.kind, name, files: 0, states: new Set() });
    const item = found.get(key);
    item.files++;
    // Файл мог измениться только в одну сторону: его нет до выпуска, нет после выпуска, либо он был и остался.
    item.states.add(!before.has(file) ? 'added' : !after.has(file) ? 'removed' : 'changed');
  }
  const entities = [...found.values()].map(item => {
    const change = item.states.size === 1 ? [...item.states][0] : 'changed';
    return { kind: item.kind, name: item.name.text, change, files: item.files, label: `${VERBS[item.name.gender][change]} ${item.name.text}` };
  }).sort((a, b) => ENTITY_KINDS.findIndex(([kind]) => kind === a.kind) - ENTITY_KINDS.findIndex(([kind]) => kind === b.kind)
    || a.label.localeCompare(b.label, 'ru'));
  return { entities, unlisted };
}
const treeCache = new WeakMap(), textCache = new WeakMap();
function head(git, ref) { return git('rev-parse', '--verify', `${ref}^{commit}`)?.trim() || null; }
// Порядок коммитов различает три состояния: да, нет и «команду выполнить не удалось». Отказ git
// не имеет права читаться как «обновлять нечего»: по такому ответу план не строится.
function ancestorState(cwd, ancestor, descendant) {
  if (!ancestor || !descendant) return null;
  const result = spawnSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], { cwd, env: GIT_READ_ONLY, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (result.error || result.status === null || result.status > 1) return null;
  return result.status === 0;
}
function firstParentSubjects(git, from, to) {
  if (!from || !to || from === to) return [];
  const out = git('log', '--first-parent', '--format=%s', `${from}..${to}`);
  return (out?.trim().split('\n').filter(Boolean) || []).map(raw => {
    const merge = raw.match(/^Merge pull request #(\d+) in (\S+) from (\S+) to (\S+)$/);
    const plain = raw.match(/^Pull request #(\d+): (.*)$/);
    let pr = null, subject = raw;
    if (merge) { pr = merge[1]; subject = merge[3].replace(/^promote\/[^/]+\//, ''); }
    else if (plain) { pr = plain[1]; subject = plain[2].replace(/^SBAR-\d+\.\s*/, '').replace(/^SBAR-\d+\s+/, ''); }
    const topic = subject.match(/^([^:.]{3,40})[:]\s+(.+)$/);
    const text = topic ? topic[2] : subject;
    return { pr, topic: topic ? topic[1] : null, kind: releaseKind(text, topic?.[1] || ''), subject: text };
  });
}
// Род изменения нужен для короткой человеческой строки; точный заголовок остаётся как доказательство.
function releaseKind(subject, topic) {
  if (/исправл|фикс|устран|ошибк|дефект|некоррект|откат/i.test(subject)) return 'исправление';
  if (/добав|реализ|введени|поддержк|новый|новых|научил|расшир/i.test(subject)) return 'новая возможность';
  if (/оптимиз|ускор|эконом|сокращ|экономя|контекст/i.test(subject)) return 'оптимизация';
  if (/поставк|сборк|архив|bundle|macos|linux/i.test(subject + ' ' + topic)) return 'поставка';
  if (/удал|убра|снят|снята|перенос|переименован|правк|уточн|инструкц|правил/i.test(subject)) return 'обновление инструкции';
  return 'доработка';
}
function levelInfo(git, ref) {
  const commit = head(git, ref);
  const release = newestRelease(git, commit);
  const ownCommits = release ? Number(git('rev-list', '--count', `${release.commit}..${commit}`)?.trim() || 0) : null;
  return { ref: commit ? ref : null, available: !!commit, commit, tag: release?.tag || null, tagCommit: release?.commit || null, ownCommits };
}
// Снимок дерева на коммит: поиск по одному файлу отдельным вызовом превращал разбор в сотни git-запусков.
function treeOf(git, commit) {
  let byCommit = treeCache.get(git);
  if (!byCommit) treeCache.set(git, byCommit = new Map());
  if (byCommit.has(commit)) return byCommit.get(commit);
  const out = new Map();
  if (commit) for (const entry of git('ls-tree', '-r', '-z', commit)?.split('\0').filter(Boolean) || []) {
    const match = entry.match(/^\d+ blob ([0-9a-f]+)\t(.+)$/);
    if (match) out.set(match[2], match[1]);
  }
  byCommit.set(commit, out);
  return out;
}
function blobs(git, commit, files) {
  const tree = treeOf(git, commit), found = new Map();
  if (commit) for (const file of files) if (tree.has(file)) found.set(file, tree.get(file));
  return found;
}
// Один вызов cat-file на весь набор: содержимое нужно только для сверки перечитанного свидетельства выпуска.
function digests(cwd, git, commit, files) {
  const tree = blobs(git, commit, files), unique = [...new Set(tree.values())], digest = new Map();
  if (unique.length) {
    const result = spawnSync('git', ['cat-file', '--batch'], { cwd, env: GIT_READ_ONLY, input: unique.join('\n') + '\n', maxBuffer: 256 * 1024 * 1024 });
    const buffer = result.status === 0 ? result.stdout : null;
    let offset = 0;
    while (buffer && offset < buffer.length) {
      const end = buffer.indexOf(0x0a, offset);
      if (end < 0) break;
      const header = buffer.subarray(offset, end).toString().split(' ');
      offset = end + 1;
      if (header[1] === 'missing') { digest.set(header[0], null); continue; }
      const size = Number(header[2]);
      if (!Number.isInteger(size)) break;
      digest.set(header[0], hash(buffer.subarray(offset, offset + size)));
      offset += size + 1;
    }
  }
  // Ответ cat-file идёт в порядке запроса и может повторять объект: снимки собираются по идентичностям объектов.
  return new Map([...tree].map(([file, oid]) => [file, digest.has(oid) ? digest.get(oid) : null]));
}
function receipts(cwd) {
  const dir = inside(cwd, 'processes'), found = [];
  if (!fs.existsSync(dir)) return found;
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name, 'publication.json');
    if (!fs.existsSync(file)) continue;
    let receipt;
    try { receipt = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    // Годность свидетельства решает штатная проверка: план и контроллер должны отбрасывать один и те
    // же снимки, иначе обновление объявляет проверенным то, что запуск всё равно не пустит.
    // Непригодный снимок при этом не теряет сценарий из виду — он значит «непроверено сейчас».
    const files = receipt && typeof receipt.files === 'object' && !Array.isArray(receipt.files) ? receipt.files : {};
    found.push({ process: name, usable: validReceipt(receipt, name), status: receipt?.status || 'unknown', files });
  }
  return found;
}
// Мету читает канонический парсер набора: список в строку и список через тире разбираются одинаково,
// а битая шапка остаётся битвой, а не превращается в «зависимостей нет».
function requiresOf(text, key) {
  const value = parseFrontmatter(text).data?.requires?.[key];
  return (Array.isArray(value) ? value : []).filter(item => typeof item === 'string' && item);
}
function textAt(cwd, git, commit, file) {
  let byCall = textCache.get(git);
  if (!byCall) textCache.set(git, byCall = new Map());
  const key = `${commit}\u0000${file}`;
  if (byCall.has(key)) return byCall.get(key);
  const oid = treeOf(git, commit).get(file);
  let text = '';
  if (oid) { try { text = execFileSync('git', ['cat-file', 'blob', oid], { cwd, env: GIT_READ_ONLY, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).toString(); } catch { text = ''; } }
  byCall.set(key, text);
  return text;
}
function receiptAt(cwd, oid, processName) {
  if (!oid) return null;
  try {
    const value = JSON.parse(execFileSync('git', ['cat-file', 'blob', oid], { cwd, env: GIT_READ_ONLY, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024 }).toString());
    return validReceipt(value, processName) ? value : null;
  } catch { return null; }
}
// Замыкание процесса по requires.actions и requires.processes. Общее определение берётся из снимка выпуска,
// личное — из рабочего дерева копии: в выпуске его нет, а риск считается именно для своих сценариев.
function definitionText(cwd, git, commit, file) {
  try { return textAt(cwd, git, commit, file) || fs.readFileSync(inside(cwd, file), 'utf8'); } catch { return ''; }
}
// Порог вложенности берётся там же, где у допуска и проверки зависимостей: разбор не имеет права
// уйти глубже, чем выполнит контроллер, иначе круг перепроверки считается по другому правилу.
function usedActions(cwd, git, commit, processName, maxDepth, depth = 0, seen = new Set()) {
  if (depth >= maxDepth || seen.has(processName)) return seen;
  seen.add(processName);
  const model = definitionText(cwd, git, commit, `processes/${processName}/PROCESS.md`);
  for (const name of requiresOf(model, 'actions')) seen.add(`action:${name}`);
  for (const name of requiresOf(model, 'processes')) usedActions(cwd, git, commit, name, maxDepth, depth + 1, seen);
  return seen;
}
function adapterOfAction(cwd, git, commit, actionName) {
  const value = parseFrontmatter(definitionText(cwd, git, commit, `actions/${actionName}/ACTION.md`)).data?.adapter;
  return typeof value === 'string' ? value.trim() : '';
}
// Подключения, заявленные в настройках копии, по именам коллекций (`taskStores`, `codeStores`): по ним
// разрешается динамическая привязка действия. Имя нормализует конфиг — то же правило держит прогон.
function storeAdapters(cwd) {
  const { loadConfig, adapterName } = require('../config/config');
  const found = new Map();
  let config;
  // Настройки копии могут быть нерабочими: это не повод ронять план, привязка останется неразрешённой.
  try { config = loadConfig(cwd); } catch { return found; }
  for (const [collection, entries] of Object.entries(config)) {
    if (!/Stores$/.test(collection) || !Array.isArray(entries)) continue;
    const names = [...new Set(entries.map(item => item?.adapter)
      .filter(value => typeof value === 'string' && value.trim())
      // Форма имени сверяется с правилом валидации (`validation/validate.js`): имя отличается от пути
      // шаблона и не содержит пробелов по краям, иначе привязка кажется неразрешимой.
      .map(value => adapterName(value.trim())).filter(name => /^[a-z0-9][a-z0-9-]*$/.test(name)))];
    if (names.length) found.set(collection, names);
  }
  return found;
}
// Привязка действия к подключению бывает статической — путь к описанию в самой мете — и динамической,
// вида «из выбранного подключения master/team/my: taskStores[].adapter». Разбираются обе: иначе правка
// описания подключения молча остаётся без риска ровно у тех сценариев, которые этим подключением живут.
function adaptersOfAction(cwd, git, commit, actionName, declaredStores) {
  const declared = adapterOfAction(cwd, git, commit, actionName);
  if (!declared || /^none(?: |$)/.test(declared)) return { adapters: [], unresolved: null };
  // Имя подключения пишут тремя способами: коротким именем, путём к его описанию внутри фразы или
  // ссылкой на выбранную запись настройки копии. Имя нормализует конфиг — то же правило держит прогон.
  const bare = /^[a-z0-9][a-z0-9-]*$/.test(declared) ? [declared] : [];
  const named = [...new Set([...declared.matchAll(/adapters\/([a-z0-9][a-z0-9-]*)\/ADAPTER\.md/g)].map(item => item[1]))];
  const collections = [...new Set([...declared.matchAll(/\b([a-z][a-z0-9-]*Stores)\[\]\.adapter\b/g)].map(item => item[1]))];
  const missing = collections.filter(collection => !declaredStores.has(collection));
  const adapters = [...new Set([...bare, ...named, ...collections.flatMap(collection => declaredStores.get(collection) || [])])];
  if (adapters.length && !missing.length) return { adapters, unresolved: null };
  const reason = [
    ...(missing.length ? [`привязка к выбранному подключению (${missing.join(', ')}.adapter) в настройках копии не разрешена`] : []),
    ...(adapters.length ? [] : ['привязка названа словами без имени подключения']),
  ].join('; ');
  return { adapters, unresolved: `${reason}: ${declared.slice(0, 160)}` };
}
// Свои пути: новую версия их не перекрывает, на них обновление останавливается.
const OWNED = /^(?:processes|actions|adapters)\/(?:my|team)-[a-z0-9-]*[^/]*(?:\/|$)|^context\/(?:my|team)\/|^config\/(?:my|team)\/|^\.gigacode\/settings\.json$/;
function keyPaths(node, prefix, out = new Set()) {
  if (Array.isArray(node)) { for (const item of node) keyPaths(item, prefix ? `${prefix}[]` : '[]', out); return out; }
  if (node && typeof node === 'object') for (const [key, value] of Object.entries(node)) {
    const at = prefix ? `${prefix}.${key}` : key;
    out.add(at); keyPaths(value, at, out);
  }
  return out;
}
// Значения этих ключей выбирают систему и режим обращения к ней. При такой правке набор ключей
// остаётся прежним, и по одним только именам план молчал бы, хотя опубликованные сценарии начинают
// ходить в другую систему. Белый список закрытый: содержимое доступов в план не попадает.
const BEHAVIOR_KEYS = new Set(['defaultServer', 'adapter', 'mcpServer', 'mode', 'enabled', 'maxProcessDepth', 'baseUrl']);
// Адрес системы — не доступ, но и не то, что стоит показывать в отчёте: называется факт смены,
// само значение остаётся закрытым.
const CLOSED_VALUE_KEYS = new Set(['baseUrl', 'url', 'host', 'address']);
function behaviorValues(node, prefix, out = new Map()) {
  if (Array.isArray(node)) { node.forEach((item, index) => behaviorValues(item, `${prefix}[${index}]`, out)); return out; }
  if (node && typeof node === 'object') for (const [key, value] of Object.entries(node)) {
    const at = prefix ? `${prefix}.${key}` : key;
    if (BEHAVIOR_KEYS.has(key) && ['string', 'boolean', 'number'].includes(typeof value)) out.set(at, String(value));
    else behaviorValues(value, at, out);
  }
  return out;
}
// Значение показывается только если оно само не является адресом или ссылкой на значение доступа.
function shownValue(key, value, kind) {
  if (CLOSED_VALUE_KEYS.has(key)) return kind === 'changed' ? '[значение изменено]' : '[значение скрыто]';
  if (typeof value === 'string' && value.includes('$secret:')) return '[значение доступа]';
  return value;
}
function behaviorChanges(before, after) {
  const changed = [];
  for (const [at, value] of after) {
    const key = at.split('.').pop().replace(/\[\d+\]$/, '');
    const previous = before.get(at);
    if (previous === undefined) changed.push({ key: at, from: null, to: shownValue(key, value, 'added') });
    else if (previous !== value) changed.push({ key: at, from: shownValue(key, previous, 'changed'), to: shownValue(key, value, 'changed') });
  }
  for (const [at, value] of before) if (!after.has(at)) {
    const key = at.split('.').pop().replace(/\[\d+\]$/, '');
    changed.push({ key: at, from: shownValue(key, value, 'removed'), to: null });
  }
  return changed;
}
// Структура конфига без значений: имена ключей и ссылки на секретные поля, содержимое не выносится.
// Поведенческие ключи сравниваются и по значению — смена системы не меняет набора ключей.
function configShape(cwd, git, commit, file) {
  const text = textAt(cwd, git, commit, file);
  if (!text) return null;
  const secrets = [...new Set(text.match(/\$secret:[^\s"'`,\]]+/g) || [])].sort();
  try {
    const value = JSON.parse(text);
    return { keys: [...keyPaths(value, '')].sort(), schema: value?.$version ?? value?.schemaVersion ?? null, secrets, behavior: behaviorValues(value, '') };
  } catch { return { keys: [], schema: null, secrets, behavior: new Map(), unavailable: true }; }
}
function configChanges(cwd, git, baseCommit, targetCommit) {
  const found = [];
  for (const file of CONFIG_PATHS) {
    const before = configShape(cwd, git, baseCommit, file), after = configShape(cwd, git, targetCommit, file);
    if (!before || !after) continue;
    const fresh = (from, to) => to.filter(item => !from.includes(item));
    const item = {
      file, added: fresh(before.keys, after.keys), removed: fresh(after.keys, before.keys),
      secretNames: { added: fresh(before.secrets, after.secrets), removed: fresh(after.secrets, before.secrets) },
      keepsLocalFields: file === SETTINGS_FILE,
    };
    if (before.schema !== after.schema) item.schema = { from: before.schema, to: after.schema };
    // Смена значения поведенческого ключа не меняет набора ключей: без этого сравнения выпуск,
    // переведший алиас на другой сервер, прошёл бы незамеченным.
    const behavior = behaviorChanges(before.behavior, after.behavior);
    if (behavior.length) item.behavior = behavior;
    if (item.added.length || item.removed.length || item.secretNames.added.length || item.secretNames.removed.length || item.schema || item.behavior) found.push(item);
  }
  return found;
}
function openRuns(cwd) {
  const dir = inside(cwd, 'outputs'), found = [];
  if (!fs.existsSync(dir)) return found;
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name, '.run', 'state.json');
    if (!fs.existsSync(file)) continue;
    let state;
    try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    if (state?.status === 'running' || state?.pending) found.push({ output: name, status: state.status || 'unknown', waiting: !!state.pending });
  }
  return found;
}
// Идентификаторы шагов установки — часть контракта: по ним сверяют планы и тесты, а человек читает
// отдельную подпись `title`. Русская строка не может быть ключом: её правка молча ломает потребителей.
const STEPS = {
  save: 'save-local-changes',
  config: 'config-keys',
  accesses: 'access-values',
  protection: 'git-protection',
  unpack: 'mcp-unpack',
  approve: 'mcp-approve',
  restart: 'client-restart',
  runs: 'finish-open-runs',
  ready: 'copy-readiness-check',
};
const STEP_TITLES = {
  [STEPS.save]: 'сохранить личные правки',
  [STEPS.config]: 'сверить настройки копии',
  [STEPS.accesses]: 'значения доступов',
  [STEPS.protection]: 'заново установить защиту коммита и отправки',
  [STEPS.unpack]: 'распаковать архив серверов доступа',
  [STEPS.approve]: 'подтвердить серверы доступа',
  [STEPS.restart]: 'перезапустить сессию',
  [STEPS.runs]: 'завершить открытые прогоны',
  [STEPS.ready]: 'сверить готовность копии',
};
// Фаза — часть контракта: положение шага в массиве не несут смысла, а порядок внутри фазы лишь
// подсказывает удобную последовательность. Потребитель выбирает шаги по фазе и идентификатору.
const PHASES = { beforeMerge: 'before-merge', afterMerge: 'after-merge' };
const BEFORE_MERGE = new Set([STEPS.save, STEPS.runs]);
function installStep(step, actor, reason) {
  return { step, title: STEP_TITLES[step], actor, phase: BEFORE_MERGE.has(step) ? PHASES.beforeMerge : PHASES.afterMerge, reason };
}
function localDigest(cwd, file) {
  const full = inside(cwd, file);
  return fs.existsSync(full) ? hash(fs.readFileSync(full)) : null;
}
// Сценарии, непроверенные уже сейчас: снимок допуска не совпадает с файлами копии. Это не следствие
// обновления, поэтому список живёт и в плане без предложения — по нему отчитываются после слияния.
function unverifiedNow(cwd) {
  return receipts(cwd).map(receipt => ({
    process: receipt.process, publication: receipt.usable ? receipt.status : 'свидетельство не проходит штатную проверку',
    // Кто ведёт сценарий, нужен и здесь: по этому полю делят круг перепроверки после слияния.
    owner: ownerOf(receipt.process),
    changedCount: receipt.usable ? Object.entries(receipt.files).filter(([file, digest]) => localDigest(cwd, file) !== digest).length : 1,
  })).filter(item => item.changedCount);
}
// Три исхода вместо «ненулевой код = грязно»: проверили и чисто / проверили и есть размолвки /
// проверить не смогли. Причина отказа отдаётся без поля `clean`, чтобы её нельзя было прочесть
// как вердикт слиянию.
function mergeCheck(cwd, git, headCommit, targetCommit, baseCommit) {
  if (!targetCommit) return { checked: false, reason: 'цель обновления не выбрана — предпроверка слияния не проводится' };
  const version = (git('--version')?.match(/git version (\d+)\.(\d+)/) || []).slice(1).map(Number);
  if (!(version[0] > 2 || (version[0] === 2 && version[1] >= 38))) return { checked: false, reason: 'git merge-tree недоступен в этой версии Git' };
  // merge-tree --write-tree не трогает рабочее дерево и индекс, но записывает дерево в хранилище
  // объектов: описанию области действия это указано прямо.
  const result = spawnSync('git', ['merge-tree', '--write-tree', '--name-only', headCommit, targetCommit], { cwd, env: GIT_READ_ONLY, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.error || result.status === null || result.status > 1) return { checked: false, reason: 'предпроверка слияния не выполнена' };
  // Ответ: OID дерева, строки размолвленных файлов, пустая строка и служебные сообщения — их отбрасываем.
  const body = (result.stdout || '').replace(/\r\n/g, '\n').split('\n').slice(1).join('\n');
  const conflicts = (body.includes('\n\n') ? body.slice(0, body.indexOf('\n\n')) : body).split('\n').filter(Boolean);
  // Префикса пути мало: под автоматическое разрешение попадали файлы, которые копия правила сама —
  // свой файл рядом с общим определением, локально перечитанный снимок допуска, правка общего кода.
  // Своими считаются правки собственной линии истории копии: без служебных слияний иначе выглядели
  // бы сделанными копией и те файлы, которые она просто получила с общего уровня.
  const ownLine = baseCommit ? git('log', '--no-merges', '--first-parent', '--name-only', '--pretty=format:', `${baseCommit}..${headCommit}`) : null;
  const read = ownLine === null ? null : new Set(ownLine.split('\n').map(line => line.trim()).filter(Boolean));
  const ours = file => OWNED.test(file) || read === null || read.has(file);
  return {
    checked: true, clean: result.status === 0, conflicts, ownershipRead: read !== null,
    takeIncoming: conflicts.filter(file => !ours(file)),
    needsDecision: conflicts.filter(ours),
    rule: 'из выпуска автоматически берутся только общие файлы, которых копия не касалась; свои определения, настройки уровня, конфигурационный файл подключений и всё затронутое копией остаётся решать человеку',
    note: read === null
      ? 'собственная линия истории копии не прочитана — ни одна размолвка не разрешается автоматически; сверяются записанные деревья, локальные несохранённые правки не учитываются'
      : 'сверяются записанные деревья, локальные несохранённые правки не учитываются',
  };
}
// Чей сценарий: общий, командный или личный. Это ответ на вопрос «кто перепроверяет», и он не
// то же самое, что `own` — то поле говорит, каким снимком посчитано устаревание.
const ownerOf = name => ['shared', 'team', 'personal'][owner(name).level];
function updatePlan(cwd, wanted, externalGit) {
  // Бегунок git передаётся извне только проверкам (как в release-state): рабочий путь всегда читает
  // локальное хранилище копии.
  const git = externalGit || gitRunner(cwd);
  // План строит маршрут «выпуск → личная копия», поэтому он рассчитывается только для личной копии.
  // Слияние выпуска в `master` или `team-*` меняет общую для команды ветку и ведётся переносом на
  // уровень; отделённый указатель уровня не называет вовсе, его не принимают за личную ветку.
  const branch = git('symbolic-ref', '--quiet', '--short', 'HEAD')?.trim() || null;
  if (branch === null) throw new Error('Имя ветки копии не прочитано: обновление рассчитывают, находясь на ветке личной копии, а не в состоянии отделённого указателя');
  if (branch !== 'my') throw new Error(`План обновления рассчитывают в личной копии на её ветке, а открыта «${branch}»: выпуск на общий или командный уровень переносится другой процедурой`);
  const headCommit = head(git, 'HEAD');
  let teamId = null;
  try { teamId = require('../config/config').loadConfig(cwd).teamId || null; } catch { /* Настройки личной копии могут отсутствовать: уровень просто не выбирается. */ }
  const teamRef = teamId ? `refs/remotes/origin/team-${teamId}` : null;
  // Отказ прочесть метки выпуска не имеет права превращаться в падение read-only команды: человек или
  // агент получает план без предложения и читает в нём причину. Ответ держит ту же форму, что и ветка
  // «предложения нет», чтобы у читателя состава не было отдельного случая. Про уровни здесь не
  // утверждается ничего: `{ shared: null }` значит «не прочитано», а не «ссылки нет».
  const withoutReleaseTags = (levels) => {
    const worktreeNow = git('status', '--porcelain');
    return {
      version: 1, generatedFrom: 'local refs', networkUsed: false, updateOffered: false,
      branch,
      teamId, offers: [], askSource: false, route: null,
      from: { tag: null, commit: null },
      to: { tag: null, commit: null, level: null, ref: null },
      levels,
      teamUnreleased: null,
      sharedUnreleased: null,
      own: { commits: null, dirty: worktreeNow === null ? null : !!worktreeNow.trim() }, mergeOffered: false,
      changelog: [], changelogKinds: {}, entities: [], unlistedFiles: 0, unlisted: [],
      changes: emptyChanges(),
      recheckAfterUpdate: [], alreadyUnverified: unverifiedNow(cwd), adapterRisks: [], adapterUnresolved: [], outsideSnapshot: [],
      mcp: { need: 'none', archiveChanged: false, approvalsOnly: false, note: 'предложения обновления нет — серверы доступа не трогаем' },
      configChanges: [], openRuns: openRuns(cwd), install: [],
      mergeCheck: { checked: false, reason: 'предложение обновления отсутствует — предпроверка слияния не проводится' },
      hints: ['Метки выпуска не прочитаны: git не выполнил запрос, поэтому состав обновления не рассчитан — это не «выпусков нет» и не «обновлять нечего»: получите метки из origin и перечитайте план'],
    };
  };
  let shared, team, currentRelease;
  try {
    shared = levelInfo(git, SHARED_REF);
    team = teamRef ? levelInfo(git, teamRef) : null;
    currentRelease = newestRelease(git, headCommit);
  } catch (error) {
    if (!isUnreadable(error)) throw error;
    return withoutReleaseTags({ shared: null, team: null });
  }
  const current = { ref: branch, commit: headCommit, tag: currentRelease?.tag || null };
  if (!shared.available && !team?.available) throw new Error('Нет локальной ссылки общего уровня: сначала получите refs/heads/master из origin');
  // Текущий выпуск не угадывают: без него не от чего считать состав, и план говорит о неполноте прямо,
  // как это делает проверка готовности копии, а не выдаёт неточный состав за точный.
  if (!current.tag) throw new Error('В истории этой копии нет ни одной метки выпуска: текущий выпуск не определён, поэтому состав обновления не рассчитан — сначала получите метки из origin');
  const fromCommit = currentRelease.commit || head(git, `refs/tags/${current.tag}^{}`);
  // Три состояния вместо «пустой вывод равен чистому»: невыполнившаяся команда не должна читаться ни
  // как чистое дерево, ни как «своих сохранений нет».
  const worktree = git('status', '--porcelain');
  if (worktree === null) throw new Error('Не удалось прочитать состояние рабочего дерева копии: обновление не рассчитано, сверь состояние репозитория');
  const aheadCount = fromCommit ? git('rev-list', '--count', `${fromCommit}..${headCommit}`) : null;
  const own = { commits: fromCommit ? (aheadCount === null ? null : Number(aheadCount.trim() || 0)) : null, dirty: !!worktree.trim() };
  // Цель берут с общего или командного уровня, и выбор источника меняет результат: план держит оба
  // предложения. По умолчанию предлагается тот выпуск, которого в копии ещё нет и который выше по
  // версии; когда оба уровня несут разный новый выпуск, источник выбирает человек.
  const offerOf = (level, ref, info) => ({ level, ref: info.ref || ref, available: !!info.available, tag: info.tag || null, commit: info.tagCommit || null });
  const offers = [offerOf('shared', SHARED_REF, shared)];
  if (team) offers.push(offerOf('team', teamRef, team));
  // Уровень несёт новый выпуск, только если его метка строже текущей: равный коммит новым не считается.
  for (const item of offers) item.newerThanCopy = !!item.commit && item.commit !== fromCommit && ancestorState(cwd, fromCommit, item.commit) === true;
  const newerOffers = offers.filter(item => item.newerThanCopy);
  // Старшинство и названная человеком цель тоже читают метки: тот же отказ отвечает сюда же, а не
  // долетает до перехватчика командной строки.
  let highest, custom;
  try {
    highest = highestRelease(git, newerOffers.map(item => item.tag))?.tag || null;
    custom = wanted ? { ref: wanted, commit: head(git, wanted), tag: tagForCommit(git, head(git, wanted)) } : null;
  } catch (error) {
    if (!isUnreadable(error)) throw error;
    return withoutReleaseTags({ shared, team });
  }
  const defaultOffer = newerOffers.find(item => item.tag === highest)
    || offers.find(item => item.available && item.level === 'shared') || offers.find(item => item.available) || null;
  if (wanted && !custom.commit) throw new Error(`Не удалось разобрать ссылку выпуска: ${wanted}`);
  // Явно названный выпуск остаётся выпуском своего уровня: уровень определяется по коммиту предложения.
  // Названная ссылка сама по себе версией не становится: `tag` получает только метку выпуска, иначе
  // человек слышит версию там, где план знает лишь ссылку.
  const to = custom
    ? { level: offers.find(item => item.commit && item.commit === custom.commit)?.level || 'custom', ref: wanted, tag: custom.tag, tagCommit: custom.commit }
    : { level: defaultOffer?.level || null, ref: defaultOffer?.ref || null, tag: defaultOffer?.tag || null, tagCommit: defaultOffer?.commit || null };
  // Обратный диапазон изменений физически не строится, поэтому порядок выпусков проверяется обязательно.
  const forward = to.tagCommit ? ancestorState(cwd, fromCommit, to.tagCommit) : null;
  const currentAlreadyHasTarget = !!to.tagCommit && ancestorState(cwd, to.tagCommit, headCommit) === true;
  if (to.tagCommit && forward === null) throw new Error('Не удалось определить порядок выпусков этой копии: состав обновления не рассчитан');
  // Жёсткий отказ остаётся за названной человеком целью: только она обещана ему как результат, и про неё
  // слышно, что она идёт в стороне от истории копии. Цель по умолчанию такой бывает, когда копия уже взяла
  // выпуск командного уровня, а общий уровень его слияние ещё не содержит: это не ошибка расчёта, а
  // отсутствие предложения — уровни ещё не сошлись, и план говорит об этом вместо отказа.
  if (wanted && to.tagCommit && forward === false && !currentAlreadyHasTarget) throw new Error('Названный выпуск не следует за текущим выпуском копии: обновление не рассчитано, сверь цель');
  const autoDiverged = !wanted && !!to.tagCommit && forward === false && !currentAlreadyHasTarget;
  // Предложения нет — план не строится. Состав, шаги установки и предпроверка слияния считаются
  // только по реальной цели: пустой ответ не должен выглядеть как «всё чисто и обновляться можно».
  if (!to.tagCommit || currentAlreadyHasTarget || autoDiverged) {
    return {
      version: 1, generatedFrom: 'local refs', networkUsed: false, updateOffered: false,
      branch,
      teamId, offers, askSource: false, route: null,
      from: { tag: current.tag, commit: fromCommit },
      to: { tag: to.tag, commit: to.tagCommit, level: to.level, ref: to.ref },
      levels: { shared, team },
      teamUnreleased: null,
      sharedUnreleased: null,
      own, mergeOffered: false,
      changelog: [], changelogKinds: {}, entities: [], unlistedFiles: 0, unlisted: [],
      changes: emptyChanges(),
      recheckAfterUpdate: [], alreadyUnverified: unverifiedNow(cwd), adapterRisks: [], adapterUnresolved: [], outsideSnapshot: [],
      mcp: { need: 'none', archiveChanged: false, approvalsOnly: false, note: 'предложения обновления нет — серверы доступа не трогаем' },
      configChanges: [], openRuns: openRuns(cwd), install: [],
      mergeCheck: { checked: false, reason: 'предложение обновления отсутствует — предпроверка слияния не проводится' },
      hints: [autoDiverged ? 'Единственная цель по умолчанию идёт в стороне от истории копии — чаще всего общий выпуск, который ещё не содержит слияния командного: назови человеку отсутствие обновления и его причину, слияние не предлагай.'
        : to.tagCommit ? 'Предлагаемый выпуск уже входит в историю копии: обновлять нечего.'
        : 'Нового помеченного выпуска в локальных ссылках копии нет: обновлять нечего.'],
    };
  }
  const askSource = !wanted && new Set(newerOffers.map(item => item.tag).filter(Boolean)).size > 1;
  // Прочитанный уровень и «уровень не прочитан» — разные ответы: `null` ничего не утверждает о команде.
  const teamSharesTarget = team?.available && to.tagCommit ? ancestorState(cwd, to.tagCommit, team.commit) : null;
  // Маршрут называется по источнику цели, а не по тому, что командная ветка её уже содержит: выпуск
  // общего уровня приходит в личную копию напрямую, и называть его идущим с командного уровня нельзя.
  const routeKind = to.level === 'team' ? 'team-to-personal' : teamSharesTarget === false ? 'shared-to-team-and-personal' : 'shared-to-personal';
  // Командный уровень может вести свою линию или нести перенесённые правки без метки выпуска. Такие
  // сохранения в предлагаемом выпуске физически отсутствуют, и слияние их не принесёт; план называет
  // это отдельным блоком, иначе «обновление» слышится как «всё самое новое на всех уровнях». Один
  // `rev-list` закрывает оба случая: команда, догнавшая цель, даёт ноль и блок молчит сам.
  const teamLine = team?.available && to.tagCommit ? git('rev-list', '--count', `${to.tagCommit}..${team.commit}`) : null;
  const teamOutside = !team?.available || !to.tagCommit ? 0 : teamLine === null ? null : Number(teamLine.trim() || 0);
  // `release: null` — не «команды нет», а «выпуска на уровне ещё нет»: его правки не помечены выпуском.
  // В названии блока число стоит рядом с тем, что человек и так видит (номер предлагаемого выпуска), а
  // последний выпуск уровня — только справкой: без него блок читается как обвинение в незакрытой работе.
  const teamUnreleased = teamOutside ? {
    commits: teamOutside,
    commitsLabel: `${teamOutside} ${savedWord(teamOutside)}`,
    release: team.tag || null,
    label: `На командном уровне есть ${teamOutside} ${savedWord(teamOutside)} вне ${to.tag ? `выпуска ${to.tag}` : 'предлагаемого выпуска'}, `
      + (team.tag ? `последний выпуск уровня — ${team.tag}` : 'выпуска на уровне ещё нет'),
    note: `Обновление идёт с ${to.level === 'team' ? 'командного' : 'общего'} уровня и этих сохранений не приносит — `
      + 'они дойдут до личной копии отдельным обновлением с командного уровня.',
  } : null;
  // Зеркало того же блока для общего уровня: обновление с командного выпуска общий выпуск не приносит,
  // и человек, выбравший командный уровень, слышит это до согласия на слияние, а не после. Общий уровень
  // здесь тоже читается строго по меткам: считаем до последней метки уровня, а не до кончика ссылки.
  // Блок принадлежит выбору уровня, поэтому считается только для цели с командного уровня: названная цель
  // общего уровня старше последней метки — не потеря, следующий выпуск того же уровня закроет её обычным
  // обновлением, а «с какого уровня» там уже не спрашивается.
  const fromTeamLevel = to.level === 'team';
  const sharedLine = fromTeamLevel && shared.available && to.tagCommit && shared.tagCommit ? git('rev-list', '--count', `${to.tagCommit}..${shared.tagCommit}`) : null;
  const sharedOutside = !fromTeamLevel || !shared.available || !shared.tagCommit || !to.tagCommit ? 0
    : sharedLine === null ? null : Number(sharedLine.trim() || 0);
  const sharedUnreleased = sharedOutside ? {
    commits: sharedOutside,
    commitsLabel: `${sharedOutside} ${savedWord(sharedOutside)}`,
    release: shared.tag || null,
    label: `На общем уровне есть ${sharedOutside} ${savedWord(sharedOutside)} вне ${to.tag ? `выпуска ${to.tag}` : 'предлагаемого выпуска'}, `
      + `последний выпуск уровня — ${shared.tag}`,
    note: `Обновление идёт с командного уровня и выпуск ${shared.tag} не приносит — `
      + 'он дойдёт до личной копии отдельным обновлением с общего уровня.',
  } : null;
  const changelog = firstParentSubjects(git, fromCommit, to.tagCommit);
  const changelogKinds = changelog.reduce((all, item) => ({ ...all, [item.kind]: (all[item.kind] || 0) + 1 }), {});
  const changedFiles = (git('diff', '--no-renames', '--name-only', '-z', fromCommit || headCommit, to.tagCommit)?.split('\0').filter(Boolean) || []);
  const changes = { bundle: false, settings: { changed: false, mcpServersChanged: false } };
  for (const [group, pattern] of GROUPS) changes[group] = changedFiles.filter(file => pattern.test(file));
  changes.other = changedFiles.filter(file => !GROUPS.some(([, pattern]) => pattern.test(file)) && file !== BUNDLE_FILE && file !== SETTINGS_FILE);
  changes.bundle = changedFiles.includes(BUNDLE_FILE);
  changes.settings.changed = changedFiles.includes(SETTINGS_FILE);
  if (changes.settings.changed) {
    const mcp = value => { try { return JSON.stringify(parseSettings(value)?.mcpServers || null); } catch { return null; } };
    changes.settings.mcpServersChanged = mcp(textAt(cwd, git, fromCommit, SETTINGS_FILE)) !== mcp(textAt(cwd, git, to.tagCommit, SETTINGS_FILE));
  }
  const changedAdapters = new Set(changes.adapters.map(file => file.split('/')[1]).filter(Boolean));
  // Снимок допуска покрывает только процессы, действия и контекст (`relevant()` в снимке выпуска):
  // правку расчёта копии или регламента запуска свидетельство не видит, и круг перепроверки по ней
  // пустеет. Эту слепую зону план называет отдельным обязательным блоком — иначе «перепроверять
  // нечего» звучит ровно там, где сценарии нужно проверить живым прогоном.
  const outsideSnapshot = [
    ['platform', 'Изменён расчёт копии', 'такие правки свидетелем не покрываются: задетые сценарии нужно проверить живым прогоном'],
    ['skills', 'Изменены регламенты запуска', 'регламент не входит в снимок допуска: как сценарий идёт теперь, показывает живой прогон'],
    ['references', 'Изменены методики выполнения', 'методика шага не входит в снимок допуска: как сценарий идёт теперь, показывает живой прогон'],
    ['clientHooks', 'Изменены хуки GigaCode', 'после обновления проверьте их работу в новой сессии клиента'],
    ['hooks', 'Изменены файлы защиты коммита и отправки', 'защита вне снимка допуска: после слияния её переустанавливают'],
  ].filter(([group]) => changes[group].length)
    .map(([group, label, note]) => ({ group, files: changes[group].length, filesLabel: `${changes[group].length} ${fileWord(changes[group].length)}`, label, note }));
  const { entities, unlisted } = releaseEntities(git, fromCommit, to.tagCommit, changedFiles);
  const checked = receipts(cwd), hintsLater = [], stale = [], staleNow = [], adapters = [], unresolvedAdapters = [];
  const fileOf = name => `processes/${name}/publication.json`;
  const union = [...new Set(checked.flatMap(item => [...Object.keys(item.files), fileOf(item.process)]))];
  // Основа у этого блока своя, и она не та же, что у состава: состав сравнивает выпуск с меткой,
  // вошедшей в копию (`from.commit`), а устаревание допуска и ключи настроек — с общим предком
  // копии и цели. Для копии, подтянувшей что-то мимо общего уровня, это разные наборы: первый
  // отвечает «что принёс выпуск», второй — «что изменит слияние». Границы описаны в методике.
  const mergeBase = git('merge-base', headCommit, to.tagCommit)?.trim() || headCommit;
  const atBase = blobs(git, mergeBase, union), atHead = blobs(git, headCommit, union), atTarget = blobs(git, to.tagCommit, union);
  const local = file => localDigest(cwd, file);
  // Файлы сравниваются по идентичностям объектов, а не по байтам рабочего файла: при core.autocrlf
  // окончания в файле и в коммите различаются, и побайтовое сравнение придумывает изменения.
  const localOid = file => (fs.existsSync(inside(cwd, file)) ? git('hash-object', '--', file)?.trim() || null : null);
  const moved = file => (atBase.get(file) || null) !== (atTarget.get(file) || null);
  // Выпуск мог принести перечитанное свидетельство допуска: оно сверяется с содержимым цели, а не с прошлой версией.
  const rewritten = new Map();
  for (const receipt of checked) {
    const file = fileOf(receipt.process);
    // Правка собственного свидетельства тоже меняет файл: перечитанным считается только не тронутый в копии снимок.
    if (moved(file) && (atHead.get(file) || null) === localOid(file)) rewritten.set(receipt.process, receiptAt(cwd, atTarget.get(file), receipt.process));
  }
  // Общие настройки копии могут быть нечитаемы: план обязан посчитаться и называть неполноту, а не падать.
  // Порог берётся из настроек, на отказе — предел обхода, и это попадает в подсказку.
  let maxProcessDepth = 8;
  if (changedAdapters.size) {
    try { maxProcessDepth = require('../config/config').loadMaster(cwd).execution.maxProcessDepth; }
    catch { hintsLater.push('Общие настройки копии не прочитаны: глубина обхода подпроцессов взята предельной, замыкание сценариев могло быть неполным — предупреди человека рядом с кругом перепроверки.'); }
  }
  const declaredStores = changedAdapters.size ? storeAdapters(cwd) : new Map();
  const targetDigests = digests(cwd, git, to.tagCommit, [...new Set([...rewritten.values()].filter(Boolean).flatMap(item => Object.keys(item.files)))]);
  for (const receipt of checked) {
    // Свидетельство, которое штатная проверка не принимает, не «проверено», и приписать это выпуску
    // нельзя: такой сценарий непроверен уже сейчас.
    if (!receipt.usable) { staleNow.push({ process: receipt.process, publication: 'свидетельство не проходит штатную проверку', owner: ownerOf(receipt.process), changedCount: 1 }); continue; }
    const already = Object.entries(receipt.files).filter(([file, digest]) => local(file) !== digest).map(([file]) => file);
    const receiptFile = fileOf(receipt.process);
    const refreshed = rewritten.get(receipt.process);
    // Сценарий общего уровня приходит вместе со своим перечитанным свидетельством и остаётся проверенным.
    if (!(refreshed && Object.entries(refreshed.files).every(([file, digest]) => targetDigests.get(file) === digest))) {
      if (refreshed === undefined) {
        const causedBy = Object.keys(receipt.files).filter(moved);
        if (causedBy.length) stale.push({ process: receipt.process, publication: receipt.status, owner: ownerOf(receipt.process), own: true, changedFiles: causedBy.slice(0, 5), changedCount: causedBy.length });
        else if (already.length) staleNow.push({ process: receipt.process, publication: receipt.status, owner: ownerOf(receipt.process), changedCount: already.length });
      } else if (refreshed) {
        const causedBy = Object.keys(refreshed.files).filter(moved);
        if (causedBy.length) stale.push({ process: receipt.process, publication: refreshed.status, owner: ownerOf(receipt.process), own: false, changedFiles: causedBy.slice(0, 5), changedCount: causedBy.length });
      } else stale.push({
        process: receipt.process,
        publication: atTarget.has(receiptFile) ? 'свидетельство выпуска не проходит штатную проверку' : 'свидетельство снято на общем уровне',
        owner: ownerOf(receipt.process),
        changedFiles: [receiptFile], changedCount: 1,
      });
    }
    // Правка описания подключения не попадает в снимок допуска, поэтому такой круг считаем отдельно.
    // Привязку читаем и статическую, и динамическую: сценарии флагманских процессов берут подключение
    // из выбранного Personal-подключения, и правка описания касается именно их.
    if (changedAdapters.size) {
      for (const entry of usedActions(cwd, git, to.tagCommit, receipt.process, maxProcessDepth)) {
        if (!entry.startsWith('action:')) continue;
        const action = entry.slice(7);
        const bound = adaptersOfAction(cwd, git, to.tagCommit, action, declaredStores);
        for (const adapter of bound.adapters) if (changedAdapters.has(adapter)) adapters.push({ process: receipt.process, action, adapter });
        if (bound.unresolved) unresolvedAdapters.push({ process: receipt.process, action, note: bound.unresolved });
      }
    }
  }
  if (changedAdapters.size) hintsLater.push('Изменены описания подключений: они не отражаются на свидетельстве допуска, такие сценарии проверяют живым прогоном вручную.');
  // Неразрешённая привязка не означает «подключений нет»: она значит, что план не смог назвать систему.
  // Такое действие называется отдельным полем, чтобы отчёт не звучал как «рисков нет».
  const unresolved = [...new Map(unresolvedAdapters.map(item => [`${item.process}/${item.action}`, item])).values()];
  if (unresolved.length) hintsLater.push('Есть действия, чью привязку к подключению разобрать не удалось: назови их человеку отдельно — такие сценарии тоже проверяют живым прогоном.');
  // Серверы доступа трогают только тогда, когда слияние приносит другой архив поставки: распакованные
  // папки серверов в git не входят, и само слияние их не меняет.
  const bundleAt = ref => blobs(git, ref, [BUNDLE_FILE]).get(BUNDLE_FILE) || null;
  const bundleTarget = bundleAt(to.tagCommit), bundleBase = bundleAt(mergeBase);
  // Пока выпуск не принёс другой архив, содержимое файла не читаем: он весит десятки мегабайт.
  const bundleNow = bundleTarget === bundleBase ? bundleBase : git('hash-object', '--', BUNDLE_FILE)?.trim() || null;
  const incomingBundle = bundleNow === bundleBase ? bundleTarget : bundleNow;
  const mcp = {
    need: incomingBundle !== bundleNow ? 'unpack' : 'none',
    archiveChanged: incomingBundle !== bundleNow,
    approvalsOnly: incomingBundle === bundleNow && changes.settings.mcpServersChanged,
    note: 'сверку распакованных файлов и саму распаковку выполняет rk-install-local-mcp',
  };
  // Структура конфигурации сравнивается по выпуску, а не с рабочим деревом: свои ключи не должны
  // выглядеть снятыми на общем уровне. Значений полей здесь нет — только имена ключей и ссылок на секреты.
  const configs = configChanges(cwd, git, mergeBase, to.tagCommit);
  const running = openRuns(cwd);
  const install = [];
  // Несохранённые правки не видны предпроверке слияния и не возвращаются откатом, поэтому их
  // сохранение — первый шаг, обязанный предшествовать слиянию.
  if (own.dirty) install.push(installStep(STEPS.save, 'human', 'несохранённые правки не участвуют в предпроверке слияния и не возвращаются откатом: сначала их нужно сохранить'));
  // Настройку ведёт агент: он сверяет ключи и поднимает серверы доступа. Человеку остаются только
  // значения доступов, перезапуск сессии и завершение своих прогонов; подтверждения — по согласию.
  if (configs.length) install.push(installStep(STEPS.config, 'agent', 'изменились ключи настроек или значения, выбирающие систему: сверку ведёт rk-init, значения доступа заводит человек'));
  if (configs.some(item => item.secretNames.added.length)) install.push(installStep(STEPS.accesses, 'human', 'выпуск принёс новые названия значений доступа — их заводит только человек в хранилище клиента, в чат они не приходят'));
  if (configs.some(item => item.schema)) hintsLater.push('У конфигурационного файла изменилась версия схемы: настройки сверяют до запуска, а не после отказа.');
  // Значение поведенческого ключа меняет адресат опубликованных сценариев, хотя набор ключей прежний.
  if (configs.some(item => item.behavior?.length)) hintsLater.push('В настройках сменились значения, выбирающие систему или режим: опубликованные сценарии могут пойти в другую систему, настройки сверяют до первого прогона.');
  if (outsideSnapshot.length) hintsLater.push('Есть правки вне снимка допуска — произнеси этот блок обязательно, даже если круг перепроверки пуст: свидетель такие правки не покрывает.');
  if (changes.hooks.length) install.push(installStep(STEPS.protection, 'agent', 'файлы защиты Git изменились, после слияния нужно переустановить защиту копии'));
  // Распаковку архива поставки согласования не требуют: файлы поставки ставит агент (rk-install-local-mcp).
  if (mcp.need === 'unpack') install.push(installStep(STEPS.unpack, 'agent', 'слияние приносит другой архив серверов доступа: распаковку поверх рабочей установки выполняет агент'));
  if (changes.settings.mcpServersChanged) install.push(installStep(STEPS.approve, 'consent', mcp.need === 'unpack' ? 'после распаковки нужны подтверждения серверов: список покажу, подтверждение выполню по твоему согласию' : 'сами серверы прежние, но изменились секции подключений: подтверждение сбрасывается, список покажу, подтверждение выполню по твоему согласию'));
  if (changes.settings.mcpServersChanged || changes.skills.length || changes.clientHooks.length) install.push(installStep(STEPS.restart, 'human', 'сессию перезапускает человек — только после этого клиент покажет новые скиллы и подтверждённые серверы'));
  if (running.length) install.push(installStep(STEPS.runs, 'human', 'есть открытые прогоны: обновление меняет хеши, next/recover могут заблокироваться'));
  // Готовность копии сверяет агент, и только после слияния: это последний шаг обновления, а не дело человека.
  install.push(installStep(STEPS.ready, 'agent', 'последним шагом после слияния проверить готовность копии и назвать только то, что требует действий'));
  const hints = [...hintsLater];
  if (own.dirty) hints.push('В копии есть несохранённые правки: предпроверка слияния их не учитывает, а откат не вернёт — слиться предложим только после сохранения.');
  if (own.commits === null) hints.push('Не удалось посчитать число своих сохранений поверх выпуска: назови его неизвестным, а не нулём.');
  if (askSource) hints.push('Более новый выпуск несут и общий уровень, и командный: назови человеку оба и спроси, с какого уровня обновляться.');
  if (!askSource && to.level === 'team') hints.push('Предлагаемый выпуск есть только на командном уровне: общий уровень его ещё не содержит.');
  // Цель, названная ссылкой вместо метки, версией не становится: её называют ссылкой, а не «версией».
  if (wanted && !to.tag) hints.push('Цель названа ссылкой, а не меткой выпуска: назови её человеку ссылкой — версией она не считается.');
  if (routeKind === 'shared-to-team-and-personal') hints.push('Командный уровень не содержит предлагаемый выпуск: сначала перенос в командный уровень, он меняет общую для команды ветку и требует отдельного согласия.');
  // Обновление с одного уровня не приносит сохранения с другого — это надо произнести, а не оставить
  // молчанию: человек читает «обновление» как «самое новое отовсюду».
  if (teamUnreleased) hints.push('У командного уровня есть сохранения вне предлагаемого выпуска — произнеси этот блок обязательно: обновление с общего уровня не означает «всё самое новое на всех уровнях». Метку на чужой ветке этим обновлением не ставят: выпуск командного уровня ведёт тот, кто за него отвечает.');
  else if (teamOutside === null) hints.push('Не удалось посчитать сохранения командного уровня вне предлагаемого выпуска: назови их неизвестными, а не «команда ничего не несёт».');
  // Тот же блок в обратную сторону: выбрав командный выпуск, человек теряет общий выпуск этой линии.
  if (sharedUnreleased) hints.push('У общего уровня есть выпуск вне предлагаемого — произнеси этот блок обязательно и до согласия на слияние: обновление с командного уровня общий выпуск не приносит.');
  else if (sharedOutside === null) hints.push('Не удалось посчитать правки общего уровня вне предлагаемого выпуска: назови их неизвестными, а не «общий уровень ничего не несёт».');
  // «Ссылка не получена» и «прочитано и не содержит» — разные факты: первый не даёт утверждать ничего
  // о командном уровне и тем более предлагать менять общую для команды ветку.
  if (team && !team.available) hints.push('Ссылка командного уровня в копии не получена: о командном уровне ничего не сказано, перенос в командный уровень не предлагаем — сначала получите ссылку уровня.');
  return {
    version: 1, generatedFrom: 'local refs', networkUsed: false, updateOffered: true,
    branch,
    teamId,
    offers, askSource,
    route: { kind: routeKind, targetRef: to.ref, teamContainsOffered: teamSharesTarget },
    from: { tag: current.tag, commit: fromCommit },
    to: { tag: to.tag, commit: to.tagCommit, level: to.level, ref: to.ref },
    levels: { shared, team },
    teamUnreleased,
    sharedUnreleased,
    own, mergeOffered: !own.dirty,
    changelog, changelogKinds, entities, unlistedFiles: unlisted.length, unlisted,
    changes, recheckAfterUpdate: stale, alreadyUnverified: staleNow, adapterRisks: adapters, adapterUnresolved: unresolved,
    outsideSnapshot,
    mcp, configChanges: configs, openRuns: running, install,
    mergeCheck: mergeCheck(cwd, git, headCommit, to.tagCommit, fromCommit),
    hints,
  };
}
module.exports = { updatePlan, STEPS, PHASES, gitRunner };
if (require.main === module) {
  const args = process.argv.slice(2);
  let wanted = null;
  if (args.length === 2 && args[0] === '--to') wanted = args[1];
  else if (args.length) { console.error('Использование: node tools/kit.js update-plan [--to <метка|ссылка>]'); process.exit(2); }
  try { console.log(JSON.stringify(updatePlan(root(), wanted), null, 2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
