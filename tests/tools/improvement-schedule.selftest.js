'use strict';

const { randomUUID } = require('node:crypto');
const { manage } = require('../../.gigacode/skills/rk-agent-improvement/scripts/schedule.cjs');
const fixture = require('../fixture');

async function run() {
  const { tmp, close, fs, path, assert } = fixture({ copy: false });
  const cwd = process.cwd();
  const workspace = fs.realpathSync(tmp);
  const tasks = [
    { id: 'legacy', prompt: '/rk-agent-improvement scheduled', enabled: true },
    { id: 'other', prompt: 'Сверить список задач', enabled: true }
  ];
  try {
    process.chdir(workspace);
    process.env.GIGACODE_HOME = path.join(workspace, 'profile');
    process.env.ROCKIT_GIGACODE_WORKSPACE_URL = 'http://127.0.0.1:12345';
    process.env.QWEN_CODE_SESSION_ID = randomUUID();
    globalThis.fetch = async (url, { method }) => {
      assert.equal(method, 'GET');
      assert.equal(new URL(url).pathname, '/workspace/agents');
      return Response.json({ workspaceCwd: path.join(workspace, 'missing') });
    };
    await assert.rejects(manage(['enable', '0 17 * * 5']), { message: 'workspace-mismatch' });
    globalThis.fetch = async (url, { method, body }) => {
      const route = new URL(url).pathname;
      if (method === 'GET' && route === '/workspace/agents') return Response.json({ workspaceCwd: workspace });
      if (method === 'GET' && route === '/scheduled-tasks') return Response.json({ tasks });
      const fields = JSON.parse(body);
      if (fields.cron) {
        fields.cron = fields.cron.trim();
        if (fields.cron.startsWith('bad')) return Response.json({}, { status: 400 });
      }
      if (method === 'POST' && route === '/scheduled-tasks') {
        const task = { ...fields, id: randomUUID(), sessionId: randomUUID() };
        tasks.push(task);
        return Response.json(task);
      }
      const task = tasks.find(item => route === '/scheduled-tasks/' + item.id);
      assert.equal(method, 'PATCH');
      assert.ok(task);
      if (fields.enabled && task.disabledByArchive) {
        return Response.json({ code: 'task_session_archived' }, { status: 409 });
      }
      return Response.json(Object.assign(task, fields));
    };

    await assert.rejects(manage(['enable', 'bad 17 * * 5']), /workspace-api-400/);
    assert.ok(tasks.every(task => task.enabled));
    const schedule = await manage(['enable', '  0\t17  * * 5  ']);
    assert.equal(schedule.status, 'enabled');
    assert.equal(schedule.cron, '0 17 * * 5');
    assert.equal((await manage(['status'])).status, 'enabled');
    assert.equal(tasks[0].enabled, false);
    console.log('✓ ошибка переноса сохраняет прежнюю задачу, корректное расписание с пробелами включается');

    fs.renameSync(path.join(workspace, '.history'), path.join(workspace, 'previous-history'));
    assert.equal((await manage(['status'])).status, 'needs-reconciliation');
    const recovered = await manage(['enable', '15 9 * * 1']);
    assert.equal(recovered.taskId, schedule.taskId);
    assert.equal(recovered.status, 'enabled');
    assert.equal(tasks.length, 3);
    assert.equal((await manage(['status'])).cron, '15 9 * * 1');
    assert.equal((await manage(['disable'])).status, 'disabled');
    assert.deepEqual(tasks.filter(task => task.enabled).map(task => task.id), ['other']);
    console.log('✓ потеря журнала позволяет восстановить и отключить расписание, сохранив чужую задачу');

    tasks.find(task => task.id === schedule.taskId).disabledByArchive = true;
    await assert.rejects(manage(['enable', '0 17 * * 5']), /task-session-archived/);
    assert.equal(tasks.length, 3);
    console.log('✓ архивация служебной сессии возвращает причину отказа и сохраняет настройку GigaCode');
  } finally {
    process.chdir(cwd);
    close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
