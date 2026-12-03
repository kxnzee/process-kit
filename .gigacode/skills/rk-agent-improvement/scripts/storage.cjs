'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function within(base, ...segments) {
  let directory = base;
  for (const part of segments) {
    if (!part || part === '.' || part === '..' || part.includes('/') || part.includes('\\')) {
      throw new Error('invalid-path');
    }
    directory = path.join(directory, part);
    if (fs.lstatSync(directory, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('invalid-path');
  }
  return directory;
}

function resolveLocation(value) {
  return /^~(?:[/\\]|$)/.test(value)
    ? path.join(os.homedir(), ...value.slice(2).split(/[/\\]+/))
    : path.resolve(value);
}

function projectDirectory(directory) {
  const project = process.platform === 'win32' ? directory.toLowerCase() : directory;
  // Match GigaCode's encoding of UTF-16 code units.
  return project.replace(/[^a-zA-Z0-9]/g, '-');
}

function profilePaths(home) {
  let resolved;
  try {
    resolved = fs.realpathSync(home);
  } catch (error) {
    if (error.code === 'ENOENT') return [home];
    throw error;
  }
  if (process.platform !== 'win32') return [resolved];
  try {
    // The native path uses the casing of the directory on disk.
    return [fs.realpathSync.native(resolved), resolved];
  } catch (error) {
    if (['EACCES', 'EPERM'].includes(error.code)) return [resolved];
    throw error;
  }
}

function copyState(source, directory) {
  const temporary = fs.mkdtempSync(within(path.dirname(directory), '.migrate-'));
  try {
    fs.cpSync(source, temporary, {
      recursive: true,
      filter: file => {
        const info = fs.lstatSync(file);
        return info.isFile() || info.isDirectory();
      }
    });
    fs.renameSync(temporary, directory);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

function stateDirectory(home, workspace) {
  const [profile, previousProfile = profile] = profilePaths(home);
  const directory = within(workspace, '.history', 'rk-agent-improvement', digest(profile));
  if (fs.existsSync(directory)) return directory;
  let legacy = profile === previousProfile ? null : within(path.dirname(directory), digest(previousProfile));
  if (!legacy || !fs.lstatSync(legacy, { throwIfNoEntry: false })?.isDirectory()) {
    const workspaceKey = digest(workspace);
    const skillData = within(home, 'skill-data', 'rk-agent-improvement', workspaceKey);
    legacy = fs.lstatSync(skillData, { throwIfNoEntry: false })?.isDirectory()
      ? skillData
      : within(home, 'extension-data', 'agent-improvement', workspaceKey);
  }
  if (!fs.lstatSync(legacy, { throwIfNoEntry: false })?.isDirectory()) return directory;

  fs.mkdirSync(path.dirname(directory), { recursive: true, mode: 0o700 });
  try {
    try {
      fs.renameSync(legacy, directory);
    } catch (error) {
      if (!['EXDEV', 'EACCES', 'EPERM'].includes(error.code)) throw error;
      // Some workspaces cannot rename a directory out of the GigaCode profile.
      copyState(legacy, directory);
    }
  } catch (error) {
    // Another hook or command might have moved this workspace while we were preparing the destination.
    if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) throw error;
  }
  return directory;
}

function sessionRuntime(file) {
  try {
    const runtime = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof runtime === 'string' && path.isAbsolute(runtime) ? runtime : null;
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

function rememberTranscriptLocation(directory, workspace, session, transcript) {
  if (typeof transcript !== 'string' || !path.isAbsolute(transcript) ||
      path.basename(transcript) !== `${session}.jsonl`) return;
  const chats = path.dirname(transcript);
  const project = path.dirname(chats);
  const projects = path.dirname(project);
  if (path.basename(chats) !== 'chats' || path.basename(projects) !== 'projects' ||
      ![workspace, fs.realpathSync(workspace)].some(candidate => projectDirectory(candidate) === path.basename(project))) return;
  const runtime = path.dirname(projects);
  const file = within(directory, 'transcript-runtime', `${digest(session)}.json`);
  if (sessionRuntime(file) !== runtime) writeJson(file, runtime);
}

function workspaceState(workspace) {
  const home = resolveLocation(process.env.GIGACODE_HOME || path.join(os.homedir(), '.gigacode'));
  const directory = stateDirectory(home, fs.realpathSync(workspace));
  const configuredRuntime = process.env.GIGACODE_RUNTIME_DIR;
  const session = process.env.QWEN_CODE_SESSION_ID;
  let runtime = home;
  if (configuredRuntime) {
    runtime = resolveLocation(configuredRuntime);
  } else if (session) {
    runtime = sessionRuntime(within(directory, 'transcript-runtime', `${digest(session)}.json`)) ?? home;
  }
  return { home, runtime, directory };
}

function writeJson(file, data) {
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = within(directory, `.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function readEvents(directory) {
  let entries;
  try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return entries.filter(entry => entry.isFile() &&
    /^(?:review-update-[1-9]\d*|(?:review|decision|application|verification|delivery|schedule|cronclaim|croncreated|cronsettled|cronreleased)-[a-f0-9-]+)\.json$/.test(entry.name))
    .map(entry => {
      const event = JSON.parse(fs.readFileSync(within(directory, entry.name), 'utf8'));
      if (event.version !== 1 || typeof event.at !== 'string' || typeof event.id !== 'string') {
        throw new Error('invalid-state');
      }
      if (entry.name.startsWith('review-update-') && (
        !Number.isSafeInteger(event.revision) || entry.name !== `review-update-${event.revision}.json` ||
        !['review', 'schedule'].includes(event.type)
      )) throw new Error('invalid-state');
      return event;
    })
    .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
}

function publish(directory, type, data, identity = randomUUID(), fileName) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const id = `${type}-${identity}`;
  const event = { version: 1, type, id, at: new Date().toISOString(), ...data };
  const temporary = within(directory, `.${randomUUID()}.tmp`);
  const destination = within(directory, fileName ?? `${id}.json`);
  try {
    fs.writeFileSync(temporary, JSON.stringify(event), { flag: 'wx', mode: 0o600 });
    fs.linkSync(temporary, destination);
    return event;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return null;
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function publishReviewUpdate(directory, events, type, data, identity) {
  const previous = events.findLast(event => event.type === 'review' || event.type === 'schedule');
  const revision = (events.findLast(event => Number.isSafeInteger(event.revision))?.revision ?? 0) + 1;
  const lastTime = Date.parse(previous?.at) || 0;
  const at = new Date(Math.max(Date.now(), lastTime + 1)).toISOString();
  // Consent changes and saved reviews compete for the same next revision.
  return publish(directory, type, { ...data, revision, at }, identity, `review-update-${revision}.json`);
}

module.exports = {
  digest, within, projectDirectory, workspaceState, rememberTranscriptLocation, writeJson, readEvents, publish,
  publishReviewUpdate
};
