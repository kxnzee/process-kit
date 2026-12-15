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
  check('one login reply resumes only the approved HTTP snapshot after an auth failure', () => {
    const url = 'http://example.invalid/team.git';
    const choose = 'Войти один раз';
    // Stub only the login and Git transport. Run the normal journal and review checks.
    write('offline.cjs', `
      const login = require(${JSON.stringify(path.join(source, 'tools/lib/git/feedback-login'))});
      const network = require(${JSON.stringify(path.join(source, 'tools/lib/git/transport'))});
      login.issue = () => process.env.TEST_OLD_GIT ? 'cache-unavailable' : undefined;
      login.open = async () => {
        if (!process.env.TEST_LOGIN) throw Object.assign(new Error(), { reason: 'login-incomplete' });
        return { flags: [], env: {}, close() {} };
      };
      network.transport = async args => process.env.TEST_LOGIN || (process.env.TEST_PUBLIC && !args.includes('push'))
        ? { ok: true, out: '' } : { ok: false, reason: 'git-auth' };
    `);
    git('remote', 'set-url', 'origin', url);
    const previous = env.NODE_OPTIONS;
    env.NODE_OPTIONS = '--require="' + path.join(tmp, 'offline.cjs').replaceAll('\\', '/') + '"';
    try {
      const preview = previewSnapshot('--note', 'original');
      const args = ['--file', preview.source, '--continue', '--note', 'original'];
      message(choose);
      assert.equal(feedback(...args).nextAction, 'ask-user');
      message(reply(preview));
      message(choose);
      assert.equal(feedback(...args).nextAction, 'ask-user');
      message(reply(preview));
      env.TEST_OLD_GIT = '1';
      const unsupported = feedback(...args);
      assert.equal(unsupported.loginIssue, 'cache-unavailable');
      assert.ok(!unsupported.canLogin && fs.existsSync(preview.source));
      delete env.TEST_OLD_GIT;
      assert.equal(feedback(...args, '--login-once').nextAction, 'ask-user');
      assert.equal(feedback(...args).cause, 'git-auth');
      message('отмена');
      message(choose);
      assert.equal(feedback(...args).nextAction, 'ask-user');
      message(reply(preview));
      assert.equal(feedback(...args).cause, 'git-auth');
      message('1');
      const resume = [...args, '--login-once'];
      assert.equal(feedback(...resume).reason, 'login-incomplete');
      env.TEST_LOGIN = '1';
      assert.equal(feedback(...args).nextAction, 'ask-user');
      assert.equal(feedback('--file', preview.source, '--continue', '--note', 'changed').reason, 'review-mismatch');
      assert.equal(feedback(...resume).sent, true);

      env.TEST_PUBLIC = '1';
      delete env.TEST_LOGIN;
      const next = previewSnapshot('--note', 'old');
      const amended = ['--file', next.source, '--continue', '--previous-note', 'old', '--note', 'updated'];
      message(reply(next));
      const denied = feedback(...amended);
      assert.equal(denied.reason, 'push-failed');
      assert.equal(denied.canLogin, true);
      message('войти один раз');
      env.TEST_LOGIN = '1';
      assert.equal(feedback(...amended.slice(0, -1), 'different', '--login-once').nextAction, 'ask-user');
      message('отмена');
      assert.equal(feedback(...amended, '--login-once').nextAction, 'ask-user');
      assert.ok(feedback('--file', next.source, '--cancel').cancelled);
    } finally {
      if (previous === undefined) delete env.NODE_OPTIONS;
      else env.NODE_OPTIONS = previous;
      delete env.TEST_LOGIN;
      delete env.TEST_PUBLIC;
      git('remote', 'set-url', 'origin', original);
    }
  });
  check('a lost push response and a failed ancestry check never publish twice', () => {
    const preview = previewSnapshot();
    message(reply(preview));
    const previous = env.NODE_OPTIONS;
    const before = git('--git-dir', original, 'rev-parse', 'feedback').trim();
    write('lost-response.cjs', `
      const child = require('node:child_process');
      const exec = child.execFileSync;
      child.execFileSync = (file, args, ...rest) => {
        if (args.includes('--is-ancestor')) throw Object.assign(new Error('unavailable'), { status: 128 });
        return exec(file, args, ...rest);
      };
      const network = require(${JSON.stringify(path.join(source, 'tools/lib/git/transport'))});
      const run = network.transport;
      network.transport = async (args, options) => {
        const result = await run(args, options);
        return args.includes('push') && result.ok ? { ok: false, reason: 'git-failed' } : result;
      };
    `);
    env.NODE_OPTIONS = '--require="' + path.join(tmp, 'lost-response.cjs').replaceAll('\\', '/') + '"';
    let result;
    try { result = feedback('--file', preview.source, '--continue'); }
    finally {
      if (previous === undefined) delete env.NODE_OPTIONS;
      else env.NODE_OPTIONS = previous;
    }
    assert.equal(result.reason, 'push-unverified');
    assert.equal(git('--git-dir', original, 'rev-list', '--count', before + '..feedback').trim(), '1');
    assert.equal(feedback('--verify-push', result.commit, '--receipt', result.receipt).verified, true);
    assert.equal(feedback('--file', preview.source, '--continue').reason, 'review-required');
    feedback('--file', preview.source, '--cancel');
  });
  check('background Git cannot prompt and feedback reports only a safe failure category', () => {
    const preview = previewSnapshot();
    message(reply(preview));
    write('offline-hooks/pre-push', `#!/bin/sh
test "$GIT_TERMINAL_PROMPT" = 0 && test "$GCM_INTERACTIVE" = never && test -z "$GIT_ASKPASS" || exit 1
echo "Authentication failed for private-marker" >&2
exit 1
`);
    fs.chmodSync(path.join(tmp, 'offline-hooks/pre-push'), 0o755);
    git('config', 'core.hooksPath', path.join(tmp, 'offline-hooks'));
    const before = git('--git-dir', original, 'rev-parse', 'feedback');
    try {
      const result = feedback('--file', preview.source, '--continue');
      assert.equal(result.reason, 'push-failed');
      assert.equal(result.cause, 'git-auth');
      assert.ok(!JSON.stringify(result).includes('private-marker'));
      assert.equal(git('--git-dir', original, 'rev-parse', 'feedback'), before);
    } finally {
      git('config', '--unset', 'core.hooksPath');
      feedback('--file', preview.source, '--cancel');
    }
  });
  check('read-only recovery binds the uncertain commit to the original destination', () => {
    const { hash } = require('../../tools/lib/runtime/run-storage');
    const before = git('--git-dir', original, 'rev-parse', 'feedback').trim();
    const preview = previewSnapshot();
    const target = hash(JSON.stringify([git('remote', 'get-url', '--push', 'origin').trim(), 'refs/heads/feedback', preview.proposedRecipient]));
    const args = ['--verify-push', before, '--receipt', hash(target + before)];
    assert.equal(feedback(...args).verified, true);
    assert.equal(feedback(...args, '--send').reason, 'invalid-arguments');
    git('remote', 'set-url', 'origin', other);
    try { assert.equal(feedback(...args).reason, 'push-destination-changed'); }
    finally { git('remote', 'set-url', 'origin', original); }
    assert.equal(git('--git-dir', original, 'rev-parse', 'feedback').trim(), before);
    feedback('--file', preview.source, '--cancel');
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
