'use strict';
// Помощник шага check-replies: разбор сохранённых выдач поиска почты в исход по участникам.
// Сети не касается: читает тексты выдач из папки прогона и параметры прогона, пишет артефакт и
// spec сохранения, в консоль отдаёт только счётчики.
//
//   node actions/check-meeting-replies/scripts/build-replies.js <выпуск или путь к outputs/…>
//   node actions/check-meeting-replies/scripts/build-replies.js <выпуск> --тема-общая "<причина>"
//
// Второй вариант нужен, когда в окне прогона две встречи с одной темой: различить ответы нечем
// (идентификатора встречи в выдаче поиска нет), и все участники получают исход «не проверено»
// с переданной причиной. Причину называет исполнитель шага, здесь она только переносится.
const fs = require('node:fs'), path = require('node:path');

const SAFE = require('../../../tools/lib/core/safe-path');
const { norm, addDays, people, wantedList } = require('../runtime');

const LIMIT = 100;
// Префиксы тем писем-ответов. Живым чтением 05.12.2026 подтверждён только «Принято»; остальные
// формы в живой выдаче того окна не наблюдались, но поиск по ним шаг выполняет.
const PREFIXES = [
  { prefix: 'временно отложено', ответ: 'отложено' },
  { prefix: 'принято', ответ: 'принято' },
  { prefix: 'отложено', ответ: 'отложено' },
  { prefix: 'отклонено', ответ: 'отказано' },
  { prefix: 'предложение отозвано', ответ: 'отозвано' },
  { prefix: 'отменено', ответ: 'отозвано' }
];
const NO_RESULTS = /сообщений не найдено/i;

function runContext(value, cwd = process.cwd()) {
  const raw = String(value || '').replace(/\\/g, '/').replace(/\/$/, '').replace(/\/\.run$/, '');
  const output = path.basename(raw);
  if (!require('../../../tools/lib/core/paths').validRunFolderName(output)) throw new Error('Нужен точный output прогона');
  const folder = SAFE.inside(cwd, 'outputs/' + output);
  if (raw !== output && path.resolve(cwd, raw) !== path.resolve(folder)) throw new Error('Путь должен указывать на outputs/<output> этой копии');
  const dir = SAFE.inside(folder, '.run');
  const state = JSON.parse(fs.readFileSync(SAFE.inside(dir, 'state.json'), 'utf8'));
  const card = require('../../../tools/lib/integrations/gigacode-run').run(cwd, 'next', { output });
  return { output, dir, state, card };
}

// Строка выдачи поиска: `#31554 "ФИО" <адрес>  Принято: Тема`, дата следующим слоем `[2026-11-24]`.
function parseLetters(text) {
  const out = [];
  let last = null;
  for (const line of String(text || '').split(/\r?\n/)) {
    const head = /^#(\d+)\s+"([^"]*)"\s*<([^<>\s]+@[^<>\s]+)>\s+(.+)$/.exec(line.trim());
    if (head) { last = { номер: Number(head[1]), имя: head[2], email: head[3], тема: head[4].trim(), ящик: 'INBOX', дата: '' }; out.push(last); continue; }
    const simple = /^#(\d+)\s+([^<\s]+@[^<\s]+)\s+(.+)$/.exec(line.trim());
    if (simple) { last = { номер: Number(simple[1]), имя: '', email: simple[2], тема: simple[3].trim(), ящик: 'INBOX', дата: '' }; out.push(last); continue; }
    const date = /\[(\d{4}-\d{2}-\d{2})\]/.exec(line);
    if (date && last && !last.дата) last.дата = date[1];
  }
  return out.filter((one) => one.дата);
}
// Реакция признаётся только по началу темы с разделителем: слово «принято» в середине текста
// ответом не считается.
function reaction(subject) {
  const body = norm(subject);
  for (const item of PREFIXES) {
    if (!body.startsWith(item.prefix)) continue;
    const rest = body.slice(item.prefix.length).replace(/^\s+/, '');
    if (!/^[:–—-]/.test(rest)) continue;
    return { ответ: item.ответ, тема: String(subject).slice(item.prefix.length + 1).trim() };
  }
  return null;
}
function main() {
  const cwd = process.cwd();
  const ctx = runContext(process.argv[2], cwd);
  const rest = process.argv.slice(3);
  const forcedReason = rest[0] === '--тема-общая' ? String(rest[1] || '').trim() : '';
  if (rest.length && !forcedReason) throw new Error('Неизвестный режим помощника; есть только --тема-общая "<причина>"');

  const p = ctx.state.params || {};
  // Состав и адреса берутся из артефакта шага identify: ответы сверяются по опознанным
  // адресам, а не по фамилиям из параметров.
  const identFile = ctx.state.artifacts && ctx.state.artifacts.identified;
  const identified = identFile ? JSON.parse(fs.readFileSync(path.join(ctx.dir, String(identFile)), 'utf8')) : null;
  const wanted = wantedList(identified, p.participants);
  const map = p.peopleFile ? JSON.parse(fs.readFileSync(SAFE.inside(cwd, p.peopleFile), 'utf8')) : {};
  const from = addDays(String(p.meetingDate), Number(p.lookbackDays));
  const to = String(p.meetingDate);
  const rawDir = path.join(ctx.dir, 'inputs', 'replies-raw');
  const files = fs.existsSync(rawDir) ? fs.readdirSync(rawDir).filter((n) => n.endsWith('.txt')) : [];

  const letters = [], truncated = [];
  for (const name of files) {
    const text = fs.readFileSync(path.join(rawDir, name), 'utf8');
    const found = /Найдено результатов:\s*(\d+)/i.exec(text);
    if (found && Number(found[1]) >= LIMIT) truncated.push(name);
    if (NO_RESULTS.test(text)) continue;
    letters.push(...parseLetters(text));
  }
  const aboutTopic = letters.filter((one) => {
    const hit = reaction(one.тема);
    return hit && norm(hit.тема).includes(norm(p.meetingTopic));
  });

  const участники = wanted.map((person) => {
    const email = String(person.email || map[person.имя] || '').trim().toLowerCase();
    const entry = { имя: person.имя, ответ: '', причина: '' };
    if (email) entry.email = email;
    if (!email) return { ...entry, ответ: 'не проверено', причина: 'рабочий адрес не определён — ответ не искался' };
    if (!files.length) return { ...entry, ответ: 'не проверено', причина: 'выдача поиска почты не сохранена — обращение не выполнялось' };
    if (forcedReason) return { ...entry, ответ: 'не проверено', причина: forcedReason };
    if (truncated.length) return { ...entry, ответ: 'не проверено', причина: `выдача поиска усечена потолком limit=${LIMIT} — сузьте окно поиска` };

    const mine = aboutTopic.filter((one) => one.email.toLowerCase() === email).map((one) => ({ one, hit: reaction(one.тема) }));
    if (!mine.length) {
      return { ...entry, ответ: 'ответа не видно', причина: `письма-ответа нет в ящике за окно поиска ${from}…${to} — решение не подтверждено` };
    }
    const verdicts = [...new Set(mine.map((one) => one.hit.ответ))];
    if (verdicts.length > 1) {
      return { ...entry, ответ: 'не проверено', причина: `ответы противоречат друг друга (${verdicts.join(' и ')}) — в выдаче поиска только день письма, без времени` };
    }
    const best = mine.slice().sort((a, b) => b.one.дата.localeCompare(a.one.дата))[0];
    const out = { ...entry, ответ: best.hit.ответ };
    out.письмо = { номер: best.one.номер, ящик: best.one.ящик, дата: best.one.дата, тема: best.one.тема };
    if (mine.length > 1) out.причина = `повторных писем: ${mine.length - 1}, взято самое позднее по дате`;
    return out;
  });

  const value = { встреча: { тема: String(p.meetingTopic), дата: to }, окноПоиска: { from, to }, участники };
  fs.mkdirSync(path.join(ctx.dir, 'inputs'), { recursive: true });
  fs.writeFileSync(path.join(ctx.dir, 'inputs', 'replies.json'), JSON.stringify(value, null, 1));
  const spec = { ...ctx.card.save, content: value };
  fs.writeFileSync(path.join(ctx.dir, 'inputs', `save-${spec.step}.json`), JSON.stringify(spec));

  const counts = {};
  for (const one of участники) counts[one.ответ] = (counts[one.ответ] || 0) + 1;
  console.log(JSON.stringify({
    шаг: spec.step, встреча: `${value.встреча.тема} ${value.встреча.дата}`, окно: `${from}…${to}`,
    писемВВыдаче: letters.length, относитсяКТеме: aboutTopic.length,
    участников: участники.length, поИсходу: counts, усечённыеФайлы: truncated,
    файлы: ['inputs/replies.json', `inputs/save-${spec.step}.json`]
  }, null, 1));
}

if (require.main === module) { try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; } }
module.exports = { parseLetters, reaction, runContext, PREFIXES };
