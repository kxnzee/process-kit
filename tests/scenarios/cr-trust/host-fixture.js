'use strict';
// Spawned out-of-process by the scenario. The ledger and consent come from the test owner.
const fs = require('node:fs');
const {request} = JSON.parse(fs.readFileSync(0, 'utf8'));
const record = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
if (record.offline) process.exit(1);
if (record.invalid) { process.stdout.write('invalid'); process.exit(0); }
let outcome = 'unknown';
const approval = request.purpose === 'external-action';
const sameGrant = request.runId === record.runId && request.action === 'my-cr-comment' &&
  request.params.text === record.text;
if (approval) outcome = sameGrant ? record.consent : 'denied';
const effect = record.effects[request.attemptId];
if (!approval && sameGrant && effect) outcome = effect.outcome;
const result = { requestId: request.id, authority: 'host-fixture', reference: approval ? 'grant-1' : request.attemptId, outcome };
if (outcome === 'applied') result.content = effect.content;
process.stdout.write(JSON.stringify(result));
