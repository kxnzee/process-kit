'use strict';
// Рантайм действия read-calendars: проверка входов, demo по фикстуре и независимая
// проверка сохранённой занятости. Живых обращений здесь нет — сеть этого класса шагов
// касается только руками исполнителя по ACTION.md.
const fs = require('node:fs');
const { inside } = require('../../tools/lib/core/safe-path');
const { resource } = require('../../tools/lib/actions/action-support');

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONTHS = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };
// Форма выдачи календаря подтверждена живым чтением 05.12.2026: «Mon Dec 07 2026 11:00:00 GMT+0300».
const EWS_DATE = /^[A-Za-z]{3}\s([A-Za-z]{3})\s(\d{1,2})\s(\d{4})\s(\d{1,2}):(\d{2}):(\d{2})\sGMT[+-]\d{4}$/;
const CLOCK = /^(\d{1,2}):(\d{2})$/;

function parseEwsDate(value) {
  const m = EWS_DATE.exec(String(value || '').trim());
  if (!m) return null;
  const month = MONTHS[m[1]];
  if (!month) return null;
  const pad = (n) => String(n).padStart(2, '0');
  return { дата: `${m[3]}-${pad(month)}-${pad(m[2])}`, время: `${pad(m[4])}:${m[5]}` };
}
// Единая нормализация меток времени обеих выдач календаря — и списка встреч, и графика
// занятости. Список встреч отдаёт уже местное время («Mon Dec 07 2026 11:00:00 GMT+0300»),
// график занятости — метку вида `2026-12-07T08:00:00.000Z`, которая по факту часовая UTC:
// сверка со своим календарём за 07–11.12.2026 дала сдвиг ровно +3 часа во все дни. Один
// разбор на все места (правила, сводка, сверка чисел) держит формы выдачи в одном месте —
// своего парсинга дат писать не нужно, иначе сверщик расходится с посчитанными блоками.
const ISO_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const MOSCOW_UTC_OFFSET_MIN = 3 * 60;

function toLocalStamp(value) {
  const text = String(value || '').trim();
  const ews = parseEwsDate(text);
  if (ews) return { ...ews, форма: 'список встреч' };
  if (!ISO_STAMP.test(text)) return null;
  const instant = Date.parse(text);
  if (Number.isNaN(instant)) return null;
  const local = new Date(instant + MOSCOW_UTC_OFFSET_MIN * 60000).toISOString();
  return { дата: local.slice(0, 10), время: local.slice(11, 16), форма: 'график занятости' };
}
function minutes(clock) {
  const m = CLOCK.exec(String(clock || '').trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}
// Календарь человека читается отдельным запросом: фильтр по участнику выдаче не верит
// (замер 05.12.2026), поэтому адрес — единственный способ задать периметр чтения.
function sanitizeAddress(email) {
  return String(email || '').toLowerCase().replace(/[^a-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
}
function people(raw) {
  const list = Array.isArray(raw) ? raw : String(raw || '').split(/[;\n]/);
  const out = [];
  for (const item of list) {
    const text = String(item || '').trim();
    if (!text) continue;
    const m = /^(.*?)\s*<([^<>@\s]+@[^<>@\s]+)>\s*$/.exec(text);
    const name = (m ? m[1] : text).trim();
    out.push({ имя: name || m[2], email: m ? m[2] : '', addressKnown: Boolean(m) });
  }
  const names = new Set();
  for (const p of out) {
    if (!p.имя) throw new Error('participants: пустое имя в списке');
    if (names.has(p.имя)) throw new Error(`participants: «${p.имя}» встречается дважды — список должен быть без повторов`);
    names.add(p.имя);
  }
  return out;
}
function addDays(date, days) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function normName(value) {
  return String(value || '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
}
function askedRows(raw) {
  const list = Array.isArray(raw) ? raw : String(raw || '').split(/[;\n]/);
  return list.map((one) => String(one || '').trim()).filter(Boolean);
}
// Состав чтения берётся из артефакта опознания: имена и адреса приходят с доказательствами
// шага identify, а не из параметров, где человек мог назвать только фамилии.
function wantedList(identified, participantsRaw) {
  if (!identified) return people(participantsRaw);
  const asked = askedRows(participantsRaw).map(normName).sort();
  const listed = (Array.isArray(identified.запрошены) ? identified.запрошены : []).map(normName).sort();
  if (JSON.stringify(asked) !== JSON.stringify(listed)) {
    throw new Error('identified: артефакт опознания собран не по тому списку людей, что в participants');
  }
  if ((identified.неОпознаны || []).length) {
    throw new Error('identified: в артефакте остались неопознанные люди — чтение календарей не начинается, развилку решает identify-gate');
  }
  return identified.опознаны.map((one) => ({ имя: String(one.имя), email: String(one.email || ''), addressKnown: Boolean(one.email) }));
}
function checkWindow(from, to) {
  if (!DATE.test(String(from)) || !DATE.test(String(to))) throw new Error('windowFrom и windowTo нужны в форме YYYY-MM-DD');
  if (to < from) throw new Error('windowTo раньше windowFrom — окно перевёрнуто');
  const days = Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86400000) + 1;
  if (days > 45) throw new Error(`окно в ${days} дней слишком велико для чтения календарей: нужно не больше 45`);
  return days;
}
function check(ctx) {
  const p = ctx.params || {};
  if (!people(p.participants).length) throw new Error('participants: пустой список людей');
  // Режим задаёт purpose процесса, а предпроверка вызывает оба действия одними параметрами:
  // окно подбора обязательно только когда читается занятость, а не ответы.
  if (p.purpose !== 'replies') {
    checkWindow(p.windowFrom, p.windowTo);
    // Длительность называет человек до подбора: её нет в календаре и процесс не берёт её молча.
    const dur = String(p.durationMin ?? '').trim();
    if (!dur) throw new Error('durationMin: длительность встречи называет человек — спросите её до запуска подбора окон');
    if (!Number.isInteger(Number(dur)) || Number(dur) < 15) throw new Error('durationMin: нужна длительность встречи не меньше 15 минут');
  }
  if (p.peopleFile) resource(ctx.cwd, ctx.processName, p.peopleFile);
  if (ctx.mode === 'demo') {
    if (!p.dataFile) throw new Error('Для demo нужен dataFile с занятостью');
    resource(ctx.cwd, ctx.processName, p.dataFile);
  } else if (p.dataFile) throw new Error('dataFile допустим только для demo');
}
function fixture(ctx) {
  const value = JSON.parse(fs.readFileSync(inside(ctx.cwd, ctx.params.dataFile), 'utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Фикстура demo должна быть объектом занятости');
  return value;
}
function normalizeMeeting(item, where) {
  if (!item || typeof item !== 'object') throw new Error(`${where}: блок встречи должен быть объектом`);
  const from = minutes(item.начало), to = minutes(item.конец);
  if (from === null || to === null) throw new Error(`${where}: время должно быть в форме HH:MM`);
  if (!DATE.test(String(item.дата))) throw new Error(`${where}: дата должна быть в форме YYYY-MM-DD`);
  const span = to - from;
  if (span <= 0) throw new Error(`${where}: конец раньше или равен началу`);
  if (span !== Number(item.минуты)) throw new Error(`${where}: минуты ${item.минуты} не согласуются с ${item.начало}–${item.конец} — это ${span}`);
  return { дата: item.дата, from, to };
}
function validateEntries(value, ctx) {
  const wanted = wantedList(ctx.inputs && ctx.inputs.identified, ctx.params.participants);
  const seen = new Map();
  for (const person of value.люди) {
    if (seen.has(person.имя)) throw new Error(`люди: «${person.имя}» встречается дважды`);
    seen.set(person.имя, person);
  }
  for (const want of wanted) {
    const got = seen.get(want.имя);
    if (!got) throw new Error(`люди: нет записи о «${want.имя}» — каждый запрошенный человек обязан быть в результате`);
    if (got.доступ !== 'прочитано' && !String(got.причина || '').trim()) {
      throw new Error(`люди: «${want.имя}» без данных и без причины — недоступное читается с причиной`);
    }
    if (want.addressKnown && got.email && got.email.toLowerCase() !== want.email.toLowerCase()) {
      throw new Error(`люди: «${want.имя}» прочитан по ${got.email}, а запрошен по ${want.email}`);
    }
  }
  for (const extra of seen.keys()) {
    if (!wanted.some((w) => w.имя === extra)) throw new Error(`люди: «${extra}» не запрашивался — результат шире списка людей`);
  }
  const from = String(value.окно.from), to = String(value.окно.to);
  checkWindow(from, to);
  if (from !== String(ctx.params.windowFrom) || to !== String(ctx.params.windowTo)) {
    throw new Error(`окно результата ${from}…${to} не совпадает с запрошенным ${ctx.params.windowFrom}…${ctx.params.windowTo}`);
  }
  for (const person of value.люди) {
    const where = `«${person.имя}»`;
    if (person.доступ === 'прочитано' && person.обрезан) {
      throw new Error(`${where}: усечённую выдачу нельзя сохранять как прочитанную — читайте окно по дням`);
    }
    if (person.доступ !== 'прочитано' && (person.встречи || []).length) {
      throw new Error(`${where}: блоки встречи при доступе «${person.доступ}» — непроверенное не притворяется занятостью`);
    }
    person.встречи.forEach((item, i) => {
      const one = normalizeMeeting(item, `${where} встречи[${i}]`);
      if (one.дата < from || one.дата > to) throw new Error(`${where} встречи[${i}]: дата ${one.дата} вне окна ${from}…${to}`);
    });
  }
}
module.exports = {
  dependencies(ctx) { check(ctx); return ctx.mode === 'demo' ? [ctx.params.dataFile] : []; },
  prepare(ctx) { check(ctx); if (!['live', 'demo'].includes(ctx.mode)) throw new Error('Чтение календарей доступно только в live или demo'); return ctx.params; },
  canExecute(ctx) { return ctx.mode === 'demo'; },
  execute(ctx) { return fixture(ctx); },
  normalize(ctx) { return ctx.mode === 'demo' ? { ...ctx.value, demo: 'ДАННЫЕ ДЕМО' } : ctx.value; },
  validate(ctx) {
    require('../../tools/lib/contracts/value-contract').validateValue(
      require('../../tools/lib/contracts/value-contract').loadContract(ctx.cwd, `actions/${ctx.actionName}/contracts/busy-map.json`),
      ctx.value
    );
    validateEntries(ctx.value, ctx);
    if (ctx.mode === 'demo') {
      const expected = { ...fixture(ctx), demo: 'ДАННЫЕ ДЕМО' };
      if (JSON.stringify(ctx.value) !== JSON.stringify(expected)) throw new Error('Результат demo не совпадает с выбранной фикстурой');
    } else if (ctx.value.demo !== undefined) throw new Error('Маркировка demo допустима только для demo');
  },
  // Общие разборщики для помощника шага: одна форма даты на действие, а не две реализации.
  parseEwsDate, toLocalStamp, minutes, sanitizeAddress, people, checkWindow, addDays, wantedList
};
