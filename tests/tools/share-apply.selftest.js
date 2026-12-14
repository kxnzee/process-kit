'use strict';

const { execFileSync } = require('node:child_process');
const { fs, path, tmp, source, check, assert, write, close } = require('../fixture')({ copy: false });
const sender = path.join(tmp, 'sender'), receiver = path.join(tmp, 'receiver');
const route = 'processes/my-review/PROCESS.md', topic = 'context/my/review/CONTEXT.md';
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
const kit = (cwd, ...args) => JSON.parse(execFileSync(process.execPath, [path.join(source, 'tools/kit.js'), ...args],
  { cwd, encoding: 'utf8', stdio: 'pipe', env: { ...process.env,
    GIT_AUTHOR_NAME: 'Example', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Example', GIT_COMMITTER_EMAIL: 'test@example.invalid' } }));
const work = cwd => [git(cwd, 'rev-parse', 'HEAD'), git(cwd, 'branch', '--show-current'),
  git(cwd, 'diff', '--cached'), git(cwd, 'status', '--porcelain')];

try {
  for (const cwd of [sender, receiver]) {
    fs.mkdirSync(cwd);
    git(cwd, 'init', '-q', '-b', 'my');
    git(cwd, 'config', 'user.name', 'Example');
    git(cwd, 'config', 'user.email', 'test@example.invalid');
    git(cwd, 'config', 'core.autocrlf', 'false');
    git(cwd, 'config', 'core.filemode', 'false');
    git(cwd, 'config', 'commit.gpgSign', 'false');
  }
  write('sender/config/master/config.json', fs.readFileSync(path.join(source, 'config/master/config.json')));
  write('sender/' + route, '---\nname: my-review\ntitle: Проверка\nentry: end\n---\n## Шаги\n### end\n');
  write('sender/' + topic, 'От автора\n');
  git(sender, 'add', '--', 'config', 'context', 'processes');
  git(sender, 'update-index', '--chmod=+x', '--', topic);
  git(sender, 'commit', '-qm', 'sender');
  write('receiver/keep.txt', 'base\n');
  write('receiver/' + topic, 'Местная версия\n');
  git(receiver, 'add', '--', 'keep.txt', 'context');
  git(receiver, 'commit', '-qm', 'receiver');
  write('receiver/keep.txt', 'staged\n');
  git(receiver, 'add', '--', 'keep.txt');
  write('receiver/' + topic, 'Личная правка\n');
  const before = work(receiver);
  const { archive } = kit(sender, 'share-pack', '--process', 'my-review', '--output', tmp);
  check('a mismatched file hash leaves no receiving branch or temporary ref', () => {
    const unpacked = path.join(tmp, 'unpacked');
    fs.mkdirSync(unpacked);
    require('../../tools/lib/core/unzip').unpack(archive, unpacked);
    const file = path.join(unpacked, 'my-share-my-review.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    manifest.files[route] = '0'.repeat(64);
    fs.writeFileSync(file, JSON.stringify(manifest));
    assert.throws(() => kit(receiver, 'share-apply', path.join(unpacked, manifest.bundle)), /не совпадает с манифестом/);
    assert.equal(git(receiver, 'for-each-ref', '--format=%(refname)', 'refs/heads/'), 'refs/heads/my\n');
    assert.deepEqual(work(receiver), before);
  });
  check('share-apply takes new and conflicting files from the bundle over the recipient HEAD', () => {
    const result = kit(receiver, 'share-apply', archive);
    assert.deepEqual(result.conflicts.map(row => row.path), [topic]);
    assert.deepEqual(result.files.sort(), [topic, route]);
    for (const file of result.files) {
      assert.equal(git(receiver, 'ls-tree', result.branch, '--', file), git(sender, 'ls-tree', 'HEAD', '--', file));
    }
    assert.equal(git(receiver, 'show', result.branch + ':keep.txt'), 'base\n');
    assert.equal(git(receiver, 'rev-parse', result.branch + '^').trim(), before[0].trim());
    assert.deepEqual(work(receiver), before);
    assert.equal(fs.existsSync(path.join(receiver, route)), false);
    assert.equal(fs.readFileSync(path.join(receiver, topic), 'utf8'), 'Личная правка\n');
    assert.throws(() => kit(receiver, 'share-apply', archive), /уже существует/);
    assert.deepEqual(work(receiver), before);
  });
} finally { close(); }
