'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Only the input UI differs. PowerShell answers a single Git helper request
// when the Windows agent has no terminal or askpass. It never keeps a session.
const dialog = String.raw`
$ErrorActionPreference = 'Stop'
$c = Get-Credential -Message ('RocKit / ' + $env:RK_FEEDBACK_ORIGIN)
if (!$c) { exit 2 }
$user = $c.UserName
$pass = $c.GetNetworkCredential().Password
if (!$user -or !$pass -or ($user + $pass) -match '[\r\n\x00]') { exit 2 }
$b = [Text.Encoding]::UTF8.GetBytes('username=' + $user + [char]10 + 'password=' + $pass + [char]10)
try { [Console]::OpenStandardOutput().Write($b, 0, $b.Length) }
finally { [Array]::Clear($b, 0, $b.Length); $c.Password.Dispose() }
`;

function options(address) {
  const env = process.env;
  const git = args => spawnSync('git', args, {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, windowsHide: true,
  }).stdout?.trim();
  if (env.GIT_ASKPASS || env.SSH_ASKPASS || git(['config', '--get', 'core.askPass']) ||
      (process.stdin.isTTY && env.GIT_TERMINAL_PROMPT !== '0')) return { flags: [], env: {} };
  if (process.platform === 'win32') {
    const ps = path.join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    if (!fs.existsSync(ps)) return;
    const command = Buffer.from(dialog, 'utf16le').toString('base64');
    const helper = '!f() { if test "$1" = get; then "$RK_PS" -NoLogo -NoProfile -STA -EncodedCommand ' + command + '; fi; }; f';
    return { flags: ['-c', 'credential.helper=' + helper],
      env: { RK_PS: ps.replaceAll('\\', '/'), RK_FEEDBACK_ORIGIN: new URL(address).origin } };
  }
  const dir = git(['--exec-path']);
  if (!dir || !path.isAbsolute(dir) || !(env.DISPLAY || process.platform === 'darwin')) return;
  const askpass = path.join(dir, 'git-gui--askpass');
  try { fs.accessSync(askpass, fs.constants.X_OK); } catch { return; }
  return { flags: [], env: { GIT_ASKPASS: askpass } };
}

module.exports = { options };
