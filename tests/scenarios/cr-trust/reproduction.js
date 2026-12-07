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
function cli(args, spec) {
  const result = spawnSync(process.execPath, ['tools/kit.js', ...args], {
    cwd: tmp, encoding: 'utf8', input: JSON.stringify(spec), timeout: 30000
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
description: Записать синтетический комментарий CR для проверки согласия и восстановления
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

function conversationApproval(card) {
  return { source: 'conversation', requestId: card.approvalRequest.id, outcome: 'approved' };
}

function mcpEffect(card, outcome, reference) {
  return { source: 'mcp', requestId: card.effectRequest.id, outcome, reference };
}

function reconcileThroughCli(outcome) {
  const output = start('live');
  review(output, 'apply-outcome');
  const gate = next(output);
  const grant = conversationApproval(gate);
  const runId = state(output).identity.runId;
  assert.equal(gate.operation, 'approval-required');
  assert.match(gate.params.text, /CRTEST-42/);
  assert.throws(() => run('begin', gate.spec), /явное согласие/);
  assert.throws(() => run('begin', { ...gate.spec, approval: { ...grant, outcome: 'denied' } }), /явное согласие/);
  assert.throws(() => run('begin', { ...gate.spec, confirmed: true }), /confirmed/);
  assert.throws(() => run('begin', { ...gate.spec, approval: 'Да' }), /явное согласие/);
  assert.equal(state(output).pending, null);

  const otherOutput = start('live');
  review(otherOutput, 'apply-outcome');
  const otherGate = next(otherOutput);
  assert.throws(() => run('begin', { ...otherGate.spec, approval: grant }), /явное согласие/);
  assert.equal(state(otherOutput).pending, null);

  const first = run('begin', { ...gate.spec, approval: grant }).pending;
  const active = state(output);
  assert.equal(first.approval.verification, 'conversation-recorded');
  assert.deepEqual(first.params, gate.approvalRequest.params);
  assert.throws(() => run('begin', { ...gate.spec, approval: grant }), /текущего шага/);
  const calls = [];
  const comments = new Map();
  function post(pending, delivered) {
    calls.push(pending.id);
    if (delivered) comments.set(pending.id, { id: 'comment-1', text: pending.params.text });
  }
  post(first, outcome === 'applied');

  let card = run('recover', { output });
  assert.equal(card.operation, 'reconcile');
  assert.equal(card.attemptId, first.id);
  assert.equal(card.effectRequest.runId, runId);
  assert.deepEqual(card.effectRequest.adapter, gate.approvalRequest.adapter);
  assert.equal(read(card.previousArtifactFile).text, gate.params.text);
  const traceFile = path.join(tmp, 'outputs', output, '.run/trace.jsonl');
  const originalTrace = fs.readFileSync(traceFile, 'utf8');
  assert.throws(() => run('retry', card.spec), /подтверждение MCP/);
  assert.throws(() => run('retry', { ...card.spec, effect: mcpEffect(card, 'unknown', 'timeout') }), /подтверждение MCP/);
  assert.throws(() => run('fail', { output, reason: 'Исход неизвестен' }), /подтверждение MCP/);
  assert.throws(() => run('save', { ...card.save, content: { text: issue } }), /подтверждение MCP/);
  assert.deepEqual(state(output), active);
  assert.equal(fs.readFileSync(traceFile, 'utf8'), originalTrace);

  if (outcome === 'not-applied') {
    assert.equal(comments.has(card.attemptId), false);
    const notApplied = mcpEffect(card, 'not-applied', 'mock-jira/definitive-rejection');
    run('retry', { ...card.spec, effect: notApplied });
    const retryGate = next(output);
    assert.throws(() => run('begin', { ...retryGate.spec, approval: grant }), /явное согласие/);
    const second = run('begin', { ...retryGate.spec, approval: conversationApproval(retryGate) }).pending;
    assert.notEqual(first.id, second.id);
    post(second, true);
    card = run('recover', { output });
    assert.equal(card.attemptId, second.id);
    assert.throws(() => run('retry', { ...card.spec, effect: notApplied }), /подтверждение MCP/);
  }

  const comment = comments.get(card.attemptId);
  assert.match(comment.text, /CRTEST-42/);
  const effect = mcpEffect(card, 'applied', 'mock-jira/' + comment.id);
  const content = { text: issue + '/' + comment.id };
  assert.throws(() => run('save', { ...card.save, content, effect: { ...effect, requestId: gate.approvalRequest.id } }), /подтверждение MCP/);
  const runtime = 'tools/lib/integrations/gigacode-run.js';
  const originalRuntime = fs.readFileSync(path.join(tmp, runtime));
  const pendingBeforeUpgrade = state(output);
  try {
    write(runtime, Buffer.concat([originalRuntime, Buffer.from('\n// simulate an update\n')]));
    assert.throws(() => run('recover', { output }), /Изменён вход: .*совместимую копию/);
    assert.deepEqual(state(output), pendingBeforeUpgrade);
  } finally { write(runtime, originalRuntime); }
  assert.equal(run('recover', { output }).attemptId, card.attemptId);
  run('save', { ...card.save, content, effect });
  finish(output);
  assert.equal(state(output).identity.runId, runId);
  assert.deepEqual(read(path.join(tmp, 'outputs', output, 'result.json')), content);
  assert.equal(calls.length, outcome === 'applied' ? 1 : 2);
  assert.deepEqual([...comments.keys()], [card.spec.attemptId]);
  const trace = fs.readFileSync(traceFile, 'utf8').trim().split('\n').map(JSON.parse);
  const completed = trace.find(row => row.type === 'step_completed' && row.id === card.attemptId);
  assert.equal(completed.effect.verification, 'agent-observed');
  assert.equal(completed.effect.reference, effect.reference);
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
  review(live, 'end');
  finish(live);
  assert.equal(state(live).pending, null);
  console.log('PASS 3 — published report-only live run completes without a write');
  reconciliation('applied');
  console.log('PASS 4 — lost response after write: unknown preserves attempt, applied finishes with one comment');
  reconciliation('not-applied');
  console.log('PASS 5 — confirmed absence permits a fresh attempt, one comment, same Run');
  ownership();
  console.log('PASS 6 — check reports inherited tools/ and docs/ edits on the personal branch');
  reconcileThroughCli('applied');
  reconcileThroughCli('not-applied');
  console.log('PASS 7–8 — public CLI binds dialogue consent and MCP results, blocks duplicates and preserves pending on upgrade');
} finally { ctx.close(); }
