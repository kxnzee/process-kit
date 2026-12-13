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
  const run = args => JSON.parse(execFileSync(process.execPath, [script, ...args], { cwd, env, encoding: 'utf8' }));
  function chat(file, text) {
    fs.writeFileSync(path.join(chats, file + '.jsonl'), JSON.stringify({
      type: 'user', timestamp: new Date().toISOString(), message: { parts: [{ text }] }
    }));
  }
  // Готовый черновик ручного разбора позволяет узнать batchId текущей выборки, ничего не записывая.
  function manualDraft() {
    const staged = run(['delegate', '--consent']);
    assert.equal(staged.status, 'ready');
    const [meta] = fs.readFileSync(staged.input, 'utf8').trimEnd().split('\n').map(JSON.parse);
    return { ...staged, batchId: meta.batchId };
  }
  // Маркер имитирует незавершённую партию версии без событий initial-attempt.
  function marker(batchId, choice) {
    const root = path.join(cwd, '.history', 'rk-agent-improvement');
    const folder = fs.readdirSync(root, { withFileTypes: true }).find(entry => entry.isDirectory()).name;
    fs.writeFileSync(path.join(root, folder, 'onboarding-1.json'), JSON.stringify({
      version: 1, type: 'onboarding', id: 'onboarding-1', at: new Date().toISOString(),
      ...(choice ? { choice } : {}), batchId
    }));
  }
  // Прерванный initial-черновик прежней версии: папка передачи без события initial-attempt.
  function forgedInitial(batchId) {
    const root = path.join(cwd, '.history', 'rk-agent-improvement');
    const folder = fs.readdirSync(root, { withFileTypes: true }).find(entry => entry.isDirectory()).name;
    const handle = '00000000-0000-4000-8000-000000000001';
    const handoff = path.join(root, folder, 'handoffs', handle);
    fs.mkdirSync(handoff, { recursive: true });
    fs.writeFileSync(path.join(handoff, 'request.json'), JSON.stringify({ mode: '--initial', batchId }));
    fs.writeFileSync(path.join(handoff, 'sample.jsonl'), '');
    fs.writeFileSync(path.join(handoff, 'draft.json'), JSON.stringify({ batchId, proposals: [] }));
    return handle;
  }
  chat('first', 'Подготовь краткий отчёт.');
  return { cwd, run, chat, manualDraft, marker, forgedInitial };
}

function submit(s, extra = {}, times = 1) {
  const request = s.run(['delegate', '--consent']);
  const [meta, ...rows] = fs.readFileSync(request.input, 'utf8').trimEnd().split('\n').map(JSON.parse);
  const base = {
    suggestion: 'Добавлять срок в отчёт.', observation: 'Для отчёта обсуждали сроки.',
    check: 'Сверить срок в следующем отчёте.', evidenceIds: [rows.find(row => row.fresh).id]
  };
  fs.writeFileSync(request.output,
    JSON.stringify({ batchId: meta.batchId, proposals: Array.from({ length: times }, () => ({ ...base, ...extra })) }));
  return s.run(['finish', request.handle]);
}

try {
  check('an unfinished legacy batch requires consent and cannot override a refusal', () => {
    const s = session('legacy');
    const draft = s.manualDraft();
    assert.equal(s.run(['onboarding']).status, 'offer');
    s.marker(draft.batchId);
    assert.equal(s.run(['onboarding', 'skip']).status, 'skip');
    assert.equal(s.run(['finish', s.forgedInitial(draft.batchId)]).status, 'sample-changed');
    assert.deepEqual(s.run(['journal']).reviews, []);
  });

  check('a previously consented legacy draft can finish only its own batch', () => {
    const s = session('consented');
    const probe = s.manualDraft();
    s.run(['discard', probe.handle]);
    s.marker(probe.batchId, 'now');
    assert.equal(s.run(['onboarding']).status, 'offer');
    assert.equal(s.run(['finish', s.forgedInitial('0'.repeat(64))]).status, 'sample-changed');
    assert.equal(s.run(['finish', s.forgedInitial(probe.batchId)]).status, 'recorded');
    assert.equal(s.run(['journal']).reviews.length, 1);
    assert.equal(s.run(['onboarding']).status, 'already-initialized');
  });

  check('a retried first review supersedes the earlier draft and records one result', () => {
    const s = session('retry');
    const probe = s.manualDraft();
    const twin = s.run(['delegate', '--consent']);
    assert.equal(twin.status, 'ready');
    s.run(['discard', probe.handle]);
    s.marker(probe.batchId, 'now');
    assert.equal(s.run(['onboarding']).status, 'offer');
    const first = s.run(['onboarding', 'now']);
    assert.equal(first.status, 'ready');
    assert.equal(s.run(['onboarding', 'now']).status, 'in-progress');
    const retry = s.run(['onboarding', 'retry']);
    assert.equal(retry.status, 'ready');
    assert.notEqual(retry.handle, first.handle);
    assert.ok(!fs.existsSync(first.input));
    fs.writeFileSync(retry.output, JSON.stringify({ batchId: probe.batchId, proposals: [] }));
    assert.equal(s.run(['finish', retry.handle]).status, 'recorded');
    assert.ok(!fs.existsSync(retry.input));
    assert.equal(s.run(['journal']).reviews.length, 1);
    fs.writeFileSync(twin.output, JSON.stringify({ batchId: probe.batchId, proposals: [] }));
    assert.equal(s.run(['finish', twin.handle]).status, 'already-recorded');
    assert.equal(s.run(['journal']).reviews.length, 1);
  });

  check('changed circumstances can reopen a rejected suggestion without losing its prior decision', () => {
    const s = session('reconsider');
    const first = submit(s, {}, 2);
    assert.equal(first.total, 1);
    const id = first.proposals[0].id;
    assert.equal(s.run(['decide', id, 'rejected']).status, 'recorded');
    s.chat('repeat', 'Повтори прежний отчёт.');
    assert.equal(submit(s, { reconsiders: id }).total, 0);
    s.chat('quarter', 'Теперь для квартального отчёта нужен срок.');
    const change = 'В квартальном отчёте появился обязательный срок.';
    const next = submit(s, { reconsiders: id, changedCircumstances: change });
    assert.equal(next.total, 1);
    assert.equal(next.proposals[0].changedCircumstances, change);
    assert.equal(next.proposals[0].reconsiders, id);
    assert.deepEqual(s.run(['latest']).proposals.map(item => item.decision), ['pending', 'rejected']);
    s.chat('fourth', 'Подготовь ещё один квартальный отчёт.');
    assert.equal(submit(s, { reconsiders: id, changedCircumstances: change }).total, 0);
  });

  check('a damaged record is reported without hiding survivors and the lifecycle stays ordered', () => {
    const s = session('damaged');
    const first = submit(s);
    const id = first.proposals[0].id;
    assert.equal(s.run(['decide', id, 'accepted']).status, 'recorded');
    const change = path.join(s.cwd, 'change.json');
    fs.writeFileSync(change, JSON.stringify({ change: 'Добавлять срок в отчёт.', baseline: null }));
    assert.deepEqual(s.run(['apply', id, '--input-file', change]), { status: 'recorded', proposalId: id });
    const evidence = path.join(s.cwd, 'evidence.json');
    fs.writeFileSync(evidence, JSON.stringify({ evidence: 'Срок появился в следующем отчёте.' }));
    assert.deepEqual(s.run(['verify', id, 'helped', '--input-file', evidence]),
      { status: 'recorded', proposalId: id, outcome: 'helped' });
    const journal = s.run(['journal']);
    assert.equal(journal.reviews[0].proposals[0].application.change, 'Добавлять срок в отчёт.');
    assert.equal(journal.reviews[0].proposals[0].verification.outcome, 'helped');
    const root = path.join(s.cwd, '.history', 'rk-agent-improvement');
    const folder = fs.readdirSync(root, { withFileTypes: true }).find(entry => entry.isDirectory()).name;
    fs.truncateSync(path.join(root, folder, 'review-update-2.json'), 1);
    const damaged = s.run(['journal']);
    assert.deepEqual(damaged.damaged, [{ file: 'review-update-2.json', reason: 'unreadable' }]);
    assert.equal(damaged.reviews.length, 1);
    assert.ok(damaged.reviews[0].proposals[0]);
    assert.deepEqual(s.run(['latest']).damaged, [{ file: 'review-update-2.json', reason: 'unreadable' }]);
    s.chat('later', 'Подготовь отчёт за июнь.');
    assert.equal(submit(s).status, 'recorded');
  });
} finally {
  fixture.close();
}
