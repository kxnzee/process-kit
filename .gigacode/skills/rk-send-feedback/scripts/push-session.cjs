'use strict';

// Выгружает файл текущей сессии и, если человек добавил текст, отдельный файл с этим текстом
// в каталог feedback ветки feedback. Оба файла получают одно имя и одно время.
// Рабочее дерево и текущая ветка не меняются: коммит собирается через временный индекс.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const MAX_BYTES = 32 * 1024 * 1024;
const MAX_NOTE_BYTES = 1024 * 1024;
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const SECRET_HINTS = [
  { name: 'закрытый ключ', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY/g },
  { name: 'Bearer-маркер', pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}/g },
  { name: 'присвоенный секрет', pattern: /(?<!\$)\b(?:token|password|passwd|api[_-]?key|secret)["']?\s*[:=]\s*["']?[A-Za-z0-9+/._-]{12,}/gi },
];

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return undefined;
  return process.argv[index + 1];
}

const repo = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
// Назначение одно: каталог feedback ветки feedback общего репозитория. Другие цели не выбираются.
const remote = 'origin';
const branch = 'feedback';
const folder = 'feedback';
const dryRun = process.argv.includes('--dry-run');

function fail(reason, extra) {
  process.stdout.write(`${JSON.stringify({ ok: false, reason, ...(extra ?? {}) })}\n`);
  process.exit(1);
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
      error: String(error.stderr ?? error.message).trim().split('\n')[0],
    };
  }
}

function home() {
  return process.env.QWEN_CODE_HOME ?? os.homedir();
}

function locateSession(id) {
  const projects = path.join(home(), '.gigacode', 'projects');
  let entries;
  try { entries = fs.readdirSync(projects, { withFileTypes: true }); }
  catch { return { found: [], store: false }; }
  const found = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = path.join(projects, entry.name, 'chats', `${id}.jsonl`);
    if (fs.existsSync(file)) found.push(file);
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

const explicit = argument('file');
const sessionId = process.env.QWEN_CODE_SESSION_ID;
let source = explicit;
if (!source) {
  if (!sessionId) fail('session-unknown', {
    hint: 'Нет QWEN_CODE_SESSION_ID; передайте файл сессии явным --file <путь>.',
  });
  const { found, store } = locateSession(sessionId);
  if (found.length === 0) fail('session-file-not-found', { session: sessionId, store });
  if (found.length > 1) fail('session-file-ambiguous', { session: sessionId, found });
  source = found[0];
}

let transcript;
try { transcript = fs.readFileSync(source); }
catch { fail('source-unreadable', { source }); }
if (!transcript.length) fail('source-empty', { source });
if (transcript.length > MAX_BYTES) fail('source-too-large', { source, bytes: transcript.length, maxBytes: MAX_BYTES });

const noteFile = argument('note-file');
const noteText = argument('note');
if (noteFile && noteText !== undefined) fail('note-conflict', { noteFile, note: noteText });
let note = '';
if (noteFile) {
  try { note = fs.readFileSync(noteFile, 'utf8'); }
  catch { fail('note-unreadable', { noteFile }); }
} else if (noteText !== undefined) note = noteText;
if (Buffer.byteLength(note, 'utf8') > MAX_NOTE_BYTES) fail('note-too-large', { bytes: Buffer.byteLength(note, 'utf8') });
note = note.trim();

const user = slug(personalName());
const when = stamp(new Date());
const stem = `${folder}/${user}_${when}`;

const fetched = git(['fetch', '--quiet', remote, branch]);
const remoteTip = git(['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${branch}`]).out;
const localTip = git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).out;
let tip = remoteTip || localTip;
if (remoteTip && localTip && remoteTip !== localTip) {
  const localAhead = git(['merge-base', '--is-ancestor', remoteTip, localTip]).ok;
  if (!localAhead) fail('branch-diverged', { branch, remoteTip, localTip });
  if (localAhead) tip = localTip;
}
if (!tip && !fetched.ok && !/couldn't find remote ref|could not read Remote HEAD|not found/i.test(fetched.error ?? '')) {
  fail('fetch-failed', { branch, error: fetched.error });
}

const listed = tip ? git(['ls-tree', '-r', '--name-only', tip]).out.split('\n') : [];
const extensions = note ? ['.jsonl', '.md'] : ['.jsonl'];
let entries = extensions.map((extension) => `${stem}${extension}`);
for (let n = 2; entries.some((entry) => listed.includes(entry)); n += 1) {
  entries = extensions.map((extension) => `${stem}-${n}${extension}`);
}

const buffers = [transcript, ...(note ? [Buffer.from(note, 'utf8')] : [])];

if (dryRun) {
  process.stdout.write(`${JSON.stringify({
    ok: true, dryRun: true, source, bytes: transcript.length, noteBytes: note ? buffers[1].length : 0,
    remote, branch, entries, tip: tip ?? null, secretHints: secretHints(buffers),
  })}\n`);
  process.exit(0);
}

const indexFile = path.join(os.tmpdir(), `rk-feedback-${process.pid}.idx`);
const inIndex = (args) => git(args, { env: { ...process.env, GIT_INDEX_FILE: indexFile } });
try {
  const read = inIndex(['read-tree', tip ? git(['rev-parse', `${tip}^{tree}`]).out : EMPTY_TREE]);
  if (!read.ok) fail('index-failed', { step: 'read-tree', error: read.error });

  for (const [index, entry] of entries.entries()) {
    const blob = git(['hash-object', '-w', '--stdin'], { input: buffers[index] });
    if (!blob.ok) fail('blob-failed', { error: blob.error });
    const added = inIndex(['update-index', '--add', '--cacheinfo', `100644,${blob.out},${entry}`]);
    if (!added.ok) fail('index-failed', { step: 'update-index', error: added.error });
  }

  const tree = inIndex(['write-tree']);
  if (!tree.ok) fail('index-failed', { step: 'write-tree', error: tree.error });

  const message = note
    ? `обратная связь: сессия ${path.basename(entries[0], '.jsonl')} с комментарием`
    : `обратная связь: выгрузка сессии ${path.basename(entries[0])}`;
  const commit = git(['commit-tree', tree.out, ...(tip ? ['-p', tip] : []), '-m', message]);
  if (!commit.ok) fail('commit-failed', { error: commit.error });

  const ref = git(['update-ref', `refs/heads/${branch}`, commit.out]);
  if (!ref.ok) fail('ref-failed', { error: ref.error });

  const pushed = git(['push', remote, `refs/heads/${branch}:refs/heads/${branch}`]);
  if (!pushed.ok) fail('push-failed', {
    error: pushed.error, commit: commit.out, entries,
    hint: 'Коммит сохранён локально в refs/heads/' + branch + '; проверьте конец удалённой ветки до повтора.',
  });
} finally {
  fs.rmSync(indexFile, { force: true });
}

process.stdout.write(`${JSON.stringify({
  ok: true, source, bytes: transcript.length, noteBytes: note ? buffers[1].length : 0, user,
  remote, branch, entries,
  commit: git(['rev-parse', `refs/heads/${branch}`]).out,
  remoteTip: git(['rev-parse', `refs/remotes/${remote}/${branch}`]).out || null,
  secretHints: secretHints(buffers),
})}\n`);
