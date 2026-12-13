#!/usr/bin/env node
// Один алгоритм передачи личного определения другому человеку: план, bundle, приём.
// Не коммитит в ветку my, не пушит и не переключает рабочую копию.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { root } = require('../../core/paths');
const { inside } = require('../../core/safe-path');
const { NAME, owner } = require('../../entities/process-model');
const { definitionFiles } = require('../../entities/process-dependencies');
const { archive: zip } = require('../../core/zip');
const { unpack: unzip } = require('../../core/unzip');

const SCHEMA = 1;
const PREFIX = 'refs/heads/share/';
const LEFTOVER = ['processes', 'actions', 'context', 'adapters', 'config', 'docs', 'tools'];

function repository(cwd) {
  return (...args) => execFileSync('git', args, {
    cwd, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 512 * 1024 * 1024,
  });
}
const hash = buffer => crypto.createHash('sha256').update(buffer).digest('hex');
const hashFile = file => hash(fs.readFileSync(file));
const unique = list => [...new Set(list)].sort();

function personalName(name) {
  if (typeof name !== 'string' || name.startsWith('-') || !NAME.test(name)) throw new Error('Нужно имя определения: строчные латинские буквы, цифры и дефис');
  if (!name.startsWith('my-')) throw new Error('Передаётся только личное определение с префиксом my-: ' + name);
  return name;
}

// Одно личное определение: сам процесс и его личные зависимости (действия и ресурсы my-*).
// Общие файлы в набор не входят: получатель берёт их из своей копии рабочей основы.
function personalFiles(cwd, name) {
  const files = definitionFiles(cwd, name);
  const receipt = `processes/${name}/publication.json`;
  if (fs.existsSync(inside(cwd, receipt))) {
    try {
      for (const file of Object.keys(JSON.parse(fs.readFileSync(inside(cwd, receipt), 'utf8')).files || {})) files.push(file);
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error(`${receipt}: некорректный JSON, набор файлов не определён`);
      throw error;
    }
  }
  if (name.startsWith('my-')) {
    const context = `context/my/${name.slice(3)}`;
    // Личный контекст передаётся вместе с определением; неполная тема не блокирует набор.
    if (fs.existsSync(inside(cwd, context))) files.push(...walk(cwd, context));
  }
  return unique(files.map(file => file.replace(/\\/g, '/')));
}
function walk(cwd, folder) {
  const found = [];
  for (const entry of fs.readdirSync(inside(cwd, folder), { withFileTypes: true })) {
    const file = `${folder}/${entry.name}`;
    inside(cwd, file);
    if (entry.isDirectory()) found.push(...walk(cwd, file));
    else found.push(file);
  }
  return found;
}

function entry(cwd, file) {
  const parts = file.split('/');
  if (parts.some(part => ['outputs', '.history', '.git', 'worktrees'].includes(part)) || /^\.env(?:\.|$)/.test(parts.at(-1)) || file === 'config/my/config.json') return { file, level: null, team: null };
  let level = owner(parts[0] === 'processes' || parts[0] === 'actions' || parts[0] === 'adapters' ? parts[1] : '');
  if (parts[0] === 'context') {
    const scoped = file.match(/^context\/(master|team|my)\//);
    level = scoped ? { level: { master: 0, team: 1, my: 2 }[scoped[1]], team: null } : { level: -1, team: null };
  }
  return { file, level: level.level, team: level.team };
}

// Строки содержимого набора и защита от случайной передачи чужих правок.
function plan(cwd, requested) {
  const git = repository(cwd);
  const processes = unique(requested.map(personalName));
  const dirty = new Set(
    git('status', '--porcelain', '-z').toString().split('\0').filter(Boolean)
      .map(line => line.length > 3 ? line.slice(3) : line)
      .map(item => item.replace(/\\/g, '/')),
  );
  const sources = [], excluded = [], missing = [];
  for (const name of processes) {
    const files = personalFiles(cwd, name);
    const present = files.map(file => inside(cwd, file)).filter(full => fs.existsSync(full));
    if (!present.length) throw new Error('Нет файлов определения ' + name);
    for (const file of files) {
      const found = entry(cwd, file);
      if (!file.startsWith(`processes/${name}/`) && found.level !== 2) { excluded.push({ process: name, path: file, reason: found.level === 0 || found.level === 1 ? 'общая зависимость: получатель берёт свою копию' : 'файл вне личного слоя' }); continue; }
      const full = inside(cwd, file);
      if (!fs.existsSync(full)) { missing.push({ process: name, path: file }); continue; }
      const stat = fs.lstatSync(full);
      if (!stat.isFile()) { excluded.push({ process: name, path: file, reason: 'символическая ссылка или не файл' }); continue; }
      sources.push({ process: name, path: file, mode: stat.mode & 0o111 ? '100755' : '100644', sha256: hash(fs.readFileSync(full)) });
    }
  }
  const files = unique(sources.map(item => item.path));
  for (const file of dirty) if (LEFTOVER.some(folder => file.startsWith(folder + '/')) && !files.includes(file)) excluded.push({ process: null, path: file, reason: 'незафиксированный файл вне набора личных определений' });
  const paths = new Set(files);
  const uncommitted = [...dirty].filter(item => paths.has(item) || item.endsWith('/') && files.some(file => file.startsWith(item)));
  const listed = [];
  for (const item of dedupe(excluded)) if (!(item.process === null && item.path.endsWith('/') && uncommitted.includes(item.path))) listed.push(item);
  const commit = git('rev-parse', '--verify', 'HEAD').toString().trim();
  const base = baseOf(cwd, git, commit);
  return { processes, commit, base, files: sources, excluded: listed, missing, uncommitted, ready: !missing.length && !uncommitted.length };
}
function dedupe(list) {
  const seen = new Set();
  return list.filter(item => { const key = item.process + '\0' + item.path; if (seen.has(key)) return false; seen.add(key); return true; });
}
// Основа передачи — ветка команды из личной настройки; без неё — общая основная ветка.
function baseOf(cwd, git, commit) {
  const candidates = [];
  try {
    const teamId = require('../../config/config').loadConfig(cwd).teamId;
    if (teamId) candidates.push(`origin/team-${teamId}`);
  } catch { /* настройки читаются для подсказки основы; их отсутствие не запрещает передачу */ }
  candidates.push('origin/master');
  for (const ref of candidates) {
    try {
      const target = git('rev-parse', '--verify', `${ref}^{commit}`).toString().trim();
      const bases = git('merge-base', '--all', commit, target).toString().trim().split('\n').filter(Boolean);
      if (bases.length === 1) return { ref, commit: bases[0] };
    } catch { /* ветки основы может не быть в копии получателя */ }
  }
  return null;
}

// Разрешение файла на коммите; sha256 считается по байтам содержимого, как в publication.json.
function version(git, commit, file) {
  const listed = git('--literal-pathspecs', 'ls-tree', '-z', commit, '--', file).toString().split('\0').find(Boolean);
  if (!listed) return null;
  const match = listed.match(/^(\d+) blob ([0-9a-f]+)\t/);
  if (!match) throw new Error('Неподдерживаемая запись дерева: ' + file);
  return { mode: match[1], sha256: hash(git('cat-file', 'blob', match[2])) };
}

function topic(value) {
  if (value === undefined) return 'personal';
  if (typeof value !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)) throw new Error('Тема передачи: строчные латинские буквы, цифры и дефис');
  return value;
}

// Набор из личной рабочей копии и набор из чужого коммита собираются одинаково.
function expand(cwd, { commit, sources }) {
  const git = repository(cwd);
  if (!commit) throw new Error('Нужен коммит с файлами передачи');
  const listed = new Map(git('ls-tree', '-r', '-z', commit).toString().split('\0').filter(Boolean).map(item => [item.slice(item.indexOf('\t') + 1), item]));
  const files = sources ?? [...listed.keys()].map(file => ({ path: file, mode: listed.get(file).split(' ')[0] }));
  // Временный индекс в отдельном файле: рабочий индекс вызывающего остаётся нетронутым.
  const index = path.join(os.tmpdir(), `rockit-share-index-${crypto.randomUUID()}`);
  const staged = (...args) => execFileSync('git', args, {
    cwd, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 512 * 1024 * 1024, env: { ...process.env, GIT_INDEX_FILE: index },
  });
  try {
    staged('read-tree', '--empty');
    for (const item of files) {
      const line = listed.get(item.path);
      if (!line) throw new Error('Файла нет в коммите: ' + item.path);
      const [mode, type, object] = line.slice(0, line.indexOf('\t')).split(' ');
      if (type !== 'blob' || !['100644', '100755'].includes(mode) || !['100644', '100755'].includes(item.mode)) throw new Error('Неверный режим файла: ' + item.path);
      if (item.sha256 && hash(git('cat-file', 'blob', object)) !== item.sha256) throw new Error('Содержимое файла не совпадает с манифестом: ' + item.path);
      staged('update-index', '--add', '--cacheinfo', `${mode},${object},${item.path}`);
    }
    return staged('write-tree').toString().trim();
  } finally {
    for (const file of [index, `${index}.lock`]) fs.rmSync(file, { force: true });
  }
}

// Дерево приёмной ветки: файлы набора с коммита передачи поверх текущего индекса получателя.
// Временный индекс не трогает рабочий индекс; без замены весь остальной индекс сохраняется.
function merge(cwd, { files }) {
  const git = repository(cwd);
  const index = path.join(os.tmpdir(), `rockit-share-in-index-${crypto.randomUUID()}`);
  const staged = (...args) => execFileSync('git', args, {
    cwd, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 512 * 1024 * 1024, env: { ...process.env, GIT_INDEX_FILE: index },
  });
  try {
    staged('read-tree', 'HEAD');
    for (const file of files) {
      staged('--literal-pathspecs', 'update-index', '--add', '--remove', '--', file);
    }
    return staged('write-tree').toString().trim();
  } finally {
    for (const leftover of [index, `${index}.lock`]) fs.rmSync(leftover, { force: true });
  }
}

// Печать набора в объект базы без переключения рабочей копии и без касания ветки my.
function pack(cwd, { processes, output, message } = {}) {
  const inspected = plan(cwd, processes ?? []);
  if (inspected.processes.length !== 1) throw new Error('Одна передача — одно определение; повторите команду для другого процесса');
  if (inspected.missing.length) throw new Error('Не хватает файлов набора: ' + inspected.missing.map(item => item.path).join(', '));
  if (inspected.uncommitted.length) throw new Error('Сначала зафиксируйте файлы набора локальным коммитом: ' + inspected.uncommitted.join(', '));
  if (message !== undefined && (typeof message !== 'string' || !message.trim())) throw new Error('Коммит базы передачи: нужен непустой текст');
  const git = repository(cwd);
  const name = inspected.processes[0];
  const branch = `share/${name}`;
  const entryRef = PREFIX + name;
  if (git('for-each-ref', '--format=%(objectname)', entryRef).toString().trim()) throw new Error(`Передача ${branch} уже подготовлена: удалите её или возьмите готовый bundle`);
  const tree = expand(cwd, { commit: inspected.commit, sources: inspected.files });
  const empty = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
  if (tree === empty) throw new Error('Набор файлов пуст');
  const folder = output ? path.resolve(output) : fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-share-'));
  if (!fs.existsSync(folder)) fs.mkdirSync(folder, { recursive: true });
  // Отдельная копия с общим хранилищем объектов: bundle пишется со ссылкой внутри копии,
  // а рабочая копия владельца не получает ни ветку передачи, ни новые объекты.
  const staging = path.join(folder, `.share-staging-${process.pid}`);
  fs.rmSync(staging, { recursive: true, force: true });
  git('init', '-q', staging);
  const objects = path.resolve(git('rev-parse', '--path-format=absolute', '--git-path', 'objects').toString().trim());
  const gitdir = path.join(staging, '.git');
  fs.mkdirSync(path.join(gitdir, 'objects', 'info'), { recursive: true });
  fs.writeFileSync(path.join(gitdir, 'objects', 'info', 'alternates'), objects + '\n');
  const staged = (...args) => execFileSync('git', args, {
    cwd: staging, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 512 * 1024 * 1024,
  });
  const bundle = path.join(folder, `my-share-${name}.bundle`);
  // Дерево передачи — только файлы набора, поэтому у коммита нет родителя: с родителем из my
  // принятая ветка выглядела бы как удаление всех остальных файлов копии.
  const head = staged('commit-tree', tree, '-m', message ?? `Передача ${name}`).toString().trim();
  // Основа — коммит владельца, на котором собран набор: по нему получатель сверяет общие
  // зависимости. Сам коммит в bundle не входит, он пишется в манифест.
  const base = inspected.commit;
  if (base === empty || git('rev-parse', `${base}^{tree}`).toString().trim() === empty) throw new Error('Нужен коммит владельца с файлами: у текущего коммита пустое дерево');
  try {
    staged('update-ref', entryRef, head);
    staged('-c', 'pack.useDeltaBaseOffset=true', 'bundle', 'create', '-q', bundle, entryRef);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  const manifest = path.join(folder, `my-share-${name}.json`);
  const content = {
    schemaVersion: SCHEMA,
    kind: 'rockit-share',
    processes: inspected.processes,
    head,
    base,
    branch,
    bundle: path.basename(bundle),
    bundleSha256: hashFile(bundle),
    files: Object.fromEntries(inspected.files.map(item => [item.path, item.sha256])),
  };
  fs.writeFileSync(manifest, JSON.stringify(content, null, 2) + '\n');
  // Передача — один архив: при переносе через мессенджер или почту вложения не расходятся.
  const archive = path.join(folder, `${stamp(new Date())}_${name}.zip`);
  zip(archive, [{ name: path.basename(bundle), file: bundle }, { name: path.basename(manifest), file: manifest }]);
  // Архив самодостаточен: отдельные bundle и манифест рядом с ним только дублируют содержимое.
  for (const file of [bundle, manifest]) fs.rmSync(file, { force: true });
  const shared = unique(inspected.excluded.filter(item => item.process && /^общая/.test(item.reason)).map(item => item.path));
  return { archive, bundle, manifest, bundleSha256: content.bundleSha256, head, base, branch, files: inspected.files.length, shared, excluded: inspected.excluded.filter(item => item.process === null) };
}

// Метка архива передачи: локальные дата и время файла, без символов, недопустимых в имени.
function stamp(now) {
  const pad = value => String(value).padStart(2, '0');
  return [now.getFullYear(), pad(now.getMonth() + 1), pad(now.getDate())].join('-') + '_'
    + [pad(now.getHours()), pad(now.getMinutes()), pad(now.getSeconds())].join('-');
}

// Приём передачи: архив (bundle и манифест внутри) или одиночный bundle рядом с манифестом.
function apply(cwd, { bundle, message } = {}) {
  if (typeof bundle !== 'string' || !bundle.trim()) throw new Error('Нужен путь к файлу передачи');
  const given = path.resolve(bundle);
  if (!fs.existsSync(given)) throw new Error('Файл передачи не найден: ' + given);
  const unpacking = /\.zip$/i.test(given) ? fs.mkdtempSync(path.join(os.tmpdir(), 'rockit-share-in-')) : null;
  try {
    const folder = unpacking ?? path.dirname(given);
    // Имя архива несёт дату и определение, поэтому bundle ищется по манифесту внутри.
    if (unpacking) {
      unzip(given, unpacking);
      const manifests = fs.readdirSync(unpacking).filter(item => /^my-share-.+\.json$/.test(item));
      if (manifests.length !== 1) throw new Error(`В архиве передачи нужен один манифест my-share-<имя>.json: найдено ${manifests.length}`);
      const bundle = manifests[0].replace(/\.json$/, '.bundle');
      return review(cwd, { file: path.join(unpacking, bundle), message, archive: given });
    }
    return review(cwd, { file: given, message, archive: null });
  } finally {
    if (unpacking) fs.rmSync(unpacking, { recursive: true, force: true });
  }
}

// Разбор и проверка передачи: манифест, хеши, дерево и приёмная ветка.
function review(cwd, { file, message, archive }) {
  if (!fs.existsSync(file)) throw new Error(archive ? 'В архиве передачи нет bundle: ' + path.basename(file) : 'Файл передачи не найден: ' + file);
  const manifestFile = file.replace(/\.bundle$/i, '.json');
  if (!fs.existsSync(manifestFile)) throw new Error('Нет манифеста передачи рядом с bundle: ' + path.basename(manifestFile));
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  if (manifest.schemaVersion !== SCHEMA || manifest.kind !== 'rockit-share' || !Array.isArray(manifest.processes) || !manifest.files) throw new Error('Манифест передачи не поддерживается');
  if (!Object.prototype.hasOwnProperty.call(manifest, 'bundleSha256')) throw new Error('Манифест передачи не поддерживается');
  if (path.basename(file) !== manifest.bundle) throw new Error('Имя bundle в архиве не совпадает с манифестом: ' + path.basename(file));
  const digest = hashFile(file);
  if (digest !== manifest.bundleSha256) throw new Error('Bundle не совпадает с манифестом: файл изменён или передан не целиком');
  if (message !== undefined && (typeof message !== 'string' || !message.trim())) throw new Error('Коммит приёма: нужен непустой текст');
  const git = repository(cwd);
  git('bundle', 'verify', file);
  const commit = manifest.head;
  const foreign = Object.keys(manifest.files).filter(item => !manifest.processes.some(name => item.startsWith(`processes/${name}/`)) && entry(cwd, item).level !== 2);
  if (foreign.length) throw new Error('В наборе есть файлы вне личного слоя: ' + foreign.join(', '));
  for (const name of manifest.processes) personalName(name);
  let baseReachable = true;
  try { git('cat-file', '-e', `${manifest.base}^{commit}`); }
  catch { baseReachable = false; }
  const name = manifest.processes[0];
  const target = 'share-in/' + name;
  if (git('for-each-ref', '--format=%(objectname)', 'refs/heads/' + target).toString().trim()) throw new Error(`Ветка ${target} уже существует: приём выполнен ранее; удалите её отдельным решением, если нужен повтор`);
  const receiving = PREFIX + 'in/' + name;
  git('update-ref', '-d', receiving);
  git('fetch', '--quiet', file, `refs/heads/${manifest.branch}:${receiving}`);
  const incoming = git('rev-parse', '--verify', receiving).toString().trim();
  if (incoming !== manifest.head) { git('update-ref', '-d', receiving); throw new Error('Принят другой коммит, чем в манифесте'); }
  const mismatched = [];
  for (const [item, digest] of Object.entries(manifest.files)) {
    const found = version(git, incoming, item);
    if (!found || found.sha256 !== digest) mismatched.push(item);
  }
  if (mismatched.length) { git('update-ref', '-d', receiving); throw new Error('Содержимое не совпадает с манифестом: ' + mismatched.join(', ')); }
  // Дерево собранного коммита: передача несёт только файлы набора. Лишние или недостающие
  // пути отклоняются, иначе принятое дерево молча стёрло бы остальные файлы получателя.
  const listed = new Set(git('ls-tree', '-r', '--name-only', '-z', incoming).toString().split('\0').filter(Boolean));
  const extra = [...listed].filter(item => !(item in manifest.files));
  const lacked = Object.keys(manifest.files).filter(item => !listed.has(item));
  if (extra.length || lacked.length) {
    git('update-ref', '-d', receiving);
    throw new Error('Дерево передачи не совпадает с манифестом: ' + [...extra, ...lacked].join(', '));
  }
  // У коммита передачи нет родителя, поэтому деревьев каталогов копии получателя в нём нет:
  // дерево приёмной ветки собирается из проверенного набора поверх текущего индекса.
  const tree = merge(cwd, { files: Object.keys(manifest.files) });
  const conflicts = [];
  for (const item of Object.keys(manifest.files)) {
    const full = inside(cwd, item);
    if (!fs.existsSync(full)) continue;
    const stat = fs.lstatSync(full);
    if (!stat.isFile()) { conflicts.push({ path: item, reason: 'на месте файла не обычный файл' }); continue; }
    if (hash(fs.readFileSync(full)) !== manifest.files[item]) conflicts.push({ path: item, reason: 'файл уже есть с другим содержимым' });
  }
  const picked = git('commit-tree', tree, '-p', 'HEAD', '-m', message ?? `share-in: ${name}`).toString().trim();
  git('update-ref', 'refs/heads/' + target, picked);
  // Проверенная ветка приёма — и есть приём: временная ссылка больше не нужна.
  git('update-ref', '-d', receiving);
  const files = Object.keys(manifest.files);
  return {
    processes: manifest.processes,
    head: commit,
    base: manifest.base,
    baseReachable,
    files,
    conflicts,
    branch: target,
    publishedTo: PREFIX + 'in/' + name,
    summary: conflicts.length ? 'Есть совпадающие пути: разберите файлы вручную' : 'Набор принят в отдельную ветку',
    next: [
      'Пересмотрите файлы: git show --stat ' + target,
      ...(conflicts.length ? ['Совпадающие пути сохраните под другим именем или откажитесь от приёма'] : ['Перенос в личную копию: git restore --source=' + target + ' -- <выбранные пути>']),
      'Измените личные параметры под себя: подключение, проект, поля, исполнитель',
      'Проверьте структуру: node tools/kit.js check',
      ...(baseReachable ? [] : ['Основа набора не совпадает с копией: сначала сравните общие зависимости вручную']),
    ],
  };
}

const USAGE = {
  'share-plan': 'node tools/kit.js share-plan --process <my-имя> [--process <my-имя>]',
  'share-pack': 'node tools/kit.js share-pack --process <my-имя> [--output <папка>] [--message <текст>] | --stdin',
  'share-apply': 'node tools/kit.js share-apply <файл.bundle> | --stdin',
};

function run(command, args) {
  const { readSpec } = require('../../core/cli-spec');
  const cwd = root();
  if (command === 'share-plan') {
    const processes = [];
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] !== '--process' || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error(USAGE[command]);
      processes.push(args[i + 1]); i += 1;
    }
    if (!processes.length) throw new Error(USAGE[command]);
    return plan(cwd, processes);
  }
  if (command === 'share-apply' && args.length === 1 && !args[0].startsWith('--')) return apply(cwd, { bundle: args[0] });
  const lists = command === 'share-pack' ? ['processes'] : [];
  const { spec } = readSpec(args, { usage: USAGE[command], flags: { '--process': 'processes', '--output': 'output', '--message': 'message', '--bundle': 'bundle' }, lists });
  if (spec.processes === undefined) spec.processes = spec.processes ? [spec.processes] : [];
  if (command === 'share-pack') return pack(cwd, spec);
  return apply(cwd, spec);
}

// Общая реализация трёх команд kit.js; точки входа — share-plan.js, share-pack.js,
// share-apply.js рядом: каждая читает свои аргументы и вызывает run со своим именем.
module.exports = { plan, pack, apply, personalFiles, run };
