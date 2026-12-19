#!/usr/bin/env node
// wizard: `cli.js totals [days] [--json]` prints the daily totals, anything else starts the server
if (process.argv[2] === 'totals') {
  try {
    console.log(require('./lib/totals').report(require('./config').uploadDir, process.argv.slice(3)));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
} else {
  require('./app');
}
