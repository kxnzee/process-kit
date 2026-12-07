'use strict';

const fullSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function baseFromHistory(git, configPath) {
  const added = git('log', '--first-parent', '--no-renames', '--diff-filter=A', '--format=%H %P', 'HEAD', '--', configPath);
  if (!added) return null;
  const [commit, parent, ...other] = added.split(/\s+/);
  if (other.length || !fullSha.test(commit) || !fullSha.test(parent)) return null;

  // rk-init commits the new owner's config on its own. Its only parent is the
  // original checkout, even when Git recreated the branch ref in another clone.
  const changes = git('diff-tree', '--no-commit-id', '--name-only', '--no-renames', '-r', '-z', parent, commit, '--');
  if (changes !== configPath + '\0') return null;
  const entry = git('ls-tree', commit, '--', configPath);
  if (!/^100(?:644|755) blob /.test(entry || '')) return null;
  return git('ls-tree', parent, '--', configPath) === '' ? parent : null;
}

function branchBase(git, branch) {
  const configPath = branch === 'my' ? 'config/my/config.json' : 'config/team/config.json';
  const recorded = git('config', '--local', '--get', `branch.${branch}.rockitBase`);
  if (recorded !== null) {
    if (!fullSha.test(recorded) || git('merge-base', '--is-ancestor', recorded, 'HEAD') === null) {
      return { base: null, invalid: true };
    }
    const configAtBase = git('ls-tree', recorded, '--', configPath);
    if (configAtBase === null) return { base: null, invalid: true };
    if (configAtBase === '') return { base: recorded, invalid: false };
    // Older recovery could save the tip of a re-created my ref. The owner's
    // config already exists there, so that commit cannot be the original base.
  }

  const base = baseFromHistory(git, configPath);
  return { base, invalid: recorded !== null && base === null };
}

module.exports = { branchBase };
