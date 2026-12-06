'use strict';
// Only used by child processes of the isolated CLI scenario. Never inspect a machine's real host.
const path = require('node:path');
const host = require(path.join(process.cwd(), 'tools/lib/integrations/act-host.js'));
host.installed = () => process.env.RK_TEST_LEDGER
  ? host.transport(process.execPath, [path.join(__dirname, 'host-fixture.js'), process.env.RK_TEST_LEDGER])
  : null;
