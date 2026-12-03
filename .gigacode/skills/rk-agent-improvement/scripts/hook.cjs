'use strict';

const fs = require('node:fs');
const activity = require('./activity.cjs');
const cron = require('./cron.cjs');

try {
  const event = JSON.parse(fs.readFileSync(0, 'utf8'));
  const cronOutput = cron.observe(event);
  const output = cronOutput ?? activity.observe(event);
  if (output) console.log(JSON.stringify(output));
} catch {
  // A malformed event or unavailable activity state must not interrupt a turn.
}
