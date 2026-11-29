// Builds the downloadable app for the platform it runs on: one self-contained executable
// (Node single-executable application) with the bundled, minified server and its files
// embedded.
//
//   node build/build.mjs   → dist/blockwright-<version>-<macos|windows|linux>-<arm64|x64>.<zip|tar.gz>
//
// Runtime: BLOCKWRIGHT_NODE, else build/cache/node-v22.*-<platform>-<arch>, else the official
// Node.js running this script (CI installs it with actions/setup-node).
// Engines: built with make -C engine all, unless BLOCKWRIGHT_SKIP_MAKE is set (Windows CI
// builds them in an MSYS2 shell first).

import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { inject } from 'postject';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const VERSION = pkg.version;
const PLATFORM = { darwin: 'macos', win32: 'windows', linux: 'linux' }[process.platform];
if (!PLATFORM) throw new Error(`Unsupported platform ${process.platform}.`);
const WIN = process.platform === 'win32', MAC = process.platform === 'darwin';
const EXE = WIN ? '.exe' : '';
const NAME = `blockwright-${VERSION}-${PLATFORM}-${process.arch}`;
const STAGE = join(ROOT, 'dist', 'stage');
const OUT = join(ROOT, 'dist', NAME);
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', cwd: ROOT, ...opts });
const posix = p => p.split(sep).join('/');

const cacheDir = join(ROOT, 'build', 'cache');
const cached = existsSync(cacheDir) && readdirSync(cacheDir).find(d => d === `node-v22-${process.platform}-${process.arch}` || new RegExp(`^node-v22\\..*-${process.platform}-${process.arch}$`).test(d));
const NODE = process.env.BLOCKWRIGHT_NODE || (cached ? join(cacheDir, cached, 'bin', 'node') : process.execPath);
console.log(`Building ${NAME} with ${NODE}`);

rmSync(join(ROOT, 'dist'), { recursive: true, force: true });
mkdirSync(STAGE, { recursive: true });
mkdirSync(OUT, { recursive: true });

// 1. Engines.
if (!process.env.BLOCKWRIGHT_SKIP_MAKE) run('make', ['-C', 'engine', 'all']);
const executables = [`engine/mcseed${EXE}`, `engine/mcextras${EXE}`];
for (const e of executables) if (!existsSync(join(ROOT, e))) throw new Error(`${e} missing — build the engines first.`);

// 2. Bundle + minify the server (the Anthropic SDK is optional and not bundled).
await build({
  entryPoints: [join(ROOT, 'build', 'sea-main.cjs')], bundle: true, platform: 'node', format: 'cjs', target: 'node22',
  minify: true, external: ['@anthropic-ai/sdk'], define: { 'process.env.BLOCKWRIGHT_BUILD_VERSION': JSON.stringify(VERSION) },
  logLevel: 'error', outfile: join(STAGE, 'app.cjs'),
});

// 3. Files the app unpacks on first launch (paths always use "/").
const walk = d => readdirSync(d).flatMap(f => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
const files = [
  ...walk(join(ROOT, 'web')),
  ...walk(join(ROOT, 'data')),
  ...executables.map(e => join(ROOT, e)),
  ...['latest.json', 'convert-latest.json', 'crosscheck.json', 'bedrock-latest.json', 'extras-latest.json', 'content-latest.json', 'chunker-latest.json']
    .map(f => join(ROOT, 'verify', 'results', f)).filter(existsSync),
].map(p => posix(relative(ROOT, p)));
writeFileSync(join(STAGE, 'manifest.json'), JSON.stringify({ version: VERSION, files, executables }));
const assets = { 'manifest.json': join(STAGE, 'manifest.json') };
for (const f of files) assets[f] = join(ROOT, f);

writeFileSync(join(STAGE, 'sea-config.json'), JSON.stringify({
  main: join(STAGE, 'app.cjs'), output: join(STAGE, 'sea-prep.blob'),
  disableExperimentalSEAWarning: true, useCodeCache: false, assets,
}));
run(NODE, ['--experimental-sea-config', join(STAGE, 'sea-config.json')]);

// 4. Inject into a copy of the official runtime; on macOS re-sign it (ad hoc).
const exe = join(OUT, `Blockwright${EXE}`);
cpSync(NODE, exe);
chmodSync(exe, 0o755);
if (MAC) run('codesign', ['--remove-signature', exe]);
await inject(exe, 'NODE_SEA_BLOB', readFileSync(join(STAGE, 'sea-prep.blob')), {
  sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
  ...(MAC ? { machoSegmentName: 'NODE_SEA' } : {}),
});
if (MAC) run('codesign', ['--sign', '-', exe]);

// 5. Licence, notices, readme.
cpSync(join(ROOT, 'build', 'LICENSE.txt'), join(OUT, 'LICENSE.txt'));
const bar = '='.repeat(78);
const notice = (title, url, file) => `${bar}\n${title}\n${url}\n${bar}\n\n${readFileSync(join(ROOT, file), 'utf8').trim()}\n\n`;
const cjson = readFileSync(join(ROOT, 'vendor/xpple-cubiomes/loot/cjson/cJSON.h'), 'utf8').match(/\/\*([\s\S]*?)\*\//)[1].trim();
writeFileSync(join(OUT, 'THIRD_PARTY_NOTICES.txt'), [
  'Blockwright includes the following third-party software. Their licences apply to those parts.\n\n',
  notice('cubiomes (biome and structure generation)', 'https://github.com/Cubitect/cubiomes', 'vendor/cubiomes/LICENSE'),
  notice('xpple/cubiomes (loot, ores, terrain)', 'https://github.com/xpple/cubiomes', 'vendor/xpple-cubiomes/LICENSE'),
  notice('Minecraft loot library by ScriptLine (part of xpple/cubiomes)', 'https://github.com/xpple/cubiomes', 'vendor/xpple-cubiomes/loot/LICENSE_loot_library.h.txt'),
  `${bar}\ncJSON\nhttps://github.com/DaveGamble/cJSON\n${bar}\n\n${cjson}\n\n`,
  notice('Node.js runtime', 'https://nodejs.org', 'build/third_party/node-LICENSE.txt'),
  `${bar}\nChunker (Hive Games) — downloaded on first use, not bundled\nhttps://github.com/HiveGamesOSS/Chunker — MIT licence\n${bar}\n\n`,
  `${bar}\nCredits\n${bar}\n\nBedrock structure placement follows the algorithm documented by SeedForge (MIT, https://github.com/fwsoapy/seedforge); the implementation is Blockwright's own.\n`,
].join(''));

const START = {
  macos: `  Double-click "Blockwright". Your browser opens http://localhost:4177.
  Closing the Terminal window that opens quits Blockwright.

  macOS may say it "cannot be opened because the developer cannot be verified".
  Right-click Blockwright → Open → Open (once), or run in Terminal:
      xattr -d com.apple.quarantine Blockwright`,
  windows: `  Double-click "Blockwright.exe". Your browser opens http://localhost:4177.
  Closing the console window that opens quits Blockwright.

  Windows SmartScreen may say it "protected your PC" because the app is new.
  Click "More info" → "Run anyway" (once).`,
  linux: `  Run ./Blockwright in a terminal. Your browser opens http://localhost:4177.
  Ctrl+C in the terminal quits Blockwright.`,
}[PLATFORM];
const PLATFORM_LABEL = { 'macos-arm64': 'macOS, Apple Silicon', 'macos-x64': 'macOS, Intel', 'windows-x64': 'Windows', 'windows-arm64': 'Windows on Arm', 'linux-x64': 'Linux x64', 'linux-arm64': 'Linux Arm64' }[`${PLATFORM}-${process.arch}`];
writeFileSync(join(OUT, 'README.txt'), readFileSync(join(ROOT, 'build', 'RELEASE_README.txt'), 'utf8')
  .replaceAll('{{VERSION}}', VERSION).replaceAll('{{PLATFORM}}', PLATFORM_LABEL).replace('{{START}}', START));

// 6. Archive: zip on macOS and Windows, tar.gz on Linux (keeps the executable bit).
let archive;
if (MAC) run('ditto', ['-c', '-k', '--keepParent', OUT, archive = `${OUT}.zip`]);
else if (WIN) run('powershell', ['-NoProfile', '-Command', `Compress-Archive -Path '${OUT}' -DestinationPath '${archive = `${OUT}.zip`}'`]);
else run('tar', ['-czf', archive = `${OUT}.tar.gz`, '-C', dirname(OUT), NAME]);
console.log(`\nBuilt ${posix(relative(ROOT, archive))} (${(statSync(archive).size / 1e6).toFixed(1)} MB)`);
