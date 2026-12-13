'use strict';
// Помощник шага read-calendars: разбор сохранённых выдач календаря в карту занятости.
// Сети не касается: читает сырые ответы из папки прогона и параметры прогона, пишет карту и
// spec сохранения, в консоль отдаёт только счётчики.
//
//   node actions/read-calendars/scripts/build-busy-map.js <выпуск или путь к outputs/…> [--сохранить]
//   node actions/read-calendars/scripts/build-busy-map.js <выпуск> --сводка
//
// Без флагов помощник пишет карту и spec сохранения; --сохранить дополнительно выполняет само
// сохранение артефакта через контроллер тем самым spec, что лежит в файле. --сводка считает те же
// числа и ничего не пишет.
//
// Список людей и окно брать из аргументов шелла не нужно — они читаются из параметров прогона
// (state.json). Русские ФИО в командной строке набираются ошибочно чаще, чем правильно.
//
// Сырые выдачи ожидаются файлами в <прогон>/.run/inputs/calendar-raw/<адрес>.json, по одному на
// человека: либо тело ответа инструмента ({appointments, count}), либо текст ошибки обращения.
// Отсутствие файла отличается от ошибки обращения — это разный исход для человека.
const fs = require('node:fs'), path = require('node:path');

const SAFE = require('../../../tools/lib/core/safe-path');
const { toLocalStamp, minutes, sanitizeAddress, people, addDays, wantedList } = require('../runtime');
// Флаг сводки: посчитать те же блоки теми же разборщиками и показать числа по дням, ничего
// не записывая. Нужен, чтобы сверка чисел не писалась отдельным скриптом со своим парсингом
// дат — формы выдачи у списка встреч и графика занятости разные, и второй разбор расходится
// с первым ровно на этом месте.
const SUMMARY = process.argv.slice(2).some((a) => a === '--сводка' || a === '--check');
const SAVE = process.argv.slice(2).some((a) => a === '--сохранить' || a === '--save');

function runContext(value, cwd = process.cwd(), needCard = true) {
  const raw = String(value || '').replace(/\\/g, '/').replace(/\/$/, '').replace(/\/\.run$/, '');
  const output = path.basename(raw);
  if (!require('../../../tools/lib/core/paths').validRunFolderName(output)) throw new Error('Нужен точный output прогона');
  const folder = SAFE.inside(cwd, 'outputs/' + output);
  if (raw !== output && path.resolve(cwd, raw) !== path.resolve(folder)) throw new Error('Путь должен указывать на outputs/<output> этой копии');
  const dir = SAFE.inside(folder, '.run');
  const state = JSON.parse(fs.readFileSync(SAFE.inside(dir, 'state.json'), 'utf8'));
  const card = needCard ? require('../../../tools/lib/integrations/gigacode-run').run(cwd, 'next', { output }) : null;
  return { output, dir, state, card };
}

// Ответ инструмента отличается от отказа обращения: пустой список при успешном вызове — это
// настоящая свобода, а недоступный календарь остаётся непроверенным.
function classifyFailure(text) {
  const body = String(text || '');
  if (/timed?[\s-]?out|ETIMEDOUT|таймаут/i.test(body)) return { доступ: 'не проверено', причина: 'календарь не ответил за отведённое время — занятость не проверена' };
  if (/401|403|unauthor|forbidden|access denied|отказ.*доступ/i.test(body)) return { доступ: 'нет доступа', причина: 'отказ доступа к календарю — занятость не проверена' };
  return { доступ: 'не проверено', причина: 'обращение к календарю завершилось ошибкой — занятость не проверена' };
}
function rawFile(dir, email) {
  const name = sanitizeAddress(email) + '.json';
  const at = path.join(dir, 'inputs', 'calendar-raw');
  // existsSync на этой машине наблюдался кратковременно неверным при свежих файлах;
  // перечисление каталога даёт согласованный ответ, поэтому оно и решает.
  let list = [];
  try { list = fs.readdirSync(at); } catch { return null; }
  if (!list.includes(name)) return null;
  try { return { name, text: fs.readFileSync(path.join(at, name), 'utf8') }; }
  catch (e) { return { name, text: `Error: сырая выдача не читается: ${e.code}` }; }
}
function blocksOf(body, где, от, до) {
  // Список встреч (calendar_list_events) статуса занятости не отдаёт — его поля это тема, место,
  // автор, отмена и повтор. Поэтому блоки отсюда всегда считаются подтверждённой занятостью:
  // предварительным может оказаться любой из них, и угадать это по этой выдаче нельзя.
  const out = [];
  for (const item of body.appointments || []) {
    const start = toLocalStamp(item.start);
    const end = toLocalStamp(item.end);
    if (!start || !end) throw new Error(`${где}: нераспознанная форма даты у встречи «${item.subject || 'без темы'}» — ожидается форма выдачи календаря «Mon Dec 07 2026 11:00:00 GMT+0300» или метка графика «2026-12-07T08:00:00.000Z»`);
    if (до && end.дата < от) continue;
    if (от && start.дата > до) continue;
    const allDay = item.isAllDay === true;
    // Многодневный блок занимает каждый день окна целиком, кроме границ: иначе встреча
    // «чт→пт» молча снимает занятость со второго дня (замер 06.12.2026 — «Отсутствие»).
    for (let d = start.дата < от ? от : start.дата; d <= end.дата && d <= до; d = addDays(d, 1)) {
      const from = minutes(d === start.дата ? (allDay ? '00:00' : start.время) : '00:00');
      const to = minutes(d === end.дата ? (allDay ? '23:59' : end.время) : '23:59');
      if (to - from <= 0) continue;
      out.push({
        тема: String(item.subject || 'без темы'),
        дата: d,
        начало: d === start.дата ? (allDay ? '00:00' : start.время) : '00:00',
        конец: d === end.дата ? (allDay ? '23:59' : end.время) : '23:59',
        минуты: to - from,
        встреча: item.isMeeting === true,
        повтор: item.isRecurring === true,
        отменена: item.isCancelled === true,
        весьДень: allDay && start.дата === end.дата,
        ...(d === start.дата && item.location ? { место: String(item.location) } : {}),
        // Автор блока приходит только из списка встреч (сборка сервера от 09.12.2026); график
        // занятости его не отдаёт. Без поля блок остаётся — это прежние выдачи и чужие ящики.
        ...(d === start.дата && item.organizer && item.organizer.name
          ? { организатор: String(item.organizer.name) }
          : {})
      });
    }
  }
  return out.sort((a, b) => (a.дата + a.начало).localeCompare(b.дата + b.начало));
}
// График занятости (calendar_get_availability) и подбор окон (calendar_find_slots) отдают либо
// склеенные интервалы `busy`, либо отдельные события `events`. Блоки берутся из событий, когда они
// есть: только события несут темы, а по темам процесс снимает общие блоки («митап»). Метку времени
// приводит общий разбор toLocalStamp (перевод UTC→MSK и основание замера — там).
// В занятость попадают лишь статусы, которые занятым считает сам сервер подбора окон, иначе карта
// разойдётся с предложенными окнами. Склеенный блок несёт несколько статусов через запятую —
// достаточно любого занятого.
const BUSY_STATUSES = new Set(['не подтверждено', 'занято', 'нет на месте']);
function isBusyBlock(item) {
  if (!item.status) return true;
  return String(item.status).split(',').some((one) => BUSY_STATUSES.has(one.trim()));
}
// Предварительный блок: все его статусы — «не подтверждено». В своём ящике такой блок бывает
// только у чужого приглашения, на которое человек не ответил (свои встречи всегда «занято» —
// замер 12.12.2026), в чужом — либо неразобранное приглашение, либо помеченная им встреча.
// Правило подбора не вычитает такой блок из времени, но показывает окно с оговоркой; статус
// ответа участника выдача не отдаёт, поэтому молча свободным время не становится.
function isTentativeBlock(item) {
  const statuses = String(item.status || '').split(',').map((one) => one.trim()).filter(Boolean);
  return statuses.length > 0 && statuses.every((one) => one === 'не подтверждено');
}
// Снимать с занятости разрешено только короткую однодневную запись: под «не подтверждено» прячется
// и отсутствие на несколько суток (замер 12.12.2026 — блок «16.12 10:00 → 18.12 17:00», 3240 минут).
// Такое время остаётся занятым, иначе три дня календаря молча становятся свободными.
const SOFT_MAX_MINUTES = 240;
function availabilityBlocks(one, from, to) {
  const source = (Array.isArray(one.events) && one.events.length) ? one.events : one.busy;
  const out = [];
  for (const item of source || []) {
    if (!isBusyBlock(item)) continue;
    const f = toLocalStamp(item.from);
    const t = toLocalStamp(item.to);
    if (!f || !t) throw new Error('график занятости: нераспознанная форма интервала — ожидается метка вида 2026-12-07T08:00:00.000Z');
    const fDate = f.дата, tDate = t.дата;
    const fHm = f.время, tHm = t.время;
    const multiDay = fDate !== tDate;
    for (let d = fDate > from ? fDate : from; d <= tDate && d <= to; d = addDays(d, 1)) {
      const начало = d === fDate ? fHm : '00:00';
      const конец = d === tDate ? tHm : '23:59';
      const m = minutes(конец) - minutes(начало);
      if (m <= 0) continue;
      out.push({ тема: String(item.subject || item.status || 'занято'), дата: d, начало, конец, минуты: m,
        встреча: Boolean(item.subject), повтор: false, отменена: false, весьДень: false,
        мягкий: isTentativeBlock(item) && !multiDay && m <= SOFT_MAX_MINUTES,
        ...(d === fDate && item.location ? { место: String(item.location) } : {}) });
    }
  }
  return out.sort((a, b) => (a.дата + a.начало).localeCompare(b.дата + b.начало));
}
// Признаки ответа подбора окон, сохранённые помощником выдачи: по ним видно, что занятость
// получена не по всем адресам и что пустой график — это не подтверждённая свобода.
function slotsMeta(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'inputs', 'calendar-raw', 'slots-meta.json'), 'utf8')); }
  catch { return null; }
}
function main() {
  const cwd = process.cwd();
  const ctx = runContext(process.argv[2], cwd, !SUMMARY);
  const p = ctx.state.params || {};
  // Состав и адреса берутся из артефакта шага identify: имена приходят с доказательствами,
  // а не из параметров, где человек мог назвать только фамилии.
  const identFile = ctx.state.artifacts && ctx.state.artifacts.identified;
  const identified = identFile ? JSON.parse(fs.readFileSync(path.join(ctx.dir, String(identFile)), 'utf8')) : null;
  const wanted = wantedList(identified, p.participants);
  const map = p.peopleFile ? JSON.parse(fs.readFileSync(SAFE.inside(cwd, p.peopleFile), 'utf8')) : {};
  const sMeta = slotsMeta(ctx.dir);
  const LIMIT = 200;
  const люди = [];
  for (const person of wanted) {
    const email = person.email || String(map[person.имя] || '').trim();
    if (!email) {
      люди.push({ имя: person.имя, доступ: 'не опознан', причина: 'рабочий адрес не определён — занятость не проверена', обрезан: false, встречи: [] });
      continue;
    }
    const raw = rawFile(ctx.dir, email);
    if (!raw) {
      люди.push({ имя: person.имя, email, доступ: 'не проверено', причина: 'сырая выдача календаря не сохранена — обращение не выполнялось', обрезан: false, встречи: [] });
      continue;
    }
    let body = null;
    try { body = JSON.parse(raw.text); } catch { /* текст ошибки разбора ниже */ }
    if (body && typeof body === 'object' && Array.isArray(body.attendees)) {
      const one = body.attendees.find((a) => String(a.attendee || '').toLowerCase() === email.toLowerCase());
      if (!one || one.ok !== true) {
        люди.push({ имя: person.имя, email, доступ: 'не проверено', причина: 'график занятости по этому адресу не получен — занятость не проверена', обрезан: false, встречи: [] });
        continue;
      }
      const meta = sMeta && sMeta.адрес ? sMeta.адрес[email.toLowerCase()] : null;
      const unverified = Boolean(sMeta && Array.isArray(sMeta.unverifiedFree)
        && sMeta.unverifiedFree.some((a) => String(a).toLowerCase() === email.toLowerCase()));
      // Пустой график — не доказательство свободы: ящик вправе не публиковать занятость, и
      // такой адрес остаётся непроверенным, а не «свободным весь день».
      if (one.emptyWindow === true || (meta && meta.публикацияПуста === true) || unverified) {
        люди.push({ имя: person.имя, email, доступ: 'не проверено',
          причина: 'за окно не пришло ни одного блока занятости — ящик может не публиковать занятость, свободное время этим обращением не подтверждено',
          обрезан: false, встречи: [] });
        continue;
      }
      const встречи = availabilityBlocks(one, String(p.windowFrom), String(p.windowTo));
      const noTopics = meta ? meta.блоковСТемой === 0 : !(one.events || []).some((e) => e && e.subject);
      люди.push({ имя: person.имя, email, доступ: 'прочитано',
        причина: noTopics
          ? `занятость получена${meta && meta.вид ? ` (вид ${meta.вид})` : ''}, темы встреч не опубликованы — общие блоки по ключевым словам снять нельзя`
          : '', обрезан: false, встречи });
      continue;
    }
    if (!body || typeof body !== 'object' || !Array.isArray(body.appointments)) {
      const fail = classifyFailure(raw.text);
      люди.push({ имя: person.имя, email, доступ: fail.доступ, причина: fail.причина, обрезан: false, встречи: [] });
      continue;
    }
    const truncated = Number(body.count) >= LIMIT;
    const встречи = blocksOf(body, `«${person.имя}»`, String(p.windowFrom), String(p.windowTo));
    if (truncated) {
      люди.push({ имя: person.имя, email, доступ: 'не проверено', причина: `выдача усечена потолком limit=${LIMIT} — читайте окно по одному дню`, обрезан: true, встречи: [] });
      continue;
    }
    люди.push({ имя: person.имя, email, доступ: 'прочитано', причина: '', обрезан: false, встречи });
  }
  const value = { окно: { from: String(p.windowFrom), to: String(p.windowTo) }, люди };
  if (SUMMARY) {
    // Числа той же сборки, что идёт в артефакт: день, минуты и блоки по каждому человеку.
    // Отдельный сверочный скрипт со своим разбором дат не нужен — он расходится как раз на
    // формах выдачи (у списка встреч и графика занятости они разные).
    const byDay = {};
    for (const one of люди) for (const b of one.встречи) byDay[b.дата] = (byDay[b.дата] || 0) + b.минуты;
    const counts = {};
    for (const one of люди) counts[one.доступ] = (counts[one.доступ] || 0) + 1;
    console.log(JSON.stringify({
      режим: 'сводка без записи', окно: `${value.окно.from}…${value.окно.to}`,
      людей: люди.length, поДоступу: counts,
      блоки: люди.reduce((n, one) => n + one.встречи.length, 0),
      мягкихБлоков: люди.reduce((n, one) => n + one.встречи.filter((m) => m.мягкий).length, 0),
      минуты: люди.reduce((n, one) => n + one.встречи.reduce((s, b) => s + b.минуты, 0), 0),
      поДням: byDay,
      поЛюдям: люди.map((one) => ({ имя: one.имя, доступ: one.доступ, блоков: one.встречи.length,
        минуты: one.встречи.reduce((s, b) => s + b.минуты, 0),
        поДням: one.встречи.reduce((acc, b) => ({ ...acc, [b.дата]: (acc[b.дата] || 0) + b.минуты }), {}) }))
    }, null, 1));
    return;
  }
  fs.mkdirSync(path.join(ctx.dir, 'inputs'), { recursive: true });
  fs.writeFileSync(path.join(ctx.dir, 'inputs', 'busy-map.json'), JSON.stringify(value, null, 1));
  const spec = { ...ctx.card.save, content: value };
  fs.writeFileSync(path.join(ctx.dir, 'inputs', `save-${spec.step}.json`), JSON.stringify(spec));

  // --сохранить: тот же save через контроллер, что исполнитель набрал бы вручную. Spec взят из
  // карточки этого вызова, поэтому attemptId соответствует текущей попытке шага.
  let сохранение = null;
  if (SAVE) {
    const { run } = require('../../../tools/lib/integrations/gigacode-run');
    run(cwd, 'save', spec);
    const card = run(cwd, 'next', { output: ctx.output });
    сохранение = { артефакт: `${spec.step}: ${spec.artifact}.${spec.extension}`, операция: card.operation,
      следующийШаг: (card.spec && card.spec.step) || 'end' };
  }

  const counts = {};
  for (const one of люди) counts[one.доступ] = (counts[one.доступ] || 0) + 1;
  console.log(JSON.stringify({
    шаг: spec.step, окно: `${value.окно.from}…${value.окно.to}`, дней: Math.round((Date.parse(`${value.окно.to}T12:00:00Z`) - Date.parse(`${value.окно.from}T12:00:00Z`)) / 86400000) + 1,
    деньПослеОкна: addDays(value.окно.to, 1),
    людей: люди.length, поДоступу: counts, блоки: люди.reduce((n, one) => n + one.встречи.length, 0),
    мягкихБлоков: люди.reduce((n, one) => n + one.встречи.filter((m) => m.мягкий).length, 0),
    отменённыхБлоков: люди.reduce((n, one) => n + one.встречи.filter((m) => m.отменена).length, 0),
    ...(сохранение ? { сохранение } : {}),
    файлы: ['inputs/busy-map.json', `inputs/save-${spec.step}.json`]
  }, null, 1));
}

if (require.main === module) { try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; } }
module.exports = { classifyFailure, blocksOf, availabilityBlocks, rawFile, runContext };
