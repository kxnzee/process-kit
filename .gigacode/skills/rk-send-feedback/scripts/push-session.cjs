'use strict';

// Выгружает файл текущей сессии в каталог feedback ветки feedback. Слова человека и снимок состояния
// публикуются сообщением коммита: отдельного файла под них нет, поэтому одно имя и одно время носит
// один носитель — журнал. Рабочее дерево, текущая ветка и основной индекс не меняются.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { parseArgs } = require('node:util');
const { atomic, hash, lock } = require('../../../../tools/lib/runtime/run-storage');
const { line } = require('../../../../tools/lib/core/sanitize');
const { currentTurn, isUserTurn, authoredText, questionAnswer } = require('../../../../tools/lib/integrations/gigacode-turn');
const { createInterface } = require('node:readline');
const once = require('../../../../tools/lib/git/feedback-login');
const { transport: gitTransport, retryRead } = require('../../../../tools/lib/git/transport');
const { problems } = require('../../../../tools/lib/git/commit-guard');
const facts = require('../../../../tools/lib/integrations/feedback-context');

const MAX_BYTES = 32 * 1024 * 1024;
// Слова человека и снимок состояния едут в сообщении коммита, поэтому их длина ограничена вместе
// с ним: комментарий читает человек, а не машина.
const MAX_NOTE_BYTES = facts.LIMITS.note;
const SECRET_HINTS = [
  { name: 'закрытый ключ', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY/g },
  { name: 'Bearer-маркер', pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}/g },
  { name: 'присвоенный секрет', pattern: /(?<!\$)\b(?:token|password|passwd|api[_-]?key|secret)["']?\s*[:=]\s*["']?[A-Za-z0-9+/._-]{12,}/gi },
];

const repo = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
// Назначение одно: каталог feedback ветки feedback общего репозитория. Другие цели не выбираются.
const remote = 'origin';
const branch = 'feedback';
const folder = 'feedback';
const branchRef = `refs/heads/${branch}`;
// Псевдо-пути машинной проверки секретов: правила различаются по расширению, а настоящие имена
// носителей известны только при сборке дерева (журнал публикуется под именем записи, слова человека
// вообще стали сообщением коммита). Проверка идёт под каноническим именем носителя, чтобы правило,
// привязанное к расширению, не перестало срабатывать на имени без него.
const COMMENT_FILE = 'feedback/comment.md';
const JOURNAL_FILE = 'feedback/session.jsonl';

function fail(reason, extra) {
  throw Object.assign(new Error(reason), { reason, details: extra });
}

function git(args, options = {}) {
  try {
    const out = execFileSync('git', ['-C', repo, ...args], {
      encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], ...options,
    });
    return { ok: true, out: out.trim() };
  } catch (error) {
    return {
      ok: false, status: error.status,
      out: String(error.stdout ?? '').trim(),
    };
  }
}

function projectsDirectories() {
  const legacyHome = process.env.QWEN_CODE_HOME || os.homedir();
  const runtime = process.env.GIGACODE_RUNTIME_DIR || process.env.GIGACODE_HOME || path.join(legacyHome, '.gigacode');
  const resolved = /^~(?:[/\\]|$)/.test(runtime)
    ? path.join(os.homedir(), runtime.slice(2))
    : path.resolve(runtime);
  const directories = [path.join(resolved, 'projects')];
  if (path.basename(resolved) === 'projects') directories.push(resolved);
  return directories;
}

function locateSession(projects, id) {
  let entries;
  try { entries = fs.readdirSync(projects, { withFileTypes: true }); }
  catch { return { found: [], store: false }; }
  const found = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const chats = path.join(projects, entry.name, 'chats');
    if (!fs.lstatSync(chats, { throwIfNoEntry: false })?.isDirectory()) continue;
    const file = path.join(chats, `${id}.jsonl`);
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) found.push(file);
  }
  return { found, store: true };
}

function personalName() {
  const fromConfig = (() => {
    try {
      const config = JSON.parse(fs.readFileSync(path.join(repo, 'config', 'my', 'config.json'), 'utf8'));
      const address = typeof config?.preferences?.addressAs === 'string' ? config.preferences.addressAs : '';
      return address.trim() || String(config?.profile?.name ?? '').trim() ||
        String(config?.profile?.email ?? '').split('@')[0].trim();
    } catch { return ''; }
  })();
  if (fromConfig && !/^TODO/i.test(fromConfig)) return fromConfig;
  return git(['config', 'user.name']).out ||
    git(['config', 'user.email']).out.split('@')[0] ||
    process.env.USERNAME || process.env.USER || 'user';
}

function slug(value) {
  const cleaned = String(value).normalize('NFC').trim()
    .replace(/[\\/:*?"<>|\s]+/g, '_')
    .replace(/^[_.'-]+/, '')
    .replace(/[_.'-]+$/, '')
    .slice(0, 40);
  return cleaned || 'user';
}

function stamp(now) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` +
    `_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
}

function secretHints(buffers) {
  // Ссылка $secret:<секция>/<ключ> — имя переменной, а не значение; в JSONL она бывает экранирована.
  const text = buffers.map((buffer) => buffer.toString('utf8')).join('\n')
    .replace(/(?:\$|\\u0024)secret:[A-Za-z0-9_./-]+/gi, '[ссылка на хранилище]');
  const hints = [];
  for (const hint of SECRET_HINTS) {
    const count = (text.match(hint.pattern) ?? []).length;
    if (count) hints.push({ kind: hint.name, count });
  }
  return hints;
}

function assertNoBlockedSecrets(buffers) {
  // Закрытый ключ останавливает отправку машиной, а не инструкцией агенту; остальные находки — предупреждения.
  const blocked = secretHints(buffers).filter(hint => hint.kind === 'закрытый ключ');
  if (blocked.length) fail('secret-blocked', { secretHints: blocked });
}

// Сообщение коммита проходит те же строгие шаблоны, что файлы в индексе. До этого изменения слова
// человека уходили в ветку файлом и проверялись хуком pre-commit; когда они переехали в сообщение,
// машинная проверка почти исчезла (оставался только закрытый ключ), а публикация в общую ветку
// feedback не вычищается из истории. Проверка идёт по сообщению, а не по журналу: разговор про
// токены не должен блокировать отзыв, но напечатанный токен заблокирован обязан быть.
function messageBlockers(file, message) {
  return problems(file, message);
}

function assertMessageGuard(file, message) {
  const blockers = messageBlockers(file, message);
  if (blockers.length) fail('comment-guard-failed', { blockers, file, nextAction: 'shorten-note',
    summary: 'Проверка коммита отклонила текст комментария: ' + blockers.join(', ') +
      '. Значения в ответ не попадают. Попроси человека убрать из своих слов подходящее под шаблон значение и повтори подготовку.' });
}

// Публикуемый журнал проходит те же строгие шаблоны, что и сообщение коммита. Файл уходит в открытую
// ветку (и в письмо тем же байтом), а хук pre-commit в копии может оказаться не установлен — полагаться
// только на него нельзя. Отказ звучит до вопроса о согласии и называет сработавшие правила: человек не
// обязан подтверждать публикацию, которая заведомо отклонена, а «pre-commit-failed» без причин не
// объясняет, что именно убирать.
function guardProblems(file, text) { return problems(file, text); }

function assertJournalGuard(file, buffer) {
  const blockers = guardProblems(file, buffer.toString('utf8'));
  if (blockers.length) fail('journal-guard-failed', { blockers, file, nextAction: 'ask-human-to-remove-value',
    summary: 'Проверка коммита отклонила бы журнал: ' + blockers.join(', ') +
      '. Значения в ответ не попадают. Попроси человека убрать значение из диалога или передай журнал без него — ' +
      'публикация возможна только после этого.' });
}

function sessionJournal() {
  const session = process.env.QWEN_CODE_SESSION_ID;
  if (!session || !/^[a-zA-Z0-9_-]+$/.test(session)) return { reason: 'session-unknown' };
  const stores = projectsDirectories().map(projects => locateSession(projects, session));
  const found = stores.flatMap(result => result.found);
  if (!found.length) return { reason: 'session-file-not-found', store: stores.some(result => result.store) };
  if (found.length !== 1) return { reason: 'session-file-ambiguous' };
  return { file: found[0], session };
}

function readPayload(options, journal) {
  let source = options.file || journal.file;
  if (!source) fail(journal.reason, { store: journal.store });
  source = path.resolve(source);
  let sourceInfo;
  let transcript;
  try {
    sourceInfo = fs.statSync(source);
  } catch {
    fail('source-unreadable', { source });
  }
  if (!sourceInfo.isFile()) fail('source-unreadable', { source });
  if (sourceInfo.size > MAX_BYTES) fail('source-too-large', { source, bytes: sourceInfo.size, maxBytes: MAX_BYTES });
  try { transcript = fs.readFileSync(source); }
  catch { fail('source-unreadable', { source }); }
  if (!transcript.length) fail('source-empty', { source });
  if (transcript.length > MAX_BYTES) fail('source-too-large', { source, bytes: transcript.length, maxBytes: MAX_BYTES });

  return { source, transcript, note: readNote(options.note, options['note-file']) };
}

function readNote(text, file) {
  if (file && text !== undefined) fail('note-conflict');
  let note = text || '';
  if (file) {
    try { note = fs.readFileSync(file, 'utf8'); }
    catch { fail('note-unreadable'); }
  }
  note = note.trim();
  // Предел здесь не только для порядка: текст живёт в сообщении коммита. Агенту нужны числа, чтобы
  // сказать человеку, насколько сокращать, а не просто «слишком длинно».
  const bytes = Buffer.byteLength(note, 'utf8');
  if (bytes > MAX_NOTE_BYTES) {
    fail('note-too-large', { bytes, maxBytes: MAX_NOTE_BYTES, nextAction: 'shorten-note',
      summary: `Текст человека: ${bytes} байт при пределе ${MAX_NOTE_BYTES} байт — комментарий публикуется сообщением коммита. ` +
        'Попроси человека сократить свой текст — сокращать его слова за агента нельзя.' });
  }
  return note;
}

// Подтверждение человека привязывается и к журналу, и к его словам. Снимок состояния замораживается
// вместе с ними и перед публикацией сверяется по собственному отпечатку.
function digestPayload(source, transcript, note) {
  return hash(JSON.stringify([source, hash(transcript), hash(Buffer.from(note || '', 'utf8'))]));
}

// Снимок собирается один раз при подготовке вопроса: человек подтверждает ровно тот текст, который
// уйдёт в ветку. Пересборка возможна только явным --refresh, и она задаёт новый вопрос.
function collectFacts(payload, selected = {}, session = null) {
  const warnings = secretHints([payload.transcript, Buffer.from(payload.note, 'utf8')]);
  return facts.collect(repo, { transcript: payload.transcript, run: selected.run || null,
    runSource: selected.source || null, warnings, session })
    .then(collected => ({ ...collected, warnings, run: selected.run || null, runSource: selected.source || null }));
}

// Имя записи считается один раз за подготовку: вложение письма, имя файла в ветке и заголовок
// коммита обязаны описывать одну и ту же запись, а два вызова new Date() разошлись бы тихо —
// разработчик получил бы письмо с вложением, которого нет в истории.
let entryName = null;
function entryStem() {
  if (!entryName) entryName = slug(personalName()) + '_' + stamp(new Date());
  return entryName;
}

// Запуск вправе не называть никто: если в этом диалоге человек назвал ровно один существующий
// запуск, берётся он. Несколько — не угадываем: спрашивают человека, а черновик подтверждения к
// этому моменту ещё не создан.
function chooseRun(payload, options, session = null) {
  if ('run' in options) {
    const name = String(options.run).replace(/^outputs[/\\]/, '').replace(/[/\\]+$/, '');
    // Пустое значение — это отказ от приложения, а не «как повезёт»: молча подставить запуск из
    // журнала означало бы сделать ровно то, от чего человек только что отказался.
    if (!name) fail('invalid-arguments', { hint: '--run требует имя папки запуска либо опустите флаг' });
    return { run: name, source: 'human' };
  }
  const found = facts.runCandidates(payload.transcript, repo, { session });
  if (found.length === 1) return { run: found[0], source: 'journal' };
  if (found.length > 1) fail('run-ambiguous', { nextAction: 'choose-run', runCandidates: found, summary:
    'В диалоге названо несколько запусков, а приложить можно один. Спроси человека, какой запуск приложить, ' +
    'и повтори подготовку с --run <output>. Право копии на выбранный запуск проверится при сборке.' });
  return { run: null, source: null };
}

function pushDestination() {
  const result = git(['remote', 'get-url', '--push', '--all', remote]);
  if (!result.ok || !result.out || result.out.includes('\n')) fail('push-destination-unavailable');
  return result.out;
}

function recipientLabel(destination) {
  // Keep the host, port and repository path visible. Never print HTTP credentials.
  if (/^(https?|ssh|git):\/\//i.test(destination)) {
    let url;
    try { url = new URL(destination); } catch { return null; }
    if (!url.hostname || !url.pathname.slice(1) || url.search || url.hash) return null;
    const user = url.protocol === 'ssh:' && url.username ? url.username + '@' : '';
    return url.protocol + '//' + user + url.host + url.pathname;
  }
  const identity = require('../../../../tools/lib/git/destination').identity(repo, destination);
  if (identity?.startsWith('remote:')) return destination; // SCP-style SSH address.
  if (identity?.startsWith('file:')) {
    const dir = identity.slice(5);
    return path.basename(dir) === '.git' ? path.dirname(dir) : dir;
  }
  return null;
}

// Store hashes of source files and a display label for the reviewed recipient.
// A new preview of the same original or snapshot belongs to its outstanding request.
function withReviews(update) {
  const dir = git(['rev-parse', '--absolute-git-dir']);
  if (!dir.ok) fail('review-state-unavailable');
  const file = path.join(dir.out, 'rockit-feedback-reviews.json');
  const release = lock(dir.out, true, '.rockit-feedback-reviews.lock');
  try {
    const records = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
    if (!Array.isArray(records)) fail('review-state-unavailable');
    const before = JSON.stringify(records);
    const result = update(records);
    if (JSON.stringify(records) !== before) {
      if (records.length) atomic(file, records);
      else fs.unlinkSync(file);
    }
    return result;
  } finally { release(); }
}

// The client owns the session journal. Bind a question to this file and its end
// position so only replies appended after the question can authorize a push.
function journalCursor(pathname, stat) {
  if (!stat.isFile()) return;
  return { id: hash([fs.realpathSync(pathname), stat.dev, stat.ino, stat.birthtimeNs].join('|')), offset: Number(stat.size) };
}

function questionCursor(journal) {
  if (!journal.file) return;
  try { return journalCursor(journal.file, fs.lstatSync(journal.file, { bigint: true })); }
  catch { return; }
}

// Смысл реплики человека разбирает агент — скрипт слова не сверяет и их перечень не хранит.
// За скриптом остаётся привязка ответа к вопросу: курсор журнала считает ответ, добавленный после
// вопроса. Это набранная в чате реплика (запись real_user) или выбор в окне вопроса клиента — обе
// записи создаёт клиент, и обе приходят только после того, как вопрос задан. Согласием или отказом
// её объявляет агент выбором команды: --continue выпускает отправку, --cancel убирает черновик.
// Реплика, сказанная до вопроса или в другом диалоге, снимок не выпускает; новая реплика человека
// заменяет прежнюю и останавливает сборку коммита (confirmation-no-longer-current).

async function journalEvidence(journal, since, { confirmation = null, loginAfter, allowLogin } = {}) {
  if (!journal.file) return {};
  let file, resumed = false;
  try {
    file = await fs.promises.open(journal.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = await file.stat({ bigint: true });
    const cursor = journalCursor(journal.file, stat);
    if (!cursor || !since || since.id !== cursor.id || cursor.offset < since.offset) return { cursor };
    if (cursor.offset === since.offset) return { cursor, confirmation };
    const input = fs.createReadStream(journal.file, { fd: file.fd, start: since.offset, end: cursor.offset - 1, autoClose: false });
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { confirmation = null; continue; }
      // Набранное слово и выбор в окне вопроса равны: запись каждого вида создаёт клиент.
      const typed = isUserTurn(row, journal.session);
      const answer = typed ? '' : questionAnswer(row, journal.session);
      if (!typed && !answer) continue;
      // The agent interprets the login choice. Only that one turn may follow
      // the original recipient approval. Never replace the approval with it.
      const text = typed ? authoredText(row) : answer;
      const spoken = typeof row.uuid === 'string' && row.uuid && text &&
        (!row.subtype || row.subtype === 'mid_turn_user_message') &&
        ![row.source, row.promptSource, row.origin?.kind].includes('cron') &&
        !row.systemPayload?.attachmentReferences?.length;
      if (spoken && !resumed && allowLogin && confirmation && confirmation === loginAfter) {
        resumed = true;
        continue;
      }
      resumed = false;
      // Ответ заполняет слот согласия независимо от своего текста: смысл ему придаёт агент.
      confirmation = spoken ? row.uuid : null;
    }
    return { cursor, confirmation, resumed };
  } catch { return {}; }
  finally { if (file) await file.close(); }
}

// Вопрос обязывает называть фактический состав публикации. Публикуется больше, чем «файл журнала»:
// сообщение коммита несёт слова человека и снимок копии с хостом, домашним каталогом и путём копии.
// Согласие «на эти байты этому адресату» вслепую не бывает — иначе человек подтверждает то, чего
// ни разу не видел, а история общей ветки остаётся навсегда.
function publicationComposition(record) {
  const preview = (record.review && record.review.preview) || {};
  const parts = [`файл журнала ${preview.bytes ?? 0} байт`,
    `сообщение коммита ${preview.commentBytes ?? 0} байт: слова человека и снимок состояния копии`];
  if (preview.runAttached) parts.push(`факты запуска ${preview.runAttached}` +
    (preview.runSource === 'human' ? ' (назван человеком)' : ' (назван в этом диалоге)'));
  if (preview.snapshotClipped) parts.push('снимок сокращён: ' + preview.snapshotClipped);
  return 'В ветку уйдёт: ' + parts.join('; ') + '. Снимок состояния раскрывает хост машины, домашний каталог, ' +
    'путь рабочей копии, версии, состояние серверов доступа, выбранную команду (или работу без команды) ' +
    'и результат проверки настройки.';
}

function question(record) {
  const { previousRecipient } = record.review;
  return {
    nextAction: record.review.cursor ? 'ask-user' : 'check-client', sent: false, previousRecipient,
    proposedRecipient: record.label,
    composition: publicationComposition(record),
    summary: record.review.cursor
      ? (previousRecipient ? 'Получатель изменился. ' : '') +
        (record.label.startsWith('http://') ? 'По HTTP журнал передаётся без шифрования. ' : '') +
        publicationComposition(record) + '\n' +
        'Покажи человеку собранный комментарий (поле comment) до того, как ждать ответа.\n' +
        `Отправить полный журнал сессии в ветку ${branch}? Получатель: ${record.label}. ` +
        'Ответьте коротко — отправить или отменить.'
      : 'Для подтверждения нужен журнал текущего диалога GigaCode. После его подключения повторите проверку снимка.',
  };
}

function askRecipient(record, target, label, cursor) {
  const previous = record.target && record.target !== target ? record.label : undefined;
  delete record.review.loginAfter;
  record.target = target;
  record.label = label;
  Object.assign(record.review, { id: randomUUID(), cursor, previousRecipient: previous });
  return question(record);
}

const NO_NOTE = 'без комментария человека';

// Первая строка слов человека попадает в заголовок коммита: когда в ветке лежит один файл, список
// коммитов остаётся единственным местом, где видно содержание отзыва без открытия журнала.
// Однострочность даёт общий санитайзер набора: разделитель строк из журнала не должен разрывать
// заголовок и трейлеры сообщения, где на одной строке живёт один факт.
function noteTitle(note) {
  return line(String(note || '').split(/\r?\n/).find(row => row.trim()), 70) || NO_NOTE;
}

// Замораживается снимок фактов копии, а слова человек вправе поправить и до отправки без нового
// вопроса о получателе — правка текста и так попадает в дайджест подтверждения.
function composeComment(note, body) {
  return (note ? 'Что сообщил человек:\n' + note + '\n\n' : '') + body;
}

// Публикуются два носителя: файл журнала и комментарий коммита. Строгие шаблоны проверки идут по
// сообщению (именно оно раньше проверялось хуком как файл), значения в ответ не попадают. Псевдо-путь
// проверки обязан выглядеть как файл: правила, привязанные к расширению, на имени без него молча
// перестают срабатывать.
function payloadInfo(payload, frozen) {
  const comment = composeComment(payload.note, frozen.body);
  return {
    ok: true, source: payload.source, bytes: payload.transcript.length,
    noteBytes: Buffer.byteLength(payload.note, 'utf8'), commentBytes: Buffer.byteLength(comment, 'utf8'),
    remote, branch,
    runAttached: frozen.run || null, runSource: frozen.runSource || null,
    // Сокращение снимка видно человеку до согласия, а не после публикации: отсутствие раздела
    // читают как «такого не было».
    ...(frozen.clipped ? { snapshotClipped: frozen.clipped } : {}),
    ...(frozen.overLimit ? { snapshotOverLimit: true } : {}),
    secretHints: frozen.warnings, commentTitle: noteTitle(payload.note), comment,
    // Обе машинные проверки видны в предпросмотре: хук может быть не установлен, а отсечь публикацию
    // надо до согласия. Списки пустые, когда публиковать можно; непустой список — повод спросить
    // человека до отправки (скилл обязан читать это поле, а не догадываться о готовности).
    guard: { message: messageBlockers(COMMENT_FILE, comment),
      journal: guardProblems(JOURNAL_FILE, payload.transcript.toString('utf8')) },
  };
}

function subjectLine(name, note) {
  const title = noteTitle(note);
  return 'обратная связь: ' + name + (title === NO_NOTE ? '' : ' — ' + title);
}

function commitMessage(name, payload, frozen) {
  return subjectLine(name, payload.note) + '\n\n' + composeComment(payload.note, frozen.body);
}

const ADDRESS = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

// Адресаты почтового обходного пути объявлены один раз — в общем конфиге набора
// (`feedback.mailRecipients`). Смена дежурного правит только конфиг: скрипт и проверки более
// не содержат имён. Список всё равно сверяется человеком перед каждой отправкой.
function defaultRecipients() {
  let list = null;
  try { list = require('../../../../tools/lib/config/config').loadMaster(repo).feedback?.mailRecipients; } catch { list = null; }
  if (!Array.isArray(list) || !list.length || list.length > 8 || !list.every(address => ADDRESS.test(address))) {
    fail('mail-recipients-unavailable', { file: 'config/master/config.json', nextAction: 'ask-recipient', summary: 'Нужен список адресатов отзыва в feedback.mailRecipients общего конфига набора' });
  }
  return list.slice();
}

function recipientsOf(value) {
  if (value === null || value === undefined) return defaultRecipients();
  const list = [...new Set(String(value).split(/[;,\s]+/).filter(Boolean))];
  if (!list.length || list.length > 8 || !list.every(address => ADDRESS.test(address))) fail('mail-recipients-invalid');
  return list;
}

// Почтовый обходной путь собирается из тех же байтов, что человек подтвердил для ветки: тема,
// тело и вложение. Скрипт только готовит папку вне рабочей копии — отправка не выполняется и
// всегда остаётся отдельным решением человека с проверкой адресатов.
// Письмо — другой транспорт, чем ветка: вложение едет в base64 (+~33 %), и шлюз отбивает письмо
// раньше, чем человек узнаёт причину. Оценка нужна до согласия на отправку, а не после отказа.
const MAIL_ATTACHMENT_SOFT_MAX = 18 * 1024 * 1024;
const base64Bytes = bytes => Math.ceil(bytes / 3) * 4;

function mailPlan(payload, frozen, recipients) {
  const name = entryStem();
  const message = commitMessage(name, payload, frozen);
  assertNoBlockedSecrets([payload.transcript, Buffer.from(message, 'utf8')]);
  const encoded = base64Bytes(payload.transcript.length);
  const attachmentWarning = encoded > MAIL_ATTACHMENT_SOFT_MAX
    ? `Вложение ${payload.transcript.length} байт в base64 даст ~${Math.round(encoded / 1024 / 1024)} МиБ письма — почтовый ` +
      'шлюз вероятнее всего его отклонит. Предложи выслать журнал частями или подготовить отзыв без журнала.'
    : null;
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-feedback-mail-'));
  const attachment = path.join(out, name + '.jsonl');
  const letters = path.join(out, 'адресаты.txt');
  const letter = path.join(out, 'письмо.txt');
  try {
    // Сообщение письма проходит ту же строгую проверку, что и коммит: адресаты те же, и в теле те же
    // слова человека и снимок состояния.
    assertMessageGuard('feedback/' + name + '.md', message);
    fs.writeFileSync(attachment, payload.transcript, { mode: 0o600 });
    fs.writeFileSync(letters, recipients.join('\n') + '\n', { mode: 0o600 });
    fs.writeFileSync(letter, [subjectLine(name, payload.note), '', 'Кому: ' + recipients.join('; '),
      'Вложение: ' + path.basename(attachment) + ' (' + payload.transcript.length + ' байт, ~' +
        Math.round(encoded / 1024 / 1024) + ' МиБ после base64)', '', composeComment(payload.note, frozen.body)]
      .join('\n'), { mode: 0o600 });
  } catch (error) {
    // Подготовка не обязана оставлять копию всего диалога на диске, если она не удалась.
    try { fs.rmSync(out, { recursive: true, force: true }); } catch { /* Причина отказа важнее уборки. */ }
    throw error;
  }
  return { ok: true, sent: false, dryRun: true, nextAction: 'ask-user', mailFolder: out, letterFile: letter,
    recipientsFile: letters, attachment, attachmentName: path.basename(attachment), bytes: payload.transcript.length,
    encodedBytes: encoded, ...(attachmentWarning ? { attachmentWarning } : {}),
    subject: subjectLine(name, payload.note), recipients, comment: composeComment(payload.note, frozen.body),
    secretHints: secretHints([payload.transcript, Buffer.from(message, 'utf8')]),
    summary: 'Письмо подготовлено, отправка не выполнялась. Покажи человеку тему, адресатов и размер вложения ' +
      'и спроси, отправлять ли эти файлы этим адресатам. Папку нужно удалить после отправки: в ней лежит ' +
      'полный журнал диалога.' };
}

// Подготовка письма не зависит от репозитория: недоступная ветка — как раз тот случай, когда она
// нужна. Факты собираются заново, а человек видит готовое письмо до всякой отправки. Журнал берётся
// и без --file: при отсутствующем назначении снимка нет, и подставлять путь было бы неоткуда.
async function mailRoute(options, journal) {
  const payload = readPayload(options, journal);
  // Письмо несёт тот же журнал тем же байтом, а хуков у почтового обхода нет вовсе: строгие шаблоны
  // выполняются здесь явно — иначе обходной путь стал бы каналом для того, что блокируется в ветке.
  assertJournalGuard(JOURNAL_FILE, payload.transcript);
  const selected = chooseRun(payload, options, journal.session || null);
  const frozen = await collectFacts(payload, selected, journal.session || null);
  return { ...mailPlan(payload, frozen, recipientsOf(options.to)),
    ...(frozen.issues.length ? { contextIssues: frozen.issues } : {}) };
}

async function previewReview(options, journal, { owner, target, label, turn }) {
  function waitingPreview(records) {
    const record = owner && records.find(row => row.owner === owner && row.review?.id);
    if (!record) return;
    // Older reviews only retained a path hash. Their original --continue / --cancel still works.
    if (!record.review.preview) fail('review-pending');
    if (turn) record.lastTurn = turn;
    const cursor = questionCursor(journal);
    const previous = record.review.cursor;
    if (previous && (cursor?.id !== previous.id || cursor.offset < previous.offset)) fail('confirmation-journal-unavailable');
    const renew = record.target !== target || (!previous && cursor);
    const prompt = renew ? askRecipient(record, target, label, cursor) : question(record);
    return { ...record.review.preview, dryRun: true, ...prompt };
  }
  // Явная пересборка снимка состояния: прежний вопрос снимается, человек видит новый текст и
  // подтверждает его заново. Молча обновить подтверждённый комментарий нельзя. Снимок при этом
  // убирается: копия полного диалога не должна переживать отозванный вопрос.
  function dropWaiting(records) {
    const record = owner && records.find(row => row.owner === owner && row.review?.id);
    if (!record) return;
    if (!record.review.preview) fail('review-pending');
    const { source, previewFile } = record.review;
    delete record.review;
    if (previewFile) releaseSnapshot(record, records, source, previewFile);
  }
  const waiting = withReviews(options.refresh ? dropWaiting : waitingPreview);
  if (waiting) return waiting;

  const payload = readPayload(options, journal);
  const original = hash(fs.realpathSync(payload.source));
  const selected = chooseRun(payload, options, journal.session || null);
  const frozen = await collectFacts(payload, selected, journal.session || null);
  const info = payloadInfo(payload, frozen);
  // Проверка коммита отклонит этот текст позже — значит и вопроса быть не должно: человек не обязан
  // подтверждать публикацию, которая заведомо не пройдёт. То же касается самого журнала: он уйдёт
  // в открытую ветку этим байтом, а строгие шаблоны по нему до этой правки не выполнялись вовсе.
  assertMessageGuard(COMMENT_FILE, info.comment);
  assertJournalGuard(JOURNAL_FILE, payload.transcript);
  let temporary;
  let retained = false;
  try {
    if (options.snapshot || (journal.file && fs.realpathSync(journal.file) === fs.realpathSync(payload.source))) {
      temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-feedback-review-'));
      info.source = path.join(fs.realpathSync(temporary), path.basename(payload.source));
      try { fs.writeFileSync(info.source, payload.transcript, { flag: 'wx', mode: 0o600 }); }
      catch { fail('snapshot-failed'); }
    }
    const source = hash(fs.realpathSync(info.source));
    const digest = digestPayload(source, payload.transcript, payload.note);
    const bodyDigest = hash(Buffer.from(frozen.body, 'utf8'));
    const preview = withReviews(records => {
      // Another call may have prepared the question while we were copying the file.
      const existing = waitingPreview(records);
      if (existing) return existing;
      let record = records.find(row => !row.review && (row.original === original || row.snapshots.includes(original)));
      if (!record) {
        record = { id: randomUUID(), original, snapshots: [] };
        records.push(record);
      }
      if (turn) record.lastTurn = turn;
      if (temporary) record.snapshots.push(source);
      record.owner = owner;
      // Путь снимка хранится в черновике: отзыв через --refresh обязан убрать файл, а не оставить
      // копию полного диалога во временной папке навсегда.
      record.review = { digest, source, body: frozen.body, bodyDigest, warnings: frozen.warnings,
        previewFile: temporary ? info.source : null, preview: info };
      delete record.pending;
      return { ...info, dryRun: true, ...(frozen.issues.length ? { contextIssues: frozen.issues } : {}),
        ...askRecipient(record, target, label, questionCursor(journal)) };
    });
    retained = preview.source === info.source;
    return preview;
  } finally { if (temporary && !retained) fs.rmSync(temporary, { recursive: true, force: true }); }
}

async function continueReview(options, journal, { owner, target, label, turn, destination }) {
  const payload = readPayload(options, journal);
  const source = hash(fs.realpathSync(payload.source));
  const pending = records => records.find(row => row.owner === owner && row.review?.source === source);
  const prior = withReviews(records => {
    const review = pending(records)?.review;
    if (!review && records.some(row => row.owner !== owner && row.review?.source === source)) fail('confirmation-journal-unavailable');
    return review;
  });
  if (!prior?.id) fail('review-required');
  const amending = options['previous-note'] !== undefined || options['previous-note-file'] !== undefined;
  const reviewedNote = amending ? readNote(options['previous-note'], options['previous-note-file']) : payload.note;
  if (prior.digest !== digestPayload(source, payload.transcript, reviewedNote)) fail('review-mismatch');
  // Снимок фактов публикуется тот, что человек видел в вопросе: он сверяется по сохранённому
  // отпечатку и заново не собирается. Снимок прежней формы пересобирается через новую проверку.
  if (typeof prior.body !== 'string' || hash(Buffer.from(prior.body, 'utf8')) !== prior.bodyDigest) fail('review-required');
  const digest = amending ? digestPayload(source, payload.transcript, payload.note) : prior.digest;
  const loginAfter = prior.loginAfter?.digest === digest ? prior.loginAfter.confirmation : null;
  const evidence = await journalEvidence(journal, prior.cursor, { loginAfter, allowLogin: options['login-once'] });
  const result = payloadInfo(payload, prior);
  const prepared = withReviews(records => {
    const record = pending(records);
    if (record?.review.id !== prior.id) fail('review-required');
    if (!prior.cursor || evidence.cursor?.id !== prior.cursor.id || evidence.cursor.offset < prior.cursor.offset) {
      fail('confirmation-journal-unavailable');
    }
    if (turn) record.lastTurn = turn;
    if (record.target !== target) return askRecipient(record, target, label, evidence.cursor);
    if (!evidence.confirmation || (options['login-once'] && !evidence.resumed)) return question(record);
    return { authorized: true, id: record.id, reviewId: prior.id, snapshot: record.snapshots.includes(source),
      label, cursor: evidence.cursor, confirmation: evidence.confirmation, resumed: evidence.resumed,
      note: payload.note, body: prior.body };
  });
  if (!prepared.authorized) {
    if (options.continue) return { ...result, ...prepared };
    fail(prepared.previousRecipient ? 'push-destination-changed' : 'recipient-confirmation-required', prepared);
  }
  let sent;
  try { sent = await send(destination, prepared, payload.transcript, journal); }
  catch (error) {
    if (['fetch-failed', 'push-failed'].includes(error.reason) && error.details?.cause === 'git-auth' &&
        !prepared.resumed && /^https?:\/\//i.test(destination)) {
      const issue = once.issue(destination);
      withReviews(records => {
        const record = records.find(row => row.id === prepared.id);
        // An authenticated write can be required even after a public read.
        // Restore only the claim whose rejection was verified, never a new review.
        if (error.reason === 'push-failed' && record && !record.review) record.review = prior;
        if (record?.review?.id !== prepared.reviewId) return;
        if (issue) {
          error.details.loginIssue = issue;
          return;
        }
        record.review.loginAfter = { confirmation: prepared.confirmation, digest };
        error.details.canLogin = true;
      });
    }
    if (error.reason === 'push-unverified') error.details.receipt = hash(target + error.details.commit);
    throw error;
  }
  try { finishReview(prepared, payload); } catch { /* The remote commit is authoritative. */ }
  return { ...result, sent: true, ...sent };
}

// Only the first push for this exact review may leave the machine. Preparation
// failures before this point leave the review available for a retry.
function claimReview(prepared) {
  withReviews(records => {
    const record = records.find(row => row.id === prepared.id);
    if (record?.review?.id !== prepared.reviewId) fail('review-required');
    delete record.review;
    // Rotate the claim so a delayed failure cannot revive a superseded review.
    record.id = prepared.id = randomUUID();
  });
}

// Keep other snapshots of the same original, including a newer pending review.
function releaseSnapshot(record, records, source, file) {
  if (record.snapshots.includes(source)) {
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
      fs.unlinkSync(file);
      try { fs.rmdirSync(path.dirname(file)); } catch { /* Leave unrelated files alone. */ }
    }
    record.snapshots = record.snapshots.filter(snapshot => snapshot !== source);
  }
  if (!record.review && !record.snapshots.length) records.splice(records.indexOf(record), 1);
}

function finishReview(prepared, payload) {
  const file = fs.realpathSync(payload.source);
  const source = hash(file);
  if (prepared.snapshot && !fs.readFileSync(file).equals(payload.transcript)) return;
  withReviews(records => {
    const record = records.find(row => row.id === prepared.id);
    if (record && record.review?.source !== source) releaseSnapshot(record, records, source, file);
  });
}

function cancelReview(file) {
  const resolved = fs.existsSync(file) ? fs.realpathSync(file) : path.resolve(file);
  const source = hash(resolved);
  withReviews(records => {
    const owner = process.env.QWEN_CODE_SESSION_ID ? hash(process.env.QWEN_CODE_SESSION_ID) : null;
    const record = records.find(row => row.snapshots.includes(source)) ??
      records.find(row => row.original === source && row.owner === owner);
    if (!record) return;
    if (!record.review?.source || record.review.source === source || record.original === source) delete record.review;
    releaseSnapshot(record, records, source, resolved);
  });
  return { ok: true, cancelled: true, sent: false };
}

async function readRemoteTip(destination, fetchedRef, transport) {
  const result = await retryRead(() => transport(['ls-remote', '--heads', '--', destination, branchRef]));
  if (!result.ok) fail('fetch-failed', { branch, cause: result.reason, step: 'ls-remote' });
  if (!result.out) return null;
  const [tip, ref] = result.out.split(/\s+/);
  if (ref !== branchRef || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tip)) fail('fetch-failed', { branch });
  if (git(['cat-file', '-e', tip + '^{commit}']).ok) return tip;
  const fetch = await retryRead(() => transport(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head',
    '--', destination, branchRef + ':' + fetchedRef]));
  if (!fetch.ok) fail('fetch-failed', { branch, cause: fetch.reason, step: 'fetch' });
  const fetched = git(['rev-parse', '--verify', fetchedRef + '^{commit}']);
  if (!fetched.ok) fail('fetch-failed', { branch });
  return fetched.out;
}

function ancestor(before, after) {
  const result = git(['merge-base', '--is-ancestor', before, after]);
  if (result.ok) return true;
  return result.status === 1 ? false : null;
}

async function withRemote(destination, run, loginOnce = false) {
  let login;
  // A relative local path may have the same name as a different Git remote.
  const endpoint = destination.includes(':') || path.isAbsolute(destination) ? destination : path.resolve(repo, destination);
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-feedback-git-'));
  const fetchedRef = 'refs/rockit-feedback/' + randomUUID();
  try {
    // Git expands a URL once. Bind a fresh alias directly to the reviewed push
    // endpoint for both fetch and push, even when origin has its own pushurl.
    const alias = 'rk-feedback-' + randomUUID() + '://';
    const config = path.join(temporary, 'destination.gitconfig');
    for (const rule of ['insteadOf', 'pushInsteadOf']) {
      if (!git(['config', '--file', config, 'url.' + endpoint + '.' + rule, alias]).ok) {
        fail('git-operation-failed', { step: 'bind-destination' });
      }
    }
    if (loginOnce) login = await once.open(destination);
    let remaining = 60000;
    const transport = async args => {
      const start = performance.now();
      const result = await gitTransport(['-c', 'include.path=' + config, ...(login?.flags || []), ...args], {
        cwd: repo, env: login?.env, timeout: Math.min(20000, remaining),
      });
      remaining -= performance.now() - start;
      return result;
    };
    return await run({ alias, fetchedRef, transport, temporary, expired: () => remaining <= 0 });
  } finally {
    login?.close();
    git(['update-ref', '-d', fetchedRef]);
    try { fs.rmSync(temporary, { recursive: true, force: true }); } catch { /* Preserve the push outcome. */ }
  }
}

// Resolve an uncertain response for this exact push. No path here can publish.
async function verifyPush(destination, target, commit, receipt) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) || receipt !== hash(target + commit)) {
    fail('push-destination-changed');
  }
  return withRemote(destination, async ({ alias, fetchedRef, transport }) => {
    const latest = await readRemoteTip(alias, fetchedRef, transport);
    if (!latest || !ancestor(commit, latest)) fail('push-unverified', { branch, commit });
    return { ok: true, sent: true, verified: true, branch, commit };
  });
}

async function send(destination, prepared, transcript, journal) {
  // Закрытый ключ блокирует отправку независимо от того, в каком из носителей он оказался.
  assertNoBlockedSecrets([transcript, Buffer.from(composeComment(prepared.note, prepared.body), 'utf8')]);
  return withRemote(destination, async ({ alias, fetchedRef, transport, temporary, expired }) => {
    const inIndex = args => git(args, { env: { ...process.env, GIT_INDEX_FILE: path.join(temporary, 'index') } });
    const must = (result, step) => {
      if (!result.ok) fail('git-operation-failed', { step });
      return result.out;
    };
    const makeTree = (base, entries, blobs) => {
      must(inIndex(base ? ['read-tree', base] : ['read-tree', '--empty']), 'read-tree');
      entries.forEach((entry, index) => {
        must(inIndex(['update-index', '--add', '--cacheinfo', '100644,' + blobs[index] + ',' + entry]), 'update-index');
      });
      return must(inIndex(['write-tree']), 'write-tree');
    };
    let tip = await readRemoteTip(alias, fetchedRef, transport);
    const blob = must(git(['hash-object', '-w', '--stdin'], { input: transcript }), 'hash-object');
    const stem = folder + '/' + entryStem();

    for (let attempt = 0; attempt < 2; attempt++) {
      const listed = new Set(tip ? must(git(['ls-tree', '-r', '-z', '--name-only', tip]), 'ls-tree').split('\0') : []);
      let entries = [stem + '.jsonl'];
      for (let n = 2; listed.has(entries[0]); n++) entries = [stem + '-' + n + '.jsonl'];

      // Check exactly the outgoing files in a private index against the caller's HEAD.
      // Installed hooks run from the RocKit checkout and can load their usual policy.
      const currentHead = must(git(['rev-parse', 'HEAD']), 'rev-parse');
      const staged = makeTree(currentHead, entries, [blob]);
      // Машинная проверка выполняется здесь напрямую, а не только хуком: флаг --ignore-missing значит,
      // что в копии без установленного хука проверка не состоялась бы вовсе, а в открытую ветку
      // значение ушло бы навсегда.
      assertJournalGuard(entries[0], transcript);
      if (!inIndex(['hook', 'run', '--ignore-missing', 'pre-commit']).ok) {
        fail('pre-commit-failed', {
          journal: entries[0], blockers: guardProblems(entries[0], transcript.toString('utf8')),
          summary: 'Хук pre-commit отклонил собираемый журнал. В blockers — сработавшие правила машинной ' +
            'проверки; пустой список значит, что причину назвал сам хук, а не шаблоны набора.',
        });
      }
      if (must(inIndex(['write-tree']), 'write-tree') !== staged) fail('pre-commit-changed-index');

      const tree = makeTree(tip, entries, [blob]);
      const message = commitMessage(path.basename(entries[0], '.jsonl'), { note: prepared.note }, { body: prepared.body });
      // Хук pre-commit видит только файл журнала: комментарий переехал в сообщение коммита, и его
      // строгие шаблоны приходится вызывать здесь. Иначе то, что до запроса блокировал публикацию
      // (glpat-, gh._, xox-, AKIA, закрытый ключ), ушло бы в общую ветку, откуда не вычищается.
      assertMessageGuard(entries[0].replace(/\.jsonl$/, '.md'), message);
      const commit = must(git(['commit-tree', tree, ...(tip ? ['-p', tip] : []), '-m', message]), 'commit-tree');
      if (pushDestination() !== destination || recipientLabel(destination) !== prepared.label) fail('push-destination-changed');
      const latestReply = await journalEvidence(journal, prepared.cursor, { confirmation: prepared.confirmation });
      if (latestReply.confirmation !== prepared.confirmation) fail('confirmation-no-longer-current', { sent: false });
      prepared.cursor = latestReply.cursor;
      if (expired()) fail('git-timeout', { step: 'before-push' });
      if (attempt === 0) claimReview(prepared);
      const pushed = await transport(['push', '--porcelain', '--', alias, commit + ':' + branchRef]);
      if (pushed.ok) return { entries, commit };

      // Query again before retrying so a lost response cannot cause a second upload.
      let latest;
      try { latest = await readRemoteTip(alias, fetchedRef, transport); }
      catch (error) { fail('push-unverified', { branch, commit, cause: error.details?.cause || pushed.reason }); }
      const applied = latest ? ancestor(commit, latest) : false;
      if (applied) return { entries, commit };
      if (applied === null) fail('push-unverified', { branch, commit });
      if (pushed.reason === 'git-rejected' && attempt === 0 && latest && latest !== tip && (!tip || ancestor(tip, latest))) {
        tip = latest;
        continue;
      }
      if (['git-timeout', 'git-network', 'git-failed'].includes(pushed.reason)) {
        fail('push-unverified', { branch, commit, cause: pushed.reason });
      }
      fail('push-failed', { branch, commit, cause: pushed.reason });
    }
  }, prepared.resumed);
}

async function main() {
  let options;
  try {
    ({ values: options } = parseArgs({ options: {
      file: { type: 'string' },
      note: { type: 'string' },
      'note-file': { type: 'string' },
      'dry-run': { type: 'boolean' },
      snapshot: { type: 'boolean' },
      'previous-note': { type: 'string' },
      'previous-note-file': { type: 'string' },
      send: { type: 'boolean' },
      continue: { type: 'boolean' },
      'login-once': { type: 'boolean' },
      cancel: { type: 'boolean' },
      'verify-push': { type: 'string' },
      receipt: { type: 'string' },
      run: { type: 'string' },
      refresh: { type: 'boolean' },
      'mail-plan': { type: 'boolean' },
      to: { type: 'string' },
    } }));
  } catch {
    fail('invalid-arguments');
  }
  if (options.cancel) {
    if (!options.file || Object.keys(options).length !== 2) fail('invalid-arguments');
    return cancelReview(options.file);
  }
  if (options['login-once'] !== undefined && !options.continue) fail('invalid-arguments');
  if (options.continue !== undefined) {
    if (!options.continue || options.send !== undefined) fail('invalid-arguments');
    options.send = options.continue;
  }
  if (options.send && (options['dry-run'] || options.snapshot || !options.file)) fail('invalid-arguments');
  // Снимок состояния и выбранный запуск прикладываются при подготовке вопроса: публикация берёт уже
  // замороженный текст, поэтому эти флаги не совмещаются с продолжением отправки.
  if ((options.run !== undefined || options.refresh) && (options.send || options['verify-push'] !== undefined)) {
    fail('invalid-arguments');
  }

  const amending = options['previous-note'] !== undefined || options['previous-note-file'] !== undefined;
  if (amending && !options.send) fail('invalid-arguments');
  // Адресата перебивает только письмо: у обычной публикации получателя задаёт назначение Git, поэтому
  // «--to на всякий случай» означал бы, что человек ждёт письмо одному адресату, а готовится коммит
  // в другой репозиторий. Молча игнорировать такой флаг нельзя.
  if (options.to !== undefined && !options['mail-plan']) {
    fail('invalid-arguments', { hint: 'адресата можно изменить только при подготовке письма (--mail-plan)' });
  }
  // Почтовая подготовка существует именно для недоступной ветки, поэтому идёт до чтения назначения
  // Git и ничего не отправляет: она только складывает тему, тело и вложение во временную папку.
  // Журнал берётся по сессии, когда --file не передан: при отсутствующем назначении снимка нет,
  // и требовать путь к нему значило бы лишать обходного пути ровно тот сценарий, ради которого он сделан.
  if (options['mail-plan']) {
    if (options.send || options.cancel || options.snapshot || options['login-once'] !== undefined || options.refresh ||
        options['dry-run'] || options['verify-push'] !== undefined || options.receipt !== undefined || amending) {
      fail('invalid-arguments');
    }
    return mailRoute(options, sessionJournal());
  }
  const destination = pushDestination();
  const label = recipientLabel(destination);
  if (!label || /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(label)) fail('push-destination-unavailable');
  const target = hash(JSON.stringify([destination, branchRef, label]));
  if (options['verify-push'] !== undefined || options.receipt !== undefined) {
    if (!options['verify-push'] || !options.receipt || Object.keys(options).length !== 2) fail('invalid-arguments');
    return verifyPush(destination, target, options['verify-push'], options.receipt);
  }
  const journal = sessionJournal();
  const session = process.env.QWEN_CODE_SESSION_ID;
  const owner = session ? hash(session) : null;
  const context = { destination, target, label, owner, turn: currentTurn(repo) };
  return options.send ? continueReview(options, journal, context) : previewReview(options, journal, context);
}

main().then(result => console.log(JSON.stringify(result))).catch(error => {
  // Код причины — канонический и всегда последний: детали раскрываются до него, чтобы своё
  // человекочитаемое пояснение (hint, summary) не могло заменить то, по чему отказ различают программно.
  console.log(JSON.stringify({ ok: false, ...error.details, reason: error.reason || 'unavailable' }));
  process.exitCode = 1;
});
