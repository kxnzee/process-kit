'use strict';

const fs = require('node:fs');
const { workspaceState, rememberTranscriptLocation } = require('./storage.cjs');

let event;
try { event = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { process.exit(0); }
if (event?.hook_event_name === 'PreToolUse' && /^cron_?create$/i.test(event.tool_name || '') &&
    /^\/(?:rk-agent-improvement|(?:agent-improvement:)?agent-improvement)\s+(?:scheduled|background(?:\s.*)?)$/i.test(event.tool_input?.prompt?.trim() || '')) {
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
    permissionDecisionReason: 'Для Agent Improvement используйте расписание в отдельном служебном диалоге.' } }));
} else if (event?.hook_event_name === 'SessionStart' && event.cwd && event.session_id && event.transcript_path) {
  try {
    const { directory } = workspaceState(event.cwd);
    rememberTranscriptLocation(directory, event.cwd, event.session_id, event.transcript_path);
  } catch { /* Missing transcript metadata must not interrupt the conversation. */ }
}
