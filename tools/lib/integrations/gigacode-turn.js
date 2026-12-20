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

// A resumed headless session can reuse its first prompt ID. In that case the
// latest actual user message identifies the new turn. Never persist its text.
function currentTurn(cwd, session = process.env.QWEN_CODE_SESSION_ID) {
  return readTurn(cwd, session);
}

// Authorize a reply only in the conversation branch where the question was shown.
function confirmedReply(cwd, decision) {
  if (!decision?.question) return null;
  return readTurn(cwd, process.env.QWEN_CODE_SESSION_ID, decision)?.message || null;
}

function latestUserTurn(cwd) {
  const turn = readTurn(cwd, process.env.QWEN_CODE_SESSION_ID, null);
  return turn?.message ? JSON.stringify([turn.session, turn.message]) : null;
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

function answeredQuestion(lines, user, { question, confirmation, decision, reference }) {
  const answer = authoredText(user);
  let expected = question;
  if (decision === 'retry') {
    if (!/^(да|повтори(?:те)?|да[,\s]+повтори(?:те)?|разрешаю|подтверждаю)[.!]?$/iu.test(answer)) return false;
  } else {
    if (!['applied', 'not-applied'].includes(decision) || typeof reference !== 'string') return false;
    if (/^(да|подтверждаю)[.!]?$/iu.test(answer)) {
      if (!confirmation) return false;
      expected = confirmation;
    } else {
      const label = /^(номер записи|номер отказа|номер|ссылка|№)\s*[:№]?\s+/iu.exec(answer);
      if (label) {
        const kind = label[1].toLowerCase();
        if (kind === 'номер записи' && decision !== 'applied' || kind === 'номер отказа' && decision !== 'not-applied') return false;
      }
      if (answer.slice(label?.[0].length || 0) !== reference || !/^\S+$/u.test(reference)) return false;
      if (!label && !/(?:[0-9]|[a-z][:/_-][a-z0-9])/iu.test(reference) && !(URL.canParse(reference) && /^https?:\/\//iu.test(reference))) return false;
    }
  }
  let parent = user.parentUuid;
  if (!parent) return false;
  for (const line of lines) {
    if (!line.trim()) continue;
    const record = JSON.parse(line);
    if (record.uuid !== parent) continue;
    if (record.sessionId !== user.sessionId || record.isSidechain || record.forkedFrom || record.agentName || record.backgroundTurn) return false;
    if (record.type === 'system') { parent = record.parentUuid; if (!parent) return false; continue; }
    if (record.type !== 'assistant' || record.message?.role !== 'model') return false;
    const parts = record.message.parts;
    if (!Array.isArray(parts) || parts.some(part => part.functionCall || part.functionResponse)) return false;
    const visible = parts.filter(part => !part.thought && typeof part.text === 'string').map(part => part.text).join('').trim();
    return visible === expected;
  }
  return false;
}

function activeRuntime(profile) {
  if (process.env.GIGACODE_RUNTIME_DIR) return process.env.GIGACODE_RUNTIME_DIR;
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(profile, 'settings.json'), 'utf8'));
    const runtime = settings.advanced?.runtimeOutputDir;
    if (!runtime) return profile;
    const dir = runtime.replace(/^~(?=[/\\]|$)/, os.homedir());
    return path.isAbsolute(dir) ? dir : null;
  } catch (error) {
    return error.code === 'ENOENT' ? profile : null;
  }
}

function readTurn(cwd, session, reply) {
  const strict = reply !== undefined;
  const prompt = process.env.QWEN_CODE_PROMPT_ID || null;
  if (!session || !/^[\w-]+$/.test(session)) return null;
  const owner = { session, prompt, message: null };
  const home = path.join(os.homedir(), '.gigacode');
  const profile = (process.env.GIGACODE_HOME || home).replace(/^~(?=[/\\]|$)/, os.homedir());
  const candidates = strict ? [activeRuntime(profile)] : [process.env.GIGACODE_RUNTIME_DIR, profile, home];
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
        if (!line.trim() || (!strict && !line.includes('"real_user"'))) continue;
        let record;
        try { record = JSON.parse(line); } catch { if (strict) return null; continue; }
        if (!isUserTurn(record, session)) continue;
        if (strict && (!isAuthoredReply(record) || (reply && !answeredQuestion(lines, record, reply)))) return null;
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

// Call after isUserTurn, so an ineligible newer user turn invalidates an older reply.
function isAuthoredReply(record) {
  return typeof record.uuid === 'string' && Boolean(record.uuid.trim()) &&
    (!record.subtype || record.subtype === 'mid_turn_user_message') &&
    ![record.source, record.promptSource, record.origin?.kind].includes('cron') &&
    !record.systemPayload?.attachmentReferences?.length;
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

module.exports = { currentTurn, sameTurn, isUserTurn, authoredText, questionAnswer, confirmedReply, latestUserTurn };
