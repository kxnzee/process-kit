'use strict';
// Команда набора: copy-state (tools/kit.js).
// Снимок состояния копии для комментария обратной связи. Каждое поле приходит из команды набора
// или из самого журнала диалога: агент ничего не дописывает по памяти и не переформулирует вывод.
// Состояние серверов и настройки описывает момент сборки среза, а не момент сбоя — эта граница
// печатается в тексте, потому что за долгий диалог подключения меняются.
// Значения доступов здесь не читаются и не выводятся: имена ключей объявляет сама копия ссылками
// `$secret:`, живой список клиента даёт только эти имена.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pipeline } = require('node:stream/promises');
const { gitRevision, validRunFolderName } = require('../core/paths');
const { line } = require('../core/sanitize');
const { isUserTurn, authoredText } = require('./gigacode-turn');

// Ожидание одного живого вызова интерфейса клиента и общий бюджет живых проверок среза: подготовка
// отправки не имеет права зависать на полном обходе подключений. Бюджет — абсолютный дедлайн,
// остаток пересчитывается перед каждым живым вызовом (их два), а не делится один раз на старте.
const LIVE_WAIT = 20000;
const BUDGET_MS = 30000;
// Каждый вызов `git` стоит процесса, а их на срез несколько; зависший `git status` на сетевом диске
// остановил бы подготовку отзыва навсегда, поэтому у каждого вызова есть ожидание.
const GIT_TIMEOUT_MS = 5000;
const LIMITS = { note: 8 * 1024, body: 16 * 1024 };
const MAX_EVENTS = 50;
// Список секций ограничивается содержательно: без этого копия с десятками подключений выдала бы
// снимок больше документированного предела, и усечение дошло бы до обязательных разделов.
const SERVER_ROWS = 20;
const SHORT = 12;
const BUNDLE_MAX = 256 * 1024 * 1024;
const TRUNCATED = '…остальные разделы снимка опущены из-за ограничения длины комментария';
const CLIPPED_RUN = 'Подробные события запуска опущены по ограничению длины комментария: ниже только первая строка.';
const CLIPPED_LISTS = 'Перечни инструментов и команд набора опущены по ограничению длины комментария.';

const MISSING = 'не собрано';
const QUIET_TOOLS = new Set(['glob', 'grep_search', 'list_directory', 'read_file']);

const STATE_WORD = { installed: 'файлы на месте', ready: 'готов', remote: 'удалённый', external: 'внешний',
  unconfirmed: 'не виден этой проверкой', missing: 'нет', failed: 'сбой', 'not-checked': 'не проверялось', unknown: 'неизвестно' };
const CLIENT_WORD = { ready: 'поднят', failed: 'не поднят', 'pending-approval': 'ждёт подтверждения',
  unknown: 'состояние неизвестно', 'not-checked': 'не проверялось' };
// 'recorded' означает, что клиент сохранял подтверждение этой секции, а не то, что оно действует
// после последней правки: слово в комментарии должно быть ровно таким по силе.
const APPROVAL_WORD = { recorded: 'подтверждение сохранялось', 'no-record': 'нет записи о подтверждении', rejected: 'отклонён человеком',
  'not-gated': 'подтверждение не требуется', unreadable: 'не удалось проверить запись о подтверждении' };

// Слова проверки настройки копии переводятся на человеческий, но сила утверждения не меняется.
// Ключи обязаны совпадать со значениями производителей (setup-state.inspect, local-mcp-check.check):
// отсутствие ключа проваливается в печать сырого токена, и личная копия показывала бы
// «личная ветка: personal» вместо человеческой формулировки. Пары сверяет самотест.
const PERSONAL_STATE = { ready: 'настроено', missing: 'не создана', invalid: 'личные настройки повреждены',
  incomplete: 'настройка не завершена', 'outside-personal': 'личный файл найден вне ветки my', unknown: 'не определено' };
const PERSONAL_BRANCH = { personal: 'текущая ветка личная', other: 'текущая ветка не личная', unknown: 'не определена' };
const ACCESS_STATE = { 'not-checked': 'не проверялся' };
// Причины отказа живого списка различимы для человека: «не успел ответить», «интерфейса нет» и
// «ответ не влез в буфер» требуют разных действий, а одна фраза о сбоке привела бы к неверному
// диагнозу копию, где проверка просто не уместилась в ожидание.
// Ключи обязаны покрывать весь набор причин, который возвращает клиент (clientCli.REASONS), и то,
// что добавляет проверка серверов доступа. Полноту сверяет самотест — иначе в публикуемый комментарий
// попадёт сырой токен, а человек увидит английское слово вместо различимой причины.
const LISTING_WORD = { 'list-timeout': 'интерфейс клиента не ответил за отведённое время',
  'budget-exhausted': 'бюджет живых проверок исчерпан и вызов не выполнялся',
  'output-too-large': 'ответ интерфейса клиента не помещается в буфер проверки',
  'client-missing': 'командный интерфейс клиента не найден',
  'entry-missing': 'переданный вход интерфейса клиента не найден',
  'entry-not-cli': 'переданный вход не запускает режим командной строки',
  'invalid-settings': 'файл настроек копии не читается',
  'unrecognized-list': 'ответ интерфейса клиента не распознан',
  'saved-output-unreadable': 'переданный вывод интерфейса не прочитан',
  'list-failed': 'интерфейс клиента ответил отказом' };

// Перевод неизвестного значения печатается как есть, но коротко: молча подставлять правдоподобное слово нельзя.
// Значение ищется только среди собственных ключей словаря: «constructor» или «__proto__» из журнала не
// должны вытащить из объекта перевода функцию или прототип.
function word(map, value) {
  return Object.hasOwn(map, value) ? map[value] : (clean(value, 40) || 'не определено');
}

function clean(value, max = 120) { return line(value, max); }

function capitalise(value) { return value.charAt(0).toUpperCase() + value.slice(1); }

function digest(buffer) { return crypto.createHash('sha256').update(buffer).digest('hex'); }

function git(cwd, ...args) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      timeout: GIT_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }).trim();
  } catch { return ''; }
}

// Значения, неизменные на время жизни команды, считаются один раз: подготовка отзыва отвечает
// человеку, а не переоткрывает репозиторий на каждый вопрос.
let cachedGitVersion = null;
function gitVersion(cwd) {
  if (cachedGitVersion === null) cachedGitVersion = clean(git(cwd, '--version').replace(/^git version /, ''), 40) || 'не определена';
  return cachedGitVersion;
}

let cachedZone = null;
function zone() {
  if (cachedZone === null) {
    try { cachedZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'не определён'; } catch { cachedZone = 'не определён'; }
  }
  return cachedZone;
}

const revisionCache = new Map();
function revisionOf(cwd) {
  if (!revisionCache.has(cwd)) revisionCache.set(cwd, gitRevision(cwd));
  return revisionCache.get(cwd);
}

// Ветку называет модель владения, а не её имя: комментарий читает разработчик без документации.
function branchKind(name) {
  if (!name) return 'не определена';
  if (name === 'HEAD') return 'без ветки (detached)';
  if (name === 'my') return 'личная копия';
  if (/^team-[a-z0-9]+$/.test(name)) return 'командная копия';
  if (name === 'master') return 'общая копия';
  if (/^(?:promote\/|master-|test\/|check\/)/.test(name)) return 'временная копия подготовки переноса';
  return 'нетипичная для модели владения';
}

// Версию клиента читает из журнала диалога, а когда журнала нет (разбор сбоя) — коротким запросом
// самого клиента. Без ответа остаётся «не определена»: правдоподобная версия хуже честной пустоты.
function clientVersion(cwd, wait) {
  try {
    const answer = require('./client-cli').run(cwd, ['--version'], { timeout: wait });
    if (!answer.ok) return null;
    const found = /^(?:GigaCode(?: CLI)? +)?v?(\d+\.\d+\.\d+(?:\.\d+)?)$/i.exec(answer.output.trim());
    return found?.[1] || null;
  } catch { return null; }
}

async function bundleLines(cwd, deadline) {
  const file = path.join(cwd, '.gigacode', 'mcp', 'localmcp.bundle');
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info?.isFile()) return [`Архив серверов доступа в копии отсутствует.`];
  if (info.size > BUNDLE_MAX) return [`Архив серверов доступа ${info.size} байт — отпечаток не вычислялся.`];
  // Отпечаток считается поблочно и может стоить доли секунды на большом архиве: вне бюджета он
  // не берётся, а раздел честно говорит об этом вместо правдоподобного значения.
  if (deadline !== null && deadline - Date.now() < 1000) {
    return [`Архив серверов доступа: ${info.size} байт, отпечаток не вычислялся — бюджет подготовки исчерпан.`];
  }
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(file), hash);
  const value = hash.digest('hex');
  let declared = null;
  try {
    const text = fs.readFileSync(path.join(cwd, '.gigacode', 'mcp', 'BUNDLE.md'), 'utf8');
    const size = /Размер\s*\|\s*([\d\s\u00a0]+)\s*байт/.exec(text);
    const sha = /SHA-256[^|\n]*\|\s*`?([0-9a-f]{64})/.exec(text);
    declared = size && sha ? { size: Number(size[1].replace(/[\s\u00a0]/g, '')), sha: sha[1] } : null;
  } catch { /* В урезанной копии описания поставки может не быть. */ }
  const verdict = !declared ? 'описание поставки не найдено'
    : declared.sha === value && declared.size === info.size ? 'совпадает с описанием поставки'
      : declared.sha === value ? 'размер отличается от описания поставки' : 'отличается от описания поставки';
  return [`Архив серверов доступа: ${info.size} байт, sha256 ${value.slice(0, SHORT)} — ${verdict}.`];
}

// Команду человек выбирает сам в личных настройках (`my.teamId`), других источников выбора нет.
// Отзыв обязан называть её: без этого отзыв личной копии и отзыв командной работы выглядят
// одинаково, а разработчик не отличит, где проверять исправление. Значение null печатается
// как «без команды» — это выбор человека, а не пропуск настройки.
function teamFacts(cwd) {
  let config;
  try { config = require('../config/config').loadConfig(cwd); }
  catch { return { known: false, reason: 'не удалось прочитать настройки команды' }; }
  // Команду выбирает человек в личных настройках; в копии без них (общая или рабочая копия
  // переноса) выбора просто не было — это не «без команды».
  if (!fs.existsSync(path.join(cwd, 'config', 'my', 'config.json'))) {
    return { known: false, reason: 'личных настроек копии нет, выбор команды в них не делался' };
  }
  const id = typeof config.teamId === 'string' && config.teamId.trim() ? clean(config.teamId, 40) : '';
  return { known: true, id: id || null, name: config.team?.name ? clean(config.team.name, 60) : '' };
}

// Причина отказа читается рядом с разделом, как и в остальных частях среза: «не определена»
// без пояснения выглядела бы как «команды нет».
function teamLine(team) {
  if (!team.known) return `Команда: не определена — ${team.reason}`;
  if (!team.id) return 'Команда: без команды (в личных настройках teamId=null).';
  return `Команда: ${team.id}${team.name ? ` (${team.name})` : ''}.`;
}

function setupLines(cwd, team) {
  let state;
  try { state = require('../config/setup-state').inspect(cwd); }
  catch { return [`${capitalise(MISSING)}: проверка настройки копии не ответила.`]; }
  const lines = [`Копия: личная ${state.personalReady ? 'готова' : 'не готова'} ` +
    `(состояние: ${word(PERSONAL_STATE, state.personal?.state)}, личная ветка: ${word(PERSONAL_BRANCH, state.personal?.branch)}).`,
    state.protection.push === null ? 'Проверка защиты Git и подключений не завершена.' :
    `Git-допуск: ${state.protection?.hooks ? 'установлен' : 'не установлен'}; защита личной отправки: ` +
    `${state.protection?.push ? 'настроена' : 'не настроена'}; подключений к системам: задач ${state.connections?.tasks ?? 0}, ` +
    `кода ${state.connections?.code ?? 0}; доступ к данным ${word(ACCESS_STATE, state.connections?.access)}.`,
    teamLine(team)];
  const issues = (Array.isArray(state.issues) ? state.issues : []).map(item => clean(item, 60)).filter(Boolean);
  if (issues.length) lines.push(`Замечания проверки настройки: ${issues.slice(0, 6).join(', ')}` +
    (issues.length > 6 ? ` (показаны 6 из ${issues.length})` : '') + '.');
  return lines;
}

async function serverLines(cwd, { deadline, collectedAt }) {
  if (!fs.existsSync(path.join(cwd, '.gigacode', 'settings.json'))) {
    return [`${capitalise(MISSING)}: файл настроек копии не найден, состояние серверов доступа не проверялось.`];
  }
  let result;
  try { result = await require('./local-mcp-check').check(cwd, { timeout: LIVE_WAIT, deadline }); }
  catch { return [`${capitalise(MISSING)}: проверка серверов доступа не ответила.`]; }
  const counts = result.counts || {};
  if (counts.total === null) return [`Серверы доступа на ${collectedAt} — ${word(LISTING_WORD, result.listing.reason)}.`];
  const lines = [`Серверы доступа на ${collectedAt} — состояние в момент среза: всего ${counts.total ?? 0}, ` +
    `поднято ${counts.lifted ?? 'не проверено'}, ждут подтверждения ${counts.awaitingApproval ?? 'не проверено'}.`];
  // Причина «не проверено» называется та, что была на самом деле: таймаут, отсутствие интерфейса и
  // непоместившийся ответ требуют разных действий.
  if (result.listing && !result.listing.source) {
    lines.push('Признак «поднят» не получен: ' + word(LISTING_WORD, result.listing.reason) + '.');
  }
  const servers = Array.isArray(result.servers) ? result.servers : [];
  for (const server of servers.slice(0, SERVER_ROWS)) {
    lines.push(`- ${clean(server.name, 60)}: ${[word(STATE_WORD, server.status), ...(server.reason ? [clean(server.reason, 30)] : []),
      word(CLIENT_WORD, server.clientState), word(APPROVAL_WORD, server.approval)].join(' / ')}`);
  }
  if (servers.length > SERVER_ROWS) lines.push(`- показаны ${SERVER_ROWS} из ${servers.length} секций; остальные перечисляет mcp-check.`);
  const secrets = result.secrets;
  if (secrets) {
    const missing = (Array.isArray(secrets.missing) ? secrets.missing : []).map(item => clean(item, 60));
    lines.push(`Имена ключей доступа: объявлено ${secrets.declared ?? 0}` +
      (secrets.valuesChecked ? (missing.length ? `, не найдено ${missing.length}: ${missing.slice(0, 8).join(', ')}` : ', все найдены в списке клиента')
        : ', заведённость значений не сверена') + '. Значения ключей не читаются и не выводятся.');
  }
  const hints = [...new Set((Array.isArray(result.hints) ? result.hints : []).map(shortHint))].filter(Boolean);
  if (hints.length) lines.push('Ближайшие шаги проверки: ' + hints.slice(0, 3).join(' · ') +
    (hints.length > 3 ? ` (показаны 3 из ${hints.length})` : '') + '.');
  return lines;
}

// Подсказки проверки написаны для печати в терминале и длиннее комментария: в снимок берётся первая
// мысль строки, остальное разработчик прочитает в самой проверке.
function shortHint(value) {
  const text = clean(value, 400);
  const head = text.split(/\s+—\s+/)[0];
  if (head.length <= 140) return head;
  const cut = text.slice(0, 140);
  return cut.slice(0, Math.max(cut.lastIndexOf(' '), 80)).trim() + '…';
}

// Реплика человека: тот же предикат, что у подтверждения отправки, чтобы счётчик диалога и граница
// среза считались по записям, которые набор действительно считает словами человека. Без номера
// сессии (разбор чужого журнала) локальная часть предиката остаётся, но печатается оговорка.
function humanTurn(row, session) {
  const subtypeOk = !row.subtype || row.subtype === 'mid_turn_user_message';
  if (session) return isUserTurn(row, session) && subtypeOk;
  return row.type === 'user' && row.provenance === 'real_user' && row.message?.role === 'user' &&
    !row.isSidechain && !row.agentName && !row.backgroundTurn && !row.forkedFrom && subtypeOk;
}

const RUN_PATH = /outputs[\\/](\d{4}-\d{2}-\d{2}_[a-zа-яё0-9]+(?:-[a-zа-яё0-9-]+)?)/g;

// Диалог разбирается из того же файла, который публикуется: сводку считает код, а не пересказ агента.
// Один буфер разбирается один раз — подготовка читает его дважды (выбор запуска и сборка снимка).
// Публичный контракт: разбор принимает байты журнала, строка приводится к буферу. Кэш висит на
// объекте буфера (WeakMap не принимает строки), поэтому строковый вход разбирается заново — медленно,
// но без TypeError, и этот путь закреплён самотестом.
const parsed = new WeakMap();
function dialogue(input, { session = null } = {}) {
  const buffer = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  const key = `${session || ''}|${buffer.length}`;
  const memo = parsed.get(buffer);
  if (memo && memo.key === key) return memo.value;
  const facts = { sessionBound: Boolean(session), records: 0, human: 0, calls: 0, quiet: 0, statuses: new Map(),
    tools: new Map(), kit: new Map(), skills: new Set(), models: new Set(), versions: [], lastVersion: null,
    mentioned: new Set(), named: new Set(), first: null, last: null, lastHuman: null, broken: 0 };
  for (const line of buffer.toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { facts.broken++; continue; }
    if (!row || typeof row !== 'object') { facts.broken++; continue; }
    facts.records++;
    const version = typeof row.version === 'string' ? clean(row.version, 20) : '';
    if (version) { if (!facts.versions.includes(version)) facts.versions.push(version); facts.lastVersion = version; }
    const model = clean(typeof row.model === 'string' ? row.model : row.message?.model, 40);
    if (model) facts.models.add(model);
    const stamp = typeof row.timestamp === 'string' ? clean(row.timestamp, 30) : null;
    if (stamp) { facts.first = facts.first || stamp; facts.last = stamp; }
    // Кандидатом на приложение считается только то, что назвал сам человек или что передал вызов
    // инструмента. Упоминание пути в ответе внешней системы заявкой человека не является: иначе
    // текст из чужой системы выбирал бы, чьи факты публикации попадут в отзыв.
    const human = humanTurn(row, session);
    let spoken = '';
    if (human) { facts.human++; facts.lastHuman = stamp || facts.lastHuman; spoken = authoredText(row) || ''; }
    const watched = [spoken];
    for (const part of Array.isArray(row.message?.parts) ? row.message.parts : []) {
      const call = part.functionCall;
      if (!call?.name) continue;
      facts.calls++;
      const name = clean(call.name, 40);
      if (QUIET_TOOLS.has(name)) facts.quiet++; else facts.tools.set(name, (facts.tools.get(name) || 0) + 1);
      if (/^skill$/i.test(name) && call.args?.skill) facts.skills.add(clean(call.args.skill, 40));
      const command = typeof call.args?.command === 'string' ? call.args.command : '';
      for (const match of command.matchAll(/kit\.js\s+([a-z][a-z-]*(?:[ -][a-z][a-z-]*)?)/g)) {
        const value = clean(match[1], 40);
        if (value) facts.kit.set(value, (facts.kit.get(value) || 0) + 1);
      }
      try { watched.push(JSON.stringify(call.args ?? '')); } catch { /* Неприводимые аргументы не участвуют в выборе. */ }
    }
    const status = clean(row.toolCallResult?.status, 30);
    // Счётчик живёт на Map: ключ приходит из журнала, и «constructor» или «__proto__» в объекте
    // испортить и арифметику, и публикуемый трейлер.
    if (status) facts.statuses.set(status, (facts.statuses.get(status) || 0) + 1);
    for (const match of line.matchAll(RUN_PATH)) facts.mentioned.add(match[1]);
    for (const text of watched) for (const match of String(text).matchAll(RUN_PATH)) facts.named.add(match[1]);
  }
  parsed.set(buffer, { key, value: facts });
  return facts;
}

function failures(statuses) {
  let total = 0;
  for (const [status, count] of statuses) if (!/^(success|ok)$/i.test(status)) total += count;
  return total;
}

function duration(first, last) {
  const start = Date.parse(first), end = Date.parse(last);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return 'не определена';
  const seconds = Math.round((end - start) / 1000);
  if (seconds < 60) return `${seconds} с`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} мин ${seconds % 60} с` : `${Math.floor(minutes / 60)} ч ${minutes % 60} мин`;
}

function topEntries(map, count) {
  return [...map].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, count)
    .map(([name, hits]) => `${name}${hits > 1 ? ' ×' + hits : ''}`).join(', ');
}

function statusEntries(statuses) {
  return [...statuses].sort((a, b) => b[1] - a[1]).map(([name, count]) => `${clean(name, 30)}=${count}`).join(', ');
}

function dialogueLines(facts, bytes, sha) {
  const lines = [`Диалог: записей ${facts.records}, реплик человека ${facts.human}, обращений к инструментам ${facts.calls}, ` +
    `с ошибочным статусом ${failures(facts.statuses)}, длительность ${duration(facts.first, facts.last)}` +
    (facts.broken ? `, повреждённых строк ${facts.broken}` : '') + '.'];
  if (!facts.sessionBound) lines.push('Номер сессии не передан: реплики человека считаны по всему файлу, счётчик и время события могут относиться к чужой части журнала.');
  if (facts.statuses.size) lines.push('Ответы инструментов по статусам: ' + statusEntries(facts.statuses) + '.');
  // Версия берётся из конца журнала: если клиент обновился посреди долгого дня, моменту сбоя
  // соответствует последняя, а не первая встреченная версия.
  const others = facts.versions.filter(item => item !== facts.lastVersion);
  lines.push('Клиент диалога: версия в конце журнала ' + (facts.lastVersion || 'не определена') +
    (others.length ? `, в диалоге встречались: ${others.join(', ')}` : '') +
    '; модель: ' + ([...facts.models].join(', ') || 'не определена') + '.');
  if (facts.skills.size) lines.push('Скиллы этого диалога: ' + [...facts.skills].join(', ') + '.');
  if (facts.kit.size) lines.push('Команды набора: ' + topEntries(facts.kit, 12) + '.');
  if (facts.tools.size) lines.push('Инструменты кроме чтения файлов: ' + topEntries(facts.tools, 10) + '.');
  if (facts.quiet) lines.push(`Чтение файлов и каталогов: ${facts.quiet} обращений.`);
  if (facts.mentioned.size) lines.push('Упомянутые запуски: ' + [...facts.mentioned].slice(0, 5).join(', ') +
    (facts.mentioned.size > 5 ? ` (показаны 5 из ${facts.mentioned.size})` : '') + '.');
  lines.push(`Файл журнала: ${bytes} байт, sha256 ${sha.slice(0, SHORT)}.`);
  return lines;
}

// Разрешённые события дают счётчики прохождения: разработчик фильтрует отзывы по статусу и
// категории, не открывая журнал. Категория приходит уже обезличенной сборкой разбора.
function stepCounts(events) {
  const hits = new Map();
  for (const event of events) hits.set(event.type, (hits.get(event.type) || 0) + 1);
  return { started: hits.get('step_started') || 0, completed: hits.get('step_completed') || 0,
    retries: hits.get('step_retry_authorized') || 0, decisions: hits.get('branch_decision') || 0 };
}

function runLines(cwd, output, issues) {
  const name = typeof output === 'string' ? output.replace(/^outputs[/\\]/, '').replace(/[/\\]+$/, '') : '';
  let facts;
  try {
    if (!validRunFolderName(name)) throw new Error('нужно точное имя папки запуска из карточки результата');
    require('../entities/process-facts').assertDiagnosticAccess(cwd, name);
    facts = require('../runtime/diagnostics').facts(cwd, name);
  } catch (error) {
    const reason = clean(error?.message, 160) || 'причина неизвестна';
    issues.push(`факты запуска ${clean(output, 60)} не приложены: ${reason}`);
    return { lines: [`${capitalise(MISSING)}: запуск ${clean(output, 60)} — ${reason}. Отправка продолжается без них.`], meta: null };
  }
  // Строки о моменте чтения отсекает производитель: они описывают машину, которая читает факты,
  // а в отзыве были бы прочитаны как момент сбоя.
  const skip = require('../runtime/diagnostics').READ_TIME_PREFIXES;
  const head = facts.head.filter(line => line && !skip.some(prefix => line.startsWith(prefix)));
  const shown = facts.eventLines.slice(-MAX_EVENTS);
  const hidden = facts.count - shown.length;
  const steps = stepCounts(facts.events);
  const category = clean((facts.head.find(line => line.startsWith('Категория сбоя:')) || '').split(': ').slice(1).join(': '), 80);
  const lines = [`Запуск ${clean(name, 60)}: факты контрольного журнала, категория сбоя не является установленной причиной.`,
    ...head.map(line => '- ' + clean(line, 140)),
    `События: шагов начато ${steps.started}, завершено ${steps.completed}, решений ветвления ${steps.decisions}, ` +
      `повторов ${steps.retries}.`,
    ...shown.map(line => '  ' + clean(line, 140)),
    ...(hidden > 0 ? [`  показаны последние ${shown.length} событий из ${facts.count}`] : [])];
  return { lines, meta: { status: facts.status, category: category || 'не определена', ...steps } };
}

function trailerLines({ revision, branch, version, node, gitClient, team, facts, run, runSource, runMeta, bytes, sha, warnings, issues }) {
  const values = {
    'Rockit-Commit': revision.commit || 'unknown',
    'Rockit-Branch': clean(branch, 60).replace(/\s+/g, '_') || 'unknown',
    // Три значения различаются специально: 'none' — человек выбрал работу без команды,
    // 'unknown' — настройки копии не прочитаны. Сводить их к одному нельзя.
    'Team-Id': team && team.known ? (team.id ? clean(team.id, 40).replace(/\s+/g, '_') : 'none') : 'unknown',
    'GigaCode-Version': version || 'unknown',
    'Node-Version': node,
    'Git-Version': clean(gitClient, 40).replace(/\s+/g, '_') || 'unknown',
    'Dialog-Records': facts.records,
    'Dialog-Human-Turns': facts.human,
    'Dialog-Tool-Calls': facts.calls,
    'Dialog-Tool-Failures': failures(facts.statuses),
    'Run-Output': run ? clean(run, 60).replace(/\s+/g, '_') : 'none',
    'Run-Source': run ? (runSource || 'unknown') : 'none',
    'Run-Status': runMeta ? clean(runMeta.status, 30).replace(/\s+/g, '_') : 'none',
    'Run-Category': runMeta ? clean(runMeta.category, 80).replace(/\s+/g, '_') : 'none',
    'Run-Steps': runMeta ? `${runMeta.started}_${runMeta.completed}_${runMeta.decisions}_${runMeta.retries}` : 'none',
    'Journal-Bytes': bytes,
    'Journal-Sha256': sha,
    'Secret-Hint-Kinds': warnings.length ? warnings.map(item => clean(item.kind, 30).replace(/\s+/g, '_')).join(',') : 'none',
    'Context-Issues': issues.length || 'none',
  };
  return Object.entries(values).map(([key, value]) => `${key}: ${value}`).join('\n');
}

// Источник времени события называется тем, чем он является. Журнал говорит «из последней реплики
// человека» только когда действительно прочитал журнал (сбор комментария); срез по команде набора
// журнал не открывает и обязан сказать, что время передано извне. Полная строка — публиковое
// утверждение, на которое ссылается справочник, поэтому собрана в одном месте.
function eventBoundary(eventFrom) {
  return eventFrom === 'journal' ? 'время события взято из последней реплики человека'
    : 'время события передано человеком при вызове copy-state --event, журналом оно не подтверждается';
}

// Разделяемый срез состояния копии. Его печатают и комментарий обратной связи, и команда чтения
// состояния: разбор сбоя и отзыв, сделанные в одном диалоге, называют те же версии и то же
// состояние серверов либо явно разные времена сборки.
async function sections(cwd, { live = false, event = null, eventFrom = 'cli', version = null } = {}) {
  const started = Date.now();
  const deadline = started + BUDGET_MS;
  const collectedAt = new Date(started).toISOString();
  const revision = revisionOf(cwd);
  const branch = clean(git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 60);
  const clientGit = gitVersion(cwd);
  const team = branch === 'my' ? teamFacts(cwd) : { known: false, reason: 'личная ветка не проверена' };
  // Границы собираются одной строкой: хвостовой разделитель не должен попадать в публикуемый текст.
  const bounds = ['Он описывает момент подготовки снимка и мог измениться за время диалога'];
  if (event !== null) bounds.push(eventBoundary(eventFrom));
  const header = [`Срез состояния копии собран ${collectedAt}.`, bounds.join('; ') + '.',
    ...(event !== null ? [`Событие: ${event || 'не определено'}.`] : []), ''];

  // Версия клиента для разбора без журнала: короткая попытка, не съедающая бюджет живых проверок.
  const probe = Math.min(LIVE_WAIT, Math.max(1000, Math.floor((deadline - started) / 4)));
  const known = version || (live ? clientVersion(cwd, probe) : null);

  const machine = [
    'Версии: GigaCode ' + (known || 'не определена') + ', Node ' + process.version + ', Git ' + clientGit,
    `RocKit: ${(revision.commit || 'не определён').slice(0, 12)} (${branchKind(branch)}; ветка ${branch || 'не определена'}; ` +
      `локальные изменения: ${revision.dirty === true ? 'есть' : revision.dirty === false ? 'нет' : 'не определены'}).`,
    ...(await bundleLines(cwd, live ? deadline : null).catch(() => [`${capitalise(MISSING)}: архив серверов доступа не прочитан.`])),
    'Машина: ' + [os.type(), clean(os.release(), 30), os.arch(), `хост ${os.hostname() || 'не определён'}`,
      `домашний каталог ${os.homedir()}`, `рабочая копия ${cwd}`].join(', ') + '.',
    `Часовой пояс: ${zone()}.`, '',
  ];

  // Ожидаемое время живого обхода несопоставимо с файловыми проверками: десятки секунд против
  // долей секунды, поэтому вид по умолчанию читает только файлы копии (rk-diagnose идёт именно им).
  const remaining = deadline - Date.now();
  const connectivity = !live
    ? [`${capitalise(MISSING)}: живые проверки серверов не выполнялись — срез читает файлы копии, поднятые подключения спрашивают флагом --live.`]
    : remaining > 2000
      ? await serverLines(cwd, { deadline, collectedAt }).catch(() => [`${capitalise(MISSING)}: проверка серверов доступа не ответила.`])
      : [`${capitalise(MISSING)}: живые проверки серверов не выполнились — бюджет подготовки исчерпан до обращения к интерфейсу клиента.`];

  return { collectedAt, head: header, machine, setup: setupLines(cwd, team), connectivity,
    state: { revision, branch, version: known, gitClient: clientGit, team } };
}

// Только срез состояния, без журнала диалога: его читает разбор сбоя, чтобы не переписывать
// формулировки обратной связи своими словами.
async function slice(cwd, options = {}) {
  const part = await sections(cwd, options);
  return { version: 1, collectedAt: part.collectedAt, lines: [...part.head, ...part.machine, ...part.setup, ...part.connectivity] };
}

function existingRun(cwd, name) {
  try { return validRunFolderName(name) && fs.statSync(path.join(cwd, 'outputs', name), { throwIfNoEntry: false })?.isDirectory(); }
  catch { return false; }
}

// Запуски, названные в самом диалоге: автоподхват снимает с человека передачу пути, но право
// копии на запуск по-прежнему проверяется при сборке, а несуществующие имена отбрасываются здесь.
function runCandidates(buffer, cwd, { session = null } = {}) {
  const known = [...dialogue(buffer, { session }).named].filter(name => existingRun(cwd, name));
  return known.sort().reverse().slice(0, 5);
}

// Тело снимка состояния. Слов человека здесь нет: они становятся частью сообщения при публикации,
// а этот текст замораживается вместе с подтверждением и больше не меняется.
async function collect(cwd, { transcript, run = null, runSource = null, warnings = [], session = null } = {}) {
  const issues = [];
  const facts = dialogue(transcript, { session });
  const sha = digest(transcript);
  const part = await sections(cwd, { live: true, event: facts.lastHuman, eventFrom: 'journal', version: facts.lastVersion });

  // Запуск назван человеком, но его папки нет: разработчик обязан отличить «не обсуждали» от
  // «обсуждали, но удалить нечего» — иначе пропажа раздела выглядит как отсутствие события.
  const unattached = [...facts.named].filter(name => !existingRun(cwd, name)).slice(0, 5);
  if (unattached.length) issues.push(`запуски ${unattached.join(', ')} упомянуты в диалоге, но их папок нет в копии — факты не приложены`);

  const tail = ['', 'Ограничения: доступность данных в системах этим снимком не проверялась; сырые ошибки,',
    'параметры шагов, содержимое результатов и переписка вне журнала диалога не включены.',
    warnings.length ? 'Предупреждения снимка о секретах: ' + warnings.map(item => `${clean(item.kind, 30)} — ${item.count}`).join(', ') +
      '. Значения не выводятся; отправка с закрытым ключом блокируется.' : 'Предупреждений снимка о секретах нет.',
    ...(unattached.length ? ['В диалоге упомянуты запуски ' + unattached.join(', ') + ' — папки не найдены, факты не приложены.'] : []), ''];

  const runSection = run ? runLines(cwd, run, issues) : null;
  const dialog = dialogueLines(facts, transcript.length, sha);
  const foot = trailerLines({ ...part.state, node: process.version.replace(/^v/, ''), facts, run,
    runSource: run ? runSource : null, runMeta: runSection && runSection.meta,
    bytes: transcript.length, sha, warnings, issues });
  const body = [...part.head, ...part.machine, ...part.setup, ...part.connectivity];
  const close = extra => [...body, ...extra, ...tail, foot];

  // Длина комментария ограничена, и каждое сокращение названо в тексте: отсутствие раздела читают
  // как «такого не было». Слова человека и границы среза не опускаются ни в одной форме.
  const full = close([...dialog, ...(runSection ? ['', ...runSection.lines] : [])]);
  const shortRun = close([...dialog, ...(runSection ? ['', runSection.lines[0], CLIPPED_RUN] : [])]);
  const noLists = close([...dialog.filter(line => !line.startsWith('Инструменты') && !line.startsWith('Команды набора')), CLIPPED_LISTS,
    ...(runSection ? ['', runSection.lines[0], CLIPPED_RUN] : [])]);
  const minimal = close([dialog[0], TRUNCATED]);
  const shapes = [{ name: null, lines: full }, { name: 'run-events', lines: shortRun },
    { name: 'tool-lists', lines: noLists }, { name: 'minimal', lines: minimal }];
  const index = shapes.findIndex(item => Buffer.byteLength(item.lines.join('\n'), 'utf8') <= LIMITS.body);
  // Секции, чувствительные к длине, опускаются первыми: слова человека и границы среза остаются.
  const taken = shapes[index < 0 ? shapes.length - 1 : index];
  return { body: taken.lines.join('\n'), issues, collectedAt: part.collectedAt, clipped: taken.name,
    overLimit: index < 0 };
}

// Разбор аргументов команды вынесен отдельно и ничего не читает: порядок флагов проверяется самотестом
// без живого обхода, который стоит десятки секунд. Флаги принимаются в любом порядке — напечатанная
// справка обещает «[--live] [--event <время события>]», и обещанный порядок обязан работать.
// Значение, похожее на флаг, неизвестный флаг и посторонняя строка отвергаются: иначе событие было бы
// напечатано из другого источника, чем заявлено в границах среза.
function parseCliArgs(args) {
  let live = false, event = null, problem = null;
  for (let index = 0; index < args.length && !problem; index++) {
    const arg = args[index];
    if (arg === '--live') live = true;
    else if (arg === '--event') {
      const value = args[++index];
      if (value === undefined || String(value).startsWith('-')) problem = '--event требует время события';
      else if (event !== null) problem = '--event передавать один раз';
      else event = clean(value, 30);
    } else if (arg.startsWith('--')) problem = 'неизвестный флаг ' + clean(arg, 40);
    else problem = 'лишние аргументы: ' + clean(arg, 40);
  }
  return problem ? { ok: false, problem } : { ok: true, live, event };
}

module.exports = { collect, slice, runCandidates, dialogue, failures, LIMITS, WORDS: { STATE_WORD, CLIENT_WORD,
  APPROVAL_WORD, PERSONAL_STATE, PERSONAL_BRANCH, ACCESS_STATE, LISTING_WORD }, branchKind, eventBoundary,
  parseCliArgs };
if (require.main === module) {
  const options = parseCliArgs(process.argv.slice(2));
  if (!options.ok) {
    console.error(options.problem + '. Использование: node tools/kit.js copy-state [--live] [--event <время события>]');
    process.exitCode = 2;
  } else {
    // Корень копии определяется по репозиторию, а не по рабочему каталогу, и с ожиданием: вне
    // рабочего дерева Git человек получает штатный отказ вместо стек-трейса клиента, а зависший
    // вызов не держит подготовку отзыва. Источник времени события здесь — сам вызов команды.
    const cwd = git(process.cwd(), 'rev-parse', '--show-toplevel');
    if (!cwd) {
      console.error('Срез состояния не собран: текущий каталог не относится к рабочей копии RocKit.');
      process.exitCode = 1;
    } else slice(cwd, { live: options.live, event: options.event, eventFrom: 'cli' })
      .then(printed => console.log(JSON.stringify(printed, null, 2)),
        error => { console.error(clean(error?.message, 160) || 'Срез состояния не собран.'); process.exitCode = 1; });
  }
}
