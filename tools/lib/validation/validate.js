#!/usr/bin/env node
// Валидатор сущностей RocKit. Node.js 22 или новее, без зависимостей, CommonJS.
//
// Запуск:
//   node tools/kit.js check                 проверить всё
//   node tools/kit.js check --only outputs  одну сущность (имена — в RULES внизу)
//   node tools/kit.js check --json          вывод для машин
//   node tools/kit.js check --root <папка>  другой корень (для тестов)
//   node tools/kit.js check --team <код>    команда для рабочей ветки команды
//   node tools/kit.js check --level <уровень> уровень явно: master | team | my (team — с --team)
//   node tools/kit.js check --process <имя> проверка перед запуском: только значения
//                                          конфига, на которые ссылается процесс
//
// Уровень иначе берётся из имени ветки, включая рабочие места переноса
// promote/master/<тема> и promote/team-<код>/<тема>.
//
// Уровни: ОШИБКА — нарушено принятое правило этапа 1, код выхода 1.
//         ВНИМАНИЕ — поле или правило из будущих пунктов, код выхода не меняет.
// Владение и имена: docs/ownership.md; раскладка: docs/structure.md; форматы: инструкции примеров у владельцев.

'use strict';

const fs = require('fs');
const path = require('path');
const { processModel, parameter, NAME } = require('../entities/process-model');
const { execFileSync } = require('child_process');
const { SETTINGS_FILE, clientBlocksOnlyEdit, worktreeModeMatchesTree } = require('../config/gigacode-settings');
const { inside } = require('../core/safe-path');
const { branchBase } = require('../git/branch-base');

// ---------- аргументы и корень ----------

const args = process.argv.slice(2);
const opt = { json: false, only: null, root: null, team: null, process: null, level: null, demo: false, params: null };
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--demo') opt.demo = true;
  else if (args[i] === '--params') opt.params = args[++i];
  else if (args[i] === '--json') opt.json = true;
  else if (args[i] === '--only') opt.only = args[++i];
  else if (args[i] === '--process') opt.process = args[++i];
  else if (args[i].startsWith('--process=')) opt.process = args[i].slice(10);
  else if (args[i] === '--root') opt.root = args[++i];
  else if (args[i] === '--team') opt.team = args[++i];
  else if (args[i].startsWith('--team=')) opt.team = args[i].slice(7);
  else if (args[i] === '--level') opt.level = args[++i];
  else if (args[i].startsWith('--level=')) opt.level = args[i].slice(8);
  else { console.error(`Неизвестный аргумент: ${args[i]}`); process.exit(2); }
}

for (const flag of ['--only', '--process', '--root', '--team', '--level', '--params']) {
  const i = args.indexOf(flag);
  if (i >= 0 && (!args[i + 1] || args[i + 1].startsWith('--'))) { console.error(`Нужно значение ${flag}`); process.exit(2); }
}
if ((opt.demo || opt.params) && !opt.process) { console.error('--demo/--params требуют --process'); process.exit(2); }

// Зависший git (замоканный индекс, сетевая ФС, credential-промпт) вешает проверку навсегда,
// а правила читают деревья целиком: обрыв по времени и явный предел вывода вместо ожидания.
const GIT_TIMEOUT_MS = 30000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

function git(argv, cwd) {
  try {
    return execFileSync('git', argv, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER }).trim();
  } catch (e) {
    return null;
  }
}

function findRoot() {
  if (opt.root) return path.resolve(opt.root);
  try {
    return require('../core/paths').root();
  } catch (e) { throw new Error('Не найден корень Git: передайте --root <папка>'); }
}

const ROOT = findRoot();

const { runFolderParts } = require('../core/paths');

const issues = [];
function report(level, entity, file, line, msg) {
  issues.push({ level, entity, file: file ? path.relative(ROOT, file).split(path.sep).join('/') || '.' : '.', line: line || 0, msg });
}
const E = (entity, file, line, msg) => report('E', entity, file, line, msg);
const W = (entity, file, line, msg) => report('W', entity, file, line, msg);
function definitionErrors(error,fallback){
  if(error.issues)for(const issue of error.issues)E('процесс',path.join(ROOT,issue.file),issue.line,issue.msg);
  else E('процесс',fallback,0,error.message);
}

// ---------- общие помощники ----------

const exists = (p) => fs.existsSync(p);
const isDir = (p) => exists(p) && fs.statSync(p).isDirectory();
const read = (p) => fs.readFileSync(p, 'utf8');
const ls = (p) => (isDir(p) ? fs.readdirSync(p) : []);
const lines = (text) => text.split(/\r?\n/);

// Один снимок содержимого на проход проверки: правила «секреты» и «имена серверов» обходят
// одни и те же каталоги, без кэша дерево читалось дважды (147 файлов только у серверов).
// Кэш живёт ровно одну проверку — процесс проверки одноразовый.
const textCache = new Map();
function fileText(p) {
  if (!textCache.has(p)) {
    let value = null;
    try { value = read(p); } catch (e) { value = null; }
    textCache.set(p, value);
  }
  return textCache.get(p);
}
const lineCache = new Map();
function fileLines(p) {
  const text = fileText(p);
  if (text === null) return null;
  if (!lineCache.has(p)) lineCache.set(p, lines(text));
  return lineCache.get(p);
}

const SECRET_REF = /^(?:Bearer )?\$secret:[\w.-]+\/[\w.-]+$/;
const ACCESS_KEY = /(token|password|passwd|secret|api[-_]?key|authorization|auth)/i;

// ---------- шапка (frontmatter) ----------
// Подмножество YAML: key: value, key: [a, b], key: { … } (строкой),
// вложенные блоки по отступу, списки «- элемент».

const { parseFrontmatter } = require('../core/markdown');

const asList = (v) => (Array.isArray(v) ? v : v ? [v] : []);

// ---------- ветка и уровни ----------

// Уровень берётся из имени ветки: master/master-* — общий, team-<код> — командный,
// my — личный. Рабочее место переноса promote/master/<тема> — общий,
// promote/team-<код>/<тема> — командный: уровень называют по имени.
// Рабочая ветка команды (ответвлена от team-<код>, имя другое) команду
// не называет: её берут из --team или из конфигурации master/team/my.
function normalizeBranch(branch) {
  if (!branch) return { branch, base: branch, promote: false };
  if (!branch.startsWith('promote/')) return { branch, base: branch, promote: false };
  const rest = branch.slice('promote/'.length);
  const base = rest.startsWith('team-') ? rest.split('/')[0] : 'master';
  return { branch, base, promote: true };
}

// --level задаёт уровень явно, если имя ветки его не выражает: master и my — сами по
// себе, team — вместе с командой из --team (без неё уровень команды не проверить).
function levelOverride() {
  if (!opt.level) return null;
  if (!['master', 'team', 'my'].includes(opt.level)) {
    console.error(`[validate] неизвестный --level «${opt.level}»: master | team | my`);
    process.exit(2);
  }
  if (opt.level === 'team' && !opt.team) {
    console.error('[validate] для уровня команды нужен --team <код>');
    process.exit(2);
  }
  return { base: opt.level === 'team' ? `team-${opt.team}` : opt.level, level: opt.level };
}

// Уровень и команда известны из аргументов и одного снимка ветки: правила спрашивают их
// много раз за проход, а за вопросом стоит `rev-parse`, иногда дерево `origin/...` и чтение
// настроек. Пересчёт давал бы разные ответы внутри одной проверки, если ветку переключат.
let branchCache;
function branchInfo() {
  if (branchCache === undefined) branchCache = computeBranchInfo();
  return branchCache;
}

function computeBranchInfo() {
  const raw = git(['rev-parse', '--abbrev-ref', 'HEAD'], ROOT);
  const own = levelOverride();
  const { branch, base, promote } = own
    ? { branch: raw, base: own.base, promote: false }
    : normalizeBranch(raw);
  let team = opt.team || (/^team-[a-z0-9]+$/.test(base || '') ? base.slice(5) : null);
  // Команду называют --team и настройки master/team/my. Из имени
  // рабочего места переноса — когда она в имени, иначе из ветки, когда та точно
  // командная: <код>-work или origin/team-<код> есть.
  if (!team && promote && base !== branch && base.startsWith('team-')) team = base.slice('team-'.length);
  if (!team && base && base.startsWith('team-') && base.endsWith('-work')) {
    const code = base.slice(5, -5);
    if (treeSet(`origin/team-${code}`)) team = code;
  }
  if(!team&&base!=='master'&&!(base||'').startsWith('master-')){
    try{team=require('../config/config').loadConfig(ROOT).teamId;}catch{}
  }
  return { branch, base, promote, team: team && team !== 'none' ? team : null };
}

// Ветка команды без имени команды: файлы уровня с префиксом проверить нечем.
// Личный уровень — ровно ветка my: ветки my-<что-то> называются так же, как личные
// файлы, и за личный уровень их принимать нельзя.
function teamUnknown() {
  const { branch, base, team } = branchInfo();
  return base && base !== 'master' && base !== 'my' && !base.startsWith('master-') && !team;
}

function treeSet(ref) {
  const out = git(['ls-tree', '-r', '-z', '--name-only', ref], ROOT);
  return out === null ? null : new Set(out.split('\0').filter(Boolean));
}

// Элемент уровня: processes/x/PROCESS.md, actions/x, adapters/x/ADAPTER.md, context/x/CONTEXT.md,
// processes/x/fixture.json, .gigacode/skills/x
function levelItems() {
  const items = [];
  const add = (dir, kind) => {
    for (const n of ls(path.join(ROOT, dir))) {
      if (['EXAMPLE.md', 'CATALOG.md', 'README.md', 'core'].includes(n)) continue;
      const full = path.join(ROOT, dir, n);
      if (kind === 'dir' && !isDir(full)) continue;
      if (kind === 'file' && isDir(full)) continue;
      items.push({ rel: `${dir}/${n}`, name: n });
    }
  };
  add('processes', 'dir');
  add('actions', 'dir');
  add('adapters', 'dir');
  for(const level of ['master','team','my'])for(const topic of ls(path.join(ROOT,'context',level)))if(topic!=='example'&&isDir(path.join(ROOT,'context',level,topic)))items.push({rel:`context/${level}/${topic}`,name:topic,contextLevel:level});
  add('.gigacode/skills', 'dir');
  for (const action of ls(path.join(ROOT, 'actions'))) for (const folder of ['queries', 'templates', 'rules']) {
    for (const name of ls(path.join(ROOT, 'actions', action, folder))) items.push({ rel: `actions/${action}/${folder}/${name}`, name });
  }
  return items;
}

function worktreeEntry(relative, directories, normalizeName) {
  const segments = relative.split('/');
  let file = ROOT;
  for (const [index, segment] of segments.entries()) {
    if (!directories.has(file)) {
      directories.set(file, new Set(fs.readdirSync(file).map(normalizeName)));
    }
    if (!directories.get(file).has(normalizeName(segment))) return undefined;
    file = path.join(file, segment);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (index === segments.length - 1) return stat;
    if (!stat?.isDirectory()) return undefined;
  }
}

function ruleLevels() {
  const { branch, base, team } = branchInfo();
  if (!branch) { W('уровни', null, 0, 'не git-папка: проверка префиксов пропущена'); return; }
  // Имени ветки достаточно, чтобы отличить общий уровень от своего; без origin
  // (локальная работа, свежий клон без fetch) префиксы всё равно проверяются.
  if (base === 'master' || base.startsWith('master-')) {
    for (const it of levelItems()) {
      if (it.contextLevel?it.contextLevel!=='master':/^(my-|team-)/.test(it.name)) E('уровни', path.join(ROOT, it.rel), 0, 'файл личного или командного уровня в общей ветке');
    }
    return;
  }
  // Личный уровень — только ветка my; рабочая ветка команды (имя не team-<код>)
  // личной не является, иначе все её файлы требовали бы префикс my-.
  // Префикс командного файла — имя ветки целиком: в ветке team-sws это team-sws-.
  const isMine = base === 'my';
  const own = isMine ? 'my-' : team ? `team-${team}-` : null;
  if (!own) return; // команда не названа: об этом уже сказано в раскладке
  const { base: localBase, invalid } = branch === base && /^(my|team-[a-z0-9]+)$/.test(branch)
    ? branchBase((...args) => git(args, ROOT), branch) : { base: null, invalid: false };
  if (invalid) {
    E('уровни', null, 0, 'не удалось подтвердить исходное основание ветки'); return;
  }
  const inherited = new Map();
  if (localBase !== null) {
    const files = treeSet(localBase);
    if (!files) { E('уровни', null, 0, 'не удалось прочитать основание ветки'); return; }
    for (const file of files) inherited.set(file, localBase);
  }
  const master = treeSet('origin/master');
  if (!master && localBase === null) { W('уровни', null, 0, 'нет origin/master и подтверждённого основания ветки: владение файлами не проверено'); return; }
  const teamSet = team ? treeSet(`origin/team-${team}`) : null;

  // Incorporate upstream changes only after they have reached this checkout.
  function incorporate(ref, skip) {
    const baseline = git(['merge-base', 'HEAD', ref], ROOT);
    if (!baseline) return;
    const previous = localBase && git(['merge-base', localBase, baseline], ROOT);
    if (previous === baseline) return;
    const files = treeSet(baseline);
    if (!files) { E('уровни', null, 0, 'не удалось прочитать дерево ' + ref); return; }
    let paths = files;
    if (previous) {
      const changed = git(['diff', '--name-only', '--no-renames', '-z', previous, baseline, '--'], ROOT);
      if (changed === null) { E('уровни', null, 0, 'не удалось сравнить основание с ' + ref); return; }
      paths = changed.split('\0').filter(Boolean);
    }
    for (const file of paths) {
      if (skip?.has(file)) continue;
      if (files.has(file)) inherited.set(file, baseline);
      else inherited.delete(file);
    }
  }
  if (master) incorporate('origin/master');
  if (isMine && teamSet) incorporate(`origin/team-${team}`, master);

  // On case-insensitive file systems, lstat also resolves a differently spelled path.
  const directories = new Map();
  const precompose = process.platform === 'darwin' && git(['config', '--bool', 'core.precomposeUnicode'], ROOT) === 'true';
  const normalizeName = precompose ? name => name.normalize('NFC') : name => name;

  // Personal client permissions may still vary across checkouts.
  for (const [rel, baseline] of inherited) {
    const file=path.join(ROOT,rel),stat=worktreeEntry(rel,directories,normalizeName);
    const expected=git(['rev-parse',`${baseline}:${rel}`],ROOT);
    const raw=stat?.isFile()&&!stat.isSymbolicLink()?git(['hash-object','--no-filters','--',rel],ROOT):null;
    const actual=raw===expected?raw:stat?.isFile()&&!stat.isSymbolicLink()?git(['hash-object','--path',rel,'--',rel],ROOT):null;
    const entry=git(['ls-tree',baseline,'--',rel],ROOT),mode=entry?.split(' ')[0];
    // Инвариант поставки: наследуемый конфигурационный файл подключений несётся `100644`. При `100755`
    // сверка режима исполнителя была бы ложной в копиях, где этот бит не хранится, и льгота на блоки
    // клиента терялась бы там навсегда.
    if(rel===SETTINGS_FILE&&mode&&mode!=='100644')E('уровни',file,0,'унаследованный конфигурационный файл подключений должен несть режим 100644; иначе льгота на блоки клиента недоступна в копиях без прав исполнителя');
    const sameMode=worktreeModeMatchesTree(stat,mode);
    const localClientSettings=rel===SETTINGS_FILE&&actual!==null&&actual!==expected&&clientBlocksOnlyEdit(
      {treeMode:mode,stat,cwd:ROOT,file:rel,beforeText:git(['show',`${baseline}:${rel}`],ROOT),afterText:read(inside(ROOT,rel))}
    );
    if(!sameMode||actual!==expected&&!localClientSettings)E('уровни',file,0,'унаследованный файл изменён или удалён; создайте свой вариант с префиксом');
  }

  const upstreamPaths = new Set([...(master || []), ...(isMine && teamSet ? teamSet : [])]);
  const copiedPaths = [];
  for (const rel of upstreamPaths) {
    if (inherited.has(rel)) continue;
    const stat = worktreeEntry(rel, directories, normalizeName);
    if (!stat || stat.isDirectory()) continue;
    E('уровни', path.join(ROOT, rel), 0, 'общий или командный файл перенесён без исходного коммита; включите его через обновление ветки');
    copiedPaths.push(rel);
  }

  const inheritedPaths = localBase === null ? [...master, ...(teamSet || [])] : [...inherited.keys(), ...copiedPaths];
  for (const it of levelItems()) {
    if (inheritedPaths.some(p => p === it.rel || p.startsWith(it.rel + '/'))) continue;
    const file = path.join(ROOT, it.rel);
    if(it.contextLevel){if(it.contextLevel!==(isMine?'my':'team'))E('уровни',file,0,'новый контекст должен принадлежать уровню текущей ветки');continue;}
    if (!it.name.startsWith(own)) {
      E('уровни', file, 0, isMine
        ? 'в личной ветке новый файл должен начинаться с my-'
        : `в командной ветке новый файл должен начинаться с ${own}`);
    }
  }
}

// ---------- раскладка репозитория ----------

function ruleLayout() {
  for (const dir of ['fixtures', 'config/fixtures']) {
    if (exists(path.join(ROOT, dir))) E('раскладка', path.join(ROOT, dir), 0, 'данные должны лежать рядом с процессом или действием; тестовый код — в tests/');
  }
  // -z: без кавычек и экранирования кириллицы в именах
  const tracked = (git(['ls-files', '-z'], ROOT) || '').split('\0').filter(Boolean);
  const bad = [
    [/^(system|team|user)\//, 'папки system/, team/, user/ устарели'],
    [/^[^/]+\.local\.json$/, 'локальные настройки хранятся в config/my/config.json'],
    [/^[^/]* [^/]*\//, 'личные папки с пробелами в корне не переносятся в общий репозиторий'],
    [/^gigacode-extension\.json$/, 'gigacode-extension.json в корне не используется'],
    [/(^|\/)CODEOWNERS$/, 'CODEOWNERS не используется'],
    [/^\.gigacode\/\.env$/, '.gigacode/.env не используется: доступ через $secret:'],
    [/^outputs\//, 'данные человека (outputs/) попали в git'],
    [/^\.history\//, 'данные человека (.history/) попали в git'],
  ];
  for (const f of tracked) for (const [re, msg] of bad) if (re.test(f)) E('раскладка', path.join(ROOT, f), 0, msg);

  for (const n of ['.runs', 'runs', 'trace.jsonl', 'run.md']) {
    if (exists(path.join(ROOT, n))) E('раскладка', path.join(ROOT, n), 0, 'в корне не должно быть: результаты и прогоны лежат в outputs/<имя>/');
  }
  const { branch, base } = branchInfo();
  if (teamUnknown()) {
    W('уровни', null, 0, `ветка «${branch}» не называет команду: файлы уровня с префиксом не проверить, передайте --team <код> или настройте выбранную команду в config/my/config.json`);
  }
  // Новое и прежнее размещение сохраняют владельца: личные файлы не уезжают в team/master.
  const sharedDoc=(f)=>/(^|\/)(README\.md|EXAMPLE\.json)$/.test(f);
  const teamBranch=(base||'').startsWith('team-'),commonBranch=base==='master'||(base||'').startsWith('master-');
  for(const f of tracked){
    if(sharedDoc(f))continue;
    const processLevel=require('../config/process-settings').levelOf(f);
    if(processLevel==='my'&&(commonBranch||teamBranch))E('раскладка',path.join(ROOT,f),0,'личные настройки процесса не переносятся в общий и командный уровни');
    if(processLevel==='team'&&commonBranch)E('раскладка',path.join(ROOT,f),0,'командные настройки процесса не переносятся в master');
    if(f.startsWith('config/my/')&&(commonBranch||teamBranch))E('раскладка',path.join(ROOT,f),0,teamBranch&&f==='config/my/config.json'?'личный конфиг не переносится в team':'личные настройки не переносятся в общий и командный уровни');
    if(f.startsWith('config/team/')&&commonBranch)E('раскладка',path.join(ROOT,f),0,'в master нет реальных настроек team/my');
  }

  const gi = path.join(ROOT, '.gitignore');
  if (!exists(gi)) { E('раскладка', gi, 0, 'нет .gitignore'); return; }
  const g = lines(read(gi)).map((l) => l.trim());
  for (const need of ['/outputs/', '/.history/']) if (!g.includes(need)) E('раскладка', gi, 0, `нет строки ${need}`);
  if (!g.includes('.runs/')) W('раскладка', gi, 0, 'нет строки .runs/ (прежние локальные прогоны)');

  // Team identity belongs to the team config.
  if((branch||'').startsWith('team-')&&!exists(path.join(ROOT,'config/team/config.json')))E('раскладка',path.join(ROOT,'config/team/config.json'),0,'в командной ветке нет настроек team');
}

// ---------- скиллы ----------

function ruleSkills() {
  const dir = path.join(ROOT, '.gigacode/skills');
  for (const name of ls(dir)) {
    const sdir = path.join(dir, name);
    if (!isDir(sdir)) continue;
    const file = path.join(sdir, 'SKILL.md');
    if (!exists(file)) {
      const nested = ls(sdir).some((n) => exists(path.join(sdir, n, 'SKILL.md')));
      E('скилл', sdir, 0, nested ? 'вложенный скилл: GigaCode их не видит, кладите плоско' : 'нет SKILL.md');
      continue;
    }
    if (!/^(rk-|my-|[a-z0-9]+-)/.test(name)) E('скилл', file, 0, 'имя скилла: rk-*, <код>-* или my-*');
    const text = read(file);
    const fm = parseFrontmatter(text);
    if (!fm.data) { E('скилл', file, 1, 'нет шапки --- name/description ---'); continue; }
    if (fm.data.name !== name) E('скилл', file, 2, `name «${fm.data.name || ''}» не совпадает с папкой «${name}»`);
    const desc = String(fm.data.description || '');
    if (!desc) E('скилл', file, 2, 'нет description');
    else {
      // Отбор скилла строится по репликам человека: без них описание не сопоставить с поручением.
      if (!/«[^»]{3,}»/.test(desc)) W('скилл', file, 2, 'в description нет ни одной реплики человека — скилл плохо отбирается');
      if (desc.length > 500) W('скилл', file, 2, `description длиннее 500 символов (${desc.length}): сигнал отбора размывается`);
    }
  }

  // Карта правил — путь к скиллу для обычного поручения: скилл вне карты агент не отберёт,
  // а ссылка карты на несуществующую папку уводит в никуда.
  const guide = path.join(ROOT, 'GIGACODE.md');
  if (exists(guide)) {
    const rows = lines(read(guide));
    const from = rows.findIndex((l) => l.startsWith('## Карта скиллов'));
    if (from >= 0) {
      let to = rows.findIndex((l, i) => i > from && l.startsWith('## '));
      if (to < 0) to = rows.length;
      const linked = new Set();
      const said = new Map();
      for (let i = from + 1; i < to; i++) {
        const row = rows[i];
        if (!row.startsWith('|')) continue;
        for (const [, target] of row.matchAll(/\[[^\]]+\]\(([^)\s]+\/SKILL\.md)(?:#[^)\s]+)?\)/g)) {
          const name = path.posix.basename(path.posix.dirname(target));
          const file = path.resolve(ROOT, target);
          if (path.isAbsolute(target) || file !== path.join(dir, name, 'SKILL.md') ||
              !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
            E('скилл', guide, i + 1, `карта ведёт на несуществующий скилл ${name}: ${target}`);
            continue;
          }
          linked.add(name);
        }
        for (const m of (row.split('|')[1] || '').matchAll(/«([^»]{3,})»/g)) {
          const phrase = m[1].trim();
          if (said.has(phrase)) W('скилл', guide, i + 1, `реплика «${phrase}» уже есть в строке ${said.get(phrase)}: отбор становится неоднозначным`);
          else said.set(phrase, i + 1);
        }
      }
      for (const name of ls(dir)) {
        if (!isDir(path.join(dir, name))) continue;
        if (linked.has(name)) continue;
        if (name.startsWith('rk-')) E('скилл', guide, from + 1, `скилл ${name} не назван ни в одной строке карты — агент его не отберёт`);
        else W('скилл', guide, from + 1, `скилл ${name} не назван ни в одной строке карты`);
      }
    }
  }
  const commands=require('../../kit').commands;
  function inspect(file){
    lines(read(file)).forEach((row,index)=>{
      for(const match of row.matchAll(/\bnode\s+['"]?(tools\/[A-Za-z0-9_./-]+)['"]?(?:\s+([a-z][a-z-]*))?/g)){
        if(match[1]!=='tools/kit.js')E('команды инструкций',file,index+1,'используйте публичный node tools/kit.js вместо '+match[1]);
        else if(match[2]&&!Object.hasOwn(commands,match[2])&&match[2]!=='help')E('команды инструкций',file,index+1,'неизвестная публичная команда '+match[2]);
      }
    });
  }
  function walk(folder){for(const name of ls(folder)){const file=path.join(folder,name);if(isDir(file))walk(file);else if(name.endsWith('.md'))inspect(file);}}
  for(const rel of ['.gigacode/skills','.gigacode/references'])walk(path.join(ROOT,rel));
  if(exists(path.join(ROOT,'GIGACODE.md')))inspect(path.join(ROOT,'GIGACODE.md'));
}

// ---------- процессы ----------

// Шаги процесса — по одному месту для двух правил: «процесс» и предпусковая проверка.
// В разделе «## Шаги» подраздел «### <шаг>» даёт действие маркером списка
// «- действие» / «- процесс», а строка нумерованного списка «1. <действие>» — шаг сразу.
// Строки «- параметры:» внутри подраздела нужны сбору ссылок на поля конфига.
function ruleProcesses() {
  const dir = path.join(ROOT, 'processes');
  for (const n of ls(dir)) {
    if (['EXAMPLE.md', 'README.md', 'CATALOG.md'].includes(n)) continue;
    const file = path.join(dir, n, 'PROCESS.md');
    if (!isDir(path.join(dir, n))) { E('процесс', path.join(dir, n), 0, 'процесс должен лежать в отдельной папке'); continue; }
    if (!exists(file)) { E('процесс', file, 0, 'папка без определения процесса PROCESS.md'); continue; }
    const base = n;
    const text = read(file);
    const fm = parseFrontmatter(text);
    if (fm.error) { E('процесс', file, 1, fm.error); continue; }
    if (!fm.data) { E('процесс', file, 1, 'нет шапки-манифеста --- … ---'); continue; }
    let model;
    try { model = require('../entities/process-definition').validateDefinition(ROOT, base); }
    catch (error) { definitionErrors(error,file); continue; }
    const d = model.data;
    if (String(d.description).length > 400) W('процесс', file, 2, 'description длиннее 400 символов');
    if (d.examples && (asList(d.examples).length < 2 || asList(d.examples).length > 5)) W('процесс', file, 2, 'examples: нужно от 2 до 5');
    if (d.status === 'устарел' && !d.replaced_by) W('процесс', file, 2, 'устаревший процесс без replaced_by');
  }
}

// ---------- действия ----------

function ruleActions() {
  const dir = path.join(ROOT, 'actions');
  for (const name of ls(dir)) {
    const adir = path.join(dir, name);
    if (!isDir(adir)) continue;
    const file = path.join(adir, 'ACTION.md');
    if (!exists(file)) { E('действие', adir, 0, 'нет ACTION.md'); continue; }
    if (exists(path.join(adir, 'SKILL.md'))) E('действие', adir, 0, 'действие оформлено как скилл (SKILL.md)');
    const text = read(file);
    if (text.includes('.gigacode/skills')) E('действие', file, 0, 'действие ссылается на скиллы: шаг не кладётся в .gigacode/skills');
    const fm = parseFrontmatter(text);
    if (!fm.data) { E('действие', file, 1, 'нет шапки --- … ---'); continue; }
    const d = fm.data;
    if (d.name !== name) E('действие', file, 2, `name «${d.name || ''}» не совпадает с папкой «${name}»`);
    const desc = String(d.description || d['описание'] || '');
    if (!desc) E('действие', file, 2, 'нет description (что делает действие)');
    if (!d.kind) E('действие', file, 2, 'нет kind');
    else if (!['source', 'transform', 'act'].includes(String(d.kind))) E('действие', file, 2, `kind должен быть source | transform | act (найдено: ${d.kind})`);
    if (!d.consumes) E('действие', file, 2, 'нет consumes (что принимает)');
    if (!d.produces) E('действие', file, 2, 'нет produces (что отдаёт)');
    else if (typeof d.produces !== 'object' || Array.isArray(d.produces) || Object.keys(d.produces).length !== 1 || Object.entries(d.produces).some(([key,value])=>!NAME.test(key)||typeof value!=='string'||!value.trim())) E('действие', file, 2, 'атомарное действие объявляет один именованный результат с описанием');
    for (const key of ['artifacts','params']) {
      const list=d.consumes?.[key];
      if (!Array.isArray(list)||list.some(value=>typeof value!=='string'||!value)||new Set(list).size!==list.length) E('действие', file, 2, `consumes.${key}: нужен список уникальных входов`);
    }

    try { const meta=require('../entities/process-dependencies').action(ROOT,name); for(const ref of Object.values(meta.contracts))if(ref.startsWith('contracts/'))require('../contracts/value-contract').loadContract(ROOT,`actions/${name}/${ref}`); } catch(error) { E('контракт',file,0,error.message); }

    if(d.runtime){try{require('../actions/action-runtime').runtime(ROOT,name,d);}catch(error){E('действие',file,0,error.message);}}
    for(const ref of d.requiresFiles||[])if(!exists(path.join(ROOT,ref)))E('действие',file,0,`нет объявленного файла ${ref}`);

    if (d.kind === 'transform' && !/^none(?: |$)/.test(String(d.adapter))) E('действие', file, 2, 'transform не имеет сетевого adapter');
    if (d.kind === 'source' && (!d.adapter || /^none(?: |$)/.test(String(d.adapter)))) E('действие', file, 2, 'source требует сетевое подключение');
    if (d.kind === 'act' && (!d.adapter || /^none(?: |$)/.test(String(d.adapter)))) E('действие', file, 2, 'act требует существующее подключение, черновик — transform');

    // ссылки на свои файлы — относительно папки действия
    lines(text).forEach((l, i) => {
      // Shell examples run from the repository root; ordinary resource links stay owner-relative.
      const resourceText = l.replace(new RegExp(`\\bnode actions/${name}/scripts/[a-z0-9.-]+\\.js\\b`, 'g'), '');
      if (i >= fm.bodyLine - 1 && resourceText.includes(`actions/${name}/`)) W('действие', file, i + 1, `ссылка от корня: пишите путь относительно папки действия, без actions/${name}/`);
      const re = /(?:^|[\s`(«"'])((?:templates|queries|rules)\/[^\s`'")»,;]+)/g;
      let m;
      while ((m = re.exec(l))) {
        const ref = m[1].replace(/[.:]+$/, '');
        if (ref.includes('<') || ref.includes('$') || ref.endsWith('/')) continue;
        if (!exists(path.join(adir, ref))) E('действие', file, i + 1, `нет файла ${ref} в папке действия`);
      }
    });
  }
}

// ---------- подключения ----------

function ruleAdapters() {
  for (const n of ls(path.join(ROOT, 'adapters'))) {
    if (['EXAMPLE.md', 'README.md'].includes(n)) continue;
    const file = path.join(ROOT, 'adapters', n, 'ADAPTER.md');
    if (!isDir(path.join(ROOT, 'adapters', n)) || !exists(file)) { E('подключение', file, 0, 'адаптер должен лежать в папке с ADAPTER.md'); continue; }
    const text = read(file);
    if (!/MCP-сервер/i.test(text)) E('подключение', file, 0, 'нет строки «MCP-сервер: …»');
    if (!/Операции/i.test(text)) W('подключение', file, 0, 'нет раздела «Операции»');
    if (!/Пробный прогон/i.test(text)) W('подключение', file, 0, 'нет описания пробного прогона');
  }
}

function loadJson(entity, file) {
  try { return JSON.parse(read(file)); } catch (e) { E(entity, file, 0, `неверный JSON: ${e.message}`); return null; }
}

function walkStrings(obj, fn, key = '', trail = '') {
  if (typeof obj === 'string') return fn(key, obj, trail);
  if (Array.isArray(obj)) return obj.forEach((v, i) => walkStrings(v, fn, key, `${trail}[${i}]`));
  if (obj && typeof obj === 'object') for (const [k, v] of Object.entries(obj)) walkStrings(v, fn, k, trail ? `${trail}.${k}` : k);
}

const isTodo = (v) => /^TODO(?::|$)/i.test(String(v));

// Запись конфига указывает адаптер путём шаблона (adapters/TODO/ADAPTER.md) или именем
// системы (jira); и то и другое сводится к файлу adapters/<имя>/ADAPTER.md.
const adapterName = (ref) => String(ref).trim().replace(/^adapters\//, '').replace(/\/ADAPTER\.md$/, '');
const adapterFile = (ref) => path.join(ROOT, 'adapters', adapterName(ref), 'ADAPTER.md');

// Справочник алиасов систем и карта привязок: по ним проверяется mcpServer в записях конфига.
// Проектный .gigacode/settings.json нужен только тому имени, которое разрешилось в секцию поставки.
function serviceBinding(mcpServer, level = null) {
  const j = currentConfig();
  if (!j) return null;
  try { return require('../config/config').resolveService(j, String(mcpServer), undefined, { level }); } catch (error) { return { error: error.message }; }
}

let configCache;
function currentConfig(){
 if(configCache!==undefined)return configCache;
 try{configCache=require('../config/config').loadConfig(ROOT);}catch(error){E('настройки',path.join(ROOT,'config'),0,error.message);configCache=null;}
 return configCache;
}

// Имена секций клиента: нужны, чтобы отличить «привязан к секции поставки» от «привязан лично».
let serversCache;
function declaredServers() {
  if (serversCache !== undefined) return serversCache;
  const file = path.join(ROOT, '.gigacode/settings.json');
  if (!exists(file)) { serversCache = null; return null; }
  let j;
  try { j = JSON.parse(read(file)); } catch (e) { serversCache = null; return null; }
  const servers = j && j.mcpServers && typeof j.mcpServers === 'object' ? Object.keys(j.mcpServers) : [];
  serversCache = servers.length ? new Set(servers) : null;
  return serversCache;
}

function ruleSources() {
  for(const rel of ['config/team/EXAMPLE.json','config/my/EXAMPLE.json','config/master/config.json']){
    const file=path.join(ROOT,rel);if(!exists(file))E('настройки',file,0,'нет примера/общих defaults');else loadJson('настройки',file);
  }
  const file=path.join(ROOT,'config'),j=currentConfig();if(!j)return;
  if(!j.files.some(file=>['config/team/config.json','config/my/config.json'].includes(file)))return;
  const selectedTeam=branchInfo().team;if(j.team&&selectedTeam&&j.team.id!==selectedTeam)E('настройки',file,0,'team.id не совпадает с командой ветки');
  const ids = new Set();
  const stores = storeEntries(j);
  stores.forEach(([where, s], i) => {
    const at = `${where}[${i}]`;
    if (!s || typeof s !== 'object') { E('настройки команды', file, 0, `${at}: запись должна быть объектом`); return; }
    if (!s.id) E('настройки команды', file, 0, `${at}: нет id`);
    else if (ids.has(s.id)) E('настройки команды', file, 0, `${at}: повтор id ${s.id}`);
    else ids.add(s.id);
    // Наличие файла подключения проверяет ruleConnections: одна ошибка на запись.
    if (!s.adapter) E('настройки команды', file, 0, `${at}: нет adapter`);
    if (s.kind && !isTodo(s.kind) && !/^[\w.-]+$/.test(String(s.kind))) {
      E('настройки команды', file, 0, `${at}: kind — тип системы (jira, bitbucket-server), а не описание`);
    }
    if (!s.mcpServer) E('настройки команды', file, 0, `${at}: нет mcpServer`);
    // Значение mcpServer — алиас из mcpServersAlias или имя поднятого сервера. Алиас резолвится
    // настройкой и переносим; имя сервера действует только там, где такой сервер поднят.
    else if (!isTodo(s.mcpServer)) {
      const level = j.origins?.[s.id] || null;
      const binding = serviceBinding(s.mcpServer, level), settingsServers = declaredServers();
      if (binding && binding.error) E('настройки команды', file, 0, `${at}: ${binding.error}`);
      else if (binding && binding.literal) W('настройки команды', file, 0, `${at}: «${binding.server}» — имя поднятого сервера${level ? ' в config/' + level : ''}, а не алиас: на другой машине он может отсутствовать${require('../config/config').similarAliases(String(s.mcpServer), Object.keys(j.mcpServersAlias || {}))}; надёжнее алиас, а имя сервера оставить в mcpNames`);
      else if (binding && binding.source === 'defaultServer' && !(settingsServers && settingsServers.has(binding.server))) {
        W('настройки команды', file, 0, `${at}: секция поставки «${binding.server}» для ${binding.service} не объявлена в .gigacode/settings.json — инструменты mcp__<имя>__* не разрешатся`);
      }
    }
  });
  walkStrings(j, (k, v, trail) => {
    if (ACCESS_KEY.test(k)) E('настройки команды', file, 0, `${trail}: значений доступа здесь быть не должно`);
    if (v === 'TODO') W('настройки команды', file, 0, `${trail}: не заполнено (TODO)`);
  });
}

function ruleSettings() {
  const file = path.join(ROOT, SETTINGS_FILE);
  if (!exists(file)) { E('настройки GigaCode', file, 0, 'нет .gigacode/settings.json'); return; }
  const j = loadJson('настройки GigaCode', file);
  if (!j) return;
  // Client permission rules are not connection settings.
  delete j.permissions;
  function settingsValues(value, key = '', trail = '') {
    if (value && typeof value === 'object') { for (const [k, v] of Object.entries(value)) settingsValues(v, k, trail ? `${trail}.${k}` : k); return; }
    if (ACCESS_KEY.test(key) && typeof value !== 'string') E('настройки GigaCode', file, 0, `${trail}: значение доступа должно быть ссылкой $secret:`);
  }
  settingsValues(j);
  walkStrings(j, (k, v, trail) => {
    if (/ВАШ_ТОКЕН|\$\{?PK_/.test(v)) E('настройки GigaCode', file, 0, `${trail}: устаревшая заглушка, нужна ссылка $secret:<имя>/<ключ>`);
    else if ((ACCESS_KEY.test(k) || /^Bearer\s/i.test(v)) && !SECRET_REF.test(v)) {
      E('настройки GigaCode', file, 0, `${trail}: значение доступа вместо ссылки $secret:<имя>/<ключ>`);
    }
  });
}

// ---------- значения доступа в файлах ----------

// Ссылка $secret: законна, а самих значений в репозитории быть не должно.
// Шаблоны собраны через склейку, чтобы этот файл не совпадал сам с собой.
const TOKEN_PATTERNS = [
  { re: new RegExp('gl' + 'pat-[A-Za-z0-9_-]{10,}'), label: 'похоже на токен GitLab' },
  { re: new RegExp('gh' + '[psu]_[A-Za-z0-9]{20,}'), label: 'похоже на токен GitHub' },
  { re: new RegExp('xox' + '[abp]-[A-Za-z0-9-]{10,}'), label: 'похоже на токен Slack' },
  { re: /\bAKIA[0-9A-Z]{16}\b/, label: 'похоже на ключ AWS' },
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, label: 'закрытый ключ в репозитории' },
  { re: /Bearer\s+[A-Za-z0-9+/=._-]{20,}/, label: 'заголовок с токеном' },
];
const SECRET_SCAN_DIRS = ['processes', 'actions', 'adapters', 'context', 'config', 'tools', 'docs', '.gigacode'];
const SECRET_SCAN_SKIP = new Set(['tools/lib/validation/validate.js', '.gigacode/settings.json']);

function ruleSecrets() {
  const walk = (dir) => {
    for (const n of ls(dir)) {
      const full = path.join(dir, n);
      const rel = path.relative(ROOT, full).split(path.sep).join('/');
      if (isDir(full)) {
        if (n === 'node_modules' || n === '.git') continue;
        walk(full);
        continue;
      }
      // Поставляемый сервер — сторонний архив с шаблонами доступов (.env.example) внутри;
      // свои значения человек кладёт в хранилище клиента, а не в такой файл.
      if (n.startsWith('.env') && !/^\.gigacode\/mcp\//.test(rel)) { E('секреты', full, 0, 'файл доступов в репозитории: доступом заведует клиент, в проекте его нет'); continue; }
      if (!/\.(md|json|js|sh|ya?ml|txt)$/i.test(n) || SECRET_SCAN_SKIP.has(rel)) continue;
      const text = fileText(full);
      if (text === null) continue;
      for (const { re, label } of TOKEN_PATTERNS) {
        if (re.test(text)) E('секреты', full, 0, `${label} — значений доступа в репозитории быть не должно`);
      }
    }
  };
  for (const d of SECRET_SCAN_DIRS) if (isDir(path.join(ROOT, d))) walk(path.join(ROOT, d));
  if (isDir(path.join(ROOT, 'outputs'))) walk(path.join(ROOT, 'outputs'));
}

function ruleTeam() { currentConfig(); }

// ---------- имена поднятых серверов ----------
// Поднятый сервер — свойство машины человека: в определении на него ссылаются алиасом из
// mcpServersAlias, а имя сервера живёт в defaultServer, картах mcpNames и секциях клиента.
// Литеральное имя определения работает только у того, у кого сервер называется так же, поэтому
// предпроверка ищет такие имена заранее. Алиасы (суффикс -alias) именами серверов не считаются:
// они как раз и должны встречаться в определениях свободно.
function ruleServerNames() {
  const scan=['processes','actions','adapters','.gigacode/skills','.gigacode/references'];
  // Скилл установки — разрешённое место: он и называет секции, которые человек заводит сам.
  const allowed=['.gigacode/skills/rk-install-local-mcp'];
  // Словарь правила — только переносимые имена: секции поставки из справочника. Имена этой машины
  // в словарь не входят — ни секции клиента, ни значения mcpNames: проверка давала бы разные
  // результаты на разных машинах (личная секция вида `jira` или поднятый сервер вида `meta`
  // предупреждали бы на каждом упоминании слова в общих файлах), а литералы чужих личных серверов
  // всё равно оставались бы невидимыми. Место, где машинное имя связано с вызовом, проверяется
  // отдельно: форма `mcp__<имя>__` однозначна и ловится без словаря, а литерал в поле mcpServer
  // записи подключения видит правило sources.
  const shared=new Set();
  const j=currentConfig();
  for(const entry of Object.values(j?.mcpServersAlias||{}))if(entry.defaultServer)shared.add(entry.defaultServer);
  const pattern=shared.size?new RegExp('(?<![A-Za-z0-9._-])(?:'+[...shared].sort((a,b)=>b.length-a.length).map(name=>name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('|')+')(?![A-Za-z0-9._-])','g'):null;
  const literal=(row)=>{
    const tool=[...row.matchAll(/mcp__([A-Za-z0-9][A-Za-z0-9._-]*)__/g)].map(match=>match[1]);
    // Одно сканирование алтернативой вместо разбиения строки на все идентификаторы: имена ищутся
    // по списку, остальные слова строки не перебираются.
    const named=pattern?[...row.matchAll(pattern)].map(match=>match[0]):[];
    return [...new Set([...tool,...named])];
  };
  const walk=(dir)=>{
    for(const name of ls(dir)){
      const full=path.join(dir,name),rel=path.relative(ROOT,full).split(path.sep).join('/');
      if(isDir(full)){walk(full);continue;}
      if(!/\.(md|js|json|txt)$/i.test(name))continue;
      if(allowed.some(folder=>rel===folder||rel.startsWith(folder+'/')))continue;
      const rowList=fileLines(full);
      if(rowList===null)continue;
      // Одно предупреждение на файл и имя со счётчиком упоминаний: тот же литерал в десятке строк
      // одного контракта не должен плодить однородных находок.
      const hits=new Map();
      rowList.forEach((row,index)=>{
        for(const server of literal(row)){
          const hit=hits.get(server);
          if(hit)hit.mentions++;else hits.set(server,{line:index+1,mentions:1});
        }
      });
      for(const [server,hit] of hits)W('имена серверов',full,hit.line,`имя поднятого сервера «${server}» (${rel}${hit.mentions>1?`, упоминаний ${hit.mentions}`:''}): ссылайтесь алиасом из mcpServersAlias, а имя сервера оставьте в mcpNames или параметре шага`);
    }
  };
  for(const dir of scan)if(isDir(path.join(ROOT,dir)))walk(path.join(ROOT,dir));
  if(exists(path.join(ROOT,'GIGACODE.md'))){
    const hits=new Map();
    (fileLines(path.join(ROOT,'GIGACODE.md'))||[]).forEach((row,index)=>{
      for(const server of literal(row.replace(/`mcp__<имя>__[^`]*`/g,''))){
        const hit=hits.get(server);
        if(hit)hit.mentions++;else hits.set(server,{line:index+1,mentions:1});
      }
    });
    for(const [server,hit] of hits)W('имена серверов',path.join(ROOT,'GIGACODE.md'),hit.line,`имя поднятого сервера «${server}»${hit.mentions>1?` (упоминаний ${hit.mentions})`:''}: в общих инструкциях — только алиас из mcpServersAlias`);
  }
}

// ---------- подключения из настроек команды ----------

// Записи конфига и их дефолты. Разбор формы — только здесь: правило sources и
// правило connections читают один и тот же список, а не каждый свой.
function storeEntries(j) {
  return [].concat(
    asList((j || {}).taskStores).map((s) => ['taskStores', s]),
    asList((j || {}).codeStores).map((s) => ['codeStores', s]),
  );
}

// Ветки без origin (локальная работа) не должны молча терять проверку уровней.
function ruleConnections() {
  const file=path.join(ROOT,'config'),j=currentConfig();if(!j)return;
  for (const [, s] of storeEntries(j)) {
    if (!s || typeof s !== 'object') continue;
    const ref = s.adapter || (s.kind ? String(s.kind) : '');
    if (!ref) { W('настройки команды', file, 0, `у записи «${s.id}» не задан adapter`); continue; }
    if (isTodo(ref) || isTodo(adapterName(ref))) continue;
    if (!exists(adapterFile(ref))) E('настройки команды', file, 0, `подключение adapters/${adapterName(ref)}/ADAPTER.md для «${s.id}» не найдено`);
    // Номер поля даёт инсталляция, и блок taskFields больше не читается. Удалять его сразу нельзя:
    // чужие уровни ещё просят taskFields.<роль> в configFields запроса. Поэтому — предупреждение.
    if (s.taskFields && typeof s.taskFields === 'object') W('настройки команды', file, 0, `запись «${s.id}» хранит блок taskFields: номер поля больше не берётся из настроек, удалят его после перевода запросов на список ролей в шапке`);
  }
  for(const [slot,collection]of [['taskStore','taskStores'],['codeStore','codeStores']]){
    const id=j.defaults?.[slot];if(id&&!j[collection].some(entry=>entry.id===id))E('настройки',file,0,`defaults.${slot}: неизвестный id ${id}`);
    if(id&&j[collection].some(entry=>entry.id===id)){try{require('../config/config').selectedResource(j,slot,j[collection].find(entry=>entry.id===id));}catch(error){E('настройки',file,0,error.message);}}
  }
}

// ---------- контекст ----------

function ruleContext() {
  const files = [];
  for(const level of ls(path.join(ROOT,'context'))){
    if(level==='README.md')continue;
    if(!['master','team','my'].includes(level)){E('контекст',path.join(ROOT,'context',level),0,'уровень контекста: master/team/my');continue;}
    for(const name of ls(path.join(ROOT,'context',level))){
      const folder=path.join(ROOT,'context',level,name),file=path.join(folder,'CONTEXT.md');
      if(name==='README.md')continue;
      if(!isDir(folder)||!exists(file)){E('контекст',folder,0,'контекст должен лежать в папке с CONTEXT.md');continue;}
      const branch=branchInfo().base||'';
      if(name!=='example'&&((level!=='master'&&(branch==='master'||branch.startsWith('master-')))||(level==='my'&&branch.startsWith('team-'))))E('уровни',file,0,'контекст не принадлежит уровню ветки');
      files.push(file);
    }
  }
  for (const file of files) {
    const text = read(file);
    const n = lines(text).length;
    const base = path.basename(path.dirname(file));
    if (!text.trim()) E('контекст', file, 1, 'пустой файл контекста: удалите его или заполните');
    else if (!/^#[^#]/.test(text)) E('контекст', file, 1, 'нет заголовка «# …»');
    if (base === 'writing-style' && n > 100) E('контекст', file, 0, `правила письма длиннее 100 строк (${n})`);
    else if (n > 80) W('контекст', file, 0, `файл контекста длинный (${n} строк): подключайте только нужные сведения`);
  }
}

// ---------- outputs/ ----------

function ruleOutputs() {
  const dir = path.join(ROOT, 'outputs');
  if (!isDir(dir)) return;
  for (const n of ls(dir)) {
    const p = path.join(dir, n);
    if (!isDir(p)) { E('outputs', p, 0, 'прямо в outputs/ только папки запусков'); continue; }
    if (['tasks', 'setup', 'requests', '.runs', 'runs'].includes(n)) { E('outputs', p, 0, 'подпапок по видам нет: одна папка на запуск'); continue; }
    const m = runFolderParts(n);
    if (!m) { E('outputs', p, 0, 'имя папки: <ГГГГ-ММ-ДД>_<1–4 слова строчными через дефис>, без пробелов и точек'); continue; }
    if (m.short.replace(/-\d+$/, '').length > 40) E('outputs', p, 0, 'часть имени после даты длиннее 40 символов');
    checkRunFolder(p, m.short);
  }
}

function checkRunFolder(p, short) {
  const names = ls(p);
  if(names.includes('.action.json')){
    try{
      const meta=JSON.parse(read(path.join(p,'.action.json'))),action=require('../entities/process-dependencies').action(ROOT,meta.action);
      if(meta.schemaVersion!==1||meta.mode!=='local'||action.kind!=='transform'||!Object.hasOwn(action.contracts,meta.port)||!require('../core/paths').validResultName(meta.resultName)||meta.resultName==='итог.md'||names.some(name=>!['.action.json',meta.resultName].includes(name)))throw new Error('Некорректный результат прямого экшена');
      const file=path.join(p,meta.resultName),bytes=fs.readFileSync(file);if(require('node:crypto').createHash('sha256').update(bytes).digest('hex')!==meta.sha256)throw new Error('Изменён результат прямого экшена');
      const contract=action.contracts[meta.port];if(contract==='text'){if(!bytes.toString().trim())throw new Error('Пустой результат');}else require('../contracts/value-contract').validateValue(require('../contracts/value-contract').loadContract(ROOT,`actions/${meta.action}/${contract}`),JSON.parse(bytes));
    }catch(error){E('outputs',p,0,error.message);}return;
  }
  const hasRun = names.includes('.run');
  const isSetup = /^настройка(-\d+)?$/.test(short);
  const isRequest = short.startsWith('заявка-');
  const isProbe = short.startsWith('проба-');

  if (isSetup) {
    if (!names.includes('что-сделано.md')) E('outputs', p, 0, 'в папке настройки нет что-сделано.md');
    else checkSetupReport(path.join(p, 'что-сделано.md'));
    if (hasRun) E('outputs', p, 0, 'в папке настройки не должно быть .run/');
  }
  if (isRequest) {
    if (!names.includes('заявка.md')) E('outputs', p, 0, 'в папке заявки нет заявка.md');
    else checkRequest(path.join(p, 'заявка.md'));
    if (hasRun) E('outputs', p, 0, 'в папке заявки не должно быть .run/');
  }
  if (hasRun) {
    if (!names.includes('итог.md')) E('outputs', p, 0, 'есть .run/, но нет итог.md: итог пишется всегда, и при сбое');
    else checkSummary(path.join(p, 'итог.md'), names, isProbe);
    checkRunDir(path.join(p, '.run'));
  } else if (names.includes('итог.md')) {
    checkSummary(path.join(p, 'итог.md'), names, isProbe);
  } else if (!isSetup && !isRequest) E('outputs', p, 0, 'нет итог.md у запуска');
  for (const name of names) if (/^\d{2}-/.test(name)) E('outputs', path.join(p, name), 0, 'артефакт шага должен лежать в .run/');
}

function checkSummary(file, names, isProbe) {
  const t = read(file);
  const rows = lines(t);
  if (!/^# .+/.test(rows[0] || '')) E('итог', file, 1, 'первая строка — «# <задача словами человека>»');
  if (!/^Дата:\s*\d{1,2}\s+[а-яё]+\s+\d{4}/mi.test(t)) E('итог', file, 0, 'нет строки «Дата: 5 ноября 2026»');
  const end = t.match(/^Чем закончилось:\s*(.*)$/m);
  if (!end) E('итог', file, 0, 'нет строки «Чем закончилось: …»');
  else {
    const v = end[1].trim();
    let running=false;
    if(v==='выполняется')try{running=JSON.parse(read(path.join(path.dirname(file),'.run/state.json'))).status==='running';}catch{ /* Повреждённое состояние отдельно проверяет checkRunDir. */ }
    if (isProbe && !/^пробный прогон/i.test(v)) E('итог', file, 0, 'пробный прогон: «Чем закончилось: пробный прогон …, ничего не отправлялось»');
    if (!isProbe && /^пробный прогон/i.test(v)) E('итог', file, 0, 'для демо имя папки должно начинаться с <дата>_проба-<задача>, не demo-');
    else if (!isProbe && !running && !/^(готово|не получилось:)/i.test(v)) E('итог', file, 0, '«Чем закончилось:» начинается с «готово» или «не получилось: <причина>»; «выполняется» допустимо только для running');
  }
  if (/\$secret:|Bearer\s|Authorization:|x-[a-z]+-token/i.test(t)) E('итог', file, 0, 'в итоге есть данные доступа');
  if (/^\s+at\s.+:\d+:\d+\)?$/m.test(t) || /\b(TypeError|ReferenceError|ECONNREFUSED|stack trace)\b/.test(t)) W('итог', file, 0, 'похоже на текст системной ошибки: причину пишите простыми словами');
  const others = names.filter((n) => !n.startsWith('.') && n !== 'итог.md' && !/^диагностика(?:-\d+)?\.md$/.test(n));
  const listAt = rows.findIndex((r) => /^Файлы в этой папке:/.test(r));
  if (others.length && listAt < 0) W('итог', file, 0, 'нет списка «Файлы в этой папке:»');
  if (listAt >= 0) {
    if (/\.run\//.test(rows.slice(listAt).join('\n'))) E('итог', file, listAt + 1, 'в списке файлов не упоминается .run/');
    for (let i = listAt + 1; i < rows.length; i++) {
      const m = rows[i].match(/^-\s+(\S+)$/);
      if (!m) { if (rows[i].trim() && !rows[i].startsWith('-')) break; continue; }
      if (!names.includes(m[1])) W('итог', file, i + 1, `в списке есть ${m[1]}, а в папке его нет`);
    }
  }
}

function checkRunDir(dir) {
  let boundStartRequest=false;
  try {
    const stateFile=path.join(dir,'state.json');
    if(exists(stateFile)){
      const state=JSON.parse(read(stateFile)),storage=require('../runtime/run-storage'),verified=storage.verify(dir);
      if(state.schemaVersion===2&&!verified)throw new Error('отсутствует checkpoint');
      if(!['running','completed','failed'].includes(state.status))throw new Error('недопустимый статус');
      if(state.identity?.startRequest?.requestFileHash){
        if(storage.hash(fs.readFileSync(require('../core/safe-path').inside(dir,'start-request.json')))!==state.identity.startRequest.requestFileHash)throw new Error('Изменён сохранённый запрос start');
        boundStartRequest=true;
      }
    }
    if(exists(path.join(dir,'transaction.json')))E('прогон',dir,0,'незавершённая запись: используйте run recover');
  } catch(error){E('прогон',dir,0,error.message);}
  for (const n of ls(dir)) {
    const f = path.join(dir, n);
    if (['run.md', 'trace.jsonl', 'state.json', 'checkpoint.json', 'transaction.json', '.journal.lock', '.recovery.lock'].includes(n)) continue;
    if(n==='start-request.json'&&boundStartRequest)continue;
    if (n === 'inputs' && isDir(f)) continue;
    if (!/^\d{2}-[a-z0-9][\w-]*\.\w+$/i.test(n)) W('прогон', f, 0, 'файл шага: <NN>-<имя шага>.<расширение>, например 01-jira-search.json');
  }
  const st = path.join(dir, 'state.json');
  if (!exists(st)) W('прогон', dir, 0, 'нет state.json (нужен для продолжения с упавшего шага)');
  else {
    const j = loadJson('прогон', st);
    if (j) {
      if (!Number.isInteger(j.last_step) || j.last_step < 0) E('прогон', st, 0, 'state.json: last_step — номер последнего завершённого шага');
      if (typeof j.last_step_name !== 'string') E('прогон', st, 0, 'state.json: last_step_name — имя шага');
      if (j.artifacts) for (const [name, relative] of Object.entries(j.artifacts)) {
        if (typeof relative !== 'string' || path.basename(relative) !== relative || !exists(path.join(dir, relative))) {
          E('прогон', st, 0, `артефакт ${name}: файл отсутствует или путь вне .run/`);
        }
      }
    }
  }
  const tr = path.join(dir, 'trace.jsonl');
  if (exists(tr)) checkJsonl('прогон', tr, []);
}

function checkSetupReport(file) {
  const t = read(file);
  if (!/^# Настройка RocKit(?:,|\r?\n|$)/.test(t)) E('отчёт настройки', file, 1, 'первая строка — «# Настройка RocKit, <дата>»');
  if (lines(t).filter((l) => l.trim()).length > 15) W('отчёт настройки', file, 0, 'отчёт длиннее 15 строк');
  if (/\$secret:|Bearer\s|x-[a-z]+-token/i.test(t)) E('отчёт настройки', file, 0, 'в отчёте есть данные доступа');
}

function checkRequest(file) {
  const t = read(file);
  if (!/^# Заявка/.test(t)) E('заявка', file, 1, 'первая строка — «# Заявка …»');
  if (!/^Что нужно:/m.test(t)) E('заявка', file, 0, 'нет строки «Что нужно: …»');
}

function checkJsonl(entity, file, required) {
  lines(read(file)).forEach((l, i) => {
    if (!l.trim()) return;
    let j;
    try { j = JSON.parse(l); } catch (e) { E(entity, file, i + 1, 'строка не JSON'); return; }
    if (!j || typeof j !== 'object' || Array.isArray(j)) { E(entity, file, i + 1, 'строка должна быть объектом'); return; }
    for (const k of required) if (!(k in j)) E(entity, file, i + 1, `нет поля ${k}`);
    if (required.includes('output') && j.output && !isDir(path.join(ROOT, 'outputs', j.output))) {
      W(entity, file, i + 1, `папки outputs/${j.output} нет (удалена или перенесена)`);
    }
  });
}

function ruleHistory() {
  const file = path.join(ROOT, '.history/runs.jsonl');
  if (exists(file)) checkJsonl('история', file, ['ts', 'process', 'output']);
}

// ---------- предпусковая проверка: только объявленные зависимости ----------
function processDepthLimit(){try{return require('../config/config').loadMaster(ROOT).execution.maxProcessDepth;}catch(error){E('настройки',path.join(ROOT,'config/master/config.json'),0,error.message);return 1;}}

function ruleProcessValues() {
  if (!opt.process) return;
  if (!NAME.test(opt.process)) { E('значения', null, 0, 'недопустимое имя процесса'); return; }
  let overrides = {};
  if (opt.params) {
    overrides = loadJson('параметры', path.resolve(opt.params));
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
      E('параметры', null, 0, '--params должен содержать JSON-объект'); return;
    }
  }
  const visiting = new Set(),maxDepth=processDepthLimit();
  function scan(name, depth = 1, inherited = {}) {
    if (depth > maxDepth || visiting.has(name)) { E('маршрут', null, 0, `цикл или глубина подпроцесса больше ${maxDepth}: ${name}`); return; }
    visiting.add(name);
    const file = path.join(ROOT, 'processes', name, 'PROCESS.md');
    if (!exists(file)) { E('значения', file, 0, `нет процесса ${name}`); visiting.delete(name); return; }
    const model = processModel(read(file));
    try{
      const settings=require('../config/process-settings').merge(ROOT,name,Object.keys(model.data.params||{}),asList(model.data.requires?.config));
      model.data.params={...model.data.params,...settings.params,...inherited};
    }catch(error){E('настройки',file,0,error.message);model.data.params={...model.data.params,...inherited};}
    const req = model.data.requires || {};
    for (const step of model.steps) {
      if (step.kind === 'process') { scan(step.ref, depth + 1, require('../entities/process-dependencies').childParams(ROOT,model,step,model.data.params,{},overrides)); continue; }
      if (step.kind !== 'action') continue;
      const af = path.join(ROOT, 'actions', step.ref, 'ACTION.md');
      if (!exists(af)) { E('значения', af, 0, `нет действия ${step.ref}`); continue; }
      const action = parseFrontmatter(read(af)).data || {};
      for (const [key, folder] of Object.entries({ query: 'queries', template: 'templates', rule: 'rules' })) {
        if (!asList(action.consumes?.params).some(p => String(p).split(/[ (]/)[0] === key) && !(key in step.params)) continue;
        const value = require('../entities/process-dependencies').stepParams(model.data.params,step,overrides,{},action.defaults)[key];
        if (value == null || typeof value === 'string' && !value.trim()) {
          E('значения', file, step.ln, `нет обязательного параметра ${key} для ${step.ref}`); continue;
        }
        if (!NAME.test(String(value)) || !exists(path.join(ROOT, 'actions', step.ref, folder, `${value}.md`))) {
          E('значения', file, step.ln, `не найден файл ${folder}/${value}.md для ${step.ref}`);
        }
      }
      try {
        const effective=require('../entities/process-dependencies').stepParams(model.data.params,step,overrides,{},action.defaults);
        const policy=require('../actions/action-runtime').runtime(ROOT,step.ref,action);
        policy.dependencies?.({cwd:ROOT,processName:name,actionName:step.ref,meta:action,params:effective,mode:opt.demo?'demo':'live',preflight:true});
      } catch(error){E('значения',file,step.ln,error.message);}
      if (opt.demo || action.kind === 'transform' || (action.kind === 'source' && action.adapter === 'environment-tool') || /^none(?: |$)/.test(String(action.adapter))) continue;
      const slots=asList(action.consumes?.params);
      if(!Array.isArray(req.config)||!req.config.length){E('значения',file,0,'requires.config не объявлен для сетевого шага');continue;}
      try{
        const selectedConfig=require('../config/config').loadConfig(ROOT,req.config),effective=require('../entities/process-dependencies').stepParams(model.data.params,step,overrides,{},action.defaults);
        const storeSlot=['taskStore','codeStore'].find(slot=>slots.includes(slot));
        // Шаг может не называть подключение: его выбирают defaults настройки, и привязка роли к
        // инсталляции считается именно по этой выбранной записи.
        const storeId=effective[storeSlot]||selectedConfig.defaults?.[storeSlot];
        const fields=require('../config/config').requiredFields(ROOT,name,effective,{instance:require('../config/config').instanceRef(selectedConfig,storeSlot||'taskStore',storeId)});
        // Прежняя форма объявления поля в запросе больше ничего не требует от записи подключения:
        // номер поля даёт инсталляция. Поэтому пути taskFields.<роль> — предупреждение о переводе
        // запроса, а не требование заполнить блок, который владелец вправе удалить в любом порядке.
        const declared=require('../config/config').querySpec(ROOT,name,effective);
        for(const field of declared.legacy)W('значения',file,step.ln,`${field}: номер поля больше не берётся из настроек — переведи запрос на список taskFields в своей шапке, а блок taskFields удалит владелец записи подключения`);
        for(const slot of ['taskStore','codeStore'].filter(slot=>slots.includes(slot)))require('../config/config').resolveStore(ROOT,selectedConfig,slot,effective[slot],fields,effective[slot+'McpServer'],declared.roles.length>0);
      }catch(error){E('значения',file,0,error.message);}

    }
    visiting.delete(name);
  }
  try { const definition=require('../entities/process-definition'),model=definition.validateDefinition(ROOT,opt.process);definition.validateRunInput(ROOT,opt.process,model,{...model.data.params,...overrides}); }
  catch(error){definitionErrors(error,path.join(ROOT,'processes',opt.process,'PROCESS.md'));return;}
  scan(opt.process);
}

// ---------- файлы настроек процессов ----------

// Файл config/<уровень>/processes/<имя>.json существует только чтобы задать параметры
// уже существующего процесса: сирота и неизвестный параметр молча ничего не настраивают.
function ruleProcessFiles() {
  const { NAME } = require('../entities/process-model');
  const settings = require('../config/process-settings');
  for (const level of settings.LEVELS) {
    const dir = path.join(ROOT, 'config', level, 'processes');
    for (const name of ls(dir)) {
      const full = path.join(dir, name);
      if (!isDir(full) && !/\.json$/i.test(name)) { E('файлы настроек', full, 0, 'в этой папке лежат только JSON-файлы настроек процессов'); continue; }
      if (isDir(full)) { E('файлы настроек', full, 0, 'настройки процесса — один файл <имя процесса>.json, подпапок здесь нет'); continue; }
      const process = name.replace(/\.json$/i, '');
      if (!NAME.test(process)) { E('файлы настроек', full, 0, `имя файла должно быть именем процесса: <имя процесса>.json`); continue; }
      const entry = path.join(ROOT, 'processes', process, 'PROCESS.md');
      if (!exists(entry)) { E('файлы настроек', full, 0, `настройки процесса ${process}, а процесса нет на этом или дальнем уровне`); continue; }
      try { settings.read(ROOT, level, process, Object.keys(processModel(read(entry)).data.params || {})); }
      catch (error) { E('файлы настроек', full, 0, error.message); }
    }
  }
  for(const process of ls(path.join(ROOT,'processes'))){
    const dir=path.join(ROOT,'processes',process,'config');
    for(const name of ls(dir)){
      const full=path.join(dir,name),level=name.replace(/\.json$/,'');
      if(!settings.LEVELS.includes(level)||name!==level+'.json'||isDir(full)){E('файлы настроек',full,0,'нужен файл master.json, team.json или my.json');continue;}
      const entry=path.join(ROOT,'processes',process,'PROCESS.md');
      if(!NAME.test(process)||!exists(entry)){E('файлы настроек',full,0,'нет процесса-владельца настроек');continue;}
      try{settings.read(ROOT,level,process,Object.keys(processModel(read(entry)).data.params||{}));}
      catch(error){E('файлы настроек',full,0,error.message);}
    }
  }
}

// Свидетельство публикации протухало молча: правка определения после publish не меняла итога
// проверки, хотя предпусковой гейт такой процесс уже не допускает. Пригодность считаем тем же
// предикатом, что и допуск, — проверка и запуск не могут разойтись; разошедшиеся файлы перечисляем
// отдельно, чтобы было понятно, что именно переподписывать. Уровень — предупреждение: протухшее
// свидетельство само по себе ничего не ломает до start, который на нём и остановится.
function rulePublication() {
  const { hash } = require('../runtime/run-storage');
  const { validReceipt, current } = require('../entities/process-release');
  for (const base of ls(path.join(ROOT, 'processes'))) {
    const folder = path.join(ROOT, 'processes', base);
    if (!isDir(folder) || !NAME.test(base)) continue;
    const file = path.join(folder, 'publication.json');
    if (!exists(file)) continue;
    let receipt = null;
    try { receipt = JSON.parse(read(file)); } catch { W('публикация', file, 0, 'свидетельство публикации не читается как JSON: предпусковой допуск процесс не примет — выполни definition validate/test/publish'); continue; }
    if (current(ROOT, receipt, base)) continue;
    if (!validReceipt(receipt, base)) {
      W('публикация', file, 0, receipt && receipt.process && receipt.process !== base
        ? `свидетельство публикации выпущено для другого процесса (${receipt.process}): предпусковой допуск его не примет — выполни definition validate/test/publish`
        : 'свидетельство публикации не является действующим для этого процесса: предпусковой допуск его не примет — выполни definition validate/test/publish');
      continue;
    }
    const stale = Object.entries(receipt.files).filter(([rel, digest]) => {
      try { return hash(fs.readFileSync(path.join(ROOT, ...rel.split('/')))) !== digest; } catch { return true; }
    });
    if (!stale.length) continue;
    const shown = stale.slice(0, 5).map(([rel]) => rel).join(', ') + (stale.length > 5 ? ' …' : '');
    W('публикация', file, 0, `свидетельство публикации протухло: после публикации изменилось файлов ${stale.length}: ${shown} — выполни definition validate/test/publish`);
  }
}

// ---------- запуск ----------

const RULES = {
  layout: ruleLayout,
  levels: ruleLevels,
  skills: ruleSkills,
  processes: ruleProcesses,
  actions: ruleActions,
  adapters: ruleAdapters,
  sources: ruleSources,
  processFiles: ruleProcessFiles,
  settings: ruleSettings,
  secrets: ruleSecrets,
  team: ruleTeam,
  servers: ruleServerNames,
  connections: ruleConnections,
  context: ruleContext,
  outputs: ruleOutputs,
  history: ruleHistory,
  values: ruleProcessValues,
  publication: rulePublication,
};

// Предпусковая проверка требует имя процесса: «проверить все поля сразу» заблокировало бы
// команду с несколькими подключениями — TODO во втором останавливал бы первый процесс.
if (opt.process) {
  if (opt.only && opt.only !== 'values') {
    console.error('[validate] --process работает отдельно от --only: имя процесса называет, что проверять');
    process.exit(2);
  }
  opt.only = 'values';
}
if (opt.only === 'values' && !opt.process) {
  console.error('[validate] для --only values нужно имя процесса: --process <имя>');
  process.exit(2);
}

if (opt.only && !RULES[opt.only]) {
  console.error(`[validate] неизвестная сущность «${opt.only}». Есть: ${Object.keys(RULES).join(', ')}`);
  process.exit(2);
}
for (const [name, fn] of Object.entries(RULES)) {
  if (opt.only && opt.only !== name) continue;
  try { fn(); } catch (e) { E(name, null, 0, `сбой проверки: ${e.message}`); }
}

const errors = issues.filter((x) => x.level === 'E');
const warns = issues.filter((x) => x.level === 'W');
if (opt.json) {
  console.log(JSON.stringify({ root: ROOT, errors: errors.length, warnings: warns.length, issues }, null, 2));
} else {
  for (const x of [...errors, ...warns]) {
    const where = x.line ? `${x.file}:${x.line}` : x.file;
    console.log(`${x.level === 'E' ? 'ОШИБКА  ' : 'ВНИМАНИЕ'} [${x.entity}] ${where} — ${x.msg}`);
  }
  console.log(`\nИтого: ошибок ${errors.length}, предупреждений ${warns.length}.`);
}
process.exit(errors.length ? 1 : 0);
