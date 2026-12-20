'use strict';
const { execFileSync, spawnSync } = require('node:child_process');

module.exports = function saveFixture() {
  const ctx = require('../fixture')({ prefix: 'rk save проба ' });
  const { assert, fs, path, tmp } = ctx;
  const cwd = fs.realpathSync(tmp);
  execFileSync('git', ['init', '-q', '-b', 'master'], { cwd });
  const fileAt = file => path.join(cwd, file);
  const read = file => fs.readFileSync(fileAt(file), 'utf8');
  function run(args, input, failure = false) {
    const result = spawnSync(process.execPath, ['tools/kit.js', 'run', ...args.split(' ')],
      { cwd, encoding: 'utf8', input: JSON.stringify(input) });
    assert.equal(result.status, failure ? 1 : 0, result.stderr);
    if (!failure) return JSON.parse(result.stdout);
  }
  function begin(slug) {
    const { output } = run('start --stdin', { process: 'example', mode: 'local', slug,
      inputText: 'Завершено 8 задач.', params: { to: 'Тест', subject: 'Отчёт' } });
    return { ...run('begin --output ' + output + ' --step edit').save, content: 'Завершено 8 задач.' };
  }
  return { ...ctx, cwd, run, begin, fileAt, read };
};
