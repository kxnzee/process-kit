'use strict';

const { execFileSync, spawnSync } = require('node:child_process');
const { tmp, fs, path, write, assert, check, close, source } = require('../fixture')({ copy: false });
const script = path.join(source, '.gigacode/skills/rk-send-feedback/scripts/push-session.cjs');
const git = (...args) => execFileSync('git', args, { cwd: tmp, encoding: 'utf8' });
const workspace = fs.realpathSync.native(tmp);
const slug = (process.platform === 'win32' ? workspace.toLowerCase() : workspace).replace(/[^a-zA-Z0-9]/g, '-');
// A runtime named projects may itself contain a projects directory.
const profile = path.join(tmp, 'profile', 'projects');
const chats = path.join(profile, 'projects', slug + '-subdirectory', 'chats');
const env = { ...process.env, GIGACODE_HOME: profile, GIGACODE_RUNTIME_DIR: profile,
  QWEN_CODE_SESSION_ID: 'fixture', QWEN_CODE_PROMPT_ID: 'reused-prompt' };
let sequence = 0;
function message(text, extra = {}) {
  const sessionId = env.QWEN_CODE_SESSION_ID;
  fs.appendFileSync(path.join(chats, sessionId + '.jsonl'), JSON.stringify({
    sessionId, uuid: String(++sequence), type: 'user', provenance: 'real_user',
    message: { role: 'user', parts: [{ text }] }, ...extra,
  }) + '\n');
}
function feedback(...args) {
  const run = spawnSync(process.execPath, [script, ...args], { cwd: tmp, encoding: 'utf8', env });
  const result = JSON.parse(run.stdout);
  assert.equal(run.status, result.ok ? 0 : 1, run.stdout);
  assert.equal(result.confirmation, undefined);
  assert.equal(result.review, undefined);
  return result;
}
const reply = preview => 'Отправить в ' + preview.proposedRecipient;
const snapshots = [];
function previewSnapshot(...args) {
  const preview = feedback('--file', 'demo.jsonl', '--dry-run', '--snapshot', ...args);
  assert.ok(preview.ok);
  snapshots.push(preview.source);
  return preview;
}
try {
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'initial', '--allow-empty');
  const original = path.join(tmp, 'original.git'), other = path.join(tmp, 'other.git');
  for (const dir of [original, other]) git('init', '--bare', '-q', dir);
  git('remote', 'add', 'origin', original);
  write('demo.jsonl', '{"text":"demo"}\n');
  fs.mkdirSync(chats, { recursive: true });

  check('a prompt ID without a readable user journal cannot authorize sending', () => {
    const preview = feedback('--file', 'demo.jsonl', '--dry-run');
    assert.equal(preview.nextAction, 'check-client');
    assert.equal(feedback('--file', preview.source, '--send').reason, 'confirmation-journal-unavailable');
    feedback('--file', preview.source, '--cancel');
  });
  check('the first send requires a later human reply in the same session naming this recipient', () => {
    const label = feedback('--file', 'demo.jsonl', '--dry-run').proposedRecipient;
    feedback('--file', 'demo.jsonl', '--cancel');
    message('Отправить в ' + label);
    const log = path.join(chats, env.QWEN_CODE_SESSION_ID + '.jsonl');
    const toolOutput = JSON.stringify({ type: 'tool_result', text: 'x'.repeat(65536) }) + '\n';
    fs.appendFileSync(log, toolOutput.repeat(33));
    const preview = previewSnapshot('--note', 'old');
    assert.equal(preview.nextAction, 'ask-user');
    assert.ok(preview.summary.includes(reply(preview)));
    const args = ['--file', preview.source, '--send', '--previous-note', 'old', '--note', 'new'];
    assert.equal(feedback(...args).reason, 'recipient-confirmation-required');
    message('отмена');
    message(reply(preview), { provenance: 'tool_result' });
    message(reply(preview), { isSidechain: true });
    assert.equal(feedback(...args).reason, 'recipient-confirmation-required');
    env.QWEN_CODE_SESSION_ID = 'independent';
    message(reply(preview));
    assert.equal(feedback(...args).reason, 'confirmation-journal-unavailable');
    env.QWEN_CODE_SESSION_ID = 'fixture';
    assert.equal(git('--git-dir', original, 'for-each-ref'), '');
    message(reply(preview), { message: { role: 'user', parts: [{ text: reply(preview) },
      { text: '<qwen:user-prompt-submit-context>hook</qwen:user-prompt-submit-context>' }] } });
    fs.appendFileSync(log, toolOutput.repeat(33));
    git('remote', 'set-url', 'origin', other);
    git('config', 'remote.origin.pushurl', original);
    git('config', 'url.' + other + '.pushInsteadOf', original);
    write('reject-hook/pre-commit', '#!/bin/sh\nexit 1\n');
    fs.chmodSync(path.join(tmp, 'reject-hook/pre-commit'), 0o755);
    git('config', 'core.hooksPath', path.join(tmp, 'reject-hook'));
    assert.equal(feedback(...args).reason, 'pre-commit-failed');
    const refusal = { type: 'user', provenance: 'real_user', uuid: 'late-refusal', sessionId: 'fixture',
      message: { role: 'user', parts: [{ text: 'отмена' }] } };
    write('refusal.jsonl', JSON.stringify(refusal) + '\n');
    env.RK_FEEDBACK_JOURNAL = log;
    write('reject-hook/pre-commit', '#!/bin/sh\ncat refusal.jsonl >> "$RK_FEEDBACK_JOURNAL"\n');
    assert.equal(feedback(...args).reason, 'confirmation-no-longer-current');
    assert.equal(git('--git-dir', original, 'for-each-ref'), '');
    git('config', '--unset', 'core.hooksPath');
    message(reply(preview));
    const send = feedback(...args);
    assert.equal(git('--git-dir', other, 'for-each-ref'), '');
    git('config', '--unset', 'url.' + other + '.pushInsteadOf');
    git('config', '--unset', 'remote.origin.pushurl');
    git('remote', 'set-url', 'origin', original);
    assert.ok(send.sent);
    assert.equal(git('--git-dir', original, 'show', 'feedback:' + send.entries[0]), '{"text":"demo"}\n');
    assert.equal(git('--git-dir', original, 'show', 'feedback:' + send.entries[1]), 'new');
  });
  check('only a new reply naming the changed recipient can release the snapshot', () => {
    const preview = previewSnapshot();
    const args = ['--file', preview.source, '--continue'];
    message(reply(preview));
    git('remote', 'set-url', 'origin', other);
    const changed = feedback(...args);
    assert.equal(changed.previousRecipient, preview.proposedRecipient);
    assert.notEqual(changed.proposedRecipient, preview.proposedRecipient);
    for (const text of ['да', reply(preview), 'не ' + reply(changed)]) {
      message(text);
      assert.equal(feedback(...args).nextAction, 'ask-user');
    }
    assert.equal(git('--git-dir', other, 'for-each-ref'), '');
    message(reply(changed));
    assert.ok(feedback(...args).sent);
    assert.equal(git('--git-dir', other, 'rev-list', '--count', 'feedback').trim(), '1');
  });
  check('a pending preview keeps its source, question, and reply when another file is requested', () => {
    const { hash } = require('../../tools/lib/runtime/run-storage');
    const originalPath = fs.realpathSync(path.join(tmp, 'demo.jsonl'));
    write('.git/rockit-feedback-reviews.json', JSON.stringify([{ id: 'legacy', snapshots: [],
      original: hash(originalPath), target: 'old', label: 'previous', pending: { code: 'obsolete' } }]));
    assert.equal(feedback('--file', 'demo.jsonl', '--send').reason, 'review-required');
    const first = previewSnapshot('--note', 'old');
    message(reply(first));
    write('second.jsonl', 'a second journal');
    const again = feedback('--file', 'second.jsonl', '--dry-run', '--snapshot', '--note', 'different');
    assert.deepEqual(again, first);
    assert.equal(feedback('--file', 'second.jsonl', '--send').reason, 'review-required');
    const sent = feedback('--file', again.source, '--send', '--note', 'old');
    assert.ok(sent.sent);
    assert.equal(git('--git-dir', other, 'show', 'feedback:' + sent.entries[0]), '{"text":"demo"}\n');
    assert.equal(git('--git-dir', other, 'show', 'feedback:' + sent.entries[1]), 'old');
  });
  check('explicit cancellation allows a new snapshot and requires a fresh answer', () => {
    const first = previewSnapshot();
    message(reply(first));
    assert.equal(previewSnapshot().source, first.source);
    assert.ok(feedback('--file', first.source, '--cancel').cancelled);
    assert.ok(!fs.existsSync(first.source));
    const second = previewSnapshot();
    assert.notEqual(second.source, first.source);
    assert.equal(feedback('--file', second.source, '--continue').sent, false);
    message(reply(second));
    assert.ok(feedback('--file', second.source, '--continue').sent);
  });
  check('a changed transcript or note cannot use the review for the original bytes', () => {
    const preview = previewSnapshot('--note', 'old');
    message(reply(preview));
    assert.equal(feedback('--file', preview.source, '--send', '--note', 'new').reason, 'review-mismatch');
    fs.appendFileSync(preview.source, 'changed');
    assert.equal(feedback('--file', preview.source, '--send', '--note', 'old').reason, 'review-mismatch');
    feedback('--file', preview.source, '--cancel');
  });
  check('cancelling releases the review and preserves the original journal', () => {
    const preview = previewSnapshot();
    git('remote', 'set-url', 'origin', original);
    assert.equal(feedback('--file', preview.source, '--cancel').sent, false);
    assert.ok(!fs.existsSync(preview.source));
    assert.ok(fs.existsSync(path.join(tmp, 'demo.jsonl')));
    assert.equal(feedback('--file', 'demo.jsonl', '--send').reason, 'review-required');
  });
  check('a private key in an amended comment still blocks the upload after recipient consent', () => {
    const keyBlock = ['-----BEGIN ' + 'RSA PRIVATE KEY-----', 'AA==', '-----END ' + 'RSA PRIVATE KEY-----'].join('\n');
    const preview = previewSnapshot('--note', 'old');
    assert.deepEqual(preview.secretHints, []);
    message(reply(preview));
    const before = git('--git-dir', original, 'rev-list', '--count', 'feedback');
    const blocked = feedback('--file', preview.source, '--send', '--previous-note', 'old', '--note', 'секрет: ' + keyBlock);
    assert.equal(blocked.reason, 'secret-blocked');
    assert.ok(blocked.secretHints.some(hint => hint.kind === 'закрытый ключ'));
    assert.equal(git('--git-dir', original, 'rev-list', '--count', 'feedback'), before);
  });
} finally {
  for (const snapshot of snapshots) fs.rmSync(path.dirname(snapshot), { recursive: true, force: true });
  close();
}
