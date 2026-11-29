#!/usr/bin/env node
// Usage: node studios/version/cli.js <world-folder | level.dat>
// Prints the inspectWorld() result as JSON. Exit code 1 on error.

import { inspectWorld } from './inspect.js';

const target = process.argv[2];
if (!target || target === '-h' || target === '--help') {
  console.error('Usage: node studios/version/cli.js <world-folder | level.dat>');
  process.exit(target ? 0 : 1);
}

try {
  console.log(JSON.stringify(inspectWorld(target), null, 2));
} catch (err) {
  console.error(JSON.stringify({ error: err.message }, null, 2));
  process.exit(1);
}
