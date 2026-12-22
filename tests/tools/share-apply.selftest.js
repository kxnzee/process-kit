'use strict';

const { execFileSync } = require('node:child_process');
const { fs, path, tmp, source, check, assert, write, close } = require('../fixture')({ copy: false });
const sender = path.join(tmp, 'sender'), receiver = path.join(tmp, 'receiver');
const route = 'processes/my-review/PROCESS.md', topic = 'context/my/review/CONTEXT.md';
const rules = 'processes/my-review/rules/';
const script = rules + 'branches.js', resource = 'actions/my-check/templates/Мой пример.md';
const forbidden = ['.env', '.envrc', '.ENV.test', 'outputs/sample.txt', '.History/log', 'worktrees/test',
  '.run/state.json', '.runs/old', '.gigacode/settings.json', 'config/my/config.json'].map(name => rules + name);
const nestedSettings = 'context/my/review/processes/my-review/config/my.json';
forbidden.push('actions/my-check/outputs/log', 'context/my/review/.env.local', nestedSettings,
  rules + 'nested/CONFIG/TEAM.JSON', 'actions/my-check/config/master.json');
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
  write('sender/' + route, '---\nname: my-review\ntitle: Проверка\nentry: end\nbranchRule: rules/branches.js\nrequires:\n  actions: [my-check]\n---\n## Шаги\n### end\n');
  write('sender/' + topic, 'От автора\n');
  for (const file of [script, resource]) {
    write('sender/' + file, 'same\n');
    write('receiver/' + file, 'same\n');
  }
  for (const file of forbidden) write('sender/' + file, 'private\n');
  git(sender, 'add', '-f', '--', 'config', 'context', 'processes', 'actions');
  git(sender, 'update-index', '--chmod=+x', '--', topic, script, resource);
  git(sender, 'commit', '-qm', 'sender');
  fs.copyFileSync(path.join(source, '.gitattributes'), path.join(receiver, '.gitattributes'));
  write('receiver/keep.txt', 'base\n');
  write('receiver/' + topic, 'Местная версия\n');
  git(receiver, 'add', '--', '.gitattributes', 'keep.txt', 'context', 'actions', 'processes');
  git(receiver, 'update-index', '--chmod=+x', '--', resource);
  git(receiver, 'commit', '-qm', 'receiver');
  write('receiver/keep.txt', 'staged\n');
  git(receiver, 'add', '--', 'keep.txt');
  write('receiver/' + topic, 'Личная правка\n');
  const before = work(receiver);
  const allowed = [route, topic, script, resource].sort();
  check('share-plan filters tracked private paths even inside rules, actions and context', () => {
    const plan = kit(sender, 'share-plan', '--process', 'my-review');
    assert.deepEqual(plan.files.map(row => row.path).sort(), allowed);
    assert.deepEqual(plan.excluded.map(row => row.path).sort(), forbidden.slice().sort());
    assert.equal(plan.files.find(row => row.path === script).mode, '100755');
    assert.equal(plan.ready, true);
  });
  const { archive } = kit(sender, 'share-pack', '--process', 'my-review', '--output', tmp);
  check('a required file under an excluded directory blocks packing even when committed', () => {
    const file = rules + 'outputs/sample.txt';
    write('sender/processes/my-review/publication.json', JSON.stringify({ files: { [file]: '0'.repeat(64) } }));
    try {
      const plan = kit(sender, 'share-plan', '--process', 'my-review');
      assert.equal(plan.ready, false);
      assert.equal(plan.missing[0].path, file);
      assert.match(plan.missing[0].reason, /запрещён/);
      assert.throws(() => kit(sender, 'share-pack', '--process', 'my-review', '--output', tmp), /запрещён/);
    } finally { fs.unlinkSync(path.join(sender, 'processes/my-review/publication.json')); }
  });
  check('a draft transfers its planned data and rules before validation', () => {
    const name = 'my-draft', dir = 'processes/' + name + '/';
    const authoring = require('../../tools/lib/entities/authoring-plan');
    const data = dir + 'data/note.txt', style = dir + 'rules/style.md';
    const plan = { resultName: 'summary.md', dataFiles: ['data/note.txt'], steps: [
      { name: 'shorten', action: 'edit-text', artifact: 'short', next: 'end', params: { text: data, styleFile: style } }
    ] };
    fs.cpSync(path.join(source, 'actions/edit-text'), path.join(sender, 'actions/edit-text'), { recursive: true });
    const definition = authoring.build(name, plan, sender)
      .replace('requires:', 'params:\n  styleFile: context/my/other/private.md\nrequires:');
    write('sender/' + dir + 'PROCESS.md', definition);
    write('sender/' + authoring.file(name), authoring.encode(plan));
    write('sender/' + data, 'Встреча в пятницу');
    write('sender/' + style, 'Сократи');
    write('sender/' + dir + 'rules/unrelated.md', 'Не передавать');
    git(sender, 'add', '-f', '--', dir);
    git(sender, 'commit', '-qm', 'draft');
    const packed = kit(sender, 'share-pack', '--process', name, '--output', tmp);
    const target = path.join(tmp, 'draft-target');
    git(tmp, 'clone', '-q', '--no-local', receiver, target);
    for (const folder of ['actions/edit-text', 'config/master', 'tools']) {
      fs.cpSync(path.join(source, folder), path.join(target, folder), { recursive: true });
    }
    const result = kit(target, 'share-apply', packed.archive);
    const expected = [dir + 'PROCESS.md', authoring.file(name), data, style].sort();
    assert.deepEqual(result.files.slice().sort(), expected);
    // Проверяем сохранность байтов плана при типичной настройке Git для Windows.
    git(target, '-c', 'core.autocrlf=true', 'restore', '--source=' + result.branch, '--', ...result.files);
    const { lifecycle } = require('../../tools/lib/entities/process-release');
    assert.equal(lifecycle(target, 'validate', { process: name }).status, 'validated');
    plan.steps[0].params.styleFile = '{params.styleFile}';
    const portable = authoring.build(name, plan, sender).replace('requires:', 'params:\n  styleFile: ' + style + '\nrequires:')
      .replace('config: []', 'config: [my]');
    write('sender/' + dir + 'PROCESS.md', portable);
    write('sender/' + authoring.file(name), authoring.encode(plan));
    write('sender/config/my/config.json', JSON.stringify({ schemaVersion: 2, teamId: null,
      profile: { name: 'Example', email: 'test@example.invalid' }, storage: { mode: 'local' } }));
    write('sender/' + dir + 'config/my.json', '{"styleFile":"context/my/other/private.md"}');
    const personal = kit(sender, 'share-plan', '--process', name);
    assert.deepEqual(personal.files.map(item => item.path).sort(), expected);
    assert.deepEqual(personal.missing, []);
    // Рукописный черновик без плана получает путь текста из самого шага.
    write('sender/' + dir + 'PROCESS.md', portable.replace(/^authoringPlan:.*\n/m, ''));
    const explicit = kit(sender, 'share-plan', '--process', name);
    assert.ok(explicit.files.some(item => item.path === data));
    const library = 'processes/my-library/data/source.txt';
    write('sender/' + library, 'text');
    write('sender/' + dir + 'PROCESS.md', portable.replace(/^authoringPlan:.*\n/m, '').replace(data, library));
    assert.ok(kit(sender, 'share-plan', '--process', name).files.some(item => item.path === library));
    const copied = 'actions/my-text/ACTION.md';
    write('sender/' + copied, fs.readFileSync(path.join(source, 'actions/edit-text/ACTION.md'), 'utf8')
      .replace('name: edit-text', 'name: my-text'));
    write('sender/' + dir + 'PROCESS.md', portable.replace(/^authoringPlan:.*\n/m, '').replaceAll('edit-text', 'my-text'));
    const renamed = kit(sender, 'share-plan', '--process', name);
    assert.ok(renamed.files.some(item => item.path === data));
    const localInput = dir + 'data/local.json';
    plan.dataFiles.push('data/local.json');
    write('sender/' + localInput, '{}');
    write('sender/' + dir + 'config/my.json', JSON.stringify({ rowsFile: localInput }));
    write('sender/' + dir + 'PROCESS.md', authoring.build(name, plan, sender)
      .replace('requires:', 'runtimeInputs: [rowsFile]\nparams:\n  rowsFile: ""\nrequires:').replace('config: []', 'config: [my]'));
    write('sender/' + authoring.file(name), authoring.encode(plan));
    const local = kit(sender, 'share-plan', '--process', name);
    assert.ok(local.missing.some(item => item.path === localInput && /входные данные/.test(item.reason)));
    assert.ok(!local.files.some(item => item.path === localInput));
    // Переданный родителем параметр не делает локальный вход подпроцесса общим.
    const parent = { resultName: 'out.md', dataFiles: [], steps: [
      { name: 'nested', process: name, artifact: 'short', next: 'end', params: { rowsFile: dir + 'data/other.json' } },
    ] };
    write('sender/processes/my-parent/PROCESS.md', authoring.build('my-parent', parent, sender));
    write('sender/' + authoring.file('my-parent'), authoring.encode(parent));
    const nested = kit(sender, 'share-plan', '--process', 'my-parent');
    assert.ok(nested.missing.some(item => item.path === localInput && /входные данные/.test(item.reason)));
    assert.ok(!nested.files.some(item => item.path === localInput));
    const alias = dir + 'data/LOCAL.json';
    if (fs.existsSync(path.join(sender, alias))) {
      write('sender/' + dir + 'config/my.json', JSON.stringify({ rowsFile: alias }));
      const result = kit(sender, 'share-plan', '--process', name);
      assert.ok(result.missing.some(item => item.path === localInput && /входные данные/.test(item.reason)));
    }
    plan.dataFiles.pop();
    const required = 'actions/my-draft-edit/outputs/input.txt';
    const action = fs.readFileSync(path.join(source, 'actions/edit-text/ACTION.md'), 'utf8');
    write('sender/actions/my-draft-edit/ACTION.md', action.replace('name: edit-text', 'name: my-draft-edit')
      .replace('tools/lib/actions/action-support.js', required));
    write('sender/' + required, 'private');
    plan.steps[0].action = 'my-draft-edit';
    plan.steps[0].params.styleFile = style;
    write('sender/' + dir + 'PROCESS.md', authoring.build(name, plan, sender));
    write('sender/' + authoring.file(name), authoring.encode(plan));
    const blocked = kit(sender, 'share-plan', '--process', name);
    assert.ok(blocked.missing.some(item => item.path === required && /запрещён/.test(item.reason)));
  });
  check('a draft includes declared checks and the files referenced by its rules manifest', () => {
    const dir = 'processes/my-audit/', checks = dir + 'data/checks.json', manifest = dir + 'data/list.json';
    const rule = dir + 'data/check.md';
    for (const ref of ['check-fields', 'check-rules']) {
      write('sender/actions/' + ref + '/ACTION.md', fs.readFileSync(path.join(source, 'actions', ref, 'ACTION.md')));
    }
    write('sender/' + dir + 'PROCESS.md', [
      '---', 'name: my-audit', 'entry: fields', 'requires:', '  actions: [check-fields, check-rules]', '---',
      '## Шаги', '### fields', '- действие: check-fields', '- параметры:', '  - `checksFile: ' + checks + '`',
      '- артефакт: fields', '- следующий: rules', '### rules', '- действие: check-rules', '- параметры:',
      '  - `manifestFile: ' + manifest + '`', '- артефакт: rules', '- следующий: end', '### end', '',
    ].join('\n'));
    write('sender/' + checks, '{}');
    write('sender/' + manifest, JSON.stringify([{ field: 'description', rulesFile: rule }]));
    const inspect = () => kit(sender, 'share-plan', '--process', 'my-audit');
    assert.ok(inspect().missing.some(item => item.path === rule));
    write('sender/' + rule, '1. Вопрос');
    assert.deepEqual(inspect().files.map(item => item.path).sort(), [dir + 'PROCESS.md', checks, manifest, rule].sort());
  });
  check('fixed data travels with the draft, runtime inputs stay local without blocking it', () => {
    const dir = 'processes/my-table/', table = dir + 'data/rows.json';
    const action = 'actions/read-score-table/ACTION.md';
    write('sender/' + action, fs.readFileSync(path.join(source, action), 'utf8')
      .replace('tools/lib/actions/action-support.js', 'tools/kit.js, docs/architecture.md'));
    const text = [
      '---', 'name: my-table', 'entry: table', 'runtimeInputs: [rowsFile]', 'params:', '  rowsFile: ' + table,
      'requires:', '  actions: [read-score-table]', '---', '## Шаги', '### table', '- действие: read-score-table',
      '- параметры:', '  - `scoreFile: {params.rowsFile}`', '- артефакт: scores', '- следующий: end', '### end', '',
    ].join('\n');
    write('sender/' + dir + 'PROCESS.md', text);
    write('sender/' + table, '{}');
    git(sender, 'add', '-f', '--', dir);
    git(sender, 'commit', '-qm', 'table');
    const inspect = () => kit(sender, 'share-plan', '--process', 'my-table');
    const local = inspect();
    assert.equal(local.ready, true);
    assert.ok(!local.files.some(item => item.path === table));
    assert.ok(local.excluded.some(item => item.path === table));
    write('sender/' + dir + 'PROCESS.md', text.replace('{params.rowsFile}', table));
    assert.ok(inspect().missing.some(item => item.path === table));
    write('sender/' + dir + 'PROCESS.md', text.replace('runtimeInputs: [rowsFile]', ''));
    assert.ok(inspect().files.some(item => item.path === table));
    write('sender/' + dir + 'PROCESS.md', text.replace('entry: table', 'entry: table\nbranchRule: rules/branches.js'));
    assert.ok(inspect().missing.some(item => item.path === dir + 'rules/branches.js'));
    const parent = text.replace('actions: [read-score-table]', 'processes: [my-reader]')
      .replace('действие: read-score-table', 'процесс: my-reader');
    write('sender/processes/my-reader/PROCESS.md', text.replace('name: my-table', 'name: my-reader')
      .replace('runtimeInputs: [rowsFile]', '').replace('rowsFile: ' + table, 'scoreFile: ""')
      .replace('{params.rowsFile}', '{params.scoreFile}'));
    write('sender/' + dir + 'PROCESS.md', parent);
    git(sender, 'add', '-f', '--', dir + 'PROCESS.md', 'processes/my-reader/PROCESS.md');
    git(sender, 'commit', '-qm', 'nested table');
    const nested = inspect();
    assert.ok(nested.ready && nested.files.some(item => item.path === 'processes/my-reader/PROCESS.md'));
    assert.ok(!nested.files.some(item => item.path === table));
    write('sender/' + dir + 'PROCESS.md', parent.replace('{params.rowsFile}', table));
    assert.ok(inspect().missing.some(item => item.path === table));
  });
  const unpacked = path.join(tmp, 'unpacked');
  fs.mkdirSync(unpacked);
  const entries = require('../../tools/lib/core/unzip').unpack(archive, unpacked);
  const standalone = path.join(unpacked, 'my-share-my-review.bundle');
  check('a valid transfer with an additional private ZIP entry is rejected before creating a branch', () => {
    const invalid = path.join(tmp, 'extra.zip');
    require('../../tools/lib/core/zip').archive(invalid, [
      ...entries.map(name => ({ name, file: path.join(unpacked, name) })),
      { name: rules + '.env', file: path.join(sender, forbidden[0]) }
    ]);
    assert.throws(() => kit(receiver, 'share-apply', invalid), /состав архива/);
    assert.equal(git(receiver, 'for-each-ref', '--format=%(refname)', 'refs/heads/'), 'refs/heads/my\n');
    assert.deepEqual(work(receiver), before);
  });
  check('staged mode and content changes are reported without touching the index', () => {
    const cwd = path.join(tmp, 'staged-mode');
    git(tmp, 'clone', '-q', '--no-local', receiver, cwd);
    git(cwd, 'config', 'core.filemode', 'false');
    write('staged-mode/' + script, 'different\n');
    git(cwd, 'add', '--', script);
    write('staged-mode/' + script, 'same\n');
    git(cwd, 'update-index', '--chmod=-x', '--', resource);
    const index = path.join(cwd, '.git/index'), bytes = fs.readFileSync(index);
    const result = kit(cwd, 'share-apply', archive);
    const conflict = result.conflicts.find(row => row.path === resource);
    assert.match(conflict.reason, /100644.*100755/);
    assert.match(result.conflicts.find(row => row.path === script).reason, /индекс: другое содержимое/);
    assert.deepEqual(fs.readFileSync(index), bytes);
    assert.equal(git(cwd, 'branch', '--show-current').trim(), 'my');
  });
  check('local deletions are conflicts, new incoming paths are not', () => {
    for (const staged of [false, true]) {
      const cwd = path.join(tmp, 'deleted-' + staged);
      git(tmp, 'clone', '-q', '--no-local', receiver, cwd);
      fs.unlinkSync(path.join(cwd, resource));
      if (staged) git(cwd, 'add', '-u', '--', resource);
      const initial = work(cwd);
      const result = kit(cwd, 'share-apply', archive);
      assert.match(result.conflicts.find(item => item.path === resource).reason, /удалён/);
      assert.ok(!result.conflicts.some(item => item.path === route));
      assert.deepEqual(work(cwd), initial);
    }
  });
  if (process.platform !== 'win32') check('a standalone bundle reports an unstaged executable bit only when Git tracks it', () => {
    for (const track of [false, true]) for (const tracked of [false, true]) {
      const folder = 'mode-' + track + '-' + tracked;
      const cwd = path.join(tmp, folder);
      write(folder + '/' + resource, 'same\n');
      git(cwd, 'init', '-q', '-b', 'my');
      git(cwd, 'config', 'core.filemode', String(track));
      git(cwd, 'config', 'core.autocrlf', 'false');
      if (tracked) {
        git(cwd, 'add', '--', resource);
        git(cwd, 'update-index', '--chmod=+x', '--', resource);
      }
      git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-qm', 'mode');
      fs.chmodSync(path.join(cwd, resource), 0o644);
      const initial = work(cwd);
      const result = kit(cwd, 'share-apply', standalone);
      assert.deepEqual(result.conflicts.map(row => row.path), track ? [resource] : []);
      assert.deepEqual(work(cwd), initial);
    }
  });
  check('a valid foreign bundle with matching hashes cannot introduce a private file', () => {
    const cwd = path.join(tmp, 'foreign'), branch = 'share/my-review', bundle = 'my-share-my-review.bundle';
    const digest = data => require('node:crypto').createHash('sha256').update(data).digest('hex');
    const privateFile = 'processes/my-review/config/my.json';
    write('foreign/' + privateFile, '{}');
    write('foreign/' + route, fs.readFileSync(path.join(sender, route), 'utf8'));
    git(cwd, 'init', '-q', '-b', branch);
    git(cwd, 'config', 'core.autocrlf', 'false');
    git(cwd, 'add', '-f', '--', 'processes');
    git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'foreign');
    git(cwd, 'bundle', 'create', '-q', bundle, branch);
    const head = git(cwd, 'rev-parse', 'HEAD').trim();
    const manifest = { schemaVersion: 1, kind: 'rockit-share', processes: ['my-review'], head, base: head,
      branch, bundle, bundleSha256: digest(fs.readFileSync(path.join(cwd, bundle))),
      files: { [route]: digest(fs.readFileSync(path.join(cwd, route))) } };
    for (const file of [privateFile, nestedSettings, rules + '.env', rules + 'OUTPUTS\\sample.txt', rules + 'outputs. /log',
      'processes/my-review/publication.json', rules + 'aux.txt', rules + '../../other/file', rules + '.git/config', 'processes/my-review/CONFIG/TEAM.JSON']) {
      write('foreign/my-share-my-review.json', JSON.stringify({ ...manifest, files: { ...manifest.files, [file]: digest('{}') } }));
      assert.throws(() => kit(receiver, 'share-apply', path.join(cwd, bundle)), /вне личного слоя/);
    }
    assert.equal(git(receiver, 'for-each-ref', '--format=%(refname)', 'refs/heads/'), 'refs/heads/my\n');
    assert.deepEqual(work(receiver), before);
  });
  check('a mismatched file hash leaves no receiving branch or temporary ref', () => {
    const file = path.join(unpacked, 'my-share-my-review.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(Object.keys(manifest.files).sort(), allowed);
    manifest.files[route] = '0'.repeat(64);
    fs.writeFileSync(file, JSON.stringify(manifest));
    assert.throws(() => kit(receiver, 'share-apply', path.join(unpacked, manifest.bundle)), /не совпадает с манифестом/);
    assert.equal(git(receiver, 'for-each-ref', '--format=%(refname)', 'refs/heads/'), 'refs/heads/my\n');
    assert.deepEqual(work(receiver), before);
  });
  check('share-apply takes new and conflicting files from the bundle over the recipient HEAD', () => {
    const result = kit(receiver, 'share-apply', archive);
    assert.deepEqual(result.conflicts.map(row => row.path).sort(), [topic, script].sort());
    assert.match(result.conflicts.find(row => row.path === script).reason, /100644.*100755/);
    assert.deepEqual(result.files.sort(), allowed);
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
