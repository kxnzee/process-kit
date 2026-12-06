'use strict';
// The workstation integration installs this executable outside the agent workspace.
// Its only operations are checking consent and looking up an existing effect.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');

function installed() {
  const windows = process.platform === 'win32';
  const file = windows ? 'C:\\Program Files\\RocKit\\act-host.exe' : '/opt/rockit/libexec/act-host';
  for (let entry = file; entry !== path.dirname(entry); entry = path.dirname(entry)) {
    let stat;
    try { stat = fs.lstatSync(entry, { throwIfNoEntry: false }); }
    catch { return null; }
    if (!stat || (entry === file ? !stat.isFile() : !stat.isDirectory())) return null;
    if (!windows && (stat.uid !== 0 || (stat.mode & 0o022))) return null;
  }
  return transport(file);
}

function transport(file, args = []) {
  return request => {
    const result = spawnSync(file, args, {
      cwd: path.dirname(file), env: process.platform === 'win32' ? { SystemRoot: 'C:\\Windows' } : {},
      input: JSON.stringify({ version: 1, request }), encoding: 'utf8',
      timeout: 15000, maxBuffer: 1024 * 1024, windowsHide: true
    });
    if (result.error || result.status !== 0) throw new Error('Канал подтверждения недоступен');
    return JSON.parse(result.stdout);
  };
}

function channel(lookup, spec) {
  function decision(request) {
    if (request.mode !== 'live' || request.definitionTest ||
        !['external-action', 'external-effect'].includes(request.purpose)) return null;
    try {
      const row = lookup(request);
      if (row?.requestId === request.id && typeof row.authority === 'string' && row.authority.trim() &&
          typeof row.reference === 'string' && row.reference.trim()) return row;
    } catch { /* A missing answer never authorizes a write or a retry. */ }
    return null;
  }
  function verify({ request, proof }) {
    const current = decision(request);
    if (!current || !isDeepStrictEqual(proof, proofOf(current))) return null;
    if (request.purpose === 'external-effect' && current.outcome === 'applied' &&
        (!Object.hasOwn(current, 'content') || !isDeepStrictEqual(spec.content, current.content))) return null;
    return current;
  }
  function proofOf(row) {
    return { outcome: row.outcome, authority: row.authority, reference: row.reference };
  }
  function card(base) {
    const approval = base.operation === 'approval-required';
    if (!approval && base.operation !== 'reconcile') return base;
    const request = approval ? base.approvalRequest : base.effectRequest;
    const row = decision(request);
    const receipt = row && { source: 'adapter', requestId: request.id, proof: proofOf(row) };
    if (approval && row?.outcome === 'approved') {
      return { ...base, operation: 'begin', stepStatus: 'pending', spec: { ...base.spec, approval: receipt },
        instruction: 'Вызовите run begin с данным spec. Только после успешного begin выполните порученную запись один раз.' };
    }
    if (!approval && row?.outcome === 'applied' && Object.hasOwn(row, 'content')) {
      return { ...base, operation: 'save', spec: { ...base.save, effect: receipt, content: row.content },
        instruction: 'Запись подтверждена. Вызовите run save с данным spec, затем run next.' };
    }
    if (!approval && row?.outcome === 'not-applied') {
      return { ...base, operation: 'retry', spec: { ...base.spec, effect: receipt },
        instruction: 'Хост подтвердил отсутствие эффекта. Вызовите run retry с данным spec, затем run next.' };
    }
    const consent = approval && row?.outcome === 'consent-required';
    const denied = approval && row?.outcome === 'denied';
    const code = consent ? 'act-consent-required' : denied ? 'act-denied' :
      !row ? 'act-channel-unavailable' : approval ? 'act-approval-unconfirmed' : 'act-effect-unconfirmed';
    return { ...base, recovery: { code }, instruction: consent ?
      'Покажите конкретное изменение и запросите только согласие в интерфейсе хоста. Затем снова run next.' :
      denied ? 'Получен отказ. Остановите запись и сообщите результат.' :
      'Повторите только сверку через run next при восстановлении связи. Сообщите текущий статус и доступный отчёт. Внешнюю операцию не повторяйте.' };
  }
  return { environment: { verifyApproval: verify, verifyEffect: verify }, card };
}
module.exports = { installed, transport, channel };
