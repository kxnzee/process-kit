'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseSpec } = require('../../tools/lib/core/cli-spec');
const { inside } = require('../../tools/lib/core/safe-path');
const { validRunFolderName, validResultName, reservedRunResultName } = require('../../tools/lib/core/paths');
const { NAME } = require('../../tools/lib/entities/process-model');
const { attemptId, savePath, matches, savedInput } = require('../../tools/lib/integrations/save-file');

const root = path.resolve(__dirname, '../..');
const skills = [
  'rk-mentor', 'rk-init', 'rk-run-process', 'rk-run-action', 'rk-diagnose',
  'rk-create-action', 'rk-create-adapter', 'rk-create-process', 'rk-install-local-mcp',
  'rk-promote-changes-master', 'rk-promote-changes-team', 'rk-share-personal',
  'rk-agent-improvement', 'rk-send-feedback', 'rk-test-pr', 'rk-update'
];
const feedbackPreview = 'node .gigacode/skills/rk-send-feedback/scripts/push-session.cjs --dry-run --snapshot';
const commands = [
  'node --version', 'git --version', 'node tools/kit.js --help', 'node tools/kit.js help', 'node tools/kit.js --json',
  'node tools/kit.js setup-status', 'node tools/kit.js mcp-check', 'node tools/kit.js skills',
  'node tools/kit.js copy-state', 'node tools/kit.js update-plan',
  'node tools/kit.js processes', 'node tools/kit.js processes --all', 'node tools/kit.js config --json',
  'node tools/kit.js access', 'node tools/kit.js access --json',
  'node tools/kit.js access survey', 'node tools/kit.js access survey --json',
  'node tools/kit.js access status', 'node tools/kit.js access status --json',
  'node tools/kit.js check --only adapters', 'node tools/kit.js promote-plan --target origin/master',
  'node .gigacode/skills/rk-init/scripts/git-credentials.cjs status',
  'node .gigacode/skills/rk-agent-improvement/scripts/review.cjs onboarding',
  'node .gigacode/skills/rk-agent-improvement/scripts/review.cjs journal',
  'node .gigacode/skills/rk-agent-improvement/scripts/review.cjs pending 0 10',
  'node .gigacode/skills/rk-agent-improvement/scripts/review.cjs latest 0 10',
  'node .gigacode/skills/rk-agent-improvement/scripts/review.cjs latest',
  'node .gigacode/skills/rk-agent-improvement/scripts/schedule.cjs status',
  feedbackPreview
];
const builders = {
  'actions/browser-session/scripts/build-session.js': [],
  'actions/check-meeting-replies/scripts/build-replies.js': [],
  'actions/find-mail-contacts/scripts/build-map.js': [],
  'actions/read-calendars/scripts/build-busy-map.js': ['--сохранить', '--save', '--сводка', '--check']
};
const only = (value, fields) => Object.keys(value).every(key => fields.includes(key));

// A write may only create the current attempt's file. A helper can also supply a file named by step.
function save(file, content) {
  if (typeof file !== 'string' || !path.basename(file).startsWith('save-')) return false;
  let spec;
  if (content === undefined) {
    if (!/^outputs\/[^/]+\/\.run\/inputs\/save-[a-z0-9-]+\.json$/.test(file) ||
        !validRunFolderName(file.split('/')[1])) return false;
    const target = inside(root, file);
    const stat = fs.lstatSync(target);
    if (!stat.isFile() || stat.nlink !== 1) return false;
    spec = parseSpec(fs.readFileSync(target, 'utf8'));
    if (!savedInput(root, file, spec)) return false;
  } else {
    spec = parseSpec(content);
    const target = savePath(root, spec);
    if (!matches(root, file, target)) return false;
    inside(root, path.relative(root, target));
    if (fs.lstatSync(target, { throwIfNoEntry: false })) return false;
  }
  if (!only(spec, ['output', 'step', 'attemptId', 'artifact', 'extension', 'next', 'content', 'effect'])) return false;
  const dir = 'outputs/' + spec.output + '/.run/';
  if (fs.existsSync(inside(root, dir + 'transaction.json'))) return false;
  const state = JSON.parse(fs.readFileSync(inside(root, dir + 'state.json'), 'utf8'));
  if (state.status !== 'running' || state.pending?.id !== spec.attemptId || state.pending.step !== spec.step) return false;
  require('../../tools/lib/entities/process-facts').assertRunAccess(root, state);
  return true;
}

// Only direct commands from the project root. Never interpret shell syntax.
function shell(input) {
  const { command, directory, is_background = false, sandbox_permissions = 'use_default' } = input;
  if (!only(input, ['command', 'directory', 'description', 'timeout', 'is_background', 'sandbox_permissions']) ||
      typeof command !== 'string' || (directory !== undefined && directory !== root) ||
      is_background !== false || sandbox_permissions !== 'use_default') return false;
  if ((command === 'node tools/kit.js mcp-check' || command === feedbackPreview) &&
      process.env[require('../../tools/lib/integrations/client-cli').ENV]) return false;
  if (commands.includes(command)) return true;
  if (/[^a-zA-Zа-яА-ЯёЁ0-9._/ -]/u.test(command)) return false;
  if (command.startsWith('node actions/')) {
    const [, file, output, ...options] = command.split(' ');
    return Object.hasOwn(builders, file) && validRunFolderName(output) &&
      (!options.length || (options.length === 1 && builders[file].includes(options[0])));
  }
  const prefix = 'node tools/kit.js run ';
  if (!command.startsWith(prefix)) return false;
  const [op, ...args] = command.slice(prefix.length).split(' ');
  if (op === 'save') return args.length === 1 && save(args[0]);
  const [flag, output, key, value, extra, last] = args;
  if (flag !== '--output' || !validRunFolderName(output)) return false;
  const result = name => validResultName(name) && !reservedRunResultName(name) && !name.startsWith('-');
  switch (op) {
    case 'next': case 'leave': case 'recover': case 'diagnose':
      return args.length === 2;
    case 'begin': case 'enter': case 'execute':
      return key === '--step' && NAME.test(value) && (args.length === 4 ||
        (op === 'execute' && args.length === 6 && extra === '--attempt-id' && attemptId.test(last)));
    case 'finish':
      return args.length === 2 || (args.length === 4 && key === '--result-name' && result(value));
    case 'publish':
      return args.length === 6 && key === '--artifact' && NAME.test(value) && extra === '--result-name' && result(last);
    default: return false;
  }
}

function allow(event) {
  try {
    const { hook_event_name, permission_mode, tool_name, tool_input: input, cwd } = event;
    if (hook_event_name !== 'PermissionRequest' || permission_mode === 'plan' ||
        !input || typeof input !== 'object' || Array.isArray(input) ||
        typeof cwd !== 'string' || !path.isAbsolute(cwd) || fs.realpathSync(cwd) !== root) return false;
    switch (tool_name) {
      case 'skill': case 'Skill':
        return only(input, ['skill', 'args']) && skills.includes(input.skill) &&
          (input.args === undefined || typeof input.args === 'string');
      case 'agent': case 'Agent':
        return only(input, ['subagent_type', 'description', 'prompt', 'run_in_background']) &&
          input.subagent_type === 'rk-improvement-reviewer' && input.run_in_background === false &&
          typeof input.description === 'string' && typeof input.prompt === 'string';
      case 'run_shell_command': return shell(input);
      case 'write_file': case 'Write':
        return only(input, ['file_path', 'content', 'record_as_artifact']) &&
          (input.record_as_artifact === undefined || input.record_as_artifact === false) &&
          typeof input.content === 'string' && save(input.file_path, input.content);
      default: return false;
    }
  } catch { return false; }
}

// Empty output leaves the request with GigaCode.
if (require.main === module) {
  try {
    if (allow(JSON.parse(fs.readFileSync(0, 'utf8')))) {
      console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } }));
    }
  } catch { /* Malformed input. */ }
}
module.exports = { allow };
