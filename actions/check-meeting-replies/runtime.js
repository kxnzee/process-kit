'use strict';
// Рантайм действия check-meeting-replies: проверка входов, demo по фикстуре и независимая
// проверка сохранённого исхода. Живых обращений здесь нет.
const fs = require('node:fs');
const { inside } = require('../../tools/lib/core/safe-path');
const { resource } = require('../../tools/lib/actions/action-support');
const { loadContract, validateValue } = require('../../tools/lib/contracts/value-contract');

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const POSITIVE = ['принято', 'отложено', 'отказано', 'отозвано'];
const NEGATIVE = ['ответа не видно', 'не проверено'];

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
  const seen = new Set();
  for (const p of out) {
    if (!p.имя) throw new Error('participants: пустое имя в списке');
    if (seen.has(p.имя)) throw new Error(`participants: «${p.имя}» встречается дважды — список должен быть без повторов`);
    seen.add(p.имя);
  }
  return out;
}
function addDays(date, days) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}
function norm(value) {
  return String(value || '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
}
// Состав сверяется с артефактом опознания: имена и адреса приходят с доказательствами
// шага identify, а не из параметров, где человек мог назвать только фамилии.
function wantedList(identified, participantsRaw) {
  if (!identified) return people(participantsRaw);
  const asked = (Array.isArray(participantsRaw) ? participantsRaw : String(participantsRaw || '').split(/[;\n]/))
    .map((one) => String(one || '').trim()).filter(Boolean).map(norm).sort();
  const listed = (Array.isArray(identified.запрошены) ? identified.запрошены : []).map(norm).sort();
  if (JSON.stringify(asked) !== JSON.stringify(listed)) {
    throw new Error('identified: артефакт опознания собран не по тому списку людей, что в participants');
  }
  if ((identified.неОпознаны || []).length) {
    throw new Error('identified: в артефакте остались неопознанные люди — чтение ответов не начинается, развилку решает identify-gate');
  }
  return identified.опознаны.map((one) => ({ имя: String(one.имя), email: String(one.email || ''), addressKnown: Boolean(one.email) }));
}
function check(ctx) {
  const p = ctx.params || {};
  if (!people(p.participants).length) throw new Error('participants: пустой список участников');
  // Предпроверка процесса вызывает оба режима одними параметрами: при подборе окон
  // (purpose=slots) даты встречи ещё нет, обязательна она только в режиме ответов.
  if (p.purpose !== 'slots') {
    if (!String(p.meetingTopic || '').trim()) throw new Error('meetingTopic: нужна тема встречи — по ней сверяются письма-ответы');
    if (!DATE.test(String(p.meetingDate))) throw new Error('meetingDate: нужен день встречи в форме YYYY-MM-DD');
  }
  const days = Number(p.lookbackDays);
  if (!Number.isInteger(days) || days < 1 || days > 90) throw new Error('lookbackDays: нужно целое число дней от 1 до 90');
  if (p.peopleFile) resource(ctx.cwd, ctx.processName, p.peopleFile);
  if (ctx.mode === 'demo') {
    if (!p.dataFile) throw new Error('Для demo нужен dataFile с исходом ответов');
    resource(ctx.cwd, ctx.processName, p.dataFile);
  } else if (p.dataFile) throw new Error('dataFile допустим только для demo');
}
function fixture(ctx) {
  const value = JSON.parse(fs.readFileSync(inside(ctx.cwd, ctx.params.dataFile), 'utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Фикстура demo должна быть объектом исхода');
  return value;
}
function validateEntries(value, ctx) {
  const wanted = wantedList(ctx.inputs && ctx.inputs.identified, ctx.params.participants);
  const seen = new Map();
  for (const one of value.участники) {
    if (seen.has(one.имя)) throw new Error(`участники: «${one.имя}» встречается дважды`);
    seen.set(one.имя, one);
  }
  for (const want of wanted) {
    const got = seen.get(want.имя);
    if (!got) throw new Error(`участники: нет записи об «${want.имя}» — каждый запрошенный участник обязан быть в результате`);
    if (POSITIVE.includes(got.ответ)) {
      if (!got.письмо) throw new Error(`участники: «${want.имя}» — исход «${got.ответ}» без письма-ответа`);
      if (!norm(got.письмо.тема).includes(norm(ctx.params.meetingTopic))) {
        throw new Error(`участники: «${want.имя}» — письмо «${got.письмо.тема}» не относится к теме «${ctx.params.meetingTopic}»`);
      }
    }
    if (NEGATIVE.includes(got.ответ)) {
      if (got.письмо) throw new Error(`участники: «${want.имя}» — письмо при исходе «${got.ответ}»: подтверждение и его отсутствие не сочетаются`);
      if (!String(got.причина || '').trim()) throw new Error(`участники: «${want.имя}» — исход «${got.ответ}» без причины`);
    }
    if (want.addressKnown && got.email && got.email.toLowerCase() !== want.email.toLowerCase()) {
      throw new Error(`участники: «${want.имя}» прочитан по ${got.email}, а запрошен по ${want.email}`);
    }
  }
  for (const extra of seen.keys()) {
    if (!wanted.some((w) => w.имя === extra)) throw new Error(`участники: «${extra}» не запрашивался — результат шире списка`);
  }
  if (norm(value.встреча.тема) !== norm(ctx.params.meetingTopic) || value.встреча.дата !== String(ctx.params.meetingDate)) {
    throw new Error(`встреча результата «${value.встреча.тема}» ${value.встреча.дата} не совпадает с запрошенной`);
  }
  const from = addDays(String(ctx.params.meetingDate), Number(ctx.params.lookbackDays));
  if (value.окноПоиска.from !== from || value.окноПоиска.to !== String(ctx.params.meetingDate)) {
    throw new Error(`окно поиска ${value.окноПоиска.from}…${value.окноПоиска.to} не совпадает с ${from}…${ctx.params.meetingDate}`);
  }
  for (const one of value.участники) {
    if (one.письмо && (one.письмо.дата < value.окноПоиска.from || one.письмо.дата > value.окноПоиска.to)) {
      throw new Error(`участники: «${one.имя}» — письмо от ${one.письмо.дата} вне окна поиска`);
    }
  }
}
module.exports = {
  dependencies(ctx) { check(ctx); return ctx.mode === 'demo' ? [ctx.params.dataFile] : []; },
  prepare(ctx) { check(ctx); if (!['live', 'demo'].includes(ctx.mode)) throw new Error('Чтение почты доступно только в live или demo'); return ctx.params; },
  canExecute(ctx) { return ctx.mode === 'demo'; },
  execute(ctx) { return fixture(ctx); },
  normalize(ctx) { return ctx.mode === 'demo' ? { ...ctx.value, demo: 'ДАННЫЕ ДЕМО' } : ctx.value; },
  validate(ctx) {
    validateValue(loadContract(ctx.cwd, `actions/${ctx.actionName}/contracts/replies.json`), ctx.value);
    validateEntries(ctx.value, ctx);
    if (ctx.mode === 'demo') {
      const expected = { ...fixture(ctx), demo: 'ДАННЫЕ ДЕМО' };
      if (JSON.stringify(ctx.value) !== JSON.stringify(expected)) throw new Error('Результат demo не совпадает с выбранной фикстурой');
    } else if (ctx.value.demo !== undefined) throw new Error('Маркировка demo допустима только для demo');
  },
  norm, addDays, people, wantedList
};
