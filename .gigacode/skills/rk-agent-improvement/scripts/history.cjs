'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { digest, within, projectDirectory } = require('./storage.cjs');

const PERIOD_DAYS = 30;
const MAX_FILES = 60;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_CONVERSATIONS = 30;
const MAX_PER_CONVERSATION = 6;
const MAX_CHARS_PER_CONVERSATION = 1200;
const OVER_MESSAGE_LIMIT = Symbol('over-message-limit');
const BUILTIN_CONTEXT = /<qwen:(user-prompt-submit-context|session-start-context)\b[^>]*>[\s\S]*?<\/qwen:\1>/gi;

function messageText(record) {
  const parts = record.message?.parts;
  if (record.type !== 'user' || (record.message?.role ?? 'user') !== 'user' || !Array.isArray(parts)) return '';
  if ((record.provenance !== undefined && record.provenance !== 'real_user') ||
      (record.subtype && record.subtype !== 'mid_turn_user_message') || record.backgroundTurn) return '';
  if ([record.source, record.promptSource, record.origin?.kind].includes('cron')) return '';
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
  const text = original.replace(BUILTIN_CONTEXT, '').trim();
  if (text.length > MAX_CHARS_PER_CONVERSATION * 2 || Array.from(text).length > MAX_CHARS_PER_CONVERSATION) return OVER_MESSAGE_LIMIT;
  if (/(?:\/|:)(?:rk-)?agent-improvement\b|\x60{3}|-----BEGIN |\bBearer\s+\S|\$secret:|<[\/]?(?:qwen:|state_snapshot\b)|\b(?:token|secret|password|api[_-]?key)\s*[:=]/i.test(text)) return '';
  return text.replace(/https?:\/\/[^\s<>]+/gi, '[ссылка]').replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[адрес]');
}

function messageTime(timestamp) {
  if (typeof timestamp === 'string') return /^\d{4}-\d\d-\d\dT/.test(timestamp) ? Date.parse(timestamp) : NaN;
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return NaN;
  return timestamp < 1e12 ? timestamp * 1000 : timestamp;
}

// Ошибки чтения сообщаются через throw; штатные отсечения по объёму возвращаются в поле limited.
function readConversation(file, sourceKey, since, now) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  let contents;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return { limited: { oversizeFile: true } };
    const bytes = Buffer.alloc(stat.size);
    let count = 0;
    for (let read; count < bytes.length; count += read) {
      read = fs.readSync(fd, bytes, count, bytes.length - count, count);
      if (read === 0) break;
    }
    contents = bytes.toString('utf8', 0, count);
  } finally {
    fs.closeSync(fd);
  }

  let malformed = 0;
  let trimmed = false;
  let currentMessage = null;
  const messages = [];
  for (const line of contents.split('\n')) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch { malformed++; continue; }
    if (!record || typeof record !== 'object') continue;
    if (record.forkedFrom || record.isSidechain || record.agentName) {
      return { limited: malformed ? { malformedRows: malformed } : null };
    }
    const time = messageTime(record.timestamp);
    if (!(time >= since && time <= now)) continue;
    if (record.type === 'tool_result' && currentMessage && !record.backgroundTurn && !record.parentToolCallId &&
        (record.provenance === undefined || record.provenance === 'tool_result')) {
      const status = record.toolCallResult?.status;
      if (status === 'success' || status === 'error') {
        currentMessage.toolResults ??= { succeeded: 0, failed: 0 };
        currentMessage.toolResults[status === 'success' ? 'succeeded' : 'failed']++;
      }
    }
    if (record.type !== 'user') continue;
    const text = messageText(record);
    currentMessage = null;
    if (text === OVER_MESSAGE_LIMIT) {
      trimmed = true;
      continue;
    }
    if (!text) continue;
    const id = digest([sourceKey, record.uuid ?? null, time, text]).slice(0, 24);
    currentMessage = { id, time, text };
    messages.push(currentMessage);
  }
  messages.sort((a, b) => b.time - a.time);
  const limited = {};
  if (malformed) limited.malformedRows = malformed;
  if (trimmed || messages.length > MAX_PER_CONVERSATION) limited.messagesTrimmed = true;
  return {
    messages: messages.slice(0, MAX_PER_CONVERSATION),
    limited: Object.keys(limited).length ? limited : null
  };
}

function recentConversations(workspace, runtime, reviewed, serviceSessions) {
  // Keep evidence IDs from older workspace-only reviews valid in their local journal.
  const localProjects = new Set([workspace, fs.realpathSync(workspace)].map(projectDirectory));
  const now = Date.now();
  const since = now - PERIOD_DAYS * 86_400_000;
  const result = { status: 'empty', periodDays: PERIOD_DAYS, conversations: [], limited: null, errors: null };
  const limited = {};
  const errors = {};
  const files = [];
  let foundStore = false;

  let projects;
  try {
    projects = fs.readdirSync(within(runtime, 'projects'), { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return { ...result, status: 'missing' };
    return { ...result, status: 'unavailable', errors: { unreadFiles: 1 } };
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    try {
      const chats = within(runtime, 'projects', project.name, 'chats');
      for (const entry of fs.readdirSync(chats, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.jsonl') || serviceSessions.has(entry.name.slice(0, -6))) continue;
        const file = path.join(chats, entry.name);
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (stat?.isFile() && stat.mtimeMs >= since) {
          if (stat.size > MAX_FILE_BYTES) {
            limited.oversizeFiles = (limited.oversizeFiles ?? 0) + 1;
            continue;
          }
          const sourceKey = localProjects.has(project.name) ? entry.name : project.name + '/' + entry.name;
          files.push({ file, sourceKey, modified: stat.mtimeMs });
        }
      }
      foundStore = true;
    } catch (error) {
      if (error.code !== 'ENOENT') errors.unreadFiles = (errors.unreadFiles ?? 0) + 1;
    }
  }

  files.sort((a, b) => b.modified - a.modified || a.file.localeCompare(b.file));
  if (files.length > MAX_FILES) limited.filesOverLimit = true;
  const withNewMessages = [];
  const alreadyReviewed = [];
  for (const { file, sourceKey } of files.slice(0, MAX_FILES)) {
    try {
      const read = readConversation(file, sourceKey, since, now);
      if (read.limited) {
        if (read.limited.oversizeFile) limited.oversizeFiles = (limited.oversizeFiles ?? 0) + 1;
        if (read.limited.malformedRows) errors.malformedRows = (errors.malformedRows ?? 0) + read.limited.malformedRows;
        if (read.limited.messagesTrimmed) limited.messagesTrimmed = true;
      }
      if (read.messages?.length) {
        const group = read.messages.some(message => !reviewed.has(message.id)) ? withNewMessages : alreadyReviewed;
        group.push(read.messages);
      }
    } catch {
      errors.unreadFiles = (errors.unreadFiles ?? 0) + 1;
    }
  }

  const candidates = withNewMessages.concat(alreadyReviewed);
  const conversations = candidates.slice(0, MAX_CONVERSATIONS);
  if (candidates.length > MAX_CONVERSATIONS) limited.conversationsOverLimit = true;

  const fresh = conversations.map(group => group.filter(message => !reviewed.has(message.id)));
  const context = conversations.map(group => group.filter(message => reviewed.has(message.id)));
  const remainingChars = conversations.map(() => MAX_CHARS_PER_CONVERSATION);
  const selected = new Set();
  for (const groups of [fresh, context]) {
    if (groups === context && !selected.size) break;
    for (let index = 0; index < MAX_PER_CONVERSATION; index++) {
      for (const [conversation, group] of groups.entries()) {
        const message = group[index];
        if (!message) continue;
        const chars = Array.from(message.text).length;
        if (chars > remainingChars[conversation]) continue;
        selected.add(message);
        remainingChars[conversation] -= chars;
      }
    }
  }
  if (selected.size > 0 && selected.size < conversations.reduce((sum, group) => sum + group.length, 0)) {
    limited.messagesTrimmed = true;
  }
  for (const messages of conversations) {
    const included = messages.filter(message => selected.has(message)).reverse();
    if (included.length) result.conversations.push(included.map(({ id, time, text, toolResults }) => ({
      id, date: new Date(time).toISOString().slice(0, 10), text, fresh: !reviewed.has(id),
      ...(toolResults && { toolResults })
    })));
  }
  if (Object.keys(limited).length) result.limited = limited;
  if (Object.keys(errors).length) result.errors = errors;
  result.partial = Boolean(result.limited || result.errors);
  if (result.conversations.length) result.status = 'ready';
  else if (conversations.length) result.status = 'up-to-date';
  else if (result.partial) result.status = 'unavailable';
  else if (!foundStore) result.status = 'missing';
  return result;
}

module.exports = { recentConversations };
