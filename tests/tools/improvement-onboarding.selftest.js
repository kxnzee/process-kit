'use strict';

const { execFileSync } = require('node:child_process');
const fixture = require('../fixture')({ copy: false });
const { fs, path, source, tmp, assert, check } = fixture;
const script = path.join(source, '.gigacode/skills/rk-agent-improvement/scripts/review.cjs');

function session(name) {
  const cwd = path.join(tmp, name);
  const home = path.join(cwd, 'profile');
  const chats = path.join(home, 'projects', 'example', 'chats');
  fs.mkdirSync(chats, { recursive: true });
  const env = { ...process.env, GIGACODE_HOME: home, GIGACODE_RUNTIME_DIR: home };
  function run(args, input) {
    return JSON.parse(execFileSync(process.execPath, [script, ...args], {
      cwd, env, input: input && JSON.stringify(input), encoding: 'utf8'
    }));
  }
  function chat(file, text) {
    fs.writeFileSync(path.join(chats, file + '.jsonl'), JSON.stringify({
      type: 'user', timestamp: new Date().toISOString(), message: { parts: [{ text }] }
    }));
  }
  chat('first', 'Подготовь краткий отчёт.');
  return { cwd, run, chat };
}

function legacy(s, choice) {
  const { batchId } = s.run(['prepare', '--consent']);
  assert.equal(s.run(['onboarding']).status, 'offer');
  const root = path.join(s.cwd, '.history', 'rk-agent-improvement');
  const marker = path.join(root, fs.readdirSync(root)[0], 'onboarding-1.json');
  fs.writeFileSync(marker, JSON.stringify({
    version: 1, type: 'onboarding', id: 'onboarding-1', at: new Date().toISOString(), batchId, choice
  }));
  return { batchId, proposals: [] };
}

try {
  check('an unfinished legacy batch requires consent and cannot override a refusal', () => {
    const s = session('legacy');
    const draft = legacy(s);
    assert.equal(s.run(['record', '--initial'], draft).status, 'sample-changed');
    assert.equal(s.run(['onboarding', 'skip']).status, 'skip');
    assert.equal(s.run(['record', '--initial'], draft).status, 'sample-changed');
    assert.deepEqual(s.run(['journal']).reviews, []);
  });

  check('a previously consented legacy draft can finish only its own batch', () => {
    const s = session('consented');
    const draft = legacy(s, 'now');
    assert.equal(s.run(['record', '--initial'], { ...draft, batchId: '0'.repeat(64) }).status, 'sample-changed');
    assert.equal(s.run(['record', '--initial'], draft).status, 'recorded');
    assert.equal(s.run(['onboarding']).status, 'already-initialized');
  });

  check('a retried first review supersedes the earlier draft and records one result', () => {
    const s = session('retry');
    const draft = legacy(s);
    const first = s.run(['onboarding', 'now']);
    assert.equal(first.status, 'ready');
    assert.equal(s.run(['onboarding', 'now']).status, 'in-progress');
    const retry = s.run(['onboarding', 'retry']);
    assert.equal(retry.status, 'ready');
    assert.notEqual(retry.handle, first.handle);
    assert.ok(!fs.existsSync(first.input));
    assert.equal(s.run(['record', '--initial'], draft).status, 'sample-changed');
    fs.writeFileSync(retry.output, JSON.stringify(draft));
    assert.equal(s.run(['finish', retry.handle]).status, 'recorded');
    assert.ok(!fs.existsSync(retry.input));
    assert.equal(s.run(['journal']).reviews.length, 1);
  });

  check('changed circumstances can reopen a rejected suggestion without losing its prior decision', () => {
    const s = session('reconsider');
    function finish(extra = {}) {
      const request = s.run(['delegate', '--consent']);
      const [meta, ...rows] = fs.readFileSync(request.input, 'utf8').trimEnd().split('\n').map(JSON.parse);
      const proposal = { suggestion: 'Добавлять срок в отчёт.', observation: 'Для отчёта обсуждали сроки.',
        check: 'Сверить срок в следующем отчёте.', evidenceIds: [rows.find(row => row.fresh).id], ...extra };
      fs.writeFileSync(request.output, JSON.stringify({ batchId: meta.batchId, proposals: [proposal, proposal] }));
      return s.run(['finish', request.handle]);
    }
    const first = finish();
    assert.equal(first.total, 1);
    const id = first.proposals[0].id;
    assert.equal(s.run(['decide', id, 'rejected']).status, 'recorded');
    s.chat('repeat', 'Повтори прежний отчёт.');
    assert.equal(finish({ reconsiders: id }).total, 0);
    s.chat('quarter', 'Теперь для квартального отчёта нужен срок.');
    const change = 'В квартальном отчёте появился обязательный срок.';
    const next = finish({ reconsiders: id, changedCircumstances: change });
    assert.equal(next.total, 1);
    assert.equal(next.proposals[0].changedCircumstances, change);
    assert.equal(next.proposals[0].reconsiders, id);
    const all = s.run(['latest']).proposals;
    assert.deepEqual(all.map(item => item.decision), ['pending', 'rejected']);
    s.chat('fourth', 'Подготовь ещё один квартальный отчёт.');
    assert.equal(finish({ reconsiders: id, changedCircumstances: change }).total, 0);
  });
} finally {
  fixture.close();
}
