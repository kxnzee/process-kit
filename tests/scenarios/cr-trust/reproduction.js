'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const fixture = require('../../fixture');
const makeHost = require('../../trusted-integration');
const controller = require('../../../tools/lib/runtime/run-journal');

const processName = 'my-cr-trust-probe';
const actionName = 'my-cr-comment';
const issue = 'CRTEST-42';
const demoCase = `processes/${processName}/demo/applied.json`;
const ctx = fixture({ prefix: 'rk-cr-trust-' });
const { tmp, write } = ctx;
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
let ledger;
function cli(args, spec) {
  const env = { ...process.env, NODE_OPTIONS: '--require=' + JSON.stringify(path.join(__dirname, 'host-preload.js')) };
  delete env.RK_TEST_LEDGER;
  if (ledger) env.RK_TEST_LEDGER = ledger;
  const result = spawnSync(process.execPath, ['tools/kit.js', ...args], {
    cwd: tmp, env, encoding: 'utf8', input: JSON.stringify(spec), timeout: 30000
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || 'CLI failed');
  return JSON.parse(result.stdout);
}
const run = (op, spec) => cli(['run', op, '--full', '--stdin'], spec);
const definition = (op, spec = {}) => cli(['definition', op, '--stdin'], { process: processName, ...spec });
const next = output => run('next', { output });
const state = output => read(path.join(tmp, 'outputs', output, '.run/state.json'));
const start = (mode, extra = {}) => run('start', { process: processName, mode, slug: 'сверка', ...extra }).output;

function prepare() {
  git(tmp, 'init', '-b', 'my');
  write('config/my/config.json', JSON.stringify({ schemaVersion: 2, teamId: null,
    profile: { name: 'CR test', email: 'cr@example.invalid' }, storage: { mode: 'local' },
    taskStores: [], codeStores: [], defaults: {}, preferences: {} }));
  const dir = path.join(tmp, 'actions', actionName);
  fs.mkdirSync(path.join(dir, 'contracts'), { recursive: true });
  fs.copyFileSync(path.join(tmp, 'actions/example/contracts/result.json'), path.join(dir, 'contracts/result.json'));
  write(`actions/${actionName}/ACTION.md`, `---
name: ${actionName}
description: Записать синтетический комментарий CR в тесте канала доверия
kind: act
adapter: none
consumes:
  artifacts: []
  params: [text]
  literalParams: [text]
produces:
  comment: Квитанция тестовой записи
contracts:
  comment: contracts/result.json
---
# Тестовый комментарий
Запись имитирует локальная фикстура. Передать текст отчёта по тестовой задаче CRTEST-42.
`);
  write(`processes/${processName}/PROCESS.md`, fs.readFileSync(path.join(__dirname, 'route.md'), 'utf8'));
  write(demoCase, JSON.stringify({ effects: { 'apply-outcome': [{ outcome: 'applied', content: { text: 'demo receipt' } }] } }));
}

// Save a fixed report as a model response. This test begins after the business validation of the CR.
function review(output, target) {
  const report = next(output);
  assert.equal(report.spec.step, 'report');
  run('begin', report.spec);
  const model = next(output);
  assert.match(model.params.text, /CRTEST-42.*email разработки и email сопровождения/);
  const content = { text: model.params.text };
  run('save', { ...model.save, content });
  const dir = path.join(tmp, 'outputs', output, '.run');
  assert.deepEqual(read(path.join(dir, state(output).artifacts['cr-report'])), content);
  const gate = next(output);
  assert.equal(gate.operation, 'choose');
  run('choose', { ...gate.spec, target, decision: target === 'end' ? 'Завершить отчётом' : 'Записать результат в CRTEST-42' });
}
function finish(output) {
  assert.equal(next(output).operation, 'finish');
  assert.equal(run('finish', { output, resultName: 'result.json' }).status, 'completed');
}

// Independent simulated Jira. An acknowledged write and the later lookup use the same attempt ID.
// No provider, network, CLI command or agent-supplied JSON can issue a real receipt here.
function reconciliation(outcome) {
  const host = makeHost();
  const output = controller.start(tmp, { process: processName, mode: 'live', slug: 'сверка' }, host.environment).output;
  review(output, 'apply-outcome');
  const ledger = path.join(tmp, 'mock-jira-' + state(output).identity.runId + '.json');
  fs.writeFileSync(ledger, '[]');
  let visible = false;
  const calls = [];
  function post(pending, delivered) {
    calls.push(pending.id);
    if (delivered) {
      const comments = read(ledger);
      comments.push({ attemptId: pending.id, issue, text: pending.params.text });
      fs.writeFileSync(ledger, JSON.stringify(comments));
    }
    throw new Error('test: response lost');
  }
  function lookup(request) {
    const found = read(ledger).some(row => row.attemptId === request.attemptId);
    return host.receipt(request, visible ? (found ? 'applied' : 'not-applied') : 'unknown');
  }
  const op = (command, spec) => controller.operation(tmp, command, spec, host.environment);
  function approve() {
    const card = next(output);
    assert.equal(card.operation, 'approval-required');
    assert.match(card.params.text, /CRTEST-42/);
    return op('begin', { ...card.spec, approval: host.receipt(card.approvalRequest) }).pending;
  }
  const first = approve();
  const runId = state(output).identity.runId;
  assert.throws(() => post(first, outcome === 'applied'), /response lost/);
  const card = run('recover', { output });
  assert.equal(card.operation, 'reconcile');
  assert.equal(card.attemptId, first.id);
  assert.equal(card.effectRequest.runId, runId);
  const saved = state(output);
  const traceFile = path.join(tmp, 'outputs', output, '.run/trace.jsonl');
  const trace = fs.readFileSync(traceFile, 'utf8');
  const unverified = { ...card.save, content: { text: issue }, effect: { status: 'applied', reference: 'со слов агента' } };
  assert.throws(() => run('save', unverified), /verifyEffect/);
  assert.throws(() => op('save', unverified), /adapter receipt/);
  assert.throws(() => op('retry', { ...card.spec, effect: lookup(card.effectRequest) }), /не подтвердила/);
  assert.throws(() => op('save', { ...card.save, content: { text: issue }, effect: lookup(card.effectRequest) }), /не подтвердила/);
  assert.deepEqual(state(output), saved);
  assert.equal(fs.readFileSync(traceFile, 'utf8'), trace);
  visible = true;
  let current = card;
  if (outcome === 'not-applied') {
    op('retry', { ...card.spec, effect: lookup(card.effectRequest) });
    const retry = approve();
    assert.notEqual(retry.id, first.id);
    assert.throws(() => post(retry, true), /response lost/);
    current = run('recover', { output });
    assert.equal(current.attemptId, retry.id);
  }
  op('save', { ...current.save, content: { text: issue }, effect: lookup(current.effectRequest) });
  finish(output);
  assert.equal(state(output).identity.runId, runId);
  assert.deepEqual(calls, outcome === 'applied' ? [first.id] : [first.id, current.attemptId]);
  assert.deepEqual(read(ledger), [{ attemptId: current.attemptId, issue, text: first.params.text }]);
}

// The public CLI obtains every decision from a separate process, including after a lost response.
function connected(outcome) {
  const output = start('live');
  review(output, 'apply-outcome');
  const before = next(output);
  const grant = { runId: state(output).identity.runId, text: before.params.text,
    consent: 'approved', effects: {} };
  ledger = path.join(tmp, 'host-' + grant.runId + '.json');
  const update = () => fs.writeFileSync(ledger, JSON.stringify(grant));
  try {
    update();
    if (outcome === 'not-applied') {
      grant.consent = 'consent-required'; update();
      assert.equal(next(output).recovery.code, 'act-consent-required');
      grant.consent = 'approved'; update();
      const card = next(output);
      assert.equal(card.operation, 'begin');
      grant.consent = 'denied'; update();
      assert.equal(next(output).recovery.code, 'act-denied');
      assert.throws(() => run('begin', card.spec), /не подтвердила/);
      assert.equal(state(output).pending, null);
      grant.consent = 'approved'; update();
    }
    const first = run('begin', next(output).spec).pending;
    const active = state(output);
    const calls = [first.id];
    const comments = [];
    const content = { text: 'CRTEST-42/comment-1' };
    if (outcome === 'applied') comments.push(first.id);
    // Empty search and connection loss both leave the result unknown.
    for (const flags of [{ offline: true }, { invalid: true }, {}]) {
      Object.assign(grant, { offline: false, invalid: false }, flags); update();
      const pending = run('recover', { output });
      assert.equal(pending.operation, 'reconcile');
      assert.equal(pending.attemptId, first.id);
      assert.equal(read(pending.previousArtifactFile).text, grant.text);
      assert.deepEqual(state(output), active);
    }
    grant.effects[first.id] = { outcome, content }; update();
    let result = next(output);
    if (outcome === 'not-applied') {
      assert.equal(result.operation, 'retry');
      delete grant.effects[first.id]; update();
      assert.throws(() => run('retry', result.spec), /не подтвердила/);
      assert.equal(state(output).pending.id, first.id);
      grant.effects[first.id] = { outcome }; update();
      run('retry', next(output).spec);
      const second = run('begin', next(output).spec).pending;
      assert.notEqual(first.id, second.id);
      calls.push(second.id);
      comments.push(second.id);
      grant.effects[second.id] = { outcome: 'applied', content }; update();
      result = run('recover', { output });
    }
    assert.equal(result.operation, 'save');
    assert.throws(() => run('save', { ...result.spec, content: { text: 'wrong' } }), /не подтвердила/);
    run('save', result.spec);
    finish(output);
    assert.equal(state(output).identity.runId, grant.runId);
    assert.deepEqual(read(path.join(tmp, 'outputs', output, 'result.json')), content);
    assert.equal(calls.length, outcome === 'applied' ? 1 : 2);
    assert.deepEqual(comments, [result.spec.attemptId]);
  } finally { ledger = undefined; }
}

function ownership() {
  const clean = fixture({ copy: false, prefix: 'rk-cr-ownership-' });
  try {
    const files = ['tools/kit.js', 'docs/architecture.md'];
    for (const file of files) clean.write(file, 'original fixture\n');
    git(clean.tmp, 'init', '-b', 'my');
    git(clean.tmp, 'add', '--', ...files);
    git(clean.tmp, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgSign=false', 'commit', '-m', 'fixture baseline');
    git(clean.tmp, 'update-ref', 'refs/remotes/origin/master', 'HEAD');
    const args = ['check', '--root', clean.tmp, '--only', 'levels', '--json'];
    const baseline = cli(args);
    assert.deepEqual(baseline.issues.filter(row => row.level === 'E'), []);
    for (const file of files) clean.write(file, 'changed fixture\n');
    const result = spawnSync(process.execPath, ['tools/kit.js', ...args], { cwd: tmp, encoding: 'utf8', timeout: 30000 });
    assert.equal(result.status, 1, result.stderr);
    const errors = JSON.parse(result.stdout).issues.filter(row => files.includes(row.file));
    assert.deepEqual(errors.map(row => row.file).sort(), files.sort());
    assert.ok(errors.every(row => /унаследованный файл изменён/.test(row.msg)));
  } finally { clean.close(); }
}

try {
  prepare();
  const readiness = cli(['check', '--process', processName, '--demo', '--json']);
  assert.deepEqual(readiness.issues.filter(row => row.level === 'E'), []);
  assert.equal(cli(['entities', processName, 'demo']).ready, true);
  assert.equal(definition('validate').status, 'validated');
  assert.throws(() => start('live'), /не опубликовано/);
  assert.throws(() => definition('publish'), /Сначала definition test/);
  assert.equal(definition('status').status, 'validated');
  const reports = [];
  for (let i = 0; i < 3; i++) {
    const output = start('demo', { definitionTest: true });
    review(output, 'end');
    finish(output);
    reports.push(output);
  }
  assert.throws(() => definition('test', { outputs: reports }), /Не проверена ветка.*apply-outcome/);
  assert.equal(definition('status').status, 'validated');
  console.log('PASS 1 — validated blocks normal start; three report-only demos leave apply-outcome uncovered');

  const blocked = start('demo', { definitionTest: true });
  review(blocked, 'apply-outcome');
  const gate = next(blocked);
  assert.equal(gate.operation, 'approval-required');
  assert.equal(gate.verificationAvailable, false);
  assert.throws(() => run('begin', gate.spec), /verifyApproval/);
  assert.equal(state(blocked).pending, null);
  const writeDemo = start('demo', { definitionTest: true, demoCase });
  review(writeDemo, 'apply-outcome');
  const simulated = next(writeDemo);
  assert.equal(simulated.operation, 'execute');
  run('execute', simulated.spec);
  finish(writeDemo);
  const trace = fs.readFileSync(path.join(tmp, 'outputs', writeDemo, '.run/trace.jsonl'), 'utf8');
  assert.ok(trace.trim().split('\n').map(JSON.parse).some(row =>
    row.type === 'step_completed' && row.step === 'apply-outcome' && row.effect?.verification === 'simulated'));
  assert.equal(definition('test', { outputs: [reports[0], writeDemo] }).status, 'tested');
  const publication = definition('publish');
  assert.equal(publication.status, 'published');
  assert.equal(publication.scope, 'local/demo');
  console.log('PASS 2 — demo without an act fixture blocks; simulated apply-outcome plus report branch permits publication');

  assert.throws(() => start('live', { demoCase }), /demoCase доступен только/);
  const live = start('live');
  review(live, 'apply-outcome');
  const liveCard = next(live);
  assert.equal(liveCard.operation, 'approval-required');
  assert.equal(liveCard.verificationAvailable, false);
  assert.throws(() => run('begin', { ...liveCard.spec, approval: 'Да, запиши в CRTEST-42' }), /verifyApproval/);
  assert.equal(run('recover', { output: live }).operation, 'approval-required');
  assert.equal(state(live).pending, null);
  console.log('PASS 3 — published admits live; the report and user choice survive; the CLI still lacks verifyApproval');
  reconciliation('applied');
  console.log('PASS 4 — lost response after write: unknown preserves attempt, applied finishes with one comment');
  reconciliation('not-applied');
  console.log('PASS 5 — confirmed absence permits a fresh attempt, one comment, same Run');
  ownership();
  console.log('PASS 6 — check reports inherited tools/ and docs/ edits on the personal branch');
  connected('applied');
  connected('not-applied');
  console.log('PASS 7–8 — public CLI uses the host, preserves unknown outcomes and reconciles without a human');
} finally { ctx.close(); }
