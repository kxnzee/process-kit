'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const transcriptTailBytes = 2 * 1024 * 1024;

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

// Decode only complete lines. A UTF-8 character may straddle a block boundary.
function* reverseLines(fd, size) {
  const start = Math.max(0, size - transcriptTailBytes);
  let fragments = [];
  for (let end = size; end > start;) {
    const length = Math.min(end - start, 64 * 1024);
    end -= length;
    const block = Buffer.allocUnsafe(length);
    for (let read = 0; read < length;) {
      const n = fs.readSync(fd, block, read, length - read, end + read);
      if (!n) throw new Error('Журнал изменился во время чтения');
      read += n;
    }
    let right = length;
    while (right > 0) {
      const left = block.lastIndexOf(10, right - 1);
      fragments.push(block.subarray(left + 1, right));
      if (left < 0) break;
      yield Buffer.concat(fragments.reverse()).toString('utf8');
      fragments = [];
      right = left;
    }
  }
  // At a nonzero offset the oldest fragment may start in the middle of a record.
  if (start === 0 && fragments.length) yield Buffer.concat(fragments.reverse()).toString('utf8');
}

// A resumed headless session can reuse its first prompt ID. In that case the
// latest actual user message identifies the new turn. Never persist its text.
function currentTurn(cwd, session = process.env.QWEN_CODE_SESSION_ID) {
  const prompt = process.env.QWEN_CODE_PROMPT_ID || null;
  if (!session || !/^[\w-]+$/.test(session)) return null;
  const owner = { session, prompt, message: null };
  const home = path.join(os.homedir(), '.gigacode');
  const profile = (process.env.GIGACODE_HOME || home).replace(/^~(?=[/\\]|$)/, os.homedir());
  const candidates = [process.env.GIGACODE_RUNTIME_DIR, profile, home];
  const roots = new Set(candidates.filter(Boolean));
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
      const lines = reverseLines(fd, stat.size);
      for (const line of lines) {
        if (!line.includes('"real_user"')) continue;
        let record;
        try { record = JSON.parse(line); } catch { continue; }
        if (!isUserTurn(record, session)) continue;
        if (typeof record.uuid !== 'string') continue;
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

// The choice made in the GigaCode question dialog reaches the journal as the tool response of
// ask_user_question: only the client authors that record, it carries the chosen option verbatim, and
// it can appear after the question that asked for it. So it answers the question with the same
// authorship guarantee as a typed turn. The tool name decides, never the payload text — another tool
// can quote the same words back.
function questionAnswer(record, session) {
  if (!session || record?.sessionId !== session) return '';
  if (record.type !== 'tool_result' || record.provenance !== 'tool_result') return '';
  if (record.message?.role !== 'user' || record.backgroundTurn || record.isSidechain ||
    record.forkedFrom || record.agentName) return '';
  const parts = record.message?.parts;
  if (!Array.isArray(parts) || parts.length !== 1) return '';
  const answer = parts[0]?.functionResponse;
  if (!answer || answer.name !== 'ask_user_question') return '';
  const output = answer.response?.output;
  return typeof output === 'string' ? output.trim() : '';
}

function sameTurn(first, second) {
  if (!first || !second || first.session !== second.session) return false;
  return first.message && second.message ? first.message === second.message : first.prompt === second.prompt;
}

module.exports = { currentTurn, sameTurn, isUserTurn, authoredText, questionAnswer };
