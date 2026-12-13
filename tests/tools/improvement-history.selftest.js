'use strict';

const fixture = require('../fixture')({ copy: false });
const { fs, path, tmp, assert, check } = fixture;
const { recentConversations } = require('../../.gigacode/skills/rk-agent-improvement/scripts/history.cjs');
const now = Date.now() - 60000;

function transcript(runtime, project, name, texts, modified = now) {
  const dir = path.join(runtime, 'projects', project, 'chats');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name + '.jsonl');
  const rows = texts.map((text, index) => JSON.stringify({
    type: 'user', timestamp: now + index, message: { role: 'user', parts: [{ text }] }
  }));
  fs.writeFileSync(file, rows.join('\n'));
  fs.utimesSync(file, modified / 1000, modified / 1000);
  return file;
}

function sample(runtime, reviewed = new Set()) {
  return recentConversations(tmp, runtime, reviewed, new Set());
}

try {
  check('selection shares 30 slots across project directories and prioritizes unread conversations', () => {
    const runtime = path.join(tmp, 'shared');
    for (let i = 0; i < 32; i++) {
      transcript(runtime, i % 2 ? 'alpha' : 'beta', String(Math.floor(i / 2)), ['Задача ' + i], now + i * 1000);
    }
    transcript(path.join(tmp, 'separate'), 'alpha', '1', ['Другой профиль']);
    const selected = sample(runtime);
    assert.equal(selected.conversations.length, 30);
    const messages = selected.conversations.flat();
    assert.deepEqual(new Set(messages.map(row => row.text)), new Set(Array.from({ length: 30 }, (_, i) => 'Задача ' + (i + 2))));
    const next = sample(runtime, new Set(messages.map(row => row.id)));
    assert.deepEqual(next.conversations.flat().filter(row => row.fresh).map(row => row.text).sort(), ['Задача 0', 'Задача 1']);
  });

  check('one conversation stays within the Unicode character and message limits', () => {
    const runtime = path.join(tmp, 'limits');
    const full = '😀'.repeat(1200);
    transcript(runtime, 'alpha', 'one', ['лишний контекст', full, full + 'а']);
    transcript(runtime, 'alpha', 'two', Array.from({ length: 9 }, (_, i) => 'Шаг ' + i));
    const groups = sample(runtime).conversations.map(group => group.map(row => row.text));
    assert.ok(groups.some(texts => texts.length === 1 && texts[0] === full));
    assert.ok(groups.some(texts => texts.length === 6 && texts[0] === 'Шаг 3' && texts[5] === 'Шаг 8'));
  });

  check('an oversized transcript does not consume a file slot or hide the last eligible chat', () => {
    const runtime = path.join(tmp, 'file-limit');
    transcript(runtime, 'alpha', 'oldest', ['Подготовь отчёт.'], now - 10000);
    for (let i = 0; i < 59; i++) transcript(runtime, 'beta', String(i), []);
    const large = transcript(runtime, 'beta', 'large', []);
    fs.truncateSync(large, 8 * 1024 * 1024 + 1);
    const result = sample(runtime);
    assert.equal(result.status, 'ready');
    assert.equal(result.partial, true);
    assert.deepEqual(result.limited, { oversizeFiles: 1 });
    assert.equal(result.errors, null);
    assert.deepEqual(result.conversations.flat().map(row => row.text), ['Подготовь отчёт.']);
  });

  check('a message over the character limit marks the selection as partial', () => {
    const runtime = path.join(tmp, 'message-limit');
    transcript(runtime, 'alpha', 'one', ['Короткая реплика', '😀'.repeat(1201)]);
    const result = sample(runtime);
    assert.deepEqual(result.conversations.flat().map(row => row.text), ['Короткая реплика']);
    assert.equal(result.partial, true);
    assert.deepEqual(result.limited, { messagesTrimmed: true });
    assert.equal(result.errors, null);
  });

  check('a sidechain preserves the parent prefix and marks its conversation as incomplete', () => {
    for (const marker of [{ forkedFrom: 'parent' }, { isSidechain: true }, { agentName: 'worker' }]) {
      const runtime = path.join(tmp, Object.keys(marker)[0]);
      const file = transcript(runtime, 'alpha', 'branched', ['Начало', 'Уточнение']);
      const user = { type: 'user', timestamp: now + 2, message: { parts: [{ text: 'После развилки' }] } };
      fs.appendFileSync(file, '\n' + JSON.stringify({ ...user, ...marker }) + '\n' + JSON.stringify(user));
      transcript(runtime, 'beta', 'ordinary', ['Другой диалог']);

      const result = sample(runtime);
      assert.equal(result.status, 'ready');
      assert.equal(result.partial, true);
      assert.equal(result.errors, null);
      const groups = result.conversations.map(group => group.map(message => message.text));
      const branched = groups.findIndex(texts => texts.includes('Начало'));
      assert.deepEqual(groups[branched], ['Начало', 'Уточнение']);
      assert.deepEqual(groups.filter((_, i) => i !== branched), [['Другой диалог']]);
      assert.deepEqual(result.limited, { sidechains: [{ row: 3, conversation: branched + 1 }] });
    }
  });

  check('unreadable project chats are reported as read errors without blocking the rest', () => {
    const runtime = path.join(tmp, 'unread');
    transcript(runtime, 'alpha', 'good', ['Готовый отчёт готов.']);
    fs.mkdirSync(path.join(runtime, 'projects', 'beta'), { recursive: true });
    fs.symlinkSync(path.join(runtime, 'projects', 'nowhere'),
      path.join(runtime, 'projects', 'beta', 'chats'), 'junction');
    const result = sample(runtime);
    assert.equal(result.status, 'ready');
    assert.deepEqual(result.errors, { unreadFiles: 1 });
    assert.equal(result.limited, null);
    assert.deepEqual(result.conversations.flat().map(row => row.text), ['Готовый отчёт готов.']);
  });

  check('broken transcript rows are counted separately from volume limits', () => {
    const runtime = path.join(tmp, 'malformed');
    const dir = path.join(runtime, 'projects', 'alpha', 'chats');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'mixed.jsonl'),
      '{"type":"user","timestamp":' + (now + 1000) + ',"message":{"parts":[{"text":"Целая реплика."}]}}\n{сломано}\n');
    const result = sample(runtime);
    assert.equal(result.status, 'ready');
    assert.deepEqual(result.errors, { malformedRows: 1 });
    assert.equal(result.limited, null);
    assert.deepEqual(result.conversations.flat().map(row => row.text), ['Целая реплика.']);
  });

  check('extra files and extra conversations leave their own cap markers', () => {
    const runtime = path.join(tmp, 'caps');
    // Содержательные файлы заведомо новее пустых, чтобы лимит файлов не вытеснил ни один из 31 диалога.
    for (let i = 0; i < 61; i++) {
      transcript(runtime, i % 2 ? 'alpha' : 'beta', String(i), i < 31 ? ['Задача ' + i] : [],
        i < 31 ? now + (i + 1) * 1000 : now - (61 - i) * 1000);
    }
    const result = sample(runtime);
    assert.equal(result.status, 'ready');
    assert.equal(result.conversations.length, 30);
    assert.ok(result.limited.filesOverLimit);
    assert.ok(result.limited.conversationsOverLimit);
    assert.equal(result.errors, null);
  });
} finally {
  fixture.close();
}
