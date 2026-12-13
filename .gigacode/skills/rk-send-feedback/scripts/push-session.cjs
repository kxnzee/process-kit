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
const { currentTurn, sameTurn } = require('../../../../tools/lib/integrations/gigacode-turn');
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
      ok: false,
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

function readPayload(options) {
  const sessionId = process.env.QWEN_CODE_SESSION_ID;
  let source = options.file;
  if (!source) {
    if (!sessionId || !/^[a-zA-Z0-9_-]+$/.test(sessionId)) fail('session-unknown');
    const stores = projectsDirectories().map(projects => locateSession(projects, sessionId));
    const found = stores.flatMap(result => result.found);
    if (found.length === 0) fail('session-file-not-found', { store: stores.some(result => result.store) });
    if (found.length > 1) fail('session-file-ambiguous');
    [source] = found;
  }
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
  const identity = require('../../../../tools/lib/git/destination').identity(repo, destination);
  if (identity?.startsWith('remote:')) return identity.slice(7);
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

function prepareReview(destination, payload, options) {
  const target = hash(JSON.stringify([destination, branchRef]));
  const source = hash(fs.realpathSync(payload.source));
  const transcript = hash(payload.buffers[0]);
  const session = process.env.QWEN_CODE_SESSION_ID;
  const owner = session ? hash(session) : null;
  const turn = currentTurn(repo);
  const original = payload.source;
  try {
    return withReviews(records => {
      let record = records.find(row => row.original === source || row.snapshots.includes(source));
      record ??= records.find(row => row.target !== target && (row.transcript === transcript || (owner && row.owner === owner)));
      if (!record) {
        if (options['confirm-destination']) fail('destination-confirmation-stale');
        record = { id: randomUUID(), original: source, snapshots: [], transcript, owner, target, label: recipientLabel(destination) };
        if (!options.send) records.push(record);
      }
      if (turn) record.lastTurn = turn;
      if (record.target !== target) {
        const pending = record.pending;
        const laterAnswer = pending && (turn ? !sameTurn(turn, pending.turn) : !pending.turn || process.stdin.isTTY);
        if (laterAnswer && pending.target === target && options['confirm-destination'] === pending.code) {
          record.target = target;
          record.label = recipientLabel(destination);
        } else {
          if (pending?.target !== target) record.pending = { target, code: randomUUID(), turn };
          const proposedRecipient = recipientLabel(destination);
          const result = { changed: true, nextAction: 'ask-user', sent: false, previousRecipient: record.label,
            proposedRecipient, summary: 'Получатель изменился после проверки журнала. Отправить в новый репозиторий' +
              (proposedRecipient ? ' «' + proposedRecipient + '»?' : '?') };
          if (!sameTurn(turn, record.pending.turn)) result.confirmation = record.pending.code;
          return result;
        }
      }
      delete record.pending;
      if (options.snapshot) {
        const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-feedback-review-'));
        const snapshot = path.join(temporary, path.basename(payload.source));
        try { fs.writeFileSync(snapshot, payload.buffers[0], { flag: 'wx', mode: 0o600 }); }
        catch {
          fs.rmSync(temporary, { recursive: true, force: true });
          fail('snapshot-failed');
        }
        record.snapshots.push(hash(fs.realpathSync(snapshot)));
        payload.source = snapshot;
      }
      return { id: record.id };
    });
  } catch (error) {
    if (payload.source !== original) fs.rmSync(path.dirname(payload.source), { recursive: true, force: true });
    throw error;
  }
}

function finishReview(id, payload) {
  const file = fs.realpathSync(payload.source);
  const source = hash(file);
  const ownedSnapshot = withReviews(records => {
    const index = records.findIndex(row => row.id === id);
    if (index < 0) return false;
    const record = records[index];
    const owned = record.snapshots.includes(source);
    record.snapshots = record.snapshots.filter(snapshot => snapshot !== source);
    if (!record.snapshots.length) records.splice(index, 1);
    return owned;
  });
  if (ownedSnapshot && fs.lstatSync(payload.source).isFile() && fs.readFileSync(file).equals(payload.buffers[0])) {
    fs.unlinkSync(file);
    fs.rmdirSync(path.dirname(file)); // Remove only an empty snapshot directory.
  }
}

// Cancellation does not require the remote or the journal to remain readable.
// Only script-created snapshots may be removed, never the user's original.
function cancelReview(file) {
  const resolved = path.resolve(file);
  const source = hash(fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved);
  const owned = withReviews(records => {
    const index = records.findIndex(row => row.original === source || row.snapshots.includes(source));
    if (index < 0) return false;
    const record = records[index];
    records.splice(index, 1);
    return record.snapshots.includes(source);
  });
  if (owned && fs.lstatSync(resolved, { throwIfNoEntry: false })?.isFile()) {
    fs.unlinkSync(resolved);
    try { fs.rmdirSync(path.dirname(resolved)); } catch { /* Leave any unrelated files alone. */ }
  }
  return { ok: true, cancelled: true, sent: false };
}

function readRemoteTip(destination, fetchedRef) {
  const result = git(['ls-remote', '--heads', '--', destination, branchRef]);
  if (!result.ok) fail('fetch-failed', { branch });
  if (!result.out) return null;
  const [tip, ref] = result.out.split(/\s+/);
  if (ref !== branchRef || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tip)) fail('fetch-failed', { branch });
  if (git(['cat-file', '-e', tip + '^{commit}']).ok) return tip;
  const fetch = git(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--', destination, branchRef + ':' + fetchedRef]);
  const fetched = git(['rev-parse', '--verify', fetchedRef + '^{commit}']);
  if (!fetch.ok || !fetched.ok) fail('fetch-failed', { branch });
  return fetched.out;
}

function ancestor(before, after) {
  return git(['merge-base', '--is-ancestor', before, after]).ok;
}

function send(destination, buffers) {
  assertNoBlockedSecrets(buffers);
  // A relative local path may have the same name as a different Git remote.
  const endpoint = destination.includes(':') || path.isAbsolute(destination) ? destination : path.resolve(repo, destination);
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-feedback-git-'));
  const fetchedRef = 'refs/rockit-feedback/' + randomUUID();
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
  try {
    let tip = readRemoteTip(endpoint, fetchedRef);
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
      if (pushDestination() !== destination) fail('push-destination-changed');
      const pushed = git(['push', '--', endpoint, commit + ':' + branchRef]);
      if (pushed.ok) return { entries, commit };

      // Query again before retrying so a lost response cannot cause a second upload.
      let latest;
      try { latest = readRemoteTip(endpoint, fetchedRef); }
      catch { fail('push-unverified', { branch, commit }); }
      if (latest && ancestor(commit, latest)) return { entries, commit };
      if (attempt === 0 && latest && latest !== tip && (!tip || ancestor(tip, latest))) {
        tip = latest;
        continue;
      }
      fail('push-failed', { branch, commit });
    }
  } finally {
    git(['update-ref', '-d', fetchedRef]);
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

function main() {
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
      'confirm-destination': { type: 'string' },
      send: { type: 'string' },
      continue: { type: 'string' },
      cancel: { type: 'boolean' },
    } }));
  } catch {
    fail('invalid-arguments');
  }
  if (options.cancel) {
    if (!options.file || Object.keys(options).length !== 2) fail('invalid-arguments');
    return cancelReview(options.file);
  }
  if (options.continue !== undefined) {
    if (!options.continue || options.send !== undefined) fail('invalid-arguments');
    options.send = options.continue;
  }
  if (options.send && (options['dry-run'] || options.snapshot || !options.file)) fail('invalid-arguments');

  const amending = options['previous-note'] !== undefined || options['previous-note-file'] !== undefined;
  if (options['confirm-destination'] && (!options['dry-run'] || options.send)) fail('invalid-arguments');
  if (amending && !options.send) fail('invalid-arguments');
  const destination = pushDestination();
  const payload = readPayload(options);
  const { buffers } = payload;
  const reviewedBuffers = amending
    ? [buffers[0], ...readNote(options['previous-note'], options['previous-note-file'])]
    : buffers;
  const prepared = prepareReview(destination, payload, options);
  if (prepared.changed) {
    // In the dialogue workflow a question is a normal outcome, not a failed
    // shell operation to retry. Strict --send still exits unsuccessfully.
    if (options.continue) return { ok: true, sent: false, nextAction: 'ask-user',
      summary: prepared.summary, previousRecipient: prepared.previousRecipient, proposedRecipient: prepared.proposedRecipient,
      instruction: 'Передай вопрос человеку и дождись его ответа. До ответа все действия по этой отправке завершены.' };
    fail('push-destination-changed', prepared);
  }
  const hints = secretHints(buffers);
  const guard = [...new Set(buffers.flatMap((buffer, index) =>
    problems(index === 0 ? 'feedback/session.jsonl' : 'feedback/note.md', buffer.toString('utf8'))))];
  const review = hash(JSON.stringify([destination, branchRef, payload.source, ...reviewedBuffers.map(hash)]));
  const result = {
    ok: true, source: payload.source, bytes: buffers[0].length, noteBytes: buffers[1]?.length ?? 0,
    remote, branch, secretHints: hints, blockedBy: guard,
  };
  if (!options.send) return { ...result, dryRun: true, review };
  if (options.send !== review) fail('review-mismatch');
  const sent = send(destination, buffers);
  // The remote commit is authoritative even when local bookkeeping is unavailable.
  try { finishReview(prepared.id, payload); } catch { /* Local cleanup may be retried separately. */ }
  return { ...result, sent: true, ...sent };
}

try {
  console.log(JSON.stringify(main()));
} catch (error) {
  console.log(JSON.stringify({ ok: false, reason: error.reason || 'unavailable', ...error.details }));
  process.exitCode = 1;
}
