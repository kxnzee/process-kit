'use strict';
// Вычислимая развилка процесса meeting. Чистая функция без сети и записи файлов:
// журнал вызывает её для шага purpose-gate и фиксирует выбор отдельно от begin.
const PURPOSES = ['slots', 'replies'];

// Адрес из строки списка людей. Строку человек пишет как умеет: в угловых скобках, в круглых,
// адресом посреди строки или одним адресом, и иногда ставит точку с запятой после скобок.
// Класс символов совпадает с разбором в actions/read-calendars: расхождение означало бы,
// что проверка увидела адрес там, где чтение календаря его не найдёт.
function addressOf(line) {
  const text = String(line || '').trim().replace(/[;,.]+$/, '');
  const found = /<([^\s()<>@]+@[^\s()<>@]+)>/.exec(text)
    || /\(([^\s()<>@]+@[^\s()<>@]+)\)/.exec(text)
    || /(?:^|\s)([^\s()<>@]+@[^\s()<>@]+)$/.exec(text);
  return (found ? found[1] : '').toLowerCase();
}

// Демо-прогон узнаётся по режиму, а режим знает только контроллер: на старте прогона он
// приходит вторым аргументом, в развилке и в предпроверке `check` его нет. Признак фикстуры —
// заполненный `busyFixture` — остаётся: без обоих признаков проверка держит живое правило,
// то есть молча не ослабевает там, где режим не передали.
function isDemo(params, context) {
  return context.mode === 'demo' || Boolean(String(params.busyFixture || '').trim());
}

function validateInput(params, context = {}) {
  if (!PURPOSES.includes(params.purpose)) {
    throw new Error(`purpose: нужно slots или replies, получено «${params.purpose}» — режим подбирает агент до start, а не по ходу прогона`);
  }
  const date = /^\d{4}-\d{2}-\d{2}$/;
  const list = (Array.isArray(params.participants) ? params.participants : String(params.participants || '').split(/[;\n]/))
    .map((one) => String(one).trim()).filter(Boolean);
  if (!list.length) throw new Error('participants: пустой список людей — назовите участников встречи и передайте их список параметром; опознавать и читать не для кого');
  const seen = new Set();
  for (const one of list) {
    const key = one.toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ');
    if (seen.has(key)) throw new Error(`participants: «${one}» встречается дважды — список должен быть без повторов`);
    seen.add(key);
  }
  // Один адрес в двух строках — это один ящик дважды: занятость читалась бы по нему два раза,
  // а приглашение ушло бы дважды. Разные люди за одним ящиком (делегированный или общий ящик)
  // попадают в этот же отказ намеренно: второй строке нужен собственный адрес, иначе занятость
  // второго человека всё равно не будет видна.
  const addresses = new Map();
  for (const one of list) {
    const address = addressOf(one);
    if (!address) continue;
    const first = addresses.get(address);
    if (first) throw new Error(`participants: адрес ${address} стоит в двух строках — «${first}» и «${one}»: календарь по нему читается один раз, а приглашение ушло бы дважды; оставьте адрес за одной строкой, а второй строке дайте её собственный адрес`);
    addresses.set(address, one);
  }
  const seenAddresses = [...addresses.keys()];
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
    // Календарь организатора читается тем же обращением, что и календари участников: его адрес
    // приходит отдельным параметром из настроек копии, а не из слов человека. Если строки с этим
    // адресом нет в списке людей, его занятость молча выпадает из расчёта и окно предлагается
    // тогда, когда организатор в это время занят.
    const organizer = String(params.organizerEmail || '').trim();
    if (!organizer && !isDemo(params, context)) {
      throw new Error('organizerEmail: подбор окон берёт занятость из настоящих календарей, поэтому адрес организатора нужен — возьмите его из настроек копии (profile.email), передайте параметром и дополните ним participants строкой вида «ФИО <адрес>»');
    }
    if (organizer && !seenAddresses.includes(organizer.toLowerCase())) {
      throw new Error(`participants: ни в одной строке нет адреса организатора <${organizer}> — его календарь не будет прочитан и окна по нему не сверятся; добавьте на запуске строку «ФИО <${organizer}>»`);
    }
    // Единственная строка списка — сам организатор: приглашать некого, а контракт подбора
    // требует хотя бы одного приглашённого. Отказ здесь понятнее, чем сообщение контракта.
    if (organizer && list.length === 1 && seenAddresses.length === 1 && seenAddresses[0] === organizer.toLowerCase()) {
      throw new Error(`participants: в списке одна строка — сам организатор <${organizer}>; подбора для одного себя нет, назовите хотя бы одного участника`);
    }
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
