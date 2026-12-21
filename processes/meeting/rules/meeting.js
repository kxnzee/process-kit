'use strict';
// Правило подбора окон процесса meeting: чистая функция по сохранённой занятости.
// Сети нет, файлов нет, время считается местными минутами от полуночи того дня, что напечатан
// в выдаче календаря. Правило только считает и объясняет: приглашение оно не отправляет и
// переносить чужие встречи не решает.
//
// Два решения владельца процесса, заложенные в расчёт (05.12.2026):
//   1) «общая» встреча остаётся занятым временем, но помечается как снимаемая — человек видит,
//      какой блок он вправе убрать, вместо молча свободного окна, полученного из занятого;
//   2) статуса ответа участников календарь не отдаёт, поэтому в занятость входят все не отменённые
//      блоки, а принятость подтверждается только вторым режимом — чтением писем-ответов.
// Третье решение (12.12.2026) уточняет пункт 2 для предварительных блоков: «не подтверждено» —
// это либо неразобранное приглашение, либо помеченная человеком встреча. Такой блок время не
// вычитает, но окно с ним называется условным: снять его может только человек своим словом.
// Порядок кандидатов — от ближайшего: просьба «поставь в ближайшее окно» теряет смысл, если
// список начинается с вечера пятницы (замер 12.12.2026: ближайшее общее окно понедельника не
// попало в выдачу из-за предпочтения более позднего времени).

const NAMES = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];

function toMin(clock) {
  const parts = String(clock || '').trim().split(':');
  if (parts.length !== 2) throw new Error(`Не распознано время «${clock}» — нужна форма HH:MM`);
  const hour = Number(parts[0]), minute = Number(parts[1]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new Error(`Не распознано время «${clock}» — нужна форма HH:MM`);
  }
  return hour * 60 + minute;
}
function toClock(minutes) {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}
function daysIn(from, to) {
  const out = [];
  let at = Date.parse(`${from}T12:00:00Z`);
  const end = Date.parse(`${to}T12:00:00Z`);
  while (at <= end) {
    out.push(new Date(at).toISOString().slice(0, 10));
    at += 86400000;
  }
  return out;
}
function weekday(date) {
  return new Date(`${date}T12:00:00Z`).getUTCDay(); // 0 — воскресенье
}
function norm(text) {
  return String(text || '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
}
function overlaps(a, b, c, d) {
  return a < d && c < b;
}
function spanOf(meeting) {
  const from = meeting.весьДень ? 0 : toMin(meeting.начало);
  const to = meeting.весьДень ? 24 * 60 : toMin(meeting.конец);
  return [from, Math.max(to, from + 1)];
}

// Признак «общей» встречи. Состав участников и число приглашённых выдача календаря не отдаёт
// (замер 05.12.2026), поэтому признак строится на теме, месте и форме блока и называется честно:
// уверенно общая — по слову обращения/анонса в теме или ссылке просмотра, похожещая — только по
// длительной разовой форме. Похожая на общую блок не снимает: он остаётся занятостью с пометой.
function judgeCommon(meeting, params) {
  const topic = norm(meeting.тема);
  const words = (params.commonTopicWords || []).map(norm).filter(Boolean);
  const hit = words.find((word) => topic.includes(word));
  if (hit) return { общая: true, похожаНаОбщую: false, почему: `тема содержит «${hit}» — рассылка на много людей` };
  const place = norm(meeting.место);
  if (/role=viewer|трансляц/.test(place)) return { общая: true, похожаНаОбщую: false, почему: 'место — ссылка просмотра трансляции' };
  const long = Number(params.commonMinMinutes) || 120;
  if (!meeting.повтор && !meeting.весьДень && meeting.минуты >= long) {
    return { общая: false, похожаНаОбщую: true, почему: `разовое событие длиннее ${long} минут без повтора` };
  }
  return { общая: false, похожаНаОбщую: false, почему: '' };
}

function evaluate(inputs, parameters) {
  const busy = inputs && inputs.busy;
  if (!busy || typeof busy !== 'object' || !busy.окно || !Array.isArray(busy.люди)) {
    throw new Error('Правилу нужна сохранённая занятость с окном и списком людей в inputs.busy');
  }
  const p = parameters || {};
  const duration = Number(p.durationMin);
  if (!Number.isInteger(duration) || duration < 15) throw new Error('durationMin: нужна длительность встречи не меньше 15 минут');
  const workFrom = toMin(p.workStart || '09:00'), workTo = toMin(p.workEnd || '18:00');
  if (workTo - workFrom < duration) {
    throw new Error(`рабочее окно ${toClock(workFrom)}–${toClock(workTo)} короче встречи в ${duration} минут`);
  }
  const step = Number(p.slotStepMin) > 0 ? Number(p.slotStepMin) : 15;
  const maxSlots = Number(p.maxSlots) > 0 ? Number(p.maxSlots) : 5;
  const skipWeekend = p.excludeWeekend !== false;
  const weekDays = Array.isArray(p.workWeekDays) && p.workWeekDays.length ? p.workWeekDays.map(Number) : [1, 2, 3, 4, 5];
  // Момент запуска, который исполнитель передаёт параметрами прогона. По нему сегодняшний
  // день перестаёт считаться целиком: правило не предлагает окно, которое уже началось, а
  // если рабочее время этого дня прошло — не даёт по нему окон вовсе. Параметров нет, день
  // считается полностью, поэтому demo-прогоны и перевыпуск отчёта работают как раньше.
  const today = /^\d{4}-\d{2}-\d{2}$/.test(String(p.today || '').trim()) ? String(p.today).trim() : '';
  const nowAt = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(p.nowClock || '').trim()) ? toMin(String(p.nowClock).trim()) : null;
  // Календарь организатора входит в занятость на тех же основаниях, что и календари
  // участников, но приглашение ему не отправляется. Его адрес — отдельный параметр,
  // который процесс берёт из настроек личной копии, а не спрашивает у человека.
  const orgEmail = String(p.organizerEmail || '').trim().toLowerCase();

  const оговорки = [];
  if (busy.demo === 'ДАННЫЕ ДЕМО') оговорки.push('ДАННЫЕ ДЕМО: занятость взята из фикстуры процесса, живых календарей никто не показывал');
  const люди = busy.люди;
  if (!люди.length) throw new Error('В занятости нет ни одного человека — подбирать окно не по кому');
  const прочитано = люди.filter((one) => one.доступ === 'прочитано');
  const недоступные = люди.filter((one) => one.доступ !== 'прочитано');
  const organizer = orgEmail ? люди.find((one) => one.email && String(one.email).toLowerCase() === orgEmail) : null;
  // Об отсутствии календаря организатора говорит его отдельная строка с причиной — в общем
  // перечне непроверенных она повторяла бы тот же факт другими словами.
  const others = недоступные.filter((one) => one !== organizer);
  if (others.length) {
    оговорки.push(`занятость подтверждена не по всем: ${others.map((one) => `${one.имя} — ${one.причина || one.доступ}`).join('; ')}`);
  }
  // Здесь возможен только один случай: адрес организатора не совпал ни с одним адресом опознанного
  // состава (строка в `participants` есть, иначе запуск не пропустила бы предпроверка, а опознание
  // дало другой адрес). Предыстория человеку неизвестна, поэтому остановка здесь оставила бы прогон
  // без выхода — падение повторяется на каждом `next`, а живую занятость новый прогон не переиспользует.
  // Окна остаются в выдаче с явной строкой о том, что по организатору они не сверены.
  if (orgEmail && !organizer) {
    const seen = люди.filter((one) => one.email).map((one) => `${one.имя} <${one.email}>`);
    оговорки.push(`календарь организатора (${orgEmail}) не прочитан — окна по нему не сверены; занятость состава опознана по адресам: ${seen.length ? seen.join('; ') : 'ни одного адреса опознать не удалось'}`);
  }
  if (organizer) {
    if (organizer.доступ === 'прочитано') {
      оговорки.push(`занятость организатора учтена в подборе, приглашение ему не отправляется: ${organizer.имя}`);
    } else {
      оговорки.push(`календарь организатора не прочитан (${organizer.имя}: ${organizer.причина || organizer.доступ}) — окна по нему не сверены`);
    }
  }
  const organizerData = organizer
    ? {
      кто: `${organizer.имя} <${organizer.email}>`,
      прочитано: organizer.доступ === 'прочитано',
      ...(organizer.доступ === 'прочитано' ? {} : { причина: organizer.причина || organizer.доступ })
    }
    : (orgEmail ? { кто: orgEmail, прочитано: false, причина: 'адрес не совпал ни с одним адресом опознанного состава — его календарь не читали' } : null);
  const base = {
    окно: { from: String(busy.окно.from), to: String(busy.окно.to) },
    людей: люди.length, прочитано: прочитано.length,
    неПроверено: недоступные.map((one) => one.имя).concat(organizer || !orgEmail ? [] : [`организатор ${orgEmail}`]),
    приглашены: люди.filter((one) => one !== organizer).map((one) => (one.email ? `${one.имя} <${one.email}>` : `${one.имя} (адрес не подтверждён)`)),
    ...(organizerData ? { организатор: organizerData } : {}),
    рабочиеМинуты: `${toClock(workFrom)}–${toClock(workTo)}`, длительность: duration,
    принятость: прочитано.length ? 'по календарю не подтверждается — нужны письма-ответы участников' : 'календари не прочитаны — подтверждать нечего'
  };
  if (!прочитано.length) return { ...base, окна: [], блокиНаСнятии: [], предварительныеБлоки: [], оговорки };

  const blocksByPerson = new Map();
  const blocksToRemove = [];
  const tentativeBlocks = [];
  let cancelled = 0, busyMinutes = 0, lookAlike = 0, tentativeMinutes = 0;
  for (const person of прочитано) {
    const list = [];
    for (const item of person.встречи || []) {
      if (item.отменена) { cancelled++; continue; }
      const verdict = judgeCommon(item, p);
      const [from, to] = spanOf(item);
      if (verdict.похожаНаОбщую) lookAlike++;
      // Предварительный блок не вычитает время, если только его нельзя отнести к самому человеку:
      // встречу, организатором которой он значится, он не бросит — это занятость, а не сомнение.
      // Автор приходит только из списка встреч своего ящика; там, где автора выдача не отдала,
      // блок остаётся предварительным и окно помечается условным.
      const itself = Boolean(item.организатор) && norm(item.организатор) === norm(person.имя);
      const мягкий = item.мягкий === true && !verdict.общая && !itself;
      list.push({
        кто: person.имя, тема: item.тема, дата: item.дата, начало: item.начало, конец: item.конец,
        _from: from, _to: to, снимается: verdict.общая, похожаНаОбщую: verdict.похожаНаОбщую,
        почему: verdict.почему, мягкий, организатор: item.организатор
      });
      if (мягкий) {
        // Предварительный блок время не вычитает, но остаётся на виду: по нему окно получает
        // оговорку, а человек решает, считать ли это время своим.
        tentativeMinutes += item.минуты;
        tentativeBlocks.push({ кто: person.имя, тема: item.тема, дата: item.дата, начало: item.начало,
          конец: item.конец, минуты: item.минуты, ...(item.организатор ? { организатор: item.организатор } : {}) });
      } else {
        busyMinutes += item.минуты;
      }
      if (verdict.общая) {
        blocksToRemove.push({ кто: person.имя, тема: item.тема, дата: item.дата, начало: item.начало, конец: item.конец, минуты: item.минуты, почему: verdict.почему });
      }
    }
    blocksByPerson.set(person.имя, list.sort((a, b) => (a.дата + a.начало).localeCompare(b.дата + b.начало)));
  }
  if (cancelled) оговорки.push(`отменённых блоков в календарях: ${cancelled} — время они не занимают`);
  оговорки.push(`подтверждённая занятость вычтена полностью (${busyMinutes} минут); статус ответа участников календарь не отдаёт — принятость подтверждают только письма-ответы`);
  if (tentativeBlocks.length) {
    оговорки.push(`предварительных блоков («не подтверждено»): ${tentativeBlocks.length} на ${tentativeMinutes} минут — время они не вычитают, но окно с ними условно: это неразобранное приглашение или помеченная встреча, снять блок может только человек своим словом`);
    const mine = tentativeBlocks.filter((one) => organizer && one.кто === organizer.имя);
    if (mine.length) {
      оговорки.push(`у организатора предварительные блоки — это пришедшие ему приглашения, которые он не разобрал (его собственные встречи всегда «занято»): ${mine.slice(0, 5).map((one) => `${one.дата} ${one.начало} «${one.тема}»${one.организатор ? ` от ${one.организатор}` : ''}`).join('; ')}${mine.length > 5 ? `; всего ${mine.length}` : ''}`);
    }
  }
  if (lookAlike) оговорки.push(`блоков, похожих на общие только по форме (длительная разовая встреча): ${lookAlike} — они остались занятостью`);

  const дни = daysIn(base.окно.from, base.окно.to)
    .filter((date) => weekDays.includes(weekday(date)) && (!skipWeekend || (weekday(date) !== 0 && weekday(date) !== 6)));
  if (!дни.length) оговорки.push('в окне нет рабочих дней, заданных параметрами, — рассматривать нечего');

  const statusOf = (blocked, tentativeCount, allFree) => {
    if (blocked.length) {
      return blocked.every((one) => one.блоки.every((block) => block.снимается)) ? 'свободно, если снять общие блоки' : 'остаются блоки, которые процесс не считает снимаемыми';
    }
    if (tentativeCount) return 'свободно, если участники подтвердят предварительные блоки';
    if (allFree) return 'все прочитанные свободны';
    return 'все прочитанные свободны';
  };
  const candidates = [];
  for (const date of дни) {
    // Сегодняшний день считается только после момента запуска: окно, которое уже началось,
    // человеку не показывают. Если рабочее время этого дня прошло — по нему нет ни одного окна.
    const started = Boolean(today) && date === today && nowAt !== null && nowAt > workFrom;
    const first = started ? Math.max(workFrom, Math.ceil(nowAt / step) * step) : workFrom;
    const found = candidates.length;
    for (let start = first; start + duration <= workTo; start += step) {
      const end = start + duration;
      const free = [], blocked = [], мягкие = [];
      for (const person of прочитано) {
        const hits = (blocksByPerson.get(person.имя) || [])
          .filter((block) => block.дата === date && overlaps(start, end, block._from, block._to));
        const hard = hits.filter((block) => !block.мягкий).map((block) => ({ тема: block.тема, дата: block.дата, начало: block.начало, конец: block.конец, снимается: block.снимается, похожаНаОбщую: block.похожаНаОбщую, почему: block.почему }));
        const soft = hits.filter((block) => block.мягкий).map((block) => ({ тема: block.тема, дата: block.дата, начало: block.начало, конец: block.конец, ...(block.организатор ? { организатор: block.организатор } : {}) }));
        if (hard.length) blocked.push({ кто: person.имя, блоки: hard });
        else free.push(person.имя);
        if (soft.length) мягкие.push({ кто: person.имя, блоки: soft });
      }
      // Эффективная свобода: человек, у которого всё перекрывается только общими блоками,
      // считается свободным при условии, что человек эти блоки снимет. Предварительный блок
      // человека свободным не отменяет — он лишь добавляет окну оговорку.
      const droppable = blocked.filter((one) => one.блоки.every((block) => block.снимается)).map((one) => one.кто);
      const removable = blocked.reduce((n, one) => n + one.блоки.filter((block) => block.снимается).length, 0);
      candidates.push({
        дата: date, день: NAMES[weekday(date)], начало: toClock(start), конец: toClock(end), минуты: duration,
        свободны: free, свободныПриСнятии: droppable, заняты: blocked, снятьОбщих: removable,
        мягкие, статус: statusOf(blocked, мягкие.reduce((n, one) => n + one.блоки.length, 0), free.length === прочитано.length),
        эффективнаяСвобода: free.length + droppable.length
      });
    }
    if (!started) continue;
    if (candidates.length === found) {
      оговорки.push(`${NAMES[weekday(date)]} ${date}: рабочее время этого дня уже прошло (сейчас ${toClock(nowAt)}) — день в подбор не вошёл, окна считаются со следующего рабочего дня`);
    } else {
      оговорки.push(`${NAMES[weekday(date)]} ${date}: время до ${toClock(nowAt)} уже прошло — окна этого дня считаются только после него`);
    }
  }
  // Порядок от ближайшего: годные к предложению окна (никто не занят, либо мешают только снимаемые
  // общие блоки) идут первыми по времени, от раннего к позднему. Остальные добирают список, если
  // годных меньше потолка, — человек видит хотя бы близкие неудачи вместо пустого списка.
  const byTime = (a, b) => a.дата.localeCompare(b.дата) || a.начало.localeCompare(b.начало);
  const offerable = (one) => !one.заняты.length || one.свободныПриСнятии.length === one.заняты.length;
  const ready = candidates.filter(offerable).sort(byTime);
  const rest = candidates.filter((one) => !offerable(one)).sort(byTime);
  const windows = [...ready, ...rest].slice(0, maxSlots).map(({ эффективнаяСвобода, ...item }) => item);
  if (ready.length > maxSlots) {
    оговорки.push(`потолок maxSlots=${maxSlots} отсёк ${ready.length - maxSlots} годных окон, идущих следом за показанными`);
  }
  if (!windows.length) оговорки.push('кандидатов нет: рабочее окно, дни или шаг сетки не оставляют места для встречи');

  return { ...base, окна: windows, блокиНаСнятии: blocksToRemove, предварительныеБлоки: tentativeBlocks, оговорки };
}
module.exports = { evaluate };
