'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { digest, within, projectDirectory } = require('./storage.cjs');

const PERIOD_DAYS = 30;
const MAX_FILES = 20;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_MESSAGES = 24;
const MAX_PER_CONVERSATION = 6;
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
  if (text.length > 700 || /(?:\/|:)(?:rk-)?agent-improvement\b|\x60{3}|-----BEGIN |\bBearer\s+\S|\$secret:|<[\/]?(?:qwen:|state_snapshot\b)|\b(?:token|secret|password|api[_-]?key)\s*[:=]/i.test(text)) return '';
  return text.replace(/https?:\/\/[^\s<>]+/gi, '[ссылка]').replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[адрес]');
}

function messageTime(timestamp) {
  if (typeof timestamp === 'string') return /^\d{4}-\d\d-\d\dT/.test(timestamp) ? Date.parse(timestamp) : NaN;
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return NaN;
  return timestamp < 1e12 ? timestamp * 1000 : timestamp;
}

function readConversation(file, directories, since, now) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  let contents;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return { partial: true };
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

  let matches = false;
  let partial = false;
  let currentMessage = null;
  const messages = [];
  for (const line of contents.split('\n')) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch { partial = true; continue; }
    if (!record || typeof record !== 'object') continue;
    if (record.forkedFrom || record.isSidechain || record.agentName) return { partial };
    if (record.cwd !== undefined) {
      if (typeof record.cwd !== 'string' || !path.isAbsolute(record.cwd) ||
          !directories.some(dir => path.relative(dir, record.cwd) === '')) return { partial };
      matches = true;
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
    if (!text) continue;
    const id = digest([path.basename(file), record.uuid ?? null, time, text]).slice(0, 24);
    currentMessage = { id, time, text };
    messages.push(currentMessage);
  }
  // The encoded project directory is lossy, so even a matching folder is not proof of ownership.
  if (!matches) return { partial: true };
  messages.sort((a, b) => b.time - a.time);
  return { messages: messages.slice(0, MAX_PER_CONVERSATION), partial };
}

function recentConversations(workspace, runtime, reviewed) {
  const directories = [...new Set([workspace, fs.realpathSync(workspace)])];
  const now = Date.now();
  const since = now - PERIOD_DAYS * 86_400_000;
  const result = { status: 'empty', periodDays: PERIOD_DAYS, partial: false, conversations: [] };
  const files = [];
  let foundStore = false;

  for (const project of new Set(directories.map(projectDirectory))) {
    try {
      const chats = within(runtime, 'projects', project, 'chats');
      for (const entry of fs.readdirSync(chats, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
        const file = path.join(chats, entry.name);
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (stat?.isFile() && stat.mtimeMs >= since) files.push({ file, modified: stat.mtimeMs });
      }
      foundStore = true;
    } catch (error) {
      if (error.code !== 'ENOENT') result.partial = true;
    }
  }

  files.sort((a, b) => b.modified - a.modified || a.file.localeCompare(b.file));
  result.partial ||= files.length > MAX_FILES;
  const conversations = [];
  for (const { file } of files.slice(0, MAX_FILES)) {
    try {
      const { messages, partial } = readConversation(file, directories, since, now);
      result.partial ||= partial;
      if (messages?.length) conversations.push(messages);
    } catch {
      result.partial = true;
    }
  }

  const recent = conversations.flat().sort((a, b) => b.time - a.time || a.id.localeCompare(b.id));
  const fresh = recent.filter(message => !reviewed.has(message.id)).slice(0, MAX_MESSAGES);
  const context = fresh.length ? recent.filter(message => reviewed.has(message.id)).slice(0, MAX_MESSAGES - fresh.length) : [];
  const selected = new Set([...fresh, ...context]);
  for (const messages of conversations) {
    const included = messages.filter(message => selected.has(message)).reverse();
    if (included.length) result.conversations.push(included.map(({ id, time, text, toolResults }) => ({
      id, date: new Date(time).toISOString().slice(0, 10), text, fresh: !reviewed.has(id),
      ...(toolResults && { toolResults })
    })));
  }
  if (result.conversations.length) result.status = 'ready';
  else if (recent.length) result.status = 'up-to-date';
  else if (result.partial) result.status = 'unavailable';
  else if (!foundStore) result.status = 'missing';
  return result;
}

module.exports = { recentConversations };
