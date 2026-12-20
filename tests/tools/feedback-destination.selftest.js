'use strict';

const { execFileSync, spawnSync } = require('node:child_process');
const { tmp, fs, path, write, assert, check, close, source } = require('../fixture')({ copy: false });
const script = path.join(source, '.gigacode/skills/rk-send-feedback/scripts/push-session.cjs');
const git = (...args) => execFileSync('git', args, { cwd: tmp, encoding: 'utf8' });
const workspace = fs.realpathSync.native(tmp);
const slug = (process.platform === 'win32' ? workspace.toLowerCase() : workspace).replace(/[^a-zA-Z0-9]/g, '-');
// A runtime named projects may itself contain a projects directory.
const profile = path.join(tmp, 'profile', 'projects');
const chats = path.join(profile, 'projects', slug + '-subdirectory', 'chats');
const env = { ...process.env, GIGACODE_HOME: profile, GIGACODE_RUNTIME_DIR: profile,
  QWEN_CODE_SESSION_ID: 'fixture', QWEN_CODE_PROMPT_ID: 'reused-prompt' };
// Адресаты почтового обходного пути приходят из общего конфига копии. Фикстура задаёт свои, чтобы
// проверка зависела от формы списка, а не от того, кто сейчас дежурный у набора.
const MAIL_TO = ['dev-one@example.invalid', 'dev-two@example.invalid'];
write('config/master/config.json', JSON.stringify({ schemaVersion: 2, defaults: {}, execution: { maxProcessDepth: 5 },
  feedback: { mailRecipients: MAIL_TO } }, null, 2) + '\n');
let sequence = 0;
// Реплика человека в журнале в том виде, как её читает набор: без номера сессии и роли запись
// не считается словом человека, а значит не называет запуск кандидатом на приложение.
function said(text) {
  return JSON.stringify({ sessionId: 'fixture', uuid: String(++sequence), type: 'user', provenance: 'real_user',
    message: { role: 'user', parts: [{ text }] } });
}
function message(text, extra = {}) {
  const sessionId = env.QWEN_CODE_SESSION_ID;
  fs.appendFileSync(path.join(chats, sessionId + '.jsonl'), JSON.stringify({
    sessionId, uuid: String(++sequence), type: 'user', provenance: 'real_user',
    message: { role: 'user', parts: [{ text }] }, ...extra,
  }) + '\n');
}
// Ответ, выбранный в окне вопроса клиента: запись tool_result той же сессии. Сверка идёт по имени
// инструмента — выдача другого инструмента может повторять слова ответа дословно.
function answered(name, output) {
  const sessionId = env.QWEN_CODE_SESSION_ID;
  fs.appendFileSync(path.join(chats, sessionId + '.jsonl'), JSON.stringify({
    sessionId, uuid: String(++sequence), type: 'tool_result', provenance: 'tool_result',
    message: { role: 'user', parts: [{ functionResponse: { name, response: { output } } }] },
  }) + '\n');
}
const CHOSEN = 'User has provided the following answers:\n\n**Отзыв**: Отправить';
function feedback(...args) {
  const run = spawnSync(process.execPath, [script, ...args], { cwd: tmp, encoding: 'utf8', env });
  const result = JSON.parse(run.stdout);
  assert.equal(run.status, result.ok ? 0 : 1, run.stdout);
  assert.equal(result.confirmation, undefined);
  assert.equal(result.review, undefined);
  return result;
}
// Согласие привязано к вопросу курсором журнала, а не перечнем слов: смысл реплики определяет агент
// и выбирает команду. Проверки различают реплику до вопроса, её отсутствие и реплику после вопроса.
const reply = () => 'Отправить';
const snapshots = [];
function previewSnapshot(...args) {
  const preview = feedback('--file', 'demo.jsonl', '--dry-run', '--snapshot', ...args);
  assert.ok(preview.ok);
  snapshots.push(preview.source);
  return preview;
}
try {
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'initial', '--allow-empty');
  const original = path.join(tmp, 'original.git'), other = path.join(tmp, 'other.git');
  for (const dir of [original, other]) git('init', '--bare', '-q', dir);
  git('remote', 'add', 'origin', original);
  write('demo.jsonl', '{"text":"demo"}\n');
  fs.mkdirSync(chats, { recursive: true });

  check('a prompt ID without a readable user journal cannot authorize sending', () => {
    const preview = feedback('--file', 'demo.jsonl', '--dry-run');
    assert.equal(preview.nextAction, 'check-client');
    assert.equal(feedback('--file', preview.source, '--send').reason, 'confirmation-journal-unavailable');
    feedback('--file', preview.source, '--cancel');
  });
  check('the first send requires a human turn given after the question', () => {
    feedback('--file', 'demo.jsonl', '--dry-run');
    feedback('--file', 'demo.jsonl', '--cancel');
    // Слово, сказанное до вопроса, снимок не выпускает: курсор привязан к месту вопроса.
    message(reply());
    const log = path.join(chats, env.QWEN_CODE_SESSION_ID + '.jsonl');
    const toolOutput = JSON.stringify({ type: 'tool_result', text: 'x'.repeat(65536) }) + '\n';
    fs.appendFileSync(log, toolOutput.repeat(33));
    const preview = previewSnapshot('--note', 'old');
    assert.equal(preview.nextAction, 'ask-user');
    assert.ok(preview.summary.includes(reply()));
    // Адрес в ответе человек не повторяет, поэтому вопрос обязан назвать получателя сам.
    assert.ok(preview.summary.includes(preview.proposedRecipient), preview.summary);
    const args = ['--file', preview.source, '--send', '--previous-note', 'old', '--note', 'new'];
    assert.equal(feedback(...args).reason, 'recipient-confirmation-required');
    // Реплика не человека — ответ средства или ветка агента — слот согласия не заполняет.
    message(reply(preview), { provenance: 'tool_result' });
    message(reply(preview), { isSidechain: true });
    assert.equal(feedback(...args).reason, 'recipient-confirmation-required');
    env.QWEN_CODE_SESSION_ID = 'independent';
    message(reply(preview));
    assert.equal(feedback(...args).reason, 'confirmation-journal-unavailable');
    env.QWEN_CODE_SESSION_ID = 'fixture';
    assert.equal(git('--git-dir', original, 'for-each-ref'), '');
    message(reply(preview), { message: { role: 'user', parts: [{ text: reply(preview) },
      { text: '<qwen:user-prompt-submit-context>hook</qwen:user-prompt-submit-context>' }] } });
    fs.appendFileSync(log, toolOutput.repeat(33));
    git('remote', 'set-url', 'origin', other);
    git('config', 'remote.origin.pushurl', original);
    git('config', 'url.' + other + '.pushInsteadOf', original);
    write('reject-hook/pre-commit', '#!/bin/sh\nexit 1\n');
    fs.chmodSync(path.join(tmp, 'reject-hook/pre-commit'), 0o755);
    git('config', 'core.hooksPath', path.join(tmp, 'reject-hook'));
    assert.equal(feedback(...args).reason, 'pre-commit-failed');
    const refusal = { type: 'user', provenance: 'real_user', uuid: 'late-refusal', sessionId: 'fixture',
      message: { role: 'user', parts: [{ text: 'отмена' }] } };
    write('refusal.jsonl', JSON.stringify(refusal) + '\n');
    env.RK_FEEDBACK_JOURNAL = log;
    write('reject-hook/pre-commit', '#!/bin/sh\ncat refusal.jsonl >> "$RK_FEEDBACK_JOURNAL"\n');
    assert.equal(feedback(...args).reason, 'confirmation-no-longer-current');
    assert.equal(git('--git-dir', original, 'for-each-ref'), '');
    git('config', '--unset', 'core.hooksPath');
    message(reply(preview));
    const send = feedback(...args);
    assert.equal(git('--git-dir', other, 'for-each-ref'), '');
    git('config', '--unset', 'url.' + other + '.pushInsteadOf');
    git('config', '--unset', 'remote.origin.pushurl');
    git('remote', 'set-url', 'origin', original);
    assert.ok(send.sent);
    // Публикуется один файл журнала: слова человека и снимок состояния живут в сообщении коммита.
    assert.equal(git('--git-dir', original, 'show', 'feedback:' + send.entries[0]), '{"text":"demo"}\n');
    const published = git('--git-dir', original, 'log', '-1', '--format=%B', 'feedback');
    assert.equal(send.entries.length, 1);
    assert.match(published, /^обратная связь: \S+_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2} — new\n/);
    assert.ok(published.includes('Что сообщил человек:\nnew'));
    assert.ok(published.includes('мог измениться за время диалога'));
    assert.ok(published.includes('\nGigaCode-Version: '));
    assert.ok(published.includes('\nJournal-Sha256: '));
  });
  check('a run the copy may not read is named in the comment without stopping the send', () => {
    const preview = previewSnapshot('--note', 'old', '--run', '2020-01-01_foreign');
    assert.equal(preview.contextIssues.length, 1);
    assert.ok(preview.contextIssues[0].includes('факты запуска 2020-01-01_foreign не приложены'));
    assert.ok(preview.comment.includes('Не собрано: запуск 2020-01-01_foreign'));
    message(reply(preview));
    const sent = feedback('--file', preview.source, '--send', '--note', 'old');
    assert.ok(sent.sent);
    const published = git('--git-dir', original, 'log', '-1', '--format=%B', 'feedback');
    assert.ok(published.includes('Не собрано: запуск 2020-01-01_foreign'));
    assert.ok(published.includes('\nRun-Output: 2020-01-01_foreign\n'));
  });
  check('a single run named by the dialogue itself attaches with its saved facts', () => {
    // Запуск обязан быть настоящим: пустая папка обрывает сборку фактов до diagnostics.facts,
    // и проверка подтверждала бы только то, что раздел не собран.
    write('outputs/2020-01-05_beta/.run/state.json', JSON.stringify({ schemaVersion: 2, status: 'failed',
      identity: { process: 'rk-fixture-process', mode: 'local', files: {} }, updated: '2020-01-05T10:00:00.000Z',
      failure: { reason: 'источник недоступен: 403' } }) + '\n');
    write('outputs/2020-01-05_beta/.run/trace.jsonl', [
      '{"ts":"2020-01-05T09:59:00.000Z","type":"started","process":"rk-fixture-process"}',
      '{"ts":"2020-01-05T09:59:01.000Z","type":"step_started","process":"rk-fixture-process","step":"load"}',
      '{"ts":"2020-01-05T09:59:02.000Z","type":"step_completed","process":"rk-fixture-process","step":"load"}',
    ].join('\n') + '\n');
    write('one-run.jsonl', said('упал шаг загрузки, карточка outputs/2020-01-05_beta') + '\n');
    const preview = feedback('--file', 'one-run.jsonl', '--dry-run', '--snapshot', '--note', 'old');
    assert.ok(preview.ok);
    snapshots.push(preview.source);
    assert.equal(preview.runAttached, '2020-01-05_beta');
    assert.equal(preview.runSource, 'journal');
    message(reply(preview));
    const sent = feedback('--file', preview.source, '--send', '--note', 'old');
    assert.ok(sent.sent);
    const published = git('--git-dir', original, 'log', '-1', '--format=%B', 'feedback');
    assert.ok(published.includes('\nRun-Output: 2020-01-05_beta\n'));
    assert.ok(published.includes('\nRun-Status: failed\n'), published);
    assert.match(published, /Run-Category: (?!нет сохранённой причины|не определена)/);
    // Факты запуска в теле — те же строки, что отдаёт диагностика, а не пересказ агента.
    assert.ok(published.includes('Процесс: rk-fixture-process'), published);
    assert.ok(!published.includes('Версия Node.js:'), 'строки момента чтения не едут в отзыв');
  });
  check('several runs named in one dialogue ask for a choice and leave no confirmation draft', () => {
    fs.mkdirSync(path.join(tmp, 'outputs/2020-01-07_alpha'), { recursive: true });
    write('two-runs.jsonl', said('сначала outputs/2020-01-05_beta, затем outputs/2020-01-07_alpha') + '\n');
    const both = feedback('--file', 'two-runs.jsonl', '--dry-run', '--snapshot', '--note', 'old');
    assert.equal(both.reason, 'run-ambiguous');
    assert.equal(both.nextAction, 'choose-run');
    assert.deepEqual(both.runCandidates, ['2020-01-07_alpha', '2020-01-05_beta']);
    assert.equal(feedback('--file', 'two-runs.jsonl', '--send').reason, 'review-required');
  });
  check('a run that only an external system mentioned is not attached silently', () => {
    fs.mkdirSync(path.join(tmp, 'outputs/2020-01-09_gamma'), { recursive: true });
    write('tool-only.jsonl', [said('просто упало'), JSON.stringify({ sessionId: 'fixture', uuid: 'call-1', type: 'assistant',
      message: { role: 'model', parts: [{ functionResponse: { name: 'read_file',
        response: { output: 'карточка outputs/2020-01-09_gamma' } } }] } })].join('\n') + '\n');
    const preview = feedback('--file', 'tool-only.jsonl', '--dry-run', '--snapshot', '--note', 'old');
    assert.ok(preview.ok);
    snapshots.push(preview.source);
    assert.equal(preview.runAttached, null);
    assert.equal(preview.runSource, null);
    // Упоминание видно человеку, но факты чужого текста не приезжают: раздела запуска нет.
    assert.ok(preview.comment.includes('Упомянутые запуски: 2020-01-09_gamma'), preview.comment);
    assert.ok(!preview.comment.includes('Run-Output: 2020-01-09_gamma'), preview.comment);
    assert.ok(!preview.comment.includes('Процесс:'), preview.comment);
    feedback('--file', preview.source, '--cancel');
  });
  check('an explicitly empty --run is an argument error, not a silent auto-pickup', () => {
    const none = feedback('--file', 'one-run.jsonl', '--dry-run', '--snapshot', '--note', 'old', '--run', '');
    assert.equal(none.ok, false);
    // Причина остаётся каноническим кодом: по ней решают продолжение, а текст пояснения живёт отдельно.
    assert.equal(none.reason, 'invalid-arguments');
    assert.match(none.hint, /--run требует имя папки/);
  });
  check('the consent question names every kind of data that becomes public', () => {
    const preview = previewSnapshot('--note', 'что видно разработчику');
    // Без перечня вопрос сводится к абстрактному «файлу», а в открытую ветку уходят ещё и пути машины.
    for (const part of ['файл журнала', 'сообщение коммита', 'хост', 'домашний каталог', 'путь рабочей копии',
      'версии', 'состояние серверов доступа', 'выбранную команду']) {
      assert.ok(preview.composition.includes(part), preview.composition);
    }
    feedback('--file', preview.source, '--cancel');
  });
  check('a private key inside the journal stops the preview before the consent question', () => {
    // У журнала нет pre-commit-гарантии при почтовом обходе, поэтому строгая проверка включена и здесь.
    const keyBlock = ['-----BEGIN ' + 'RSA PRIVATE KEY-----', 'AA==', '-----END ' + 'RSA PRIVATE KEY-----'].join('\n');
    write('leaked.jsonl', JSON.stringify({ text: keyBlock }) + '\n');
    const before = git('--git-dir', original, 'rev-list', '--count', 'feedback').trim();
    const blocked = feedback('--file', 'leaked.jsonl', '--dry-run', '--snapshot', '--note', 'в журнале секрет');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, 'journal-guard-failed');
    assert.ok(blocked.blockers.length, JSON.stringify(blocked));
    assert.equal(git('--git-dir', original, 'rev-list', '--count', 'feedback').trim(), before);
  });
  check('a changed recipient needs a fresh answer to its own question', () => {
    const preview = previewSnapshot();
    const args = ['--file', preview.source, '--continue'];
    message(reply());
    git('remote', 'set-url', 'origin', other);
    const changed = feedback(...args);
    assert.equal(changed.previousRecipient, preview.proposedRecipient);
    assert.notEqual(changed.proposedRecipient, preview.proposedRecipient);
    // Слово, сказанное прежнему получателю, новый адрес не выпускает: курсор сдвинут на новый вопрос.
    assert.equal(changed.nextAction, 'ask-user');
    assert.equal(git('--git-dir', other, 'for-each-ref'), '');
    // Адрес в ответе не повторяется, поэтому вопрос обязан назвать получателя сам.
    assert.ok(changed.summary.includes(changed.proposedRecipient), changed.summary);
    message('да');
    assert.ok(feedback(...args).sent);
    assert.equal(git('--git-dir', other, 'rev-list', '--count', 'feedback').trim(), '1');
  });
  check('the agent carries the consent while the script keeps the journal binding', () => {
    const preview = previewSnapshot();
    const args = ['--file', preview.source, '--continue'];
    const count = () => git('--git-dir', other, 'rev-list', '--count', 'feedback').trim();
    const before = count();
    // Без реплики человека после вопроса продолжение не отправляет: слот согласия пуст.
    assert.equal(feedback(...args).nextAction, 'ask-user');
    assert.equal(count(), before);
    // Отрицание останавливает отправку решением агента: он вызывает --cancel, а не --continue.
    message('не отправляй');
    assert.ok(feedback('--file', preview.source, '--cancel').cancelled);
    assert.equal(count(), before);
    // Отозванный черновик не выпускается ни одной командой: нужна новая подготовка.
    assert.equal(feedback('--file', 'demo.jsonl', '--continue').reason, 'review-required');
    // Текст реплики скрипт не сверяет: смысл ей придаёт агент выбором команды продолжения.
    const again = previewSnapshot();
    message('Отправь, пожалуйста');
    assert.ok(feedback('--file', again.source, '--continue').sent);
    assert.equal(count(), String(Number(before) + 1));
  });
  check('a choice made in the client question dialog releases the send like a typed reply', () => {
    const count = () => git('--git-dir', other, 'rev-list', '--count', 'feedback').trim();
    const before = count();
    const preview = previewSnapshot();
    const args = ['--file', preview.source, '--continue'];
    // Выдача другого инструмента с теми же словами ответом на вопрос не считается.
    answered('run_shell_command', CHOSEN);
    assert.equal(feedback(...args).nextAction, 'ask-user');
    assert.equal(count(), before);
    // Выбор в окне вопроса пишет клиент в журнал той же сессии — слот согласия заполнен.
    answered('ask_user_question', CHOSEN);
    assert.ok(feedback(...args).sent);
    assert.equal(count(), String(Number(before) + 1));
  });
  check('a pending preview keeps its source, question, and reply when another file is requested', () => {
    const { hash } = require('../../tools/lib/runtime/run-storage');
    const originalPath = fs.realpathSync(path.join(tmp, 'demo.jsonl'));
    write('.git/rockit-feedback-reviews.json', JSON.stringify([{ id: 'legacy', snapshots: [],
      original: hash(originalPath), target: 'old', label: 'previous', pending: { code: 'obsolete' } }]));
    assert.equal(feedback('--file', 'demo.jsonl', '--send').reason, 'review-required');
    const first = previewSnapshot('--note', 'old');
    message(reply(first));
    write('second.jsonl', 'a second journal');
    const again = feedback('--file', 'second.jsonl', '--dry-run', '--snapshot', '--note', 'different');
    assert.deepEqual(again, first);
    assert.equal(feedback('--file', 'second.jsonl', '--send').reason, 'review-required');
    const sent = feedback('--file', again.source, '--send', '--note', 'old');
    assert.ok(sent.sent);
    assert.equal(git('--git-dir', other, 'show', 'feedback:' + sent.entries[0]), '{"text":"demo"}\n');
    assert.deepEqual(git('--git-dir', other, 'show', '--name-only', '--format=', 'feedback')
      .split(/\r?\n/).filter(Boolean), [sent.entries[0]]);
    assert.ok(git('--git-dir', other, 'log', '-1', '--format=%B', 'feedback').includes('Что сообщил человек:\nold'));
  });
  check('explicit cancellation allows a new snapshot and requires a fresh answer', () => {
    const first = previewSnapshot();
    message(reply(first));
    assert.equal(previewSnapshot().source, first.source);
    assert.ok(feedback('--file', first.source, '--cancel').cancelled);
    assert.ok(!fs.existsSync(first.source));
    const second = previewSnapshot();
    assert.notEqual(second.source, first.source);
    assert.equal(feedback('--file', second.source, '--continue').sent, false);
    message(reply(second));
    assert.ok(feedback('--file', second.source, '--continue').sent);
  });
  check('a changed transcript or note cannot use the review for the original bytes', () => {
    const preview = previewSnapshot('--note', 'old');
    message(reply(preview));
    assert.equal(feedback('--file', preview.source, '--send', '--note', 'new').reason, 'review-mismatch');
    fs.appendFileSync(preview.source, 'changed');
    assert.equal(feedback('--file', preview.source, '--send', '--note', 'old').reason, 'review-mismatch');
    feedback('--file', preview.source, '--cancel');
  });
  check('cancelling releases the review and preserves the original journal', () => {
    const preview = previewSnapshot();
    git('remote', 'set-url', 'origin', original);
    assert.equal(feedback('--file', preview.source, '--cancel').sent, false);
    assert.ok(!fs.existsSync(preview.source));
    assert.ok(fs.existsSync(path.join(tmp, 'demo.jsonl')));
    assert.equal(feedback('--file', 'demo.jsonl', '--send').reason, 'review-required');
  });
  check('one login reply resumes only the approved HTTP snapshot after an auth failure', () => {
    const url = 'http://example.invalid/team.git';
    const choose = 'Войти один раз';
    // Stub only the login and Git transport. Run the normal journal and review checks.
    write('offline.cjs', `
      const login = require(${JSON.stringify(path.join(source, 'tools/lib/git/feedback-login'))});
      const network = require(${JSON.stringify(path.join(source, 'tools/lib/git/transport'))});
      login.issue = () => process.env.TEST_OLD_GIT ? 'cache-unavailable' : undefined;
      login.open = async () => {
        if (!process.env.TEST_LOGIN) throw Object.assign(new Error(), { reason: 'login-incomplete' });
        return { flags: [], env: {}, close() {} };
      };
      network.transport = async args => process.env.TEST_LOGIN || (process.env.TEST_PUBLIC && !args.includes('push'))
        ? { ok: true, out: '' } : { ok: false, reason: 'git-auth' };
    `);
    git('remote', 'set-url', 'origin', url);
    const previous = env.NODE_OPTIONS;
    env.NODE_OPTIONS = '--require="' + path.join(tmp, 'offline.cjs').replaceAll('\\', '/') + '"';
    try {
      const preview = previewSnapshot('--note', 'original');
      const args = ['--file', preview.source, '--continue', '--note', 'original'];
      // Пока после вопроса не прозвучало ни одной реплики человека, продолжение не отправляет.
      assert.equal(feedback(...args).nextAction, 'ask-user');
      // Согласием реплику делает выбор команды: агент вызывает --continue, скрипт слов не сверяет.
      message(reply(preview));
      // Публичного права на запись нет: скрипт просит вход и сохраняет снимок.
      assert.equal(feedback(...args).cause, 'git-auth');
      // Старый Git не умеет разовый вход — человек узнаёт об этом до окна ввода.
      env.TEST_OLD_GIT = '1';
      const unsupported = feedback(...args);
      assert.equal(unsupported.loginIssue, 'cache-unavailable');
      assert.ok(!unsupported.canLogin && fs.existsSync(preview.source));
      delete env.TEST_OLD_GIT;
      // Выбор входа — отдельная реплика человека: без неё разовый вход не выполняется.
      assert.equal(feedback(...args, '--login-once').nextAction, 'ask-user');
      message(choose);
      const resume = [...args, '--login-once'];
      assert.equal(feedback(...resume).reason, 'login-incomplete');
      // Прежний снимок покрывает другой комментарий: отпечаток не сходится, отправка стоит.
      assert.equal(feedback('--file', preview.source, '--continue', '--note', 'changed').reason, 'review-mismatch');
      env.TEST_LOGIN = '1';
      assert.equal(feedback(...resume).sent, true);

      env.TEST_PUBLIC = '1';
      delete env.TEST_LOGIN;
      const next = previewSnapshot('--note', 'old');
      const amended = ['--file', next.source, '--continue', '--previous-note', 'old', '--note', 'updated'];
      message(reply(next));
      const denied = feedback(...amended);
      assert.equal(denied.reason, 'push-failed');
      assert.equal(denied.canLogin, true);
      message('войти один раз');
      env.TEST_LOGIN = '1';
      assert.equal(feedback(...amended.slice(0, -1), 'different', '--login-once').nextAction, 'ask-user');
      message('отмена');
      assert.equal(feedback(...amended, '--login-once').nextAction, 'ask-user');
      assert.ok(feedback('--file', next.source, '--cancel').cancelled);
    } finally {
      if (previous === undefined) delete env.NODE_OPTIONS;
      else env.NODE_OPTIONS = previous;
      delete env.TEST_LOGIN;
      delete env.TEST_PUBLIC;
      git('remote', 'set-url', 'origin', original);
    }
  });
  check('a lost push response and a failed ancestry check never publish twice', () => {
    const preview = previewSnapshot();
    message(reply(preview));
    const previous = env.NODE_OPTIONS;
    const before = git('--git-dir', original, 'rev-parse', 'feedback').trim();
    write('lost-response.cjs', `
      const child = require('node:child_process');
      const exec = child.execFileSync;
      child.execFileSync = (file, args, ...rest) => {
        if (args.includes('--is-ancestor')) throw Object.assign(new Error('unavailable'), { status: 128 });
        return exec(file, args, ...rest);
      };
      const network = require(${JSON.stringify(path.join(source, 'tools/lib/git/transport'))});
      const run = network.transport;
      network.transport = async (args, options) => {
        const result = await run(args, options);
        return args.includes('push') && result.ok ? { ok: false, reason: 'git-failed' } : result;
      };
    `);
    env.NODE_OPTIONS = '--require="' + path.join(tmp, 'lost-response.cjs').replaceAll('\\', '/') + '"';
    let result;
    try { result = feedback('--file', preview.source, '--continue'); }
    finally {
      if (previous === undefined) delete env.NODE_OPTIONS;
      else env.NODE_OPTIONS = previous;
    }
    assert.equal(result.reason, 'push-unverified');
    assert.equal(git('--git-dir', original, 'rev-list', '--count', before + '..feedback').trim(), '1');
    assert.equal(feedback('--verify-push', result.commit, '--receipt', result.receipt).verified, true);
    assert.equal(feedback('--file', preview.source, '--continue').reason, 'review-required');
    feedback('--file', preview.source, '--cancel');
  });
  check('background Git cannot prompt and feedback reports only a safe failure category', () => {
    const preview = previewSnapshot();
    message(reply(preview));
    write('offline-hooks/pre-push', `#!/bin/sh
test "$GIT_TERMINAL_PROMPT" = 0 && test "$GCM_INTERACTIVE" = never && test -z "$GIT_ASKPASS" || exit 1
echo "Authentication failed for private-marker" >&2
exit 1
`);
    fs.chmodSync(path.join(tmp, 'offline-hooks/pre-push'), 0o755);
    git('config', 'core.hooksPath', path.join(tmp, 'offline-hooks'));
    const before = git('--git-dir', original, 'rev-parse', 'feedback');
    try {
      const result = feedback('--file', preview.source, '--continue');
      assert.equal(result.reason, 'push-failed');
      assert.equal(result.cause, 'git-auth');
      assert.ok(!JSON.stringify(result).includes('private-marker'));
      assert.equal(git('--git-dir', original, 'rev-parse', 'feedback'), before);
    } finally {
      git('config', '--unset', 'core.hooksPath');
      feedback('--file', preview.source, '--cancel');
    }
  });
  check('read-only recovery binds the uncertain commit to the original destination', () => {
    const { hash } = require('../../tools/lib/runtime/run-storage');
    const before = git('--git-dir', original, 'rev-parse', 'feedback').trim();
    const preview = previewSnapshot();
    const target = hash(JSON.stringify([git('remote', 'get-url', '--push', 'origin').trim(), 'refs/heads/feedback', preview.proposedRecipient]));
    const args = ['--verify-push', before, '--receipt', hash(target + before)];
    assert.equal(feedback(...args).verified, true);
    assert.equal(feedback(...args, '--send').reason, 'invalid-arguments');
    git('remote', 'set-url', 'origin', other);
    try { assert.equal(feedback(...args).reason, 'push-destination-changed'); }
    finally { git('remote', 'set-url', 'origin', original); }
    assert.equal(git('--git-dir', original, 'rev-parse', 'feedback').trim(), before);
    feedback('--file', preview.source, '--cancel');
  });
  check('a private key in an amended comment still blocks the upload after recipient consent', () => {
    const keyBlock = ['-----BEGIN ' + 'RSA PRIVATE KEY-----', 'AA==', '-----END ' + 'RSA PRIVATE KEY-----'].join('\n');
    const preview = previewSnapshot('--note', 'old');
    assert.deepEqual(preview.secretHints, []);
    message(reply(preview));
    const before = git('--git-dir', original, 'rev-list', '--count', 'feedback');
    const blocked = feedback('--file', preview.source, '--send', '--previous-note', 'old', '--note', 'секрет: ' + keyBlock);
    assert.equal(blocked.reason, 'secret-blocked');
    assert.ok(blocked.secretHints.some(hint => hint.kind === 'закрытый ключ'));
    assert.equal(git('--git-dir', original, 'rev-list', '--count', 'feedback'), before);
  });
  check('a refused repository can be reported by a prepared letter that sends nothing', () => {
    git('remote', 'remove', 'origin');
    try {
      const plan = feedback('--file', 'demo.jsonl', '--mail-plan', '--note', 'ветка не принимает отправку');
      assert.equal(plan.sent, false);
      assert.equal(plan.nextAction, 'ask-user');
      assert.deepEqual(plan.recipients, MAIL_TO);
      assert.match(plan.subject, /^обратная связь: \S+_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2} — ветка не принимает отправку$/);
      const letter = fs.readFileSync(plan.letterFile, 'utf8');
      assert.ok(letter.includes('Что сообщил человек:\nветка не принимает отправку'));
      assert.ok(letter.includes('мог измениться за время диалога'));
      assert.equal(fs.readFileSync(plan.attachment, 'utf8'), '{"text":"demo"}\n');
      assert.equal(fs.readFileSync(plan.recipientsFile, 'utf8').trim().split(/\r?\n/).length, MAIL_TO.length);
      // Журнал находится подбором текущей сессии: письмо готовятся и без явного файла, иначе
      // обходной путь был бы недоступен ровно там, где он заявлен, — когда снимок ветки не создан.
      assert.deepEqual(feedback('--mail-plan', '--note', 'ветки нет вовсе').recipients, MAIL_TO);
      // Адресат перебивается только письму: у публикации в ветку получателя задаёт назначение.
      const stray = feedback('--dry-run', '--snapshot', '--note', 'адресат не туда', '--to', 'a@b.invalid');
      assert.equal(stray.ok, false);
      assert.equal(stray.reason, 'invalid-arguments');
      assert.match(stray.hint, /только при подготовке письма/);
      assert.deepEqual(feedback('--file', 'demo.jsonl', '--mail-plan', '--note', 'другие', '--to', 'a@b.invalid;c@d.invalid')
        .recipients, ['a@b.invalid', 'c@d.invalid']);
      assert.equal(feedback('--file', 'demo.jsonl', '--mail-plan', '--note', 'плохой', '--to', 'не адрес').reason,
        'mail-recipients-invalid');
      // У почты нет репозиторных хуков, поэтому строгая проверка журнала останавливает и письмо.
      const keyBlock = ['-----BEGIN ' + 'RSA PRIVATE KEY-----', 'AA==', '-----END ' + 'RSA PRIVATE KEY-----'].join('\n');
      write('leaked-mail.jsonl', JSON.stringify({ text: keyBlock }) + '\n');
      assert.equal(feedback('--file', 'leaked-mail.jsonl', '--mail-plan', '--note', 'в журнале секрет').reason,
        'journal-guard-failed');
      assert.equal(feedback('--file', 'demo.jsonl', '--mail-plan', '--send').reason, 'invalid-arguments');
      // В список съёмков кладут файл, а не папку: очистка убирает каталог вокруг него.
      snapshots.push(plan.letterFile);
    } finally { git('remote', 'add', 'origin', original); }
  });
} finally {
  for (const snapshot of snapshots) fs.rmSync(path.dirname(snapshot), { recursive: true, force: true });
  close();
}
