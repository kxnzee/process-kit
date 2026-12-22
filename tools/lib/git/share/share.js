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
const { staticFiles, runtimeInputFiles, runtimeInputFormat, manifestResources } = require('../../entities/process-dependencies');
const authoring = require('../../entities/authoring-plan');
const { canonicalFile } = require('../../entities/process-facts');
const { LEVELS } = require('../../config/process-settings');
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
function personalInventory(cwd, name) {
  const required = new Set(), inputs = new Set(), manifests = new Set(), planned = new Set();
  const identities = new Set();
  // На диске два разных пути могут указывать на один вход (регистр, жёсткие ссылки).
  function identity(file) {
    const stat = fs.statSync(inside(cwd, file), { bigint: true, throwIfNoEntry: false });
    return stat && `${stat.dev}:${stat.ino}`;
  }
  function protect(file) {
    if (inputs.has(file)) return;
    inputs.add(file);
    const id = file && identity(file);
    if (id) identities.add(id);
  }
  const isInput = file => inputs.has(file) || (identities.size > 0 && identities.has(identity(file)));
  // Получатель использует параметры определения без локальных настроек автора.
  const files = staticFiles(cwd, name, {
    resolveParams: (_cwd, _ref, model) => model.data.params || {},
    onProcess(ref, model, values) {
      if (owner(ref).level !== 2) return;
      for (const key of model.data.runtimeInputs || []) protect(values[key]);
      if (planned.has(ref)) return;
      planned.add(ref);
      const plan = authoring.read(cwd, ref, model.data.authoringPlan);
      for (const data of plan?.dataFiles || []) required.add(`processes/${ref}/${data}`);
    },
    onResource(ref, file, key) {
      if (owner(ref).level !== 2) return;
      if (typeof file !== 'string' || !file) throw new Error(`${ref}: нужен точный путь ${key} для передачи`);
      // Штатные инструменты поставляются у получателя. Закрытые пути проверяет entry.
      if (key === 'requiresFiles' && file.startsWith('tools/') && entry(file).level === 0) return;
      required.add(file);
      if (key === 'rulesManifest') manifests.add(file);
    },
  });
  // Показать заменяемые входы в excluded, не добавляя пути из локальных настроек.
  for (const file of inputs) if (file) files.push(file);
  const receipt = `processes/${name}/publication.json`;
  if (fs.existsSync(inside(cwd, receipt))) {
    try {
      for (const file of Object.keys(JSON.parse(fs.readFileSync(inside(cwd, receipt), 'utf8')).files || {})) required.add(file);
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error(`${receipt}: некорректный JSON, набор файлов не определён`);
      throw error;
    }
  }
  // Прямой путь к данным может принадлежать процессу вне дерева вызовов.
  function protectOwner(file) {
    const ref = /^processes\/(my-[a-z0-9-]+)\/data\//i.exec(file)?.[1];
    if (!ref || planned.has(ref)) return;
    if (!fs.existsSync(inside(cwd, `processes/${ref}/PROCESS.md`))) {
      if (runtimeInputFormat(file)) protect(file);
      return;
    }
    protectInputs(ref);
    planned.add(ref);
  }
  function protectInputs(ref) {
    for (const file of runtimeInputFiles(cwd, ref, {}, {}, { includeDefaults: true })) protect(file);
  }
  if (inputs.size) protectInputs(name);
  for (const file of files) protectOwner(file);
  for (const file of required) protectOwner(file);
  for (const file of manifests) {
    if (entry(file).level !== 2 || isInput(file) || !fs.lstatSync(inside(cwd, file), { throwIfNoEntry: false })?.isFile()) continue;
    for (const resource of manifestResources(cwd, file)) {
      protectOwner(resource);
      required.add(resource);
    }
  }
  if (name.startsWith('my-')) {
    const context = `context/my/${name.slice(3)}`;
    // Личный контекст передаётся вместе с определением; неполная тема не блокирует набор.
    if (fs.existsSync(inside(cwd, context))) files.push(...walk(cwd, context));
  }
  return { files: unique([...files, ...required]), required, isInput };
}
// Исходная опись до исключений. Для передачи используйте только plan().
function personalFiles(cwd, name) {
  return personalInventory(cwd, name).files;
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

// Пути Git и манифеста используют только '/'. Не переименовываем чужие файлы
// при проверке: на Windows обратная черта и конечные точки меняют смысл пути.
const privateNames = new Set(['outputs', '.history', '.git', 'worktrees', '.run', '.runs', '.gigacode',
  '.gigacode-extension-install.json', '.gigaide', '.idea', '.vscode', '.ds_store', 'thumbs.db']);
function entry(file) {
  const parts = file.split('/');
  const minParts = ['tools', 'docs'].includes(parts[0]) ? 2 : 3;
  if (!canonicalFile(file) || parts.length < minParts || parts.some(part => privateNames.has(part.toLowerCase()) || /^\.env/i.test(part)) ||
      (parts.at(-2).toLowerCase() === 'config' && LEVELS.some(level => parts.at(-1).toLowerCase() === level + '.json')) ||
      /(?:^|\/)config\/my\/(?:config\.json$|processes\/)/i.test(file)) return { level: null };
  // Допуск к запуску выдаётся в копии получателя.
  if (/^processes\/[^/]+\/publication\.json$/i.test(file)) return { level: null };
  if (['processes', 'actions', 'adapters'].includes(parts[0]) && !NAME.test(parts[1])) return { level: null };
  let level = owner(parts[0] === 'processes' || parts[0] === 'actions' || parts[0] === 'adapters' ? parts[1] : '');
  if (parts[0] === 'context') {
    const scoped = file.match(/^context\/(master|team|my)\//);
    level = scoped ? { level: { master: 0, team: 1, my: 2 }[scoped[1]], team: null } : { level: -1, team: null };
  }
  return { file, level: level.level, team: level.team };
}

// Ограничиваем вывод Git путями набора. Для больших списков не раздуваем командную строку.
function pathspec(files) {
  if (files.join('\0').length < 12000) return files;
  const folders = unique(files.map(file => file.split('/').slice(0, file.startsWith('context/my/') ? 3 : 2).join('/')));
  return folders.join('\0').length < 12000 ? folders : unique(files.map(file => file.split('/')[0]));
}

// Режим из Git не зависит от того, поддерживает ли рабочая ФС исполняемый бит.
function gitModes(output) {
  const modes = new Map();
  for (const line of output.toString().split('\0')) {
    if (line) modes.set(line.slice(line.indexOf('\t') + 1), line.slice(0, 6));
  }
  return modes;
}

// Сравниваем готовое дерево приёма с HEAD, индексом и рабочими файлами.
// Git сам учитывает core.filemode. В --raw -z каждая запись без переименований
// состоит из заголовка и пути, разделённых NUL. Новые файлы не конфликтуют.
function gitConflicts(git, tree, base, files) {
  const conflicts = new Map();
  const paths = pathspec(files), selected = new Set(files);
  function compare(source, ...args) {
    const absent = new Map();
    const rows = git('--literal-pathspecs', ...args, '--raw', '-z', '--no-abbrev', '--no-renames', '--diff-filter=MTDU', '--', ...paths).toString().split('\0');
    for (let i = 0; i + 1 < rows.length; i += 2) {
      const file = rows[i + 1];
      if (!selected.has(file)) continue;
      const [incoming, local, blob, localBlob, status] = rows[i].slice(1).split(' ');
      const reasons = conflicts.get(file) || [];
      // Сравнение идёт от дерева передачи. D означает, что у получателя пути нет.
      if (status === 'D') { absent.set(file, incoming); continue; }
      if (status === 'U') reasons.push(`${source}: незавершённое слияние`);
      else {
        if (incoming !== local) reasons.push(`${source}: режим Git отличается (местный ${local}, в наборе ${incoming})`);
        // Для незаписанного файла diff-index может вернуть нулевой ID. Байты сверяем ниже.
        if (blob !== localBlob && !/^0+$/.test(localBlob)) reasons.push(`${source}: другое содержимое`);
      }
      if (reasons.length) conflicts.set(file, reasons);
    }
    return absent;
  }
  const absentInHead = compare('HEAD', 'diff-tree', '-r', tree, base);
  const absentInIndex = compare('индекс', 'diff-index', '--cached', tree);
  if (process.platform !== 'win32') compare('рабочая папка', 'diff-index', tree);
  return { conflicts, absentInHead, absentInIndex };
}

// Строки содержимого набора и защита от случайной передачи чужих правок.
function plan(cwd, requested, { indexModes = true } = {}) {
  const git = repository(cwd);
  const processes = unique(requested.map(personalName));
  const dirty = new Set(
    git('status', '--porcelain', '-z').toString().split('\0').filter(Boolean)
      .map(line => line.length > 3 ? line.slice(3) : line)
      .map(item => item.replace(/\\/g, '/')),
  );
  const sources = [], excluded = [], missing = [];
  for (const name of processes) {
    const { files, required, isInput } = personalInventory(cwd, name);
    for (const file of files) {
      const found = entry(file);
      const input = found.level === 2 && isInput(file);
      if (found.level !== 2 || input) {
        const shared = found.level === 0 || found.level === 1;
        const reason = shared ? 'общая зависимость: получатель берёт свою копию'
          : input ? 'входные данные запуска' : 'путь запрещён для передачи';
        excluded.push({ process: name, path: file, reason });
        if (!shared && required.has(file)) missing.push({ process: name, path: file, reason });
        continue;
      }
      const full = inside(cwd, file);
      if (!fs.existsSync(full)) { missing.push({ process: name, path: file }); continue; }
      const stat = fs.lstatSync(full);
      if (!stat.isFile()) { missing.push({ process: name, path: file, reason: 'не обычный файл' }); continue; }
      sources.push({ process: name, path: file, mode: stat.mode & 0o111 ? '100755' : '100644', sha256: hash(fs.readFileSync(full)) });
    }
  }
  const files = unique(sources.map(item => item.path));
  if (indexModes && files.length) {
    const modes = gitModes(git('--literal-pathspecs', 'ls-files', '--stage', '-z', '--', ...pathspec(files)));
    for (const item of sources) item.mode = modes.get(item.path) || item.mode;
  }
  const paths = new Set(files);
  for (const file of dirty) if (LEFTOVER.some(folder => file.startsWith(folder + '/')) && !paths.has(file)) excluded.push({ process: null, path: file, reason: 'незафиксированный файл вне набора личных определений' });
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

function topic(value) {
  if (value === undefined) return 'personal';
  if (typeof value !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)) throw new Error('Тема передачи: строчные латинские буквы, цифры и дефис');
  return value;
}

// Набор из личной рабочей копии и набор из чужого коммита собираются одинаково.
function expand(cwd, { commit, sources, base }) {
  const git = repository(cwd);
  if (!commit) throw new Error('Нужен коммит с файлами передачи');
  const listed = new Map(git('ls-tree', '-r', '-z', commit).toString().split('\0').filter(Boolean).map(item => [item.slice(item.indexOf('\t') + 1), item]));
  if (base && listed.size !== sources.length) throw new Error('Дерево передачи не совпадает с манифестом');
  // Временный индекс в отдельном файле: рабочий индекс вызывающего остаётся нетронутым.
  const index = path.join(os.tmpdir(), `rockit-share-index-${crypto.randomUUID()}`);
  const staged = (...args) => execFileSync('git', args, {
    cwd, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 512 * 1024 * 1024, env: { ...process.env, GIT_INDEX_FILE: index },
  });
  try {
    // При приёме изменяем только пути манифеста поверх зафиксированной основы получателя.
    // Данные и права берём из дерева передачи, включая отсутствующие в рабочей папке файлы.
    staged('read-tree', base || '--empty');
    for (const item of sources) {
      const line = listed.get(item.path);
      if (!line) throw new Error('Файла нет в коммите: ' + item.path);
      const [mode, type, object] = line.slice(0, line.indexOf('\t')).split(' ');
      if (type !== 'blob' || !['100644', '100755'].includes(mode)) throw new Error('Неверный режим файла: ' + item.path);
      if (hash(git('cat-file', 'blob', object)) !== item.sha256) throw new Error('Содержимое файла не совпадает с манифестом: ' + item.path);
      staged('update-index', '--add', '--cacheinfo', `${mode},${object},${item.path}`);
    }
    return staged('write-tree').toString().trim();
  } finally {
    for (const file of [index, `${index}.lock`]) fs.rmSync(file, { force: true });
  }
}

// Печать набора в объект базы без переключения рабочей копии и без касания ветки my.
function pack(cwd, { processes, output, message } = {}) {
  const inspected = plan(cwd, processes ?? [], { indexModes: false });
  if (inspected.processes.length !== 1) throw new Error('Одна передача — одно определение; повторите команду для другого процесса');
  if (inspected.missing.length) throw new Error('Не хватает файлов набора: ' + inspected.missing.map(item => item.reason ? `${item.path} (${item.reason})` : item.path).join(', '));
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
    // Имя архива несёт дату и определение, поэтому bundle ищется по манифесту внутри.
    if (unpacking) {
      const entries = unzip(given, unpacking, names => {
        const manifest = names.find(item => /^my-share-[a-z0-9-]+\.json$/.test(item));
        if (names.length !== 2 || !manifest || !names.includes(manifest.replace(/\.json$/, '.bundle'))) {
          throw new Error('Неверный состав архива передачи. Нужны только манифест и соответствующий bundle.');
        }
      });
      const bundle = entries.find(item => item.endsWith('.bundle'));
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
  const foreign = Object.keys(manifest.files).filter(item => entry(item).level !== 2);
  if (foreign.length) throw new Error('В наборе есть файлы вне личного слоя: ' + foreign.join(', '));
  for (const name of manifest.processes) personalName(name);
  let baseReachable = true;
  try { git('cat-file', '-e', `${manifest.base}^{commit}`); }
  catch { baseReachable = false; }
  const name = manifest.processes[0];
  if (manifest.processes.length !== 1 || manifest.branch !== 'share/' + name ||
      !Object.hasOwn(manifest.files, 'processes/' + name + '/PROCESS.md')) {
    throw new Error('В манифесте нужен один личный процесс и его ветка передачи');
  }
  const target = 'share-in/' + name, publishedTo = 'refs/heads/' + target;
  if (git('for-each-ref', '--format=%(objectname)', publishedTo).toString().trim()) throw new Error(`Ветка ${target} уже существует: приём выполнен ранее; удалите её отдельным решением, если нужен повтор`);
  const base = git('rev-parse', '--verify', 'HEAD').toString().trim();
  const receiving = PREFIX + 'in/' + crypto.randomUUID();
  const sources = Object.entries(manifest.files).map(([path, sha256]) => ({ path, sha256 }));
  let tree;
  try {
    git('fetch', '--quiet', '--no-tags', '--no-write-fetch-head', file, `refs/heads/${manifest.branch}:${receiving}`);
    const incoming = git('rev-parse', '--verify', receiving).toString().trim();
    if (incoming !== manifest.head) throw new Error('Принят другой коммит, чем в манифесте');
    tree = expand(cwd, { commit: incoming, sources, base });
  } finally {
    git('update-ref', '-d', receiving);
  }
  const conflicts = [];
  const files = Object.keys(manifest.files);
  const { conflicts: differences, absentInHead, absentInIndex } = gitConflicts(git, tree, base, files);
  let trackMode;
  for (const item of files) {
    const full = inside(cwd, item);
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    const reasons = differences.get(item) || [];
    if (absentInIndex.has(item)) {
      if (!absentInHead.has(item)) reasons.push('индекс: файл удалён');
      // diff-index не видит неотслеживаемый файл. Для него сверяем режим отдельно.
      if (stat?.isFile() && process.platform !== 'win32') {
        trackMode ??= git('config', '--bool', '--default', 'true', '--get', 'core.filemode').toString().trim() === 'true';
        const local = stat.mode & 0o100 ? '100755' : '100644';
        const incoming = absentInIndex.get(item);
        if (trackMode && local !== incoming) reasons.push(`рабочая папка: режим Git отличается (местный ${local}, в наборе ${incoming})`);
      }
    } else if (!stat) reasons.push('рабочая папка: файл удалён');
    if (stat && !stat.isFile()) reasons.push('на месте файла не обычный файл');
    else if (stat && hash(fs.readFileSync(full)) !== manifest.files[item]) reasons.push('файл уже есть с другим содержимым');
    if (reasons.length) conflicts.push({ path: item, reason: reasons.join(', ') });
  }
  const picked = git('commit-tree', tree, '-p', base, '-m', message ?? `share-in: ${name}`).toString().trim();
  git('update-ref', publishedTo, picked, '');
  return {
    processes: manifest.processes,
    head: commit,
    base: manifest.base,
    baseReachable,
    files,
    conflicts,
    branch: target,
    publishedTo,
    summary: conflicts.length ? 'Есть совпадающие пути: разберите файлы вручную' : 'Набор принят в отдельную ветку',
    next: [
      ...(baseReachable ? [] : ['Основа набора не совпадает с копией: сначала сравните общие зависимости вручную']),
      'Передавайте пути в Git отдельными аргументами без оболочки. Для полного просмотра используйте git show с аргументом ' + publishedTo + ':<путь>',
      ...(conflicts.length ? ['Совпадающие пути сохраните под другим именем или откажитесь от приёма'] : ['После согласования переноса передайте git аргументы --literal-pathspecs, restore, --source=' + publishedTo + ', -- и выбранные пути']),
      'После переноса в рабочую копию настройте личные параметры и проверьте процесс без запуска кода командой node tools/kit.js definition inspect --process <фактическое имя>',
    ],
  };
}

const USAGE = {
  'share-plan': 'node tools/kit.js share-plan --process <my-имя> [--process <my-имя>]',
  'share-pack': 'node tools/kit.js share-pack --process <my-имя> [--output <папка>] [--message <текст>] | --stdin',
  'share-apply': 'node tools/kit.js share-apply <файл.zip|файл.bundle> | --stdin',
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
