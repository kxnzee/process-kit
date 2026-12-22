'use strict';

const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const skills = [
  'rk-mentor', 'rk-init', 'rk-run-process', 'rk-run-action', 'rk-diagnose',
  'rk-create-action', 'rk-create-adapter', 'rk-create-process', 'rk-install-local-mcp',
  'rk-promote-changes-master', 'rk-promote-changes-team', 'rk-share-personal',
  'rk-agent-improvement', 'rk-send-feedback', 'rk-test-pr', 'rk-update'
];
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
  'node .gigacode/skills/rk-agent-improvement/scripts/review.cjs journal',
  'node .gigacode/skills/rk-agent-improvement/scripts/review.cjs pending 0 10',
  'node .gigacode/skills/rk-agent-improvement/scripts/review.cjs latest 0 10',
  'node .gigacode/skills/rk-agent-improvement/scripts/review.cjs latest',
  'node .gigacode/skills/rk-agent-improvement/scripts/schedule.cjs status'
];
const only = (value, fields) => Object.keys(value).every(key => fields.includes(key));

// Only direct commands from the project root. Never interpret shell syntax.
function shell(input) {
  const { command, directory, is_background = false, sandbox_permissions = 'use_default' } = input;
  if (!only(input, ['command', 'directory', 'description', 'timeout', 'is_background', 'sandbox_permissions']) ||
      typeof command !== 'string' || (directory !== undefined && directory !== root) ||
      is_background !== false || sandbox_permissions !== 'use_default') return false;
  if (command === 'node tools/kit.js mcp-check' &&
      process.env[require('../../tools/lib/integrations/client-cli').ENV]) return false;
  return commands.includes(command);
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
      case 'run_shell_command': return shell(input);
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
