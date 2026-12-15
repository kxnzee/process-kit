'use strict';

// Выгружает файл текущей сессии и, если человек добавил текст, отдельный файл с этим текстом
// в каталог feedback ветки feedback. Оба файла получают одно имя и одно время.
// Рабочее дерево, текущая ветка и основной индекс не меняются.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { parseArgs } = require('node:util');
const { atomic, hash, lock } = require('../../../../tools/lib/runtime/run-storage');
const { currentTurn, isUserTurn, authoredText } = require('../../../../tools/lib/integrations/gigacode-turn');
const { createInterface } = require('node:readline');
const once = require('../../../../tools/lib/git/feedback-login');
const { transport: gitTransport, retryRead } = require('../../../../tools/lib/git/transport');
const { problems } = require('../../../../tools/lib/git/commit-guard');

const MAX_BYTES = 32 * 1024 * 1024;
const MAX_NOTE_BYTES = 1024 * 1024;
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

  return { source, buffers: [transcript, ...readNote(options.note, options['note-file'])] };
}

function readNote(text, file) {
  if (file && text !== undefined) fail('note-conflict');
  let note = text || '';
  if (file) {
    try { note = fs.readFileSync(file, 'utf8'); }
    catch { fail('note-unreadable'); }
  }
  if (Buffer.byteLength(note, 'utf8') > MAX_NOTE_BYTES) fail('note-too-large');
  note = note.trim();
  return note ? [Buffer.from(note, 'utf8')] : [];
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

async function journalEvidence(journal, since, reply, { confirmation = null, loginAfter, allowLogin } = {}) {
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
      if (!isUserTurn(row, journal.session)) continue;
      // The agent interprets the login choice. Only that one turn may follow
      // the original recipient approval. Never replace the approval with it.
      const text = authoredText(row);
      const human = typeof row.uuid === 'string' && row.uuid && text &&
        (!row.subtype || row.subtype === 'mid_turn_user_message') &&
        ![row.source, row.promptSource, row.origin?.kind].includes('cron') &&
        !row.systemPayload?.attachmentReferences?.length;
      if (human && !resumed && allowLogin && confirmation && confirmation === loginAfter) {
        resumed = true;
        continue;
      }
      resumed = false;
      confirmation = human && text === reply ? row.uuid : null;
    }
    return { cursor, confirmation, resumed };
  } catch { return {}; }
  finally { if (file) await file.close(); }
}

function question(record) {
  const { previousRecipient } = record.review;
  const reply = record.review.reply ?? `Отправить журнал в ${record.label}, ветка ${branch}`;
  return {
    nextAction: record.review.cursor ? 'ask-user' : 'check-client', sent: false, previousRecipient,
    proposedRecipient: record.label,
    summary: record.review.cursor
      ? (previousRecipient ? 'Получатель изменился. ' : '') +
        (record.label.startsWith('http://') ? 'По HTTP журнал передаётся без шифрования. ' : '') +
        `Отправить полный журнал сессии в ветку ${branch}? Для подтверждения пришлите строку ниже.\n\n${reply}`
      : 'Для подтверждения нужен журнал текущего диалога GigaCode. После его подключения повторите проверку снимка.',
  };
}

function askRecipient(record, target, label, cursor) {
  const previous = record.target && record.target !== target ? record.label : undefined;
  delete record.review.loginAfter;
  record.target = target;
  record.label = label;
  Object.assign(record.review, { id: randomUUID(), cursor, reply: `Отправить в ${label}`, previousRecipient: previous });
  return question(record);
}

function payloadInfo(payload) {
  const { buffers } = payload;
  return {
    ok: true, source: payload.source, bytes: buffers[0].length, noteBytes: buffers[1]?.length ?? 0,
    remote, branch, secretHints: secretHints(buffers),
    blockedBy: [...new Set(buffers.flatMap((buffer, index) =>
      problems(index === 0 ? 'feedback/session.jsonl' : 'feedback/note.md', buffer.toString('utf8'))))],
  };
}

function previewReview(options, journal, { owner, target, label, turn }) {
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
  const waiting = withReviews(waitingPreview);
  if (waiting) return waiting;

  const payload = readPayload(options, journal);
  const original = hash(fs.realpathSync(payload.source));
  const info = payloadInfo(payload);
  let temporary;
  let retained = false;
  try {
    if (options.snapshot || (journal.file && fs.realpathSync(journal.file) === fs.realpathSync(payload.source))) {
      temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-feedback-review-'));
      info.source = path.join(fs.realpathSync(temporary), path.basename(payload.source));
      try { fs.writeFileSync(info.source, payload.buffers[0], { flag: 'wx', mode: 0o600 }); }
      catch { fail('snapshot-failed'); }
    }
    const source = hash(fs.realpathSync(info.source));
    const digest = hash(JSON.stringify([source, ...payload.buffers.map(hash)]));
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
      record.review = { digest, source, preview: info };
      delete record.pending;
      return { ...info, dryRun: true, ...askRecipient(record, target, label, questionCursor(journal)) };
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
  const reviewedBuffers = amending ? [payload.buffers[0], ...readNote(options['previous-note'], options['previous-note-file'])] : payload.buffers;
  if (prior.digest !== hash(JSON.stringify([source, ...reviewedBuffers.map(hash)]))) fail('review-mismatch');
  const reply = prior.reply ?? `Отправить журнал в ${label}, ветка ${branch}`;
  const digest = amending ? hash(JSON.stringify([source, ...payload.buffers.map(hash)])) : prior.digest;
  const loginAfter = prior.loginAfter?.digest === digest ? prior.loginAfter.confirmation : null;
  const evidence = await journalEvidence(journal, prior.cursor, reply, { loginAfter, allowLogin: options['login-once'] });
  const result = payloadInfo(payload);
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
      label, reply, cursor: evidence.cursor, confirmation: evidence.confirmation, resumed: evidence.resumed };
  });
  if (!prepared.authorized) {
    if (options.continue) return { ...result, ...prepared };
    fail(prepared.previousRecipient ? 'push-destination-changed' : 'recipient-confirmation-required', prepared);
  }
  let sent;
  try { sent = await send(destination, prepared, payload.buffers, journal); }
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
  if (prepared.snapshot && !fs.readFileSync(file).equals(payload.buffers[0])) return;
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

async function send(destination, prepared, buffers, journal) {
  assertNoBlockedSecrets(buffers);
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
    const blobs = buffers.map(buffer => must(git(['hash-object', '-w', '--stdin'], { input: buffer }), 'hash-object'));
    const stem = folder + '/' + slug(personalName()) + '_' + stamp(new Date());
    const extensions = buffers.length === 2 ? ['.jsonl', '.md'] : ['.jsonl'];

    for (let attempt = 0; attempt < 2; attempt++) {
      const listed = new Set(tip ? must(git(['ls-tree', '-r', '-z', '--name-only', tip]), 'ls-tree').split('\0') : []);
      let entries = extensions.map(extension => stem + extension);
      for (let n = 2; entries.some(entry => listed.has(entry)); n++) {
        entries = extensions.map(extension => stem + '-' + n + extension);
      }

      // Check exactly the outgoing files in a private index against the caller's HEAD.
      // Installed hooks run from the RocKit checkout and can load their usual policy.
      const currentHead = must(git(['rev-parse', 'HEAD']), 'rev-parse');
      const staged = makeTree(currentHead, entries, blobs);
      if (!inIndex(['hook', 'run', '--ignore-missing', 'pre-commit']).ok) fail('pre-commit-failed');
      if (must(inIndex(['write-tree']), 'write-tree') !== staged) fail('pre-commit-changed-index');

      const tree = makeTree(tip, entries, blobs);
      const message = 'обратная связь: ' + path.basename(entries[0], '.jsonl');
      const commit = must(git(['commit-tree', tree, ...(tip ? ['-p', tip] : []), '-m', message]), 'commit-tree');
      if (pushDestination() !== destination || recipientLabel(destination) !== prepared.label) fail('push-destination-changed');
      const latestReply = await journalEvidence(journal, prepared.cursor, prepared.reply, { confirmation: prepared.confirmation });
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

  const amending = options['previous-note'] !== undefined || options['previous-note-file'] !== undefined;
  if (amending && !options.send) fail('invalid-arguments');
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
  console.log(JSON.stringify({ ok: false, reason: error.reason || 'unavailable', ...error.details }));
  process.exitCode = 1;
});
