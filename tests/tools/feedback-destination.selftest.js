'use strict';

const { execFileSync, spawnSync } = require('node:child_process');
const { tmp, fs, path, write, assert, check, close, source } = require('../fixture')({ copy: false });
const script = path.join(source, '.gigacode/skills/rk-send-feedback/scripts/push-session.cjs');
const git = (...args) => execFileSync('git', args, { cwd: tmp, encoding: 'utf8' });
function feedback(turn, ...args) {
  const run = spawnSync(process.execPath, [script, ...args], { cwd: tmp, encoding: 'utf8',
    env: { ...process.env, QWEN_CODE_SESSION_ID: 'fixture', QWEN_CODE_PROMPT_ID: turn } });
  const result = JSON.parse(run.stdout);
  assert.equal(run.status, result.ok || (args.includes('--continue') && result.nextAction === 'ask-user') ? 0 : 1);
  return result;
}
let snapshot;
try {
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'initial', '--allow-empty');
  const original = path.join(tmp, 'original.git'), other = path.join(tmp, 'other.git');
  for (const dir of [original, other]) git('init', '--bare', '-q', dir);
  git('remote', 'add', 'origin', original);
  write('demo.jsonl', '{"text":"demo"}\n');
  const preview = feedback('request', '--file', 'demo.jsonl', '--dry-run', '--snapshot', '--note', 'old');
  assert.ok(preview.ok); snapshot = preview.source;
  check('changing a comment sends the reviewed transcript with the requested new text', () => {
    const send = feedback('edited', '--file', snapshot, '--send', preview.review, '--previous-note', 'old', '--note', 'new');
    assert.ok(send.ok);
    assert.equal(git('--git-dir', original, 'show', 'feedback:' + send.entries[0]), '{"text":"demo"}\n');
    assert.equal(git('--git-dir', original, 'show', 'feedback:' + send.entries[1]), 'new');
  });
  check('a new review of the original file cannot redirect a pending upload', () => {
    const next = feedback('new-request', '--file', 'demo.jsonl', '--dry-run', '--note', 'old');
    assert.ok(next.ok);
    git('remote', 'set-url', 'origin', other);
    const old = feedback('resume', '--file', 'demo.jsonl', '--send', next.review, '--note', 'old');
    assert.equal(old.reason, 'push-destination-changed');
    const retry = feedback('resume', '--file', 'demo.jsonl', '--dry-run', '--snapshot');
    assert.equal(retry.reason, old.reason);
    const waiting = feedback('resume', '--file', 'demo.jsonl', '--continue', next.review, '--note', 'old');
    assert.ok(waiting.ok);
    assert.equal(waiting.nextAction, 'ask-user');
    assert.equal(waiting.sent, false);
    assert.equal(waiting.confirmation, undefined);
    const later = feedback('answer', '--file', 'demo.jsonl', '--dry-run', '--note', 'old');
    assert.ok(later.confirmation);
    const confirm = ['--file', 'demo.jsonl', '--dry-run', '--note', 'old', '--confirm-destination', later.confirmation];
    assert.equal(feedback('resume', ...confirm).ok, false);
    assert.equal(git('--git-dir', other, 'for-each-ref'), '');
    const confirmed = feedback('answer', ...confirm);
    assert.ok(confirmed.ok);
    assert.ok(feedback('answer', '--file', 'demo.jsonl', '--send', confirmed.review, '--note', 'old').ok);
    assert.equal(git('--git-dir', other, 'rev-list', '--count', 'feedback').trim(), '1');
  });
  check('cancelling releases the review and preserves the original journal', () => {
    const preview = feedback('request', '--file', 'demo.jsonl', '--dry-run', '--snapshot');
    git('remote', 'set-url', 'origin', original);
    assert.equal(feedback('cancel', '--file', preview.source, '--cancel').sent, false);
    assert.ok(!fs.existsSync(preview.source));
    assert.ok(fs.existsSync(path.join(tmp, 'demo.jsonl')));
    assert.ok(feedback('fresh', '--file', 'demo.jsonl', '--dry-run').ok);
  });
  check('a private key sneaking into the comment after the review still blocks the upload', () => {
    // Литерал маркера секрета в источнике держит защита сохранений; строку собираем при выполнении.
    const keyBlock = ['-----BEGIN ' + 'RSA PRIVATE KEY-----', 'AA==', '-----END ' + 'RSA PRIVATE KEY-----'].join('\n');
    const preview = feedback('request', '--file', 'demo.jsonl', '--dry-run', '--snapshot', '--note', 'old');
    assert.ok(preview.ok);
    assert.deepEqual(preview.secretHints, [], 'the reviewed snapshot itself stays clean');
    const before = git('--git-dir', original, 'rev-list', '--count', 'feedback').trim();
    // Согласован прежний текст комментария, а к отправке готовится заменённый — блокирует его.
    const blocked = feedback('leak-send', '--file', preview.source, '--send', preview.review,
      '--previous-note', 'old', '--note', 'секрет: ' + keyBlock);
    assert.equal(blocked.reason, 'secret-blocked');
    assert.ok(blocked.secretHints.some(hint => hint.kind === 'закрытый ключ'));
    assert.equal(git('--git-dir', original, 'rev-list', '--count', 'feedback').trim(), before);
  });
} finally {
  if (snapshot) fs.rmSync(path.dirname(snapshot), { recursive: true, force: true });
  close();
}
