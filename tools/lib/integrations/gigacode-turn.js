'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// GigaCode names its project directory after the workspace path it received.
// On Windows, Git may expand an 8.3 path which the client kept in that name.
function projectSlugs(cwd) {
  const resolved = fs.realpathSync(cwd);
  const paths = [path.resolve(cwd), resolved];
  if (process.platform === 'win32') {
    const physical = fs.realpathSync.native(cwd);
    paths.push(physical);
    if (fs.realpathSync.native(process.cwd()).toLowerCase() === physical.toLowerCase()) {
      paths.push(process.cwd());
    }
  }
  return new Set(paths.map(dir =>
    (process.platform === 'win32' ? dir.toLowerCase() : dir).replace(/[^a-zA-Z0-9]/g, '-')));
}

// A resumed headless session can reuse its first prompt ID. In that case the
// latest actual user message identifies the new turn. Never persist its text.
function currentTurn(cwd, session = process.env.QWEN_CODE_SESSION_ID) {
  const prompt = process.env.QWEN_CODE_PROMPT_ID || null;
  if (!session || !/^[\w-]+$/.test(session)) return null;
  const owner = { session, prompt, message: null };
  const home = path.join(os.homedir(), '.gigacode');
  const roots = new Set([process.env.GIGACODE_RUNTIME_DIR, process.env.GIGACODE_HOME, home].filter(Boolean));
  const slugs = projectSlugs(cwd);
  const files = [];
  for (const root of roots) {
    const dir = root.replace(/^~(?=[/\\]|$)/, os.homedir());
    const projects = path.basename(dir) === 'projects' ? dir : path.join(dir, 'projects');
    for (const slug of slugs) files.push(path.join(projects, slug, 'chats', session + '.jsonl'));
  }
  for (const file of files) {
    let fd;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) continue;
      const tail = Buffer.alloc(Math.min(stat.size, 2 * 1024 * 1024));
      const count = fs.readSync(fd, tail, 0, tail.length, stat.size - tail.length);
      const rows = tail.toString('utf8', 0, count).split('\n');
      if (stat.size > tail.length) rows.shift();
      for (let i = rows.length - 1; i >= 0; i--) {
        if (!rows[i].includes('"real_user"')) continue;
        let record;
        try { record = JSON.parse(rows[i]); } catch { continue; }
        if (!isUserTurn(record, session) || typeof record.uuid !== 'string') continue;
        return { ...owner, message: record.uuid };
      }
      return prompt ? owner : null;
    } catch (error) {
      if (error.code !== 'ENOENT') return prompt ? owner : null;
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  return prompt ? owner : null;
}

function isUserTurn(record, session) {
  return record?.sessionId === session && record.type === 'user' && record.provenance === 'real_user' &&
    record.message?.role === 'user' && !record.backgroundTurn && !record.isSidechain &&
    !record.forkedFrom && !record.agentName;
}

const BUILTIN_CONTEXT = /<qwen:(user-prompt-submit-context|session-start-context)\b[^>]*>[\s\S]*?<\/qwen:\1>/gi;

function authoredText(record) {
  const parts = record.message?.parts;
  if (!Array.isArray(parts)) return '';
  if (parts.some(part => part?.functionCall || part?.functionResponse)) return '';
  let original = record.systemPayload?.displayText;
  if (typeof original !== 'string') {
    if (record.systemPayload?.attachmentReferences?.length) return '';
    const authoredParts = parts
      .filter(part => !part?.thought && typeof part?.text === 'string')
      .map(part => part.text.replace(BUILTIN_CONTEXT, '').trim())
      .filter(Boolean);
    if (authoredParts.length !== 1) return '';
    [original] = authoredParts;
  }
  return original.replace(BUILTIN_CONTEXT, '').trim();
}

function sameTurn(first, second) {
  if (!first || !second || first.session !== second.session) return false;
  return first.message && second.message ? first.message === second.message : first.prompt === second.prompt;
}

module.exports = { currentTurn, sameTurn, isUserTurn, authoredText };
