'use strict';
// Форма итога проверки принятости для режима replies процесса meeting. Сводка считается по полю
// ответ участников артефакта replies; новых исходов текст не придумывает: отсутствие письма
// остаётся «ответа не видно», а не отказом.
const VERDICTS = ['принято', 'отложено', 'отказано', 'отозвано', 'ответа не видно', 'не проверено'];

function summary(people) {
  const counts = {};
  for (const one of people) counts[one.ответ] = (counts[one.ответ] || 0) + 1;
  return VERDICTS.filter((name) => counts[name]).map((name) => `${name}: ${counts[name]}`).join(', ') || 'нет ни одного участника';
}

function render(data) {
  const out = [];
  out.push(`# Ответы участников: «${data.встреча.тема}» ${data.встреча.дата}`);
  out.push('');
  out.push(`Поиск ответов выполнен в окне ${data.окноПоиска.from} — ${data.окноПоиска.to}. Участников: ${data.участники.length}. Сводка: ${summary(data.участники)}.`);
  out.push('');
  for (const one of data.участники) {
    const letter = one.письмо ? `письмо #${one.письмо.номер} от ${one.письмо.дата} (${one.письмо.ящик})` : 'письмо не найдено';
    out.push(`- ${one.имя} <${one.email}> — ${one.ответ}; ${letter}${one.причина ? `; ${one.причина}` : ''}`);
  }
  out.push('');
  out.push('Исход «ответа не видно» означает, что письма-ответа в ящике не найдено; это не отказ.');
  out.push('Ответы читаются в входящих организатора: пересланные в другую папку письма шаг не видит.');
  return out.join('\n') + '\n';
}

function validate(text, data) {
  const body = String(text || '');
  const need = [`# Ответы участников: «${data.встреча.тема}» ${data.встреча.дата}`, `Сводка: ${summary(data.участники)}`];
  for (const one of data.участники) need.push(`${one.имя} <${one.email}> — ${one.ответ}`);
  const missing = need.filter((one) => !body.includes(one));
  if (missing.length) throw new Error(`В тексте нет опоры на данные: ${missing.slice(0, 3).join(' | ')}`);
  return true;
}

module.exports = { render, validate };
