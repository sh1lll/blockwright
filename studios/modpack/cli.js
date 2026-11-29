#!/usr/bin/env node
// Modpack Studio CLI:
//   node studios/modpack/cli.js <dir> [--mc 1.20.1] [--loader fabric] [--entries]
// Prints the JSON report. Exit code: 0 = no errors, 1 = errors found, 2 = usage.
import { scanFolder, analyze } from './analyze.js';

const LOADERS = ['fabric', 'quilt', 'forge', 'neoforge', 'legacy-forge'];

function parseArgs(argv) {
  const out = { dir: null, mc: undefined, loader: undefined, entries: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      if (a.includes('=')) return a.slice(a.indexOf('=') + 1);
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '--mc' || a.startsWith('--mc=')) out.mc = val();
    else if (a === '--loader' || a.startsWith('--loader=')) out.loader = val().toLowerCase();
    else if (a === '--entries') out.entries = true;
    else if (a === '-h' || a === '--help') out.help = true;
    else if (a.startsWith('-')) throw new Error(`Unknown option ${a}`);
    else if (!out.dir) out.dir = a;
    else throw new Error(`Unexpected argument ${a}`);
  }
  if (out.loader && !LOADERS.includes(out.loader)) throw new Error(`--loader must be one of ${LOADERS.join(', ')}`);
  return out;
}

const USAGE = 'Usage: node studios/modpack/cli.js <dir> [--mc <version>] [--loader fabric|quilt|forge|neoforge|legacy-forge] [--entries]';

let args;
try { args = parseArgs(process.argv.slice(2)); } catch (e) { console.error(`${e.message}\n${USAGE}`); process.exit(2); }
if (args.help || !args.dir) { console[args.help ? 'log' : 'error'](USAGE); process.exit(args.help ? 0 : 2); }

try {
  const entries = scanFolder(args.dir);
  const report = analyze(entries, { minecraft: args.mc, loader: args.loader });
  if (args.entries) report.entries = entries; // raw parsed metadata, for debugging
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.summary.errors ? 1 : 0;
} catch (e) {
  console.error(`modpack: ${e.message}`);
  process.exit(2);
}
