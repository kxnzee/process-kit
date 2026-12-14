'use strict';

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fixture = require('../fixture');
const { lifecycle } = require('../../tools/lib/entities/process-release');

const author = fixture();
const { fs, path, assert, tmp, write, check } = author;
const name = 'plan-review';
const folder = 'processes/' + name;
const edit = (step, file) => ({
  name: step, action: 'edit-text', artifact: step + '-text', next: 'end',
  params: { text: folder + '/data/' + file, styleFile: folder + '/rules/style.md' }
});
const expect = {
  resultName: 'report.md',
  dataFiles: ['data/source.txt', 'data/notes.txt'],
  steps: [
    { name: 'choose', decision: 'user', targets: ['summary', 'notes'], default: 'summary' },
    edit('summary', 'source.txt'),
    edit('notes', 'notes.txt')
  ]
};
const validate = cwd => lifecycle(cwd, 'validate', { process: name });

try {
  execFileSync('git', ['init', '-b', 'master'], { cwd: tmp, stdio: 'ignore' });
  const { file, plan, planHash } = lifecycle(tmp, 'scaffold', { process: name, expect });
  const original = fs.readFileSync(path.join(tmp, file), 'utf8');
  const originalPlan = fs.readFileSync(path.join(tmp, plan), 'utf8');
  write(folder + '/data/source.txt', 'Исходный текст');
  write(folder + '/data/notes.txt', 'Заметки');
  write(folder + '/rules/style.md', 'Сократи текст.');

  check('каркас с исходным планом проходит проверку', () => {
    assert.ok(original.includes('authoringPlan: ' + planHash));
    assert.equal(createHash('sha256').update(originalPlan).digest('hex'), planHash);
    assert.equal(validate(tmp).status, 'validated');
  });

  // Оба входных файла уже существуют. После смены перехода все шаги остаются достижимыми.
  for (const [from, to, error] of [
    ['data/source.txt', 'data/notes.txt', /Привязка параметра расходится с планом: summary\.text/],
    ['report.md', 'other.md', /Имя в PROCESS\.md не совпало с поручением/],
    ['следующий: end', 'следующий: notes', /Маршрут расходится с планом: summary/]
  ]) {
    check('план блокирует подмену ' + from, () => {
      write(file, original.replace(from, to));
      assert.throws(() => validate(tmp), error);
      write(file, original);
    });
  }

  const changedPlan = originalPlan.replace('report.md', 'other.md');
  check('локальный хеш выявляет согласованную замену плана и определения', () => {
    const digest = createHash('sha256').update(changedPlan).digest('hex');
    write(plan, changedPlan);
    write(file, original.replace(planHash, digest).replace('report.md', 'other.md'));
    assert.throws(() => validate(tmp), /Изменён зафиксированный план/);
    write(plan, originalPlan);
    write(file, original);
  });

  check('после переноса без истории автора определение сохраняет привязку к плану', () => {
    const recipient = fixture();
    try {
      fs.cpSync(path.join(tmp, folder), path.join(recipient.tmp, folder), { recursive: true });
      assert.equal(validate(recipient.tmp).status, 'validated');
      recipient.write(plan, changedPlan);
      assert.throws(() => validate(recipient.tmp), /Изменён зафиксированный план/);
      fs.unlinkSync(path.join(recipient.tmp, plan));
      assert.throws(() => validate(recipient.tmp), /Отсутствует зафиксированный план/);
    } finally {
      recipient.close();
    }
  });
} finally {
  author.close();
}
