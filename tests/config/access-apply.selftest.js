'use strict';

const { execFileSync, spawnSync } = require('node:child_process');
const { tmp, fs, path, write, assert, check, close, source } = require('../fixture')();
const { projectKey } = require('../../tools/lib/integrations/client-servers');
const alias = 'jira-sigma-alias';
const url = 'https://jira.example.invalid';
const profile = { schemaVersion: 2, teamId: null, profile: { name: 'Test', email: 'test@example.invalid' },
  storage: { mode: 'local' }, preferences: { addressAs: 'Test' }, mcpNames: {} };
const settings = { permissions: { allow: ['read'] }, mcpServers: {
  'rk-jira': { httpUrl: url }, unrelated: { httpUrl: 'https://other.invalid' }
} };
const mine = 'config/my/config.json';
const project = '.gigacode/settings.json';
const read = file => fs.readFileSync(path.join(tmp, file), 'utf8');
const env = { ...process.env, QWEN_CODE_MCP_APPROVALS_PATH: path.join(tmp, 'approvals.json'), GIGACODE_HOME: path.join(tmp, 'fictional-profile') };
delete env.QWEN_CODE_SESSION_ID;
delete env.QWEN_CODE_PROMPT_ID;
function call(...extra) {
  return JSON.parse(execFileSync(process.execPath, [path.join(source, 'tools/kit.js'), 'access', 'apply',
    '--service', alias, '--cli', path.join(tmp, 'cli.js'), ...extra], { cwd: tmp, env, encoding: 'utf8' }));
}
function reset(names = {}, stores = []) {
  write(project, JSON.stringify(settings));
  write(mine, JSON.stringify({ ...profile, mcpNames: names, taskStores: stores }));
}
function list(...ready) {
  write('mcp.txt', ['rk-jira', 'one', 'two', 'three'].map(name =>
    ready.includes(name) ? '✓ ' + name + ': Connected' : '✗ ' + name + ': Disconnected').join('\n'));
}
try {
  execFileSync('git', ['init', '-q', '-b', 'my'], { cwd: tmp });
  write('cli.js', "if(process.argv.slice(2).join(' ')!=='mcp list')process.exit(2);process.stdout.write(require('node:fs').readFileSync('mcp.txt'));");
  const announced = (...names) => write('fictional-profile/settings.json', JSON.stringify({ mcpServers: Object.fromEntries(
    names.map(name => [name, { env: { JIRA_URL: url, AUX_URL: 'https://' + name + '.invalid' } }])) }));
  check('a removed project section leaves a choice only within the selected client endpoint', () => {
    reset({ [alias]: 'one' });
    write(project, JSON.stringify({ mcpServers: {} }));
    const endpoint = { env: { JIRA_URL: url } };
    const client = (one) => write('fictional-profile/settings.json', JSON.stringify({
      mcpServers: { one, two: endpoint, three: { env: { JIRA_URL: 'https://delta.invalid' } } }
    }));
    client(endpoint);
    list('two', 'three');
    const before = [read(mine), read(project)];
    const answer = call();
    assert.equal(answer.nextAction, 'ask-user');
    assert.deepEqual(answer.choices, ['two']);
    assert.equal(call('--select', 'three').nextAction, 'refresh');
    client({ env: { JIRA_URL: url, AUX_URL: 'https://delta.invalid' } });
    assert.ok(!call().choices?.length);
    assert.deepEqual([read(mine), read(project)], before);
    client(endpoint);
    assert.equal(call('--select', 'two').configuredServer, 'two');
    assert.equal(JSON.parse(read(mine)).mcpNames[alias], 'two');
  });
  announced('one', 'two', 'three');
  check('a working default wins even with a single ready alternative; no file changes', () => {
    reset(); list('rk-jira', 'one');
    const before = [read(mine), read(project)];
    assert.equal(call().decision, 'оставить сервер поставки');
    assert.deepEqual([read(mine), read(project)], before);
  });
  const initEnv = { ...env, GIGACODE_HOME: path.join(tmp, 'init-profile') };
  const init = () => JSON.parse(execFileSync(process.execPath, [path.join(source, 'tools/kit.js'),
    'access', 'apply', '--init', '--cli', 'init-cli.js'], { cwd: tmp, env: initEnv, encoding: 'utf8' }));
  write('init-cli.js', "require('node:fs').appendFileSync('calls.txt',process.argv.slice(2).join(' ')+'\\n');require('./cli.js');");
  const initClient = servers => write('init-profile/settings.json', JSON.stringify({ mcpServers: servers }));
  check('init reuses personal servers in one list call and backs up only unused defaults together', () => {
    const wiki = { httpUrl: 'https://wiki.example.invalid' };
    const mail = { httpUrl: 'https://mail.example.invalid' };
    const extra = { 'rk-confluence': wiki, 'rk-email': mail };
    reset({}, [{ id: 'desk', mcpServer: 'rk-jira' }]);
    write(project, JSON.stringify({ ...settings, mcpServers: { ...settings.mcpServers, ...extra } }));
    initClient({ one: { httpUrl: url }, wiki, mail });
    write('mcp.txt', ['rk-jira', 'one', 'rk-confluence', 'wiki', 'mail'].map(name => '✓ ' + name + ': Connected').join('\n'));
    const result = init();
    assert.equal(read('calls.txt'), 'mcp list\n');
    assert.deepEqual(result.bindingsWritten, { [alias]: 'one', 'confluence-sigma-alias': 'wiki', 'mail-alias': 'mail' });
    assert.equal(result.services.find(item => item.service === alias).inSession, true);
    assert.deepEqual(JSON.parse(read(mine)).mcpNames, result.bindingsWritten);
    assert.deepEqual(JSON.parse(read(result.backup)), { mcpServers: extra });
    assert.deepEqual(JSON.parse(read(project)), settings);
    const before = [read(mine), read(project)], again = init();
    assert.deepEqual(again.bindingsWritten, {});
    assert.deepEqual(again.removedSections, []);
    assert.deepEqual([read(mine), read(project)], before);
  });
  check('init keeps a working default until the personal server is ready', () => {
    initClient({ one: { httpUrl: url } });
    for (const output of ['✓ rk-jira: Connected\n✗ one: Disconnected', '✓ rk-jira: Connected']) {
      reset();
      write('mcp.txt', output);
      write('calls.txt', '');
      const before = [read(mine), read(project)];
      const result = init();
      assert.equal(read('calls.txt'), 'mcp list\n');
      assert.equal(result.nextAction, 'finish-setup');
      assert.deepEqual(result.bindingsWritten, {});
      assert.deepEqual(result.removedSections, []);
      assert.equal(result.backup, undefined);
      const jira = result.services.find(item => item.service === alias);
      assert.equal(jira.server, 'rk-jira');
      assert.equal(jira.inSession, true);
      assert.deepEqual([read(mine), read(project)], before);
    }
    list('rk-jira', 'one');
    const retry = init();
    assert.deepEqual(retry.bindingsWritten, { [alias]: 'one' });
    assert.deepEqual(retry.removedSections, ['rk-jira']);
  });
  check('init preserves an existing binding and defers cleanup while only the default is ready', () => {
    initClient({ one: { httpUrl: url } });
    reset({ [alias]: 'one' });
    list('rk-jira');
    const before = [read(mine), read(project)];
    assert.deepEqual(init().removedSections, []);
    assert.deepEqual([read(mine), read(project)], before);
    list('rk-jira', 'one');
    assert.deepEqual(init().removedSections, ['rk-jira']);
    assert.equal(read(mine), before[0]);
  });
  check('init binds a unique personal server before startup when the default is not ready', () => {
    initClient({ one: { httpUrl: url } });
    for (const output of ['✗ rk-jira: Disconnected\n✗ one: Disconnected', '● rk-jira: Pending approval', '']) {
      reset();
      write('mcp.txt', output);
      write('calls.txt', '');
      const result = init();
      assert.equal(read('calls.txt'), 'mcp list\n');
      assert.equal(result.nextAction, 'finish-setup');
      assert.deepEqual(result.bindingsWritten, { [alias]: 'one' });
      assert.deepEqual(JSON.parse(read(mine)).mcpNames, result.bindingsWritten);
      const jira = result.services.find(item => item.service === alias);
      assert.equal(jira.server, 'one');
      assert.equal(jira.inSession, false);
      assert.deepEqual(result.removedSections, ['rk-jira']);
      assert.deepEqual(JSON.parse(read(result.backup)), { mcpServers: { 'rk-jira': settings.mcpServers['rk-jira'] } });
      assert.deepEqual(JSON.parse(read(project)), { permissions: settings.permissions, mcpServers: { unrelated: settings.mcpServers.unrelated } });
    }
  });
  check('init stops on an unrecognized client response even with one declared match', () => {
    reset();
    initClient({ one: { httpUrl: url } });
    write('mcp.txt', 'status unavailable');
    const prior = [read(mine), read(project)];
    const result = init();
    assert.equal(result.nextAction, 'check-client');
    assert.equal(result.listReason, 'unrecognized-list');
    assert.deepEqual([read(mine), read(project)], prior);
  });
  check('init does not replace or clean up a project server with unknown status', () => {
    initClient({ one: { httpUrl: url } });
    for (const names of [{}, { [alias]: 'one' }]) {
      for (const output of ['● rk-jira: Unknown\n✗ one: Disconnected', '? rk-jira: Connected\n✗ one: Disconnected',
        '⚠ rk-jira: Unknown\n✗ one: Disconnected', '❌ rk-jira: Unknown\n✗ one: Disconnected',
        '• ● "rk-jira": Unknown\n✗ one: Disconnected',
        '✗ one: Disconnected\n• ● rk-jira: Unknown', '✗ rk-jira: Connected\n✗ one: Disconnected', '✗ rk-jira: Unknown\n✗ one: Disconnected',
        '✗ one: Disconnected\n  rk-jira Unknown', 'rk-jira [Unknown]\n✗ one: Disconnected',
        '✗ one: Disconnected\n  rk-jira: 503', '✗ one: Disconnected\n• rk-jira: Unknown', '✗ one: Disconnected\n  rk-jira: Unknown']) {
        reset(names);
        write('mcp.txt', output);
        const before = [read(mine), read(project)];
        const result = init();
        assert.equal(result.nextAction, 'check-client');
        assert.equal(result.listReason, 'unknown-server-status');
        assert.match(result.summary, /статус MCP-сервера/);
        assert.deepEqual(result.bindingsWritten, {});
        assert.deepEqual(result.removedSections, []);
        assert.equal(result.backup, undefined);
        assert.deepEqual([read(mine), read(project)], before);
      }
    }
  });
  check('init leaves ambiguous and previously selected connections unchanged', () => {
    initClient({ one: { httpUrl: url }, two: { httpUrl: url } });
    for (const [names, ready] of [[{}, ['one', 'two']], [{}, ['one']], [{}, []], [{ [alias]: 'three' }, ['one']]]) {
      reset(names); list('rk-jira', ...ready);
      const prior = [read(mine), read(project)];
      assert.deepEqual(init().bindingsWritten, {});
      assert.deepEqual([read(mine), read(project)], prior);
    }
  });
  check('init keeps both project servers when endpoint evidence conflicts', () => {
    reset();
    const delta = 'https://delta.example.invalid';
    write(project, JSON.stringify({ mcpServers: { 'rk-jira': { httpUrl: url }, 'rk-jira-delta': { httpUrl: delta } } }));
    const prior = [read(mine), read(project)];
    for (const [one, status] of [
      [{ httpUrl: url }, 'Connected\n  transport: http\n  url: ' + delta],
      [{ httpUrl: url }, delta + ' (http) - Connected'],
      [{ httpUrl: url }, 'https://other.invalid (http) - Connected'],
      [{ env: { SIGMA_URL: url, DELTA_URL: delta } }, 'Connected']
    ]) {
      initClient({ one });
      write('mcp.txt', '✓ rk-jira: Connected\n✓ rk-jira-delta: Connected\n✓ one: ' + status);
      assert.deepEqual(init().bindingsWritten, {});
      assert.deepEqual([read(mine), read(project)], prior);
    }
  });
  check('service rejects a conflicting live endpoint and distinguishes accounts at the same URL', () => {
    reset();
    const before = [read(mine), read(project)];
    write('fictional-profile/settings.json', JSON.stringify({ mcpServers: { one: { httpUrl: url } } }));
    write('mcp.txt', '✓ one: https://delta.example.invalid (http) - Connected');
    for (const args of [[], ['--select', 'one'], ['--list', 'mcp.txt']]) {
      const blocked = call(...args);
      assert.equal(blocked.nextAction, 'check-profile');
      assert.equal(blocked.server, null);
      assert.deepEqual([read(mine), read(project)], before);
    }
    write('fictional-profile/settings.json', JSON.stringify({ mcpServers: { one: { httpUrl: url }, two: { httpUrl: url } } }));
    list('one', 'two');
    const choice = call();
    assert.equal(choice.nextAction, 'ask-user');
    assert.deepEqual(choice.choices, ['one', 'two']);
    assert.deepEqual([read(mine), read(project)], before);
    assert.equal(call('--select', 'two').bindingWritten, 'two');
  });
  check('placeholder names are never bound or offered even on explicit selection', () => {
    reset(); announced('tOdO-jira'); initClient({ 'tOdO-jira': { httpUrl: url } });
    write('mcp.txt', '✗ rk-jira: Disconnected\n✓ tOdO-jira: Connected');
    const before = [read(mine), read(project)];
    assert.deepEqual(init().bindingsWritten, {});
    for (const result of [call(), call('--select', 'tOdO-jira'), call('--list', 'mcp.txt')]) {
      assert.equal(result.bindingWritten, null);
      assert.deepEqual(result.choices, []);
      assert.deepEqual(result.removedSections, []);
      assert.deepEqual([read(mine), read(project)], before);
    }
    announced('tOdO-jira', 'one');
    write('mcp.txt', read('mcp.txt') + '\n✓ one: Connected');
    assert.equal(call().bindingWritten, 'one');
  });
  check('a repeated client row cannot redirect a project candidate to another address', () => {
    reset(); announced();
    const first = '✓ unrelated: Connected', second = '✓ unrelated: ' + url + ' (http) - Connected';
    const before = [read(mine), read(project)];
    for (const pair of [[first, second], [second, first]]) {
      write('mcp.txt', ['✗ rk-jira: Disconnected', ...pair].join('\n'));
      assert.equal(call().bindingWritten, null);
      assert.deepEqual([read(mine), read(project)], before);
    }
  });
  check('a second row cannot turn a project script into an HTTP replacement', () => {
    reset(); announced();
    write(project, JSON.stringify({ mcpServers: { 'rk-jira': { httpUrl: url },
      'rk-email': { command: 'node', args: ['.gigacode/mcp/mcp-email/dist/index.js'] } } }));
    const before = [read(mine), read(project)];
    write('mcp.txt', '✗ rk-jira: Disconnected\n✓ rk-email: Connected\n✓ rk-email: ' + url + ' (http) - Connected');
    assert.equal(call().bindingWritten, null);
    assert.deepEqual([read(mine), read(project)], before);
  });
  check('init does not switch accounts when a repeated row conflicts with the first profile', () => {
    reset(); initClient({ one: { httpUrl: url }, two: { httpUrl: url } });
    const before = [read(mine), read(project)];
    write('mcp.txt', '✗ rk-jira: Disconnected\n✓ one: Connected\n✓ one: https://other.invalid (http) - Connected\n✓ two: Connected');
    assert.deepEqual(init().bindingsWritten, {});
    assert.deepEqual([read(mine), read(project)], before);
  });
  check('conflicting addresses and approval outside the project stop changes before writing', () => {
    announced('one'); initClient({ one: { httpUrl: url } });
    const first = '✓ one: ' + url + ' (http) - Connected', second = '✓ one: https://other.invalid (http) - Connected';
    for (const rows of [[first, second], [second, first], [first, '  httpUrl: https://other.invalid'],
      [second, '  httpUrl: ' + url], ['● one: Pending approval']]) {
      reset();
      write('mcp.txt', ['✗ rk-jira: Disconnected', ...rows].join('\n'));
      const before = [read(mine), read(project)];
      for (const result of [init(), call(), call('--list', 'mcp.txt')]) {
        assert.equal(result.nextAction, 'check-client');
        const conflict = rows.length > 1;
        assert.equal(result.listReason, conflict ? 'conflicting-addresses' : 'unknown-server-status');
        assert.match(result.summary, conflict ? /разные адреса/ : /статус MCP-сервера/);
        assert.doesNotMatch(result.summary, /https?:|invalid/);
        assert.equal(result.approvalNeeded, undefined);
        assert.equal(result.backup, undefined);
        assert.deepEqual(result.removedSections, []);
      }
      assert.deepEqual([read(mine), read(project)], before);
    }
  });
  check('a quoted unknown server keeps its own diagnostic despite unrelated conflicting addresses', () => {
    reset(); announced('one');
    const before = [read(mine), read(project)];
    for (const prefix of ['', '✓ other: https://a.invalid (http) - Connected\n  httpUrl: https://b.invalid\n✗ rk-jira: Disconnected\n✓ one: Connected\n']) {
      write('mcp.txt', prefix + '• ● "rk-jira": Unknown');
      const result = call('--list', 'mcp.txt', '--reply');
      assert.equal(result.nextAction, 'check-client');
      assert.equal(result.listReason, 'unknown-server-status');
      assert.deepEqual([read(mine), read(project)], before);
    }
  });
  check('an ambiguous account does not make another account the automatic choice', () => {
    reset(); announced('one', 'two');
    const before = [read(mine), read(project)];
    write('mcp.txt', ['✗ rk-jira: Disconnected', '✓ one: ' + url + ' (http) - Connected',
      '✓ one: https://other.invalid (http) - Connected', '✓ two: Connected'].join('\n'));
    assert.equal(call().nextAction, 'check-client');
    announced('two');
    assert.equal(call().nextAction, 'check-client');
    initClient({ two: { httpUrl: url } });
    for (const pair of [['• ● one: ' + url + ' (http) - Unknown', '✓ two: Connected'],
      ['✓ two: Connected', '• ● one: ' + url + ' (http) - Unknown']]) {
      write('mcp.txt', ['✗ rk-jira: Disconnected', ...pair].join('\n'));
      assert.equal(call().nextAction, 'check-client');
      assert.equal(init().nextAction, 'check-client');
    }
    for (const pair of [[url, 'https://other.invalid'], ['https://other.invalid', url]]) {
      write('mcp.txt', ['✗ rk-jira: Disconnected', '✓ one: ' + pair.join(', ') + ' (http) - Connected', '✓ two: Connected'].join('\n'));
      assert.equal(call().nextAction, 'check-client');
      assert.equal(init().nextAction, 'check-client');
    }
    const part = '• ● one: Unknown\n  url: ' + url, rest = '✗ rk-jira: Disconnected\n✓ two: Connected';
    for (const pair of [[part, rest], [rest, part]]) {
      write('mcp.txt', pair.join('\n'));
      assert.equal(call().nextAction, 'check-client');
      assert.equal(init().nextAction, 'check-client');
    }
    assert.deepEqual([read(mine), read(project)], before);
  });
  check('an unrelated unknown server with the same script and a different URL does not block binding', () => {
    reset();
    const local = address => ({ command: 'node', args: ['bridge.js'], env: { JIRA_URL: address } });
    write(project, JSON.stringify({ mcpServers: { 'rk-jira': local(url) } }));
    write('fictional-profile/settings.json', JSON.stringify({ mcpServers: { one: local(url), two: local('https://other.invalid') } }));
    const before = [read(mine), read(project)];
    for (const script of ['other.js', 'bridge.js.bak']) {
      write('mcp.txt', '✗ rk-jira: Disconnected\n✓ one: node ' + script + ' (stdio) - Connected\n● two: Unknown');
      assert.equal(call().bindingWritten, null);
      assert.deepEqual([read(mine), read(project)], before);
    }
    write('mcp.txt', '✗ rk-jira: Disconnected\n✓ one: ' + url + ' (http) - Connected');
    assert.equal(call().bindingWritten, null);
    assert.deepEqual([read(mine), read(project)], before);
    write('mcp.txt', '✗ rk-jira: Disconnected\n✓ one: Connected\n● two: Unknown');
    assert.equal(call().bindingWritten, 'one');
  });
  check('conflicting command paths prevent automatic choice of a second script-only account', () => {
    reset();
    const script = '.gigacode/mcp/mcp-email/dist/index.js', mail = { command: 'node', args: [script] };
    write(project, JSON.stringify({ mcpServers: { 'rk-email': mail } }));
    initClient({ two: mail });
    write('mcp.txt', ['✗ rk-email: Disconnected', '✓ one: node ' + script + ' (stdio) - Connected',
      '✓ one: node other.js (stdio) - Connected', '✓ two: Connected'].join('\n'));
    const before = [read(mine), read(project)];
    assert.equal(init().nextAction, 'check-client');
    initClient({ one: mail, two: mail });
    write('mcp.txt', '✓ rk-email: Connected\n✓ one: node other.js (stdio) - Connected\n✓ two: Connected');
    assert.equal(init().nextAction, 'check-client');
    const remote = '✓ one: https://other.invalid (http) - Connected';
    for (const pair of [[remote, '✓ one: Connected'], ['✓ one: Connected', remote]]) {
      write('mcp.txt', ['✗ rk-email: Disconnected', ...pair, '✓ two: Connected'].join('\n'));
      assert.equal(init().nextAction, 'check-client');
      assert.deepEqual([read(mine), read(project)], before);
    }
    initClient({ one: mail });
    write('mcp.txt', '✗ rk-email: Disconnected\n✓ one: Connected\n  transport: http');
    assert.deepEqual(init().bindingsWritten, {});
    assert.deepEqual([read(mine), read(project)], before);
  });
  check('conflicting states or an unknown replacement prevent changes in both modes', () => {
    announced('one'); initClient({ one: { httpUrl: url } });
    for (const output of ['✗ rk-jira: Disconnected\n✓ rk-jira: Connected', '✓ rk-jira: Connected\n✗ rk-jira: Disconnected',
      '✓ rk-jira: https://other.invalid (http) - Connected\n✗ one: Disconnected',
      '● rk-jira (http) - Unknown\n✗ one: Disconnected',
      '● rk-jira - Unknown\n✗ one: Disconnected', '✗ rk-jira: Disconnected\n? rk-jira: Connected', '✗ rk-jira: Disconnected\n● one: Unknown']) {
      reset(); write('mcp.txt', output);
      const before = [read(mine), read(project)];
      assert.equal(init().nextAction, 'check-client');
      assert.equal(call('--list', 'mcp.txt').nextAction, 'check-client');
      assert.deepEqual([read(mine), read(project)], before);
    }
  });
  check('unrecognized choices are checked before asking the user', () => {
    reset(); announced('one', 'two');
    write('mcp.txt', '✗ rk-jira: Disconnected\n● one: Unknown\n✗ two: Disconnected');
    const before = [read(mine), read(project)];
    for (const result of [call(), call('--select', 'one')]) {
      assert.equal(result.nextAction, 'check-client');
      assert.deepEqual(result.choices, []);
    }
    assert.deepEqual([read(mine), read(project)], before);
  });
  check('a tool count in the details does not override the status of a server named tools', () => {
    reset({ [alias]: 'tools' }); announced('tools');
    write('mcp.txt', '✓ tools: Connected\n✓ other: Connected\n  tools: 12');
    assert.equal(call('--list', 'mcp.txt').server, 'tools');
  });
  function snapshotStatus() {
    return JSON.parse(execFileSync(process.execPath, [path.join(source, 'tools/kit.js'),
      'access', 'status', '--list', 'mcp.txt', '--json'], { cwd: tmp, env, encoding: 'utf8' }));
  }
  check('a snapshot does not recommend cleanup with an unknown replacement', () => {
    reset(); announced('one');
    write('mcp.txt', '✗ rk-jira: Disconnected\n● one: Unknown');
    const status = snapshotStatus();
    assert.equal(status.services.find(row => row.service === alias).decision, 'проверить статус клиента');
    assert.deepEqual(status.displacedSections, []);
  });
  check('a snapshot does not recommend cleanup with a mismatched client transport', () => {
    reset();
    write('fictional-profile/settings.json', JSON.stringify({ mcpServers: { one: { httpUrl: url } } }));
    write('mcp.txt', '✗ rk-jira: Disconnected\n✓ one: node other.js (stdio) - Connected');
    assert.deepEqual(snapshotStatus().displacedSections, []);
    assert.deepEqual(call('--list', 'mcp.txt').removedSections, []);
  });
  check('a snapshot keeps the working project server even with a matching personal profile', () => {
    announced('one');
    for (const ready of [['rk-jira'], ['rk-jira', 'one']]) {
      reset(); list(...ready);
      const before = [read(mine), read(project)];
      const status = snapshotStatus();
      assert.equal(status.services.find(row => row.service === alias).decision, 'оставить сервер поставки');
      assert.deepEqual(status.displacedSections, []);
      const result = call('--list', 'mcp.txt');
      assert.equal(result.listSource, 'snapshot');
      assert.equal(result.configuredServer, 'rk-jira');
      assert.equal(result.bindingWritten, null);
      assert.deepEqual(result.removedSections, []);
      assert.deepEqual([read(mine), read(project)], before);
    }
  });
  check('a snapshot alone cannot retire a working default after a previous binding', () => {
    reset({ [alias]: 'one' }); announced('one'); list('rk-jira', 'one');
    const before = [read(mine), read(project)];
    assert.deepEqual(call('--list', 'mcp.txt').removedSections, []);
    assert.deepEqual([read(mine), read(project)], before);
    assert.deepEqual(call().removedSections, ['rk-jira']);
  });
  check('a new personal binding reports its own approval on the first call and on retry', () => {
    reset(); announced('one'); list('one');
    write('approvals.json', JSON.stringify({ [projectKey(tmp)]: {} }));
    const first = call();
    assert.equal(first.bindingWritten, 'one');
    assert.deepEqual(first.removedSections, ['rk-jira']);
    const again = call();
    assert.equal(again.bindingWritten, null);
    for (const result of [first, again]) {
      assert.equal(result.server, 'one');
      assert.equal(result.approval, 'not-gated');
      assert.equal(result.approvalNeeded, false);
    }
  });
  check('a declared personal replacement needs no approval but does not imply a live connection', () => {
    reset(); announced('one'); list();
    write('approvals.json', JSON.stringify({ [projectKey(tmp)]: {} }));
    const result = call();
    assert.equal(result.approval, 'not-gated');
    assert.equal(result.approvalNeeded, false);
    assert.equal(result.bindingWritten, 'one');
    assert.equal(result.server, null);
    assert.equal(result.evidence, 'client');
    assert.deepEqual(result.removedSections, ['rk-jira']);
    assert.match(result.summary, /ещё не подтверждено/);
    assert.deepEqual(JSON.parse(read(result.backup)).mcpServers, { 'rk-jira': settings.mcpServers['rk-jira'] });
    assert.equal(call().bindingWritten, null);
    list('one');
    assert.equal(call().server, 'one');
  });
  check('service keeps a working default until the bound personal server is ready', () => {
    reset({ [alias]: 'one' }); announced('one'); list('rk-jira');
    const before = [read(mine), read(project)];
    const result = call();
    assert.equal(result.nextAction, 'ask-user');
    assert.deepEqual(result.choices, ['rk-jira']);
    assert.match(result.summary, /проектное/);
    assert.deepEqual(result.removedSections, []);
    assert.equal(result.backup, undefined);
    assert.equal(result.configuredServer, 'one');
    assert.equal(result.server, null);
    assert.deepEqual([read(mine), read(project)], before);
    list('rk-jira', 'one');
    assert.equal(call('--select', 'rk-jira').nextAction, 'refresh');
    assert.deepEqual([read(mine), read(project)], before);
    const retry = call();
    assert.equal(retry.server, 'one');
    assert.deepEqual(retry.removedSections, ['rk-jira']);
    assert.deepEqual(JSON.parse(read(retry.backup)).mcpServers, { 'rk-jira': settings.mcpServers['rk-jira'] });
    assert.equal(read(mine), before[0]);
  });
  check('service returns to the live project default only after selection', () => {
    const other = { 'jira-delta-alias': 'other' };
    write('approvals.json', JSON.stringify({ [projectKey(tmp)]: {} }));
    reset({ [alias]: 'one', ...other }); announced('one');
    write('mcp.txt', '✓ rk-jira: Connected');
    const before = [read(mine), read(project)];
    const ask = call('--reply');
    assert.equal(ask.nextAction, 'ask-user');
    assert.equal(ask.endTurn, true);
    assert.deepEqual(ask.choices, ['rk-jira']);
    assert.equal(call('--list', 'mcp.txt', '--select', 'rk-jira').nextAction, 'refresh');
    list();
    assert.equal(call('--select', 'rk-jira').nextAction, 'refresh');
    write('mcp.txt', '✓ rk-jira: https://other.invalid (http) - Connected');
    assert.equal(call('--select', 'rk-jira').nextAction, 'refresh');
    assert.deepEqual([read(mine), read(project)], before);
    list('rk-jira');
    const chosen = call('--select', 'rk-jira');
    assert.equal(chosen.nextAction, 'finish-setup');
    assert.equal(chosen.server, 'rk-jira');
    assert.equal(chosen.configuredServer, 'rk-jira');
    assert.equal(chosen.approval, 'no-record');
    assert.equal(chosen.approvalNeeded, false);
    assert.equal(chosen.bindingWritten, null);
    assert.equal(chosen.bindingFile, mine);
    assert.deepEqual(chosen.removedSections, []);
    assert.equal(chosen.backup, undefined);
    assert.deepEqual(JSON.parse(read(mine)), { ...JSON.parse(before[0]), mcpNames: other });
    assert.equal(call().server, 'rk-jira');
    assert.equal(read(project), before[1]);
  });
  check('a URL continuation is not the status of a server named url', () => {
    reset({ [alias]: 'url' }); announced('url');
    write('mcp.txt', '✓ rk-jira: Connected\n  url: ' + url);
    assert.deepEqual(call().choices, ['rk-jira']);
  });
  check('returning to the project never redirects to a different team binding', () => {
    reset(); announced('one');
    const team = { schemaVersion: 2, team: { id: 'a', name: 'Team A', owners: ['Owner'] }, mcpNames: { [alias]: 'team-jira' } };
    write('config/team/config.json', JSON.stringify(team));
    write(mine, JSON.stringify({ ...profile, teamId: 'a', mcpNames: { [alias]: 'one' } }));
    list('rk-jira');
    const result = call('--select', 'rk-jira');
    assert.equal(result.bindingWritten, 'rk-jira');
    assert.equal(call().server, 'rk-jira');
    assert.equal(read('config/team/config.json'), JSON.stringify(team));
    fs.unlinkSync(path.join(tmp, 'config/team/config.json'));
    reset();
  });
  check('a saved list overrides the client, but cannot create a binding to a vanished name', () => {
    reset(); announced('one', 'two', 'three'); list('one');
    const before = [read(mine), read(project)];
    const snapshot = (...args) => call('--list', 'mcp.txt', '--cli', 'missing.js', ...args);
    assert.deepEqual(snapshot().choices, ['one', 'two', 'three']);
    announced('two');
    assert.equal(snapshot('--select', 'one').nextAction, 'refresh');
    assert.deepEqual([read(mine), read(project)], before);
    const chosen = snapshot('--select', 'two');
    assert.equal(chosen.bindingWritten, 'two');
    assert.equal(chosen.server, null);
    assert.equal(chosen.listSource, 'snapshot');
  });
  check('an unavailable explicit interface stops setup and the client launcher takes precedence over PATH', () => {
    reset(); announced('one'); list('one');
    const before = [read(mine), read(project)];
    const failed = call('--cli', 'missing.js');
    assert.equal(failed.nextAction, 'check-client');
    assert.equal(failed.listReason, 'entry-missing');
    assert.deepEqual([read(mine), read(project)], before);
    const clientEnv = { ...env, QWEN_CODE_CLI: path.join(tmp, 'cli.js') };
    delete clientEnv.GIGACODE_CLI;
    const run = execFileSync(process.execPath, [path.join(source, 'tools/kit.js'), 'access', 'apply',
      '--service', alias], { cwd: tmp, env: clientEnv, encoding: 'utf8' });
    assert.equal(JSON.parse(run).bindingWritten, 'one');
  });
  announced();
  check('a missing client status and an offline inventory never change the configuration', () => {
    reset(); write('mcp.txt', 'status unavailable');
    const before = [read(mine), read(project)];
    assert.equal(call().decision, 'проверить статус клиента');
    list(); const result = call();
    assert.equal(result.nextAction, 'unavailable');
    assert.equal(result.endTurn, true);
    assert.equal(result.server, null);
    assert.equal(result.configuredServer, 'rk-jira');
    assert.deepEqual(result.diagnostic, { server: 'rk-jira', serverState: 'failed', configuration: 'remote', reason: null });
    assert.deepEqual(result.choices, []);
    assert.deepEqual([read(mine), read(project)], before);
  });
  check('live approval for a newly selected project server takes precedence over an old record', () => {
    reset();
    write(project, JSON.stringify({ ...settings, mcpServers: { ...settings.mcpServers, second: { httpUrl: url } } }));
    write('mcp.txt', '✗ rk-jira: Disconnected\n● second: Pending approval');
    write('approvals.json', JSON.stringify({ [projectKey(tmp)]: { second: { status: 'approved' } } }));
    for (const expected of ['second', null]) {
      const result = call();
      assert.equal(result.bindingWritten, expected);
      assert.equal(result.approval, 'recorded');
      assert.equal(result.approvalNeeded, true);
      assert.equal(result.nextAction, 'request-approval');
      assert.equal(result.diagnostic.server, 'second');
      assert.deepEqual(result.removedSections, expected ? ['rk-jira'] : []);
      if (expected) assert.deepEqual(JSON.parse(read(result.backup)).mcpServers, { 'rk-jira': settings.mcpServers['rk-jira'] });
      else assert.equal(result.backup, undefined);
    }
  });
  announced('one', 'two', 'three');
  check('only live choices are offered and a formerly ready choice cannot be applied', () => {
    reset(); list('one', 'two');
    const before = [read(mine), read(project)];
    assert.deepEqual(call().choices, ['one', 'two']);
    list('one'); assert.equal(call('--select', 'two').decision, 'выбор устарел');
    assert.deepEqual([read(mine), read(project)], before);
  });
  check('confirmed selection installs the binding and archives only its unused section; retry is a no-op', () => {
    reset(); list('one', 'two');
    const result = call('--select', 'two');
    assert.equal(result.bindingWritten, 'two');
    assert.deepEqual(result.removedSections, ['rk-jira']);
    assert.deepEqual(JSON.parse(read(result.backup)), { mcpServers: { 'rk-jira': settings.mcpServers['rk-jira'] } });
    assert.deepEqual(JSON.parse(read(project)), { permissions: settings.permissions, mcpServers: { unrelated: settings.mcpServers.unrelated } });
    assert.deepEqual(JSON.parse(read(mine)), { ...profile, mcpNames: { [alias]: 'two' }, taskStores: [] });
    const before = [read(mine), read(project)];
    const again = call('--select', 'two');
    assert.equal(again.bindingWritten, null);
    assert.deepEqual(again.removedSections, []);
    assert.deepEqual([read(mine), read(project)], before);
  });
  check('cleanup of an existing binding preserves the personal config byte for byte', () => {
    reset({ [alias]: 'two' }); list('two');
    const before = read(mine), result = call();
    assert.equal(result.bindingWritten, null);
    assert.deepEqual(result.removedSections, ['rk-jira']);
    assert.equal(read(mine), before);
  });
  check('another alias or a literal task store retains the section after binding', () => {
    for (const [names, stores] of [[{'jira-delta-alias': 'rk-jira'}, []], [{}, [{ id: 'desk', mcpServer: 'rk-jira' }]]]) {
      reset(names, stores); list('two');
      const before = read(project), result = call();
      assert.equal(result.bindingWritten, 'two');
      assert.deepEqual(result.removedSections, []);
      assert.equal(read(project), before);
    }
  });
  check('replacing a previously chosen server requires the selection and rechecks it', () => {
    reset({ [alias]: 'one' }); list('two');
    const before = [read(mine), read(project)], result = call();
    assert.equal(result.decision, 'перепривязка: подтвердить замену');
    assert.deepEqual(result.choices, ['two']);
    assert.deepEqual([read(mine), read(project)], before);
    assert.equal(call('--select', 'two').bindingWritten, 'two');
  });
  check('pending Jira never supplies its URL to a preceding unrelated connected server', () => {
    reset(); const before = [read(mine), read(project)];
    write('mcp.txt', `✓ calendar: node calendar.js (stdio) - Connected\n● rk-jira: ${url} (http) - Pending approval`);
    const result = call();
    assert.equal(result.nextAction, 'request-approval');
    assert.equal(result.approvalNeeded, true);
    assert.equal(result.server, null);
    assert.deepEqual(result.choices, []);
    assert.deepEqual([read(mine), read(project)], before);
  });
  check('an unreadable profile only matters when an endpoint is still missing', () => {
    const file = 'fictional-profile/settings.json', original = read(file);
    reset();
    try {
      write(file, '{');
      const status = value => {
        write('mcp.txt', '✓ calendar: node calendar.js (stdio) - Connected\n' + value);
        return call().nextAction;
      };
      assert.equal(status('● rk-jira: Pending approval'), 'request-approval');
      assert.equal(status('✓ rk-jira: Unknown'), 'check-client');
      assert.equal(status('✗ rk-jira: Failed'), 'check-profile');
      assert.equal(status('✓ rk-jira: Connected'), 'finish-setup');
      assert.equal(status('✓ alternative: ' + url + ' (http) - Connected'), 'check-profile');
      assert.deepEqual(JSON.parse(read(mine)).mcpNames, {});
    } finally { write(file, original); }
  });
  check('a known unrelated endpoint does not block Jira, but an unknown one still does', () => {
    const file = 'fictional-profile/settings.json', original = read(file);
    try {
      write(file, '{');
      reset();
      write('mcp.txt', `✗ rk-jira: Failed\n✓ alternative: ${url} (http) - Connected\n✓ calendar: Connected`);
      const before = [read(mine), read(project)];
      const plain = read('mcp.txt');
      write('mcp.txt', plain.replace('calendar: Connected', 'calendar: uvx mcp-atlassian (stdio) - Connected'));
      assert.equal(call().nextAction, 'check-profile');
      assert.deepEqual([read(mine), read(project)], before);
      write('mcp.txt', plain.replace('✓ calendar: Connected', '• ● calendar: Unknown'));
      assert.equal(call().nextAction, 'check-profile');
      assert.deepEqual([read(mine), read(project)], before);
      write('mcp.txt', plain.replace('✓ calendar: Connected', '• node bridge.js --token=MARKER: failed'));
      const unknownLine = call('--reply');
      assert.equal(unknownLine.nextAction, 'check-profile');
      assert.ok(!JSON.stringify(unknownLine).includes('MARKER'));
      write('mcp.txt', plain);
      const blocked = call('--reply');
      assert.equal(blocked.nextAction, 'check-profile');
      assert.deepEqual(blocked.diagnostic, { profileReadable: false, matchingServers: ['alternative'], unresolvedServers: ['calendar'] });
      assert.equal(blocked.bindingWritten, null);
      assert.equal(blocked.endTurn, undefined);
      assert.equal(call('--select', 'alternative').nextAction, 'check-profile');
      assert.deepEqual([read(mine), read(project)], before);
      write(project, JSON.stringify({ ...settings, mcpServers: { ...settings.mcpServers,
        calendar: { env: { CALENDAR_URL: 'https://calendar.example.invalid' } } } }));
      const result = call();
      assert.equal(result.nextAction, 'finish-setup');
      assert.equal(result.bindingWritten, 'alternative');
      assert.deepEqual(result.removedSections, ['rk-jira']);
      assert.ok(JSON.parse(read(project)).mcpServers.calendar);
      reset({ [alias]: 'old' });
      assert.equal(call().nextAction, 'ask-user');
      reset({ [alias]: 'alternative' });
      assert.equal(call().nextAction, 'finish-setup');
    } finally { write(file, original); }
  });
  check('only my offers personal binding and cleanup, including in machine-readable output', () => {
    const run = (...args) => spawnSync(process.execPath, [path.join(source, 'tools/kit.js'), 'access', ...args],
      { cwd: tmp, env, encoding: 'utf8' });
    const change = name => execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/' + name], { cwd: tmp });
    reset(); list('one');
    const team = 'config/team/config.json';
    const personal = read(mine), original = read(project);
    fs.unlinkSync(path.join(tmp, mine));
    try {
      for (const name of ['master', 'team-example', 'my']) {
        change(name);
        if (name === 'my') write(mine, personal);
        const shared = { schemaVersion: 2, team: { id: 'example', name: 'Example', owners: [] }, mcpNames: {} };
        if (name === 'team-example') write(team, JSON.stringify(shared));
        const survey = (...args) => run('survey', '--list', 'mcp.txt', ...args).stdout;
        const output = survey(), data = JSON.parse(survey('--json'));
        const jira = data.services.find(row => row.service === alias);
        assert.equal(jira.candidates.find(row => row.inSession).server, 'one');
        if (name === 'my') {
          assert.match(output, /Привязки для access apply/);
          assert.equal(jira.target, 'one');
          assert.equal(data.displacedSections.length, 1);
        } else {
          assert.doesNotMatch(output, /access apply|автопривязка/);
          assert.match(output, name === 'master' ? /личн/ : /config\/team\/config.json/);
          assert.match(output, /jira-sigma-alias.*\bone\b/);
          assert.equal(jira.target, null);
          assert.equal(jira.replacedDelivery, null);
          assert.deepEqual(data.displacedSections, []);
          if (name === 'team-example') {
            shared.mcpNames[alias] = 'one';
            write(team, JSON.stringify(shared));
            const bound = JSON.parse(survey('--json')).services.find(row => row.service === alias);
            assert.equal(bound.source, 'team/mcpNames');
            assert.equal(bound.inSession, true);
            assert.equal(bound.replacedDelivery, null);
            const status = JSON.parse(run('status', '--list', 'mcp.txt', '--json').stdout);
            assert.deepEqual(status.displacedSections, []);
          }
          const denied = run('apply', '--service', alias, '--reply');
          assert.equal(denied.status, 1);
          assert.equal(JSON.parse(denied.stdout).reason, 'outside-personal');
          assert.equal(denied.stderr, '');
          assert.equal(fs.existsSync(path.join(tmp, mine)), false);
          if (name === 'team-example') assert.equal(read(team), JSON.stringify(shared));
          assert.equal(read(project), original);
        }
      }
    } finally { change('my'); write(mine, personal); fs.rmSync(path.join(tmp, team), { force: true }); }
  });
  check('Git failures are bounded and safe for access, setup-status and the edit hook', () => {
    reset(); list('one');
    const before = [read(mine), read(project)];
    // Подменяем только выбранное чтение в дочернем Node. Не зависим от PATH,
    // оболочки и точности измерения времени на загруженной машине.
    write('git-failure.cjs', `
      const cp = require('node:child_process'), exec = cp.execFileSync;
      let matches = 0;
      cp.execFileSync = function (file, args, options) {
        if (file !== 'git' || !args.includes(process.env.FAIL_GIT) || ++matches < Number(process.env.FAIL_AT))
          return exec(file, args, options);
        const valid = process.env.HOOK ? options.timeout > 0 && options.timeout < 2000 : options.timeout === 30000;
        if (!valid || !(options.maxBuffer > 0)) process.exit(77);
        throw Object.assign(new Error('PRIVATE_TOKEN ' + args.join(' ')), { code: process.env.FAIL_CODE, status: 128 });
      };`);
    const run = (script, args, match, code, at = 1, input) => spawnSync(process.execPath,
      ['--require', path.join(tmp, 'git-failure.cjs'), path.join(source, 'tools/lib/config', script + '.js'), ...args],
      { cwd: tmp, encoding: 'utf8', input, env: { ...env, FAIL_GIT: match, FAIL_CODE: code, FAIL_AT: String(at), HOOK: input ? '1' : '' } });
    const args = ['apply', '--service', alias, '--cli', path.join(tmp, 'cli.js')];
    for (const [result, reason, operation] of [
      [run('access', ['survey', '--json'], '--show-toplevel', 'ENOENT'), 'git-unavailable', 'locate-workspace'],
      [run('access', [...args, '--reply'], '--show-toplevel', 'ENOENT'), 'git-unavailable', 'locate-workspace'],
      [run('access', args, 'symbolic-ref', 'ENOBUFS'), 'git-unavailable', 'read-current-branch'],
      [run('access', [...args, '--reply'], 'symbolic-ref', 'ETIMEDOUT', 2), 'git-timeout', 'read-current-branch']
    ]) {
      assert.equal(result.status, 1);
      const failure = JSON.parse(result.stdout);
      assert.equal(result.stderr, '');
      assert.equal(failure.ok, false);
      assert.equal(failure.nextAction, 'check-setup');
      assert.equal(failure.reason, reason);
      assert.equal(failure.operation, operation);
      assert.equal(failure.endTurn, undefined);
      assert.doesNotMatch(failure.summary, /Git|проверьте|повторите/i);
      assert.doesNotMatch(result.stderr + result.stdout, /PRIVATE_TOKEN|symbolic-ref|show-toplevel|Error:|\bat /);
      assert.deepEqual([read(mine), read(project)], before);
    }
    const status = run('setup-state', [], 'symbolic-ref', 'ETIMEDOUT');
    assert.equal(status.status, 1);
    assert.equal(JSON.parse(status.stdout).personal.state, 'unknown');
    assert.deepEqual(JSON.parse(status.stdout).issues, ['git-timeout']);
    assert.doesNotMatch(status.stdout + status.stderr, /PRIVATE_TOKEN/);
    const edit = changes => run('access-edits', [], '--absolute-git-dir', 'ETIMEDOUT', 1,
      JSON.stringify({ cwd: tmp, session_id: 'test', hook_event_name: 'PreToolUse',
        tool_input: { file_path: mine, content: JSON.stringify({ ...JSON.parse(read(mine)), ...changes }) } }));
    const hook = JSON.parse(edit({ mcpNames: { [alias]: 'one' } }).stdout).hookSpecificOutput;
    assert.equal(hook.permissionDecision, 'deny');
    assert.match(hook.permissionDecisionReason, /не завершилась вовремя/);
    assert.equal(edit({ preferences: {} }).stdout, '');
    const partial = run('access', [...args, '--reply'], 'symbolic-ref', 'ETIMEDOUT', 3);
    assert.equal(partial.status, 1);
    const saved = JSON.parse(partial.stdout);
    assert.equal(saved.reason, 'git-timeout');
    assert.equal(saved.nextAction, 'check-setup');
    assert.equal(saved.bindingWritten, 'one');
    assert.equal(saved.bindingFile, mine);
    assert.deepEqual(saved.removedSections, []);
    assert.equal(saved.server, null);
    assert.equal(saved.approvalNeeded, undefined);
    assert.equal(saved.backup, undefined);
    assert.equal(read(project), before[1]);
    reset();
    const afterBackup = run('access', args, 'symbolic-ref', 'ETIMEDOUT', 4);
    assert.equal(afterBackup.status, 1);
    const interrupted = JSON.parse(afterBackup.stdout);
    assert.equal(interrupted.reason, 'git-timeout');
    assert.equal(interrupted.bindingWritten, 'one');
    assert.deepEqual(interrupted.removedSections, []);
    assert.deepEqual(JSON.parse(read(interrupted.backup)), { mcpServers: { 'rk-jira': settings.mcpServers['rk-jira'] } });
    assert.equal(read(project), before[1]);
    assert.equal(call().removedSections[0], 'rk-jira');
    const reply = run('access', [...args, '--reply'], 'unused', '');
    assert.equal(reply.status, 0);
    assert.equal(reply.stdout.trim(), call().summary);
  });
  check('an active setup and a broken profile give the agent distinct safe diagnostics even with --reply', () => {
    reset(); list('one');
    const before = [read(mine), read(project)];
    const failure = () => {
      const run = spawnSync(process.execPath, [path.join(source, 'tools/kit.js'), 'access', 'apply',
        '--service', alias, '--cli', path.join(tmp, 'cli.js'), '--reply'], { cwd: tmp, env, encoding: 'utf8' });
      assert.equal(run.status, 1);
      assert.equal(run.stderr, '');
      assert.doesNotMatch(run.stdout, /PRIVATE_VALUE|\.access\.lock|SyntaxError/);
      const result = JSON.parse(run.stdout);
      assert.equal(result.nextAction, 'check-setup');
      assert.equal(result.bindingWritten, null);
      assert.deepEqual(result.removedSections, []);
      return result.reason;
    };
    const release = require('../../tools/lib/runtime/run-storage').lock(path.dirname(path.join(tmp, mine)), true, '.access.lock');
    try { assert.equal(failure(), 'setup-busy'); } finally { release(); }
    assert.deepEqual([read(mine), read(project)], before);
    write(mine, '{PRIVATE_VALUE');
    assert.equal(failure(), 'invalid-json');
    assert.deepEqual([read(mine), read(project)], ['{PRIVATE_VALUE', before[1]]);
    reset();
    assert.equal(call().bindingWritten, 'one');
  });
  check('broken receipts protect only managed fields and recover on the next apply', () => {
    reset(); list('rk-jira');
    const session = env.QWEN_CODE_SESSION_ID = 'damaged-state';
    env.QWEN_CODE_PROMPT_ID = 'prompt';
    const receipt = '.git/rockit-access-' + require('../../tools/lib/runtime/run-storage').hash(session) + '.json';
    const edit = (file, patch) => {
      const content = JSON.stringify({ ...JSON.parse(read(file)), ...patch });
      const input = JSON.stringify({ cwd: tmp, session_id: session, hook_event_name: 'PreToolUse', tool_input: { file_path: file, content } });
      const out = execFileSync(process.execPath, [path.join(source, 'tools/lib/config/access-edits.js')],
        { cwd: tmp, env, input, encoding: 'utf8' });
      return out ? JSON.parse(out).hookSpecificOutput.permissionDecision : null;
    };
    try {
      for (const invalid of ['{', '[null]', '{}']) {
        write('.git/rockit-feedback-reviews.json', invalid);
        assert.equal(edit(project, { permissions: {} }), 'deny');
        write(receipt, invalid);
        assert.equal(edit(mine, { preferences: {} }), null);
        assert.equal(edit(mine, { mcpNames: { [alias]: 'two' } }), 'deny');
        assert.equal(call().nextAction, 'finish-setup');
        assert.ok(JSON.parse(read(receipt)).aliases.includes(alias));
        env.QWEN_CODE_PROMPT_ID += 'x';
      }
    } finally { delete env.QWEN_CODE_SESSION_ID; delete env.QWEN_CODE_PROMPT_ID; }
  });
  check('bad --params returns a concise diagnostic without echoing input', () => {
    for (const value of [null, '{PRIVATE_VALUE', '[]']) {
      if (value) write('invalid.json', value);
      const run = spawnSync(process.execPath,
        [path.join(source, 'tools/kit.js'), 'access', 'plan', '--process', 'example', '--params', 'invalid.json'],
        { cwd: tmp, env, encoding: 'utf8' });
      assert.equal(run.status, 2);
      assert.match(run.stderr, /--params/);
      assert.doesNotMatch(run.stderr, /PRIVATE_VALUE|SyntaxError/);
    }
  });
  check('the edit hook protects the connection managed in the current turn', () => {
    reset(); list('one', 'two');
    const session = 'fictional-session';
    env.QWEN_CODE_SESSION_ID = session; env.QWEN_CODE_PROMPT_ID = 'same-headless-prompt';
    const workspace = fs.realpathSync.native(tmp);
    const slug = (process.platform === 'win32' ? workspace.toLowerCase() : workspace).replace(/[^a-zA-Z0-9]/g, '-');
    const log = 'fictional-profile/projects/' + slug + '/chats/' + session + '.jsonl';
    const message = (uuid, text) => JSON.stringify({ type: 'user', provenance: 'real_user', uuid,
      sessionId: session, message: { role: 'user', parts: [{ text }] } }) + '\n';
    write(log, message('request', 'Настрой Jira'));
    try {
      const before = [read(mine), read(project)];
      const question = call();
      assert.equal(question.nextAction, 'ask-user');
      assert.equal(question.endTurn, true);
      const { hash } = require('../../tools/lib/runtime/run-storage');
      const receipt = JSON.parse(read('.git/rockit-access-' + hash(session) + '.json'));
      assert.equal(receipt.turn.message, 'request', 'access apply must read the actual user turn from the workspace journal');
      assert.deepEqual([read(mine), read(project)], before);
      const { managedEdit } = require('../../tools/lib/config/access-edits');
      const event = { cwd: tmp, session_id: session, tool_input: { file_path: mine, content:
        JSON.stringify({ ...JSON.parse(read(mine)), mcpNames: { [alias]: 'one' } }) } };
      const priorHome = process.env.GIGACODE_HOME;
      try {
        process.env.GIGACODE_HOME = env.GIGACODE_HOME;
        const { currentTurn } = require('../../tools/lib/integrations/gigacode-turn');
        assert.equal(currentTurn(tmp, session)?.message, 'request', 'the edit hook must read the same journal');
        assert.ok(managedEdit(event));
        event.tool_input.content = read(mine);
        assert.equal(managedEdit(event), false);
      } finally {
        if (priorHome === undefined) delete process.env.GIGACODE_HOME;
        else process.env.GIGACODE_HOME = priorHome;
      }
    } finally { delete env.QWEN_CODE_SESSION_ID; delete env.QWEN_CODE_PROMPT_ID; }
  });
  check('the selected option is applied in a client session without a chat journal', () => {
    reset({}, [{ id: 'ops', mcpServer: 'one', displayName: 'Операции' },
      { id: 'orders', mcpServer: 'two', displayName: 'Заказы' }]);
    list('one', 'two');
    env.QWEN_CODE_SESSION_ID = 'session-without-journal';
    env.QWEN_CODE_PROMPT_ID = 'prompt';
    try {
      const question = call();
      assert.equal(question.nextAction, 'ask-user');
      const [first, selected] = question.choiceOptions;
      assert.deepEqual(selected, { server: 'two', label: 'Заказы' });
      const firstPosition = question.summary.indexOf(first.label);
      assert.ok(firstPosition >= 0 && question.summary.indexOf(selected.label) > firstPosition,
        'the question must show both labels in choiceOptions order');
      assert.equal(call('--select', selected.server).bindingWritten, selected.server);
      assert.equal(JSON.parse(read(mine)).mcpNames[alias], selected.server);
    } finally { delete env.QWEN_CODE_SESSION_ID; delete env.QWEN_CODE_PROMPT_ID; }
  });
  check('a configuration edit during the status check survives and prevents cleanup', () => {
    reset(); list('two');
    const before = read(mine);
    write('cli.js', "const fs=require('node:fs');const file='.gigacode/settings.json';const value=JSON.parse(fs.readFileSync(file));value.permissions={allow:['changed']};fs.writeFileSync(file,JSON.stringify(value));process.stdout.write(fs.readFileSync('mcp.txt'));");
    const run = spawnSync(process.execPath, [path.join(source, 'tools/kit.js'), 'access', 'apply',
      '--service', alias, '--cli', path.join(tmp, 'cli.js')], { cwd: tmp, env, encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.equal(JSON.parse(run.stdout).reason, 'settings-changed');
    assert.equal(JSON.parse(run.stdout).bindingWritten, null);
    const after = JSON.parse(read(project));
    assert.deepEqual(after.permissions, { allow: ['changed'] });
    assert.deepEqual(after.mcpServers, settings.mcpServers);
    assert.equal(read(mine), before);
  });
} finally { close(); }
