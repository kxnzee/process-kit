'use strict';
// Рантайм confirm-slot: выбранное человеком окно обязано целиком лежать внутри окна, которое
// правило посчитало по прочитанной занятости. Время вне посчитанных окон никем не проверено,
// и ставить по нему встречу нельзя — это единственное, ради чего существует этот шаг.
const fs = require('node:fs');
const { inside } = require('../../tools/lib/core/safe-path');

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
const minutesOf = (clock) => Number(String(clock).slice(0, 2)) * 60 + Number(String(clock).slice(3, 5));
const text = (value) => String(value === undefined || value === null ? '' : value).replace(/\r\n/g, '\n').replace(/\s+$/, '');

function needDate(value, where) {
  if (!DATE.test(String(value))) throw new Error(`${where}: дата должна быть в форме YYYY-MM-DD`);
  return String(value);
}
function needClock(value, where) {
  if (!CLOCK.test(String(value))) throw new Error(`${where}: время должно быть в форме HH:MM`);
  return String(value);
}
// Файл повестки задаёт текст тела встречи: исполнитель переносит его дословно, а не пересказывает.
function agendaText(ctx) {
  const name = ctx.params && ctx.params.agendaFile;
  if (!name) return null;
  const declared = String(name);
  if (!/\.(md|txt)$/i.test(declared)) throw new Error('agendaFile: нужен файл повестки с расширением .md или .txt');
  const file = inside(ctx.cwd, declared);
  if (!fs.existsSync(file)) throw new Error(`agendaFile: нет файла ${declared}`);
  return text(fs.readFileSync(file, 'utf8'));
}
function checkValue(value, ctx) {
  const slots = ctx.inputs && ctx.inputs.slots;
  if (!slots || !Array.isArray(slots.окна)) throw new Error('Нет посчитанных окон: выбор не с чем сверить — шаг расчёта окон обязан быть сохранён');
  const дата = needDate(value.дата, 'выбранное окно');
  const начало = needClock(value.начало, 'выбранное окно');
  const конец = needClock(value.конец, 'выбранное окно');
  const span = minutesOf(конец) - minutesOf(начало);
  if (span < 15) throw new Error(`выбранное окно ${дата} ${начало}–${конец}: нужно не меньше 15 минут, а это ${Math.max(span, 0)}`);
  if (span !== Number(value.минуты)) throw new Error(`выбранное окно: минуты ${value.минуты} не согласуются с ${начало}–${конец} — по времени это ${span}`);
  if (!String(value.тема || '').trim()) throw new Error('тема: её называет человек, а пустая тема ничего не объясняет участникам приглашения');
  if (!String(value.текст || '').trim()) throw new Error('текст: его человек видит в приглашении, без текста встреча не ставится');

  const period = slots.окно || {};
  if (period.from && period.to && (дата < String(period.from) || дата > String(period.to))) {
    throw new Error(`выбранное окно ${дата} вне периода подбора ${period.from}…${period.to}`);
  }
  const one = slots.окна.find((slot) => slot && slot.дата === дата && minutesOf(slot.начало) <= minutesOf(начало) && minutesOf(конец) <= minutesOf(slot.конец));
  if (!one) {
    throw new Error(`выбранное окно ${дата} ${начало}–${конец} не принадлежит ни одному посчитанному окну — по непроверенному времени встречу не ставят`);
  }
  const agenda = agendaText(ctx);
  if (agenda !== null && text(value.текст) !== agenda) throw new Error('текст встречи не совпадает с содержимым agendaFile — перенесите текст файла дословно');
  if (ctx.mode === 'demo' && value.demo !== 'ДАННЫЕ ДЕМО') throw new Error('Демо-выбор обязан быть помечен поле demo: ДАННЫЕ ДЕМО');
  if (ctx.mode !== 'demo' && value.demo) throw new Error('Поле demo с меткой ДАННЫЕ ДЕМО появляется только в демо-прогоне');
}

module.exports = {
  prepare(ctx) { agendaText(ctx); return ctx.params; },
  normalize(ctx) {
    const value = ctx.value || {};
    const span = CLOCK.test(String(value.начало)) && CLOCK.test(String(value.конец)) ? minutesOf(value.конец) - minutesOf(value.начало) : value.минуты;
    const fixed = { ...value, минуты: span };
    return ctx.mode === 'demo' ? { ...fixed, demo: 'ДАННЫЕ ДЕМО' } : fixed;
  },
  validate(ctx) { checkValue(ctx.value, ctx); }
};
