'use strict';
// Помощник шага read-calendars: переносит выдачи календаря в папку прогона КОПИРОВАНИЕМ.
// Тело ответа не набирается в аргументы инструментов и не печатается: большой ответ клиент
// сохраняет файлом, помощник читает тот файл сам и отдаёт в консоль только счётчики.
//
//   node actions/read-calendars/scripts/save-raw.js <выпуск> --slots (--file <путь> | --from-log <журнал> <строка> | --stdin)
//   node actions/read-calendars/scripts/save-raw.js <выпуск> --page <адрес> <день> (--file <путь> | --from-log … | --stdin)
//   node actions/read-calendars/scripts/save-raw.js <выпуск> --availability <день> (--file <путь> | --from-log … | --stdin)
//
// --slots — подбор окон (calendar_find_slots) одним обращением по всему окну и всем адресам:
//           штатный живой путь. Ответ содержит занятость каждого адреса, поэтому помощник
//           раскладывает его по файлам адресов тем же способом, что и график занятости, а
//           честные признаки ответа (complete, unverifiedFree, усечение по потолку, сколько
//           блоков пришли с темами) пишет отдельным файлом для разборщика.
// --page — список встреч своего ящика (calendar_list_events) за один день окна.
// --availability — график занятости (calendar_get_availability): один ответ на все адреса,
//                помощник раскладывает его по файлам адресов сам.
// Дни и адреса брать из шелла русскими словами нельзя; адреса — только из артефакта identify.
const fs = require('node:fs'), path = require('node:path');

const { sanitizeAddress, toLocalStamp } = require('../runtime');
const { runContext } = require('./build-busy-map');

const RAW = ['inputs', 'calendar-raw'];
const PAGES = [...RAW, 'pages'];

// В сохранённом клиентом ответе лежит несколько JSON-документов подряд (выдача дублируется),
// поэтому JSON.parse всего файла падает. Сканер собирает документы балансом фигурных скобок
// с учётом строк и экранирования; нечитаемые куски пропускает, а не выкидывает файл целиком.
function jsonDocuments(text) {
  const body = String(text || '');
  const found = [];
  let depth = 0, start = -1, inString = false, escaped = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') { if (depth === 0) start = i; depth++; continue; }
    if (ch !== '}') continue;
    depth--;
    if (depth === 0 && start >= 0) {
      try {
        const value = JSON.parse(body.slice(start, i + 1));
        if (value && typeof value === 'object' && !Array.isArray(value)) found.push(value);
      } catch { /* прозу между документами пропускаем */ }
      start = -1;
    }
  }
  // Дубли одной и той же выдачи не должны удваивать блоки занятости.
  const seen = new Set();
  return found.filter((doc) => {
    const key = JSON.stringify(doc);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function readSource(argv, mode) {
  const at = argv.indexOf('--file');
  if (at >= 0) {
    const target = argv[at + 1];
    if (!target) throw new Error('--file: нужен путь к сохранённому ответу клиента');
    return fs.readFileSync(target, 'utf8');
  }
  const logAt = argv.indexOf('--from-log');
  if (logAt >= 0) return fromSessionLog(argv[logAt + 1], argv[logAt + 2], mode);
  if (argv.includes('--stdin')) return fs.readFileSync(0, 'utf8');
  throw new Error('Нужен источник выдачи: --file <путь сохранённого ответа>, ' +
    '--from-log <журнал сессии> [строка выдачи] или --stdin');
}

// Запись журнала хранит ответ средства доступа одной строкой внутри своего JSON, поэтому тело
// лежит за экранированием: сначала разбираем запись и вытаскиваем из неё все строки, а уже в
// них ищем документы. Обход по сырой строке нашёл бы вместо выдачи саму запись журнала.
function journalDocuments(line) {
  let row = null;
  try { row = JSON.parse(line); } catch { /* строка журнала разобрана не была — читаем как есть */ }
  const texts = [];
  const walk = (node) => {
    if (typeof node === 'string') { texts.push(node); return; }
    if (Array.isArray(node)) { for (const v of node) walk(v); return; }
    if (node && typeof node === 'object') { for (const v of Object.values(node)) walk(v); }
  };
  if (row === null) texts.push(line); else walk(row);
  return texts.flatMap((t) => jsonDocuments(t));
}

// Форма ответа, по которой выдачу нужной операции отличают от любой другой записи: у подбора
// окон и графика занятости есть список адресов, у списка встреч — список блоков. Без этой
// проверки помощник забирает из журнала первую строку, где встретился маркер, а в журнал
// попадает и сама команда агента с этим маркером — проверено 12.12.2026 на отказе с заведомо
// несуществующей строкой.
const SHAPE = {
  slots: (doc) => Array.isArray(doc.attendees),
  availability: (doc) => Array.isArray(doc.attendees),
  page: (doc) => Array.isArray(doc.appointments),
};

// Клиент отдаёт большой ответ прямо в диалог, и сохранённого файла снаружи нет — пути для
// --file не существует. Журнал сессии — единственное место, где тело лежит целиком: помощник
// берёт оттуда последнюю выдачу нужной формы, при надобности — со отличительной строкой
// операции (маркер нужен, когда в журнале несколько окон). Тело всё равно не набирается
// руками — перепечатка ответа подбора окон стоила 257 секунд на шаг (замер 12.12.2026),
// а копирование из журнала стоит одну команду.
function fromSessionLog(logPath, marker, mode) {
  if (!logPath) throw new Error('--from-log: нужен путь к журналу сессии');
  const shape = SHAPE[mode];
  const want = typeof marker === 'string' && marker.startsWith('--') ? '' : (marker || '');
  const escaped = JSON.stringify(want).slice(1, -1);
  let raw = '';
  try { raw = fs.readFileSync(logPath, 'utf8'); } catch { throw new Error(`журнал сессии не читается: ${logPath}`); }
  let last = null;
  for (const line of raw.split('\n')) {
    for (const doc of journalDocuments(line)) {
      if (!shape(doc)) continue;
      if (want) {
        const body = JSON.stringify(doc);
        if (!body.includes(want) && !body.includes(escaped)) continue;
      }
      last = doc;
    }
  }
  if (!last) {
    throw new Error(`в журнале ${logPath} нет выдачи ${mode}` +
      (want ? ` со строкой «${want}»` : '') + ' — обратитесь к операции заново');
  }
  return JSON.stringify(last);
}

function writeRunFile(dir, parts, name, text) {
  const at = path.join(dir, ...parts);
  fs.mkdirSync(at, { recursive: true });
  fs.writeFileSync(path.join(at, name), text);
  return path.posix.join(...parts, name);
}

function listPages(dir) {
  const at = path.join(dir, ...PAGES);
  try { return fs.readdirSync(at); } catch { return []; }
}
function pageDocs(dir, name) {
  let text = '';
  try { text = fs.readFileSync(path.join(dir, ...PAGES, name), 'utf8'); } catch { return []; }
  return jsonDocuments(text);
}

// Список встреч: страницы одного адреса объединяются в одно тело того же вида, что и один
// ответ сервера ({appointments, count}) — разборщик действия про версию формата не знает.
// count = максимальный постраничный, иначе склейка дней сама создала бы ложное усечение.
function mergeEvents(dir, san) {
  const pages = listPages(dir).filter((n) => n.startsWith(`${san}.`) && n.endsWith('.json'));
  const blocks = new Map();
  let maxCount = 0, failure = '';
  for (const name of pages) {
    const docs = pageDocs(dir, name);
    if (!docs.length) {
      if (!failure) failure = fs.readFileSync(path.join(dir, ...PAGES, name), 'utf8');
      continue;
    }
    for (const doc of docs) {
      for (const item of doc.appointments || []) blocks.set(JSON.stringify(item), item);
      const count = Number(doc.count);
      if (Number.isFinite(count) && count > maxCount) maxCount = count;
    }
  }
  const appointments = [...blocks.values()].sort((a, b) => String(a.start).localeCompare(String(b.start)));
  if (failure && !blocks.size) return writeRunFile(dir, RAW, `${san}.json`, failure);
  const merged = { appointments, count: maxCount || appointments.length };
  if (pages.length > 1) merged.страниц = pages.length;
  return writeRunFile(dir, RAW, `${san}.json`, JSON.stringify(merged, null, 1));
}

// График занятости и подбор окон: один ответ на несколько адресов раскладывается по файлам
// адресов, как того ждёт разборщик (в файле адреса он ищет свой элемент attendees).
function mergeAvailability(dir) {
  const pages = listPages(dir).filter((n) => /^(availability|slots)\./.test(n) && n.endsWith('.json'));
  const byEmail = new Map();
  let period = null;
  for (const name of pages) {
    for (const doc of pageDocs(dir, name)) {
      if (!period) period = doc.window || doc.period || null;
      for (const one of doc.attendees || []) {
        const email = String(one.attendee || '').trim();
        if (!email) continue;
        const san = sanitizeAddress(email);
        const acc = byEmail.get(san) || { email, блоки: new Map(), события: [], дни: [], часы: '', ok: true, причин: '', видов: [], тем: 0, пустых: 0 };
        acc.ok = acc.ok && one.ok === true;
        if (!acc.причин && one.reason) acc.причин = String(one.reason);
        if (one.view) acc.видов.push(String(one.view));
        acc.тем += Number(one.subjectBlocks) || 0;
        // Ни одного интервала по адресу — общий признак пустого окна, его теряет склейка файлов.
        if (one.emptyWindow === true) acc.пустых++;
        for (const item of one.busy || []) acc.блоки.set(JSON.stringify(item), item);
        acc.события.push(...(one.events || []));
        acc.дни.push(...(one.freeDays || []));
        acc.часы = acc.часы || one.workHours || '';
        byEmail.set(san, acc);
      }
    }
  }
  const files = [];
  for (const [san, acc] of byEmail) {
    const body = {
      ...(period ? { period } : {}),
      attendees: [{
        attendee: acc.email, ok: acc.ok, workHours: acc.часы,
        busy: [...acc.блоки.values()], events: acc.события, freeDays: [...new Set(acc.дни)],
        ...(acc.причин ? { reason: acc.причин } : {}),
        ...(acc.видов.length ? { view: [...new Set(acc.видов)].join(', ') } : {}),
        subjectBlocks: acc.тем,
        emptyWindow: acc.пустых > 0 && !acc.блоки.size && !acc.события.length
      }]
    };
    if (pages.length > 1) body.страниц = pages.length;
    files.push(writeRunFile(dir, RAW, `${san}.json`, JSON.stringify(body, null, 1)));
  }
  return files;
}

// Честные признаки ответа подбора окон. Разборщик по ним отличает «свободен» от «не публикует
// занятость», а усечение по потолку окон и недоступные адреса не теряются при пересказе выдачи.
function writeSlotsMeta(dir, docs) {
  const at = path.join(dir, ...RAW, 'slots-meta.json');
  let prev = {};
  try { prev = JSON.parse(fs.readFileSync(at, 'utf8')); } catch { /* первого ответа ещё нет */ }
  const meta = {
    окно: prev.окно || '',
    адрес: prev.адрес && typeof prev.адрес === 'object' ? prev.адрес : {},
    complete: prev.complete === undefined ? null : prev.complete,
    unavailable: Array.isArray(prev.unavailable) ? prev.unavailable : [],
    truncated: Boolean(prev.truncated),
    droppedSlots: Number(prev.droppedSlots) || 0,
    unverifiedFree: Array.isArray(prev.unverifiedFree) ? prev.unverifiedFree : [],
    detailsRequested: Boolean(prev.detailsRequested)
  };
  for (const doc of docs) {
    if (!Array.isArray(doc.attendees)) continue;
    // Сервер называет окно строкой вида «2026-12-14 — 2026-12-18»; в мета кладутся сами даты,
    // чтобы разборщик сверял их со своим окном без зависимости от разделителя.
    const days = String(doc.window || '').match(/\d{4}-\d{2}-\d{2}/g) || [];
    if (days.length === 2) meta.окно = `${days[0]}…${days[1]}`;
    if (doc.complete !== undefined) meta.complete = doc.complete === true;
    for (const one of doc.unavailable || []) if (!meta.unavailable.includes(String(one))) meta.unavailable.push(String(one));
    if (doc.truncated === true) meta.truncated = true;
    if (Number(doc.droppedSlots) > meta.droppedSlots) meta.droppedSlots = Number(doc.droppedSlots);
    for (const one of doc.unverifiedFree || []) if (!meta.unverifiedFree.includes(String(one))) meta.unverifiedFree.push(String(one));
    if (doc.detailsRequested === true) meta.detailsRequested = true;
    for (const one of doc.attendees) {
      const email = String(one.attendee || '').trim().toLowerCase();
      if (!email) continue;
      meta.адрес[email] = {
        ok: one.ok === true,
        причина: one.reason ? String(one.reason) : '',
        доступныхБлоков: (one.busy || []).length,
        блоковСТемой: (one.events || []).filter((e) => e && e.subject).length,
        публикацияПуста: one.ok === true && !(one.busy || []).length,
        вид: one.view ? String(one.view) : ''
      };
    }
  }
  fs.mkdirSync(path.join(dir, ...RAW), { recursive: true });
  fs.writeFileSync(at, JSON.stringify(meta, null, 1));
  return { file: path.posix.join(...RAW, 'slots-meta.json'), meta };
}

function main() {
  const argv = process.argv.slice(2);
  const mode = argv.includes('--slots') ? 'slots' : argv.includes('--page') ? 'page' : argv.includes('--availability') ? 'availability' : null;
  if (!mode) throw new Error('Нужен режим: --slots, --page <адрес> <день> или --availability <день>');
  const ctx = runContext(argv[0], process.cwd(), false);
  const p = ctx.state.params || {};
  const day = mode === 'slots' ? '' : String(argv[mode === 'page' ? 3 : 2] || '');
  if (mode !== 'slots' && !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('День окна нужен в форме YYYY-MM-DD');
  if (mode !== 'slots' && p.windowFrom && (day < String(p.windowFrom) || day > String(p.windowTo))) {
    throw new Error(`день ${day} вне окна прогона ${p.windowFrom}…${p.windowTo} — выдача читалась не про это окно`);
  }

  const text = readSource(argv, mode);
  const docs = jsonDocuments(text);
  if (mode === 'slots') {
    // Сервер отвечает окном в форме «2026-12-14 — 2026-12-18»: сверяются сами даты, а не строка
    // целиком, иначе смена разделителя в выдаче читалась бы как чужое окно.
    for (const win of [...new Set(docs.filter((d) => Array.isArray(d.attendees)).map((d) => String(d.window || '')))]) {
      const days = win.match(/\d{4}-\d{2}-\d{2}/g) || [];
      if (days.length !== 2 || days[0] !== String(p.windowFrom) || days[1] !== String(p.windowTo)) {
        throw new Error(`окно ответа «${win}» не совпадает с окном прогона ${p.windowFrom}…${p.windowTo} — подбирать окно по другой выдаче нельзя`);
      }
    }
  }
  const stored = mode === 'page'
    ? writeRunFile(ctx.dir, PAGES, `${sanitizeAddress(argv[2])}.${day}.json`, text)
    : mode === 'slots'
      ? writeRunFile(ctx.dir, PAGES, `slots.${p.windowFrom || 'okno'}.json`, text)
      : writeRunFile(ctx.dir, PAGES, `availability.${day}.json`, text);

  let ready = [];
  let blocks = 0;
  if (mode === 'page') {
    const san = sanitizeAddress(argv[2]);
    const file = path.join(ctx.dir, ...RAW, `${sanitizeAddress(argv[2])}.json`);
    ready = [mergeEvents(ctx.dir, san)];
    let merged = null;
    try { merged = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* страница текстом отказа */ }
    if (!merged || !Array.isArray(merged.appointments)) {
      console.log(JSON.stringify({ режим: 'список встреч', адрес: argv[2], день: day,
        итог: 'выдача не разобрана как JSON — записана текстом отказа обращения', блоков: 0,
        файлов: [stored, ...ready] }, null, 1));
      return;
    }
    blocks = (merged.appointments || []).length;
    // Даты выдачи вне окна — признак того, что сервер не увидел имена параметров окна
    // и ушёл в окно по умолчанию (см. «Имена параметров окон надо брать отсюда»). День берут
    // общим разборщиком меток: форма выдачи «Mon Dec 14 2026 …» со строковым сравнением даёт
    // ложное «вне окна» на всех блоках.
    const внеОкна = (merged.appointments || []).filter((m) => {
      const stamp = toLocalStamp(m.start);
      return stamp && (stamp.дата < String(p.windowFrom) || stamp.дата > String(p.windowTo));
    }).length;
    console.log(JSON.stringify({ режим: 'список встреч', адрес: argv[2], день: day,
      страниц: listPages(ctx.dir).filter((n) => n.startsWith(`${san}.`)).length,
      документовВОтвете: docs.length, блоков: blocks, внеОкна, файлы: [stored, ...ready] }, null, 1));
    return;
  }
  ready = mergeAvailability(ctx.dir);
  const busy = docs.reduce((n, doc) => n + (doc.attendees || []).reduce((m, one) => m + (one.busy || []).length, 0), 0);
  if (mode !== 'slots') {
    console.log(JSON.stringify({ режим: 'график занятости', день: day, адресов: ready.length, интервалов: busy,
      файловПоготово: ready.length, файлы: [stored, ...ready] }, null, 1));
    return;
  }
  const written = writeSlotsMeta(ctx.dir, docs);
  const withTopic = docs.reduce((n, doc) => n + (doc.attendees || []).reduce((m, one) => m + (one.events || []).filter((e) => e && e.subject).length, 0), 0);
  console.log(JSON.stringify({
    режим: 'подбор окон', окно: written.meta.окно || `${p.windowFrom}…${p.windowTo}`,
    адресов: ready.length, интервалов: busy, блоковСТемой: withTopic,
    полныйОтвет: written.meta.complete, недоступныхАдресов: written.meta.unavailable.length,
    усечёнПоПотолку: written.meta.truncated, отброшенныхОкон: written.meta.droppedSlots,
    свободаНеПодтверждена: written.meta.unverifiedFree, детальныйЗапрос: written.meta.detailsRequested,
    файлы: [stored, written.file, ...ready]
  }, null, 1));
}

if (require.main === module) { try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; } }
module.exports = { jsonDocuments, mergeEvents, mergeAvailability, writeSlotsMeta };
