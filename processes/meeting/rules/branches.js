'use strict';
// Вычислимая развилка процесса meeting. Чистая функция без сети и записи файлов:
// журнал вызывает её для шага purpose-gate и фиксирует выбор отдельно от begin.
const PURPOSES = ['slots', 'replies'];

function validateInput(params) {
  if (!PURPOSES.includes(params.purpose)) {
    throw new Error(`purpose: нужно slots или replies, получено «${params.purpose}» — режим подбирает агент до start, а не по ходу прогона`);
  }
  const date = /^\d{4}-\d{2}-\d{2}$/;
  const list = (Array.isArray(params.participants) ? params.participants : String(params.participants || '').split(/[;\n]/))
    .map((one) => String(one).trim()).filter(Boolean);
  if (!list.length) throw new Error('participants: пустой список людей — опознавать и читать не для кого');
  const seen = new Set();
  for (const one of list) {
    const key = one.toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ');
    if (seen.has(key)) throw new Error(`participants: «${one}» встречается дважды — список должен быть без повторов`);
    seen.add(key);
  }
  if (params.purpose === 'slots') {
    if (!date.test(String(params.windowFrom)) || !date.test(String(params.windowTo))) {
      throw new Error('windowFrom и windowTo нужны в форме YYYY-MM-DD — подбор окон без окна не выполняется');
    }
    if (String(params.windowTo) < String(params.windowFrom)) throw new Error('windowTo раньше windowFrom — окно перевёрнуто');
    const dur = String(params.durationMin ?? '').trim();
    if (!dur) {
      throw new Error('durationMin: длительность встречи называет человек — спросите её до запуска и передайте параметром, подбора без длительности нет');
    }
    if (!Number.isInteger(Number(dur)) || Number(dur) < 15) {
      throw new Error('durationMin: нужна длительность встречи не меньше 15 минут');
    }
    const clock = /^([01]\d|2[0-3]):[0-5]\d$/;
    if (!clock.test(String(params.workStart ?? '')) || !clock.test(String(params.workEnd ?? ''))) {
      throw new Error('workStart и workEnd: рабочее окно процесса нужно в форме HH:MM — оно задано в параметрах процесса и человеку не задаётся');
    }
    if (String(params.workEnd) <= String(params.workStart)) throw new Error('workEnd не позже workStart — рабочее окно перевёрнуто');
  } else {
    if (!date.test(String(params.meetingDate))) throw new Error('meetingDate: для проверки принятости нужен день встречи YYYY-MM-DD');
    if (!String(params.meetingTopic || '').trim()) throw new Error('meetingTopic: для проверки принятости нужна тема встречи');
  }
}
function choose({ step, params }) {
  validateInput(params);
  if (step !== 'purpose-gate') throw new Error('Развилка режима одна — purpose-gate; опознанным составом ведёт identify-gate, выбор окна человека делает шаг offer');
  return params.purpose === 'replies'
    ? { target: 'identify', reason: 'Ответы читаются по опознанным людям: состав сначала проходит шаг identify' }
    : { target: 'identify', reason: 'Подбор окон начинается с опознания состава: шаг identify' };
}
module.exports = { choose, validateInput };
