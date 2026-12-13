'use strict';

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { within, writeJson } = require('./storage.cjs');

const HANDLE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const DAY = 24 * 60 * 60 * 1000;

function folder(directory, handle) {
  if (!HANDLE.test(handle)) throw new Error('invalid-arguments');
  return within(directory, 'handoffs', handle);
}

function discard(directory, handle) {
  fs.rmSync(folder(directory, handle), { recursive: true, force: true });
}

function expire(directory) {
  const root = within(directory, 'handoffs');
  if (!fs.existsSync(root)) return;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !HANDLE.test(entry.name)) continue;
    const stat = fs.statSync(folder(directory, entry.name), { throwIfNoEntry: false });
    if (stat && stat.mtimeMs < Date.now() - DAY) discard(directory, entry.name);
  }
}

function stage(directory, mode, sample) {
  if (sample.status !== 'ready') return { status: sample.status };
  const handle = randomUUID();
  const root = folder(directory, handle);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  try {
    const { batchId, limited, errors, previous, conversations } = sample;
    writeJson(within(root, 'request.json'), { mode, batchId });
    const input = within(root, 'sample.jsonl');
    const rows = [
      { batchId, limited, errors, conversations: conversations.length },
      ...previous.map(proposal => ({ previous: proposal })),
      ...conversations.flatMap((group, i) => group.map(message => ({ conversation: i + 1, ...message })))
    ];
    fs.writeFileSync(input, rows.map(row => JSON.stringify(row)).join('\n'), { flag: 'wx', mode: 0o600 });
    return { status: 'ready', handle, input, output: within(root, 'draft.json') };
  } catch (error) {
    discard(directory, handle);
    throw error;
  }
}

function draft(directory, handle) {
  const root = folder(directory, handle);
  const request = JSON.parse(fs.readFileSync(within(root, 'request.json'), 'utf8'));
  if (!['--initial', '--scheduled', '--consent'].includes(request.mode)) throw new Error('invalid-input');
  return { ...request, file: within(root, 'draft.json') };
}

function exists(directory, handle) {
  return fs.existsSync(folder(directory, handle));
}

module.exports = { stage, draft, discard, expire, exists };
