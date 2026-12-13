'use strict';

const { randomUUID } = require('node:crypto');
const fixture = require('../fixture');
const { fs, path, source, tmp, assert, close } = fixture({ copy: false });
const scriptDir = path.join(source, '.gigacode', 'skills', 'rk-agent-improvement', 'scripts');
const storage = require(path.join(scriptDir, 'storage.cjs'));
const { manage } = require(path.join(scriptDir, 'schedule.cjs'));

const PREFIX = '/rk-agent-improvement background ';

async function run() {
  const cwd = process.cwd();
  const workspace = fs.realpathSync(tmp);
  const home = path.join(workspace, 'profile');
  fs.mkdirSync(home, { recursive: true });
  const key = storage.bindingKey(home, workspace);
  const legacyKey = randomUUID();
  const tasks = [
    { id: 'legacy-1', prompt: PREFIX + legacyKey, cron: '0 17 * * 5', enabled: true,
      sessionId: randomUUID(), sessionMode: 'persistent', recurring: true },
    { id: 'foreign', prompt: PREFIX + 'f'.repeat(32), enabled: true,
      sessionId: randomUUID(), sessionMode: 'persistent', recurring: true },
    { id: 'plain', prompt: 'Сверить список задач', enabled: true }
  ];
  try {
    process.chdir(workspace);
    process.env.GIGACODE_HOME = home;
    process.env.ROCKIT_GIGACODE_WORKSPACE_URL = 'http://127.0.0.1:12345';
    process.env.QWEN_CODE_SESSION_ID = randomUUID();
    storage.publishRevision(storage.workspaceState(workspace).directory, 'schedule',
      { key: legacyKey, taskId: 'legacy-1', sessionId: tasks[0].sessionId, cron: '0 17 * * 5',
        endpoint: 'http://127.0.0.1:12345', enabled: true });

    globalThis.fetch = async url => {
      assert.equal(new URL(url).pathname, '/workspace/agents');
      return Response.json({ workspaceCwd: path.join(workspace, 'missing') });
    };
    await assert.rejects(manage(['enable', '0 17 * * 5']), { message: 'workspace-mismatch' });

    globalThis.fetch = async (url, { method, body }) => {
      const route = new URL(url).pathname;
      const fields = body ? JSON.parse(body) : {};
      if (method === 'GET' && route === '/workspace/agents') return Response.json({ workspaceCwd: workspace });
      if (method === 'GET' && route === '/scheduled-tasks') return Response.json({ tasks });
      if (method === 'POST' && route === '/scheduled-tasks') {
        const task = { ...fields, id: randomUUID(), sessionId: randomUUID() };
        tasks.push(task);
        return Response.json(task);
      }
      const task = tasks.find(item => route === '/scheduled-tasks/' + item.id);
      assert.ok(task, route);
      if (fields.cron) fields.cron = fields.cron.trim();
      if (fields.cron?.startsWith('bad')) return Response.json({}, { status: 400 });
      if (fields.enabled && task.disabledByArchive) {
        return Response.json({ code: 'task_session_archived' }, { status: 409 });
      }
      return Response.json(Object.assign(task, fields));
    };

    // Ошибка подтверждения новой задачи сохраняет прежнюю активной и глушит неподтверждённую замену.
    await assert.rejects(manage(['enable', 'bad 17 * * 5']), /workspace-api-400/);
    assert.equal(tasks.find(task => task.id === 'legacy-1').enabled, true);
    const orphan = tasks.find(task => task.prompt === PREFIX + key && task.id !== 'legacy-1');
    assert.ok(orphan);
    assert.equal(orphan.enabled, false);

    // Перенос по записи журнала: новая задача с ключом копии, прежняя гасится после её подтверждения.
    const migrated = await manage(['enable', '  0\t17  * * 5  ']);
    assert.equal(migrated.status, 'enabled');
    assert.notEqual(migrated.taskId, 'legacy-1');
    assert.equal((await manage(['status'])).status, 'enabled');
    assert.deepEqual(
      tasks.filter(task => task.enabled && task.prompt === PREFIX + key).map(task => task.id),
      [migrated.taskId]);
    assert.equal(tasks.find(task => task.id === 'foreign').enabled, true);
    console.log('✓ перенос по журналу создаёт задачу с ключом копии и гасит прежнюю после подтверждения');

    // Повторное включение с другим временем меняет расписание той же задачи.
    const changed = await manage(['enable', '15 9 * * 1']);
    assert.equal(changed.status, 'enabled');
    assert.equal(changed.taskId, migrated.taskId);
    assert.equal((await manage(['status'])).cron, '15 9 * * 1');

    // Две активные неразличимые свои задачи: неоднозначность без изменений.
    tasks.push({ id: 'duplicate', prompt: PREFIX + key, cron: '15 9 * * 1', enabled: true,
      sessionId: randomUUID(), sessionMode: 'persistent', recurring: true });
    const ambiguous = await manage(['enable', '20 8 * * 3']);
    assert.equal(ambiguous.status, 'ambiguous');
    assert.ok(ambiguous.ids.includes('duplicate'));
    assert.equal(tasks.find(task => task.id === 'duplicate').enabled, true);
    tasks.splice(tasks.findIndex(task => task.id === 'duplicate'), 1);
    console.log('✓ повторное включение меняет время той же задачи, неоднозначность ничего не меняет');

    // Потеря журнала: задача узнаётся по ключу в запросе и восстанавливается с тем же ID.
    const kept = tasks.length;
    fs.renameSync(path.join(workspace, '.history'), path.join(workspace, 'previous-history'));
    const lost = await manage(['status']);
    assert.equal(lost.status, 'disabled');
    assert.deepEqual(lost.unbound, [migrated.taskId]);
    const recovered = await manage(['enable', '10 7 * * 4']);
    assert.equal(recovered.status, 'enabled');
    assert.equal(recovered.taskId, migrated.taskId);
    assert.equal(tasks.length, kept);

    // Архивация служебной сессии возвращает причину отказа и не меняет список задач.
    tasks.find(task => task.id === migrated.taskId).disabledByArchive = true;
    await assert.rejects(manage(['enable', '20 8 * * 4']), /task-session-archived/);
    assert.equal(tasks.length, kept);
    console.log('✓ архивация служебной сессии возвращает причину отказа');

    // Отключение гасит только задачи этой копии.
    assert.equal((await manage(['disable'])).status, 'disabled');
    assert.deepEqual(tasks.filter(task => task.enabled).map(task => task.id), ['foreign', 'plain']);
    console.log('✓ потеря журнала позволяет восстановить и отключить расписание, сохранив чужую задачу');
  } finally {
    process.chdir(cwd);
    close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
