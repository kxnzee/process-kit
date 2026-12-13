'use strict';
// Рантайм create-meeting: поставленная встреча обязана совпасть с зафиксированным выбором человека.
// Шаг записи не имеет права «уточнить» окно или тему — расхождение значит, что записано не то,
// на что человек давал согласие.
const same = (left, right) => String(left === undefined || left === null ? '' : left).trim() === String(right === undefined || right === null ? '' : right).trim();
const DEMO = /^ДАННЫЕ ДЕМО/;

module.exports = {
  validate(ctx) {
    const chosen = ctx.inputs && ctx.inputs.chosen;
    if (!chosen) throw new Error('Нет зафиксированного выбора окна: ставить встречу не по чему');
    const meeting = (ctx.value && ctx.value.встреча) || {};
    for (const field of ['дата', 'начало', 'конец', 'тема']) {
      if (!same(meeting[field], chosen[field])) {
        throw new Error(`встреча.${field}: «${meeting[field]}» не совпадает с зафиксированным выбором «${chosen[field]}» — окно и тема переносятся из выбора дословно`);
      }
    }
    // Организатор создаёт событие в своём ящике: приглашение самому себе попадает в его календарь
    // вторым экземпляром той же встречи, поэтому адресатом он быть не может.
    const organizer = String((ctx.params && ctx.params.organizerEmail) || '').trim().toLowerCase();
    if (organizer && Array.isArray(meeting.участники) && meeting.участники.some((one) => String(one).trim().toLowerCase() === organizer)) {
      throw new Error(`встреча.участники содержит адрес организатора (${organizer}) — событие ставится в его ящике, приглашение ему не отправляется`);
    }
    if (organizer && Array.isArray(meeting.участники) && !meeting.участники.length) {
      throw new Error('встреча.участники пуст после исключения организатора: встреча только для себя не ставится');
    }
    const base = String((ctx.value && ctx.value.основание) || '');
    if (ctx.mode === 'demo' && !DEMO.test(base)) throw new Error('Демо-исход записи обязан начинаться с метки ДАННЫЕ ДЕМО');
    if (ctx.mode !== 'demo' && DEMO.test(base)) throw new Error('Метка ДАННЫЕ ДЕМО недопустима в живом прогоне');
  }
};
