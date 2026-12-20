'use strict';
const ctx = require('./save-fixture')();
const { assert, fs, cwd, write, check, run, begin, fileAt, read } = ctx;

try {
  check('Сводка календаря учитывает доступ к прогону без запроса следующего шага', () => {
    const { runContext } = require(fileAt('actions/read-calendars/scripts/build-busy-map'));
    const output = '2026-12-20_личное';
    write('outputs/' + output + '/.run/state.json', JSON.stringify({ identity: { process: 'my-sample' } }));
    assert.throws(() => runContext(output, cwd, false), /недоступно по уровню владения/);
  });

  check('Помощник проверяет действие и все пути до записи первого файла', () => {
    const { openRun, writeInputs } = require(fileAt('tools/lib/integrations/action-inputs'));
    const spec = begin('помощник');
    assert.throws(() => openRun(cwd, spec.output, 'read-calendars'), /begin/);
    const active = openRun(cwd, spec.output, 'edit-text');
    const inputs = 'outputs/' + spec.output + '/.run/inputs/';
    const file = inputs + 'save-edit.json';
    const prepare = () => writeInputs(active, 'draft.json', spec.content);
    write(inputs + 'original.json', 'original');
    for (const link of process.platform === 'win32' ? [fs.linkSync] : [fs.linkSync, fs.symlinkSync]) {
      link(fileAt(inputs + 'original.json'), fileAt(file));
      assert.throws(prepare, /ссыл/i);
      assert.equal(read(inputs + 'original.json'), 'original');
      assert.ok(!fs.existsSync(fileAt(inputs + 'draft.json')));
      fs.unlinkSync(fileAt(file));
    }
    const { spec: prepared } = prepare();
    assert.equal(prepared.attemptId, spec.attemptId);
    assert.equal(read(file), JSON.stringify(prepared));
    run('save ' + file);
    assert.ok(!fs.existsSync(fileAt(file)));
  });

  check('Ошибка save сохраняет вход, успех оставляет артефакт', () => {
    const spec = begin('отчёт'), body = JSON.stringify(spec);
    const dir = 'outputs/' + spec.output, inputs = dir + '/.run/inputs/';
    const file = inputs + 'save-' + spec.attemptId + '.json';
    write(file, JSON.stringify({ ...spec, next: 'wrong' }));
    run('save ' + file, undefined, true);
    assert.equal(JSON.parse(read(file)).next, 'wrong');
    write(file, body);
    write(inputs + 'save-edit.json', body);
    run('save ' + file);
    assert.ok(!fs.existsSync(fileAt(file)));
    assert.equal(read(inputs + 'save-edit.json'), body);
    const out = ' --output ' + spec.output;
    run('execute' + out + ' --step draft');
    run('finish' + out + ' --result-name письмо.md');
    run('publish' + out + ' --artifact report-text --result-name текст.md');
    assert.equal(read(dir + '/текст.md').trim(), spec.content);
  });

  check('Совместимость с stdin, пользовательским файлом и помощниками действий', () => {
    for (const type of ['stdin', 'custom', 'helper', 'direct']) {
      const spec = begin(type), body = JSON.stringify(spec);
      const file = 'outputs/' + spec.output + '/.run/inputs/save-edit.json';
      write(file, body);
      if (type === 'stdin') run('save --stdin', spec);
      if (type === 'custom') {
        write('custom.json', body);
        run('save custom.json');
        assert.equal(read('custom.json'), body);
      }
      if (type === 'helper') run('save ' + file);
      if (type === 'direct') require(fileAt('tools/lib/integrations/gigacode-run')).run(cwd, 'save', spec);
      assert.equal(fs.existsSync(fileAt(file)), ['stdin', 'custom'].includes(type));
    }
  });

  check('Очистка не затрагивает изменившийся файл или ссылку', () => {
    const { cleanupAfterSave } = require(fileAt('tools/lib/integrations/save-file'));
    const spec = { output: '2026-01-02_run', step: 'edit', attemptId: '50d28305-3b4e-4d74-a98d-61a8392263eb', content: 'a' };
    const file = 'outputs/' + spec.output + '/.run/inputs/save-edit.json', body = JSON.stringify(spec);
    write(file, body);
    const cleanup = cleanupAfterSave(cwd, spec, { file, body });
    write(file, 'changed');
    cleanup();
    assert.equal(read(file), 'changed');
    if (process.platform !== 'win32') {
      fs.renameSync(fileAt(file), fileAt('original.json'));
      write('original.json', body);
      fs.symlinkSync(fileAt('original.json'), fileAt(file));
      assert.equal(cleanupAfterSave(cwd, spec, { file, body }), undefined);
      assert.equal(read('original.json'), body);
    }
  });
} finally { ctx.close(); }
