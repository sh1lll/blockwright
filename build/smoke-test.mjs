// Launches a built app from dist/ with a throwaway home folder and checks that it unpacks,
// serves the UI, and that both engines run.
//
//   node build/smoke-test.mjs

import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const dir = readdirSync(join(ROOT, 'dist')).find(d => d.startsWith('blockwright-') && !/\.(zip|gz)$/.test(d));
const EXE = process.platform === 'win32' ? '.exe' : '';
const app = join(ROOT, 'dist', dir, `Blockwright${EXE}`);
const home = mkdtempSync(join(tmpdir(), 'bw-smoke-'));
const PORT = 4199, B = `http://127.0.0.1:${PORT}`;
const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;

const proc = spawn(app, [], { env: { ...process.env, PORT: String(PORT), BLOCKWRIGHT_HOME: home, BLOCKWRIGHT_NO_BROWSER: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
proc.stdout.on('data', d => { log += d; }); proc.stderr.on('data', d => { log += d; });

const sleep = ms => new Promise(r => setTimeout(r, ms));
const get = async p => { const r = await fetch(B + p); if (!r.ok) throw new Error(`${p} → ${r.status}`); return r; };
const post = async (p, body) => (await fetch(B + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
const check = (ok, what) => { if (!ok) throw new Error(`FAILED: ${what}`); console.log(`ok  ${what}`); };

try {
  for (let i = 0; ; i++) {
    try { await get('/'); break; } catch { if (i > 60 || proc.exitCode !== null) throw new Error(`app did not start:\n${log}`); await sleep(500); }
  }
  check(log.includes(`Blockwright ${version}`), `starts as version ${version}`);
  check((await (await get('/')).text()).includes('<title>Blockwright</title>'), 'serves the web UI');
  check((await get('/app.js')).ok, 'serves app.js');
  check((await (await get('/api/status')).json()).engine === true, 'seed engine unpacked');
  const spawnPt = await (await get('/api/spawn?version=1.21.3&seed=12345')).json();
  check(Number.isInteger(spawnPt.x) && Number.isInteger(spawnPt.z), `seed engine runs (spawn ${spawnPt.x}, ${spawnPt.z})`);
  const { design } = await post('/api/design', { text: 'village near spawn' });
  const res = await post('/api/search', { design, ms: 4000 });
  check(res.candidates?.length > 0, `seed search finds ${res.candidates?.length} seeds`);
  check((await (await get('/api/verification')).json()).seeds, 'verification evidence bundled');
  const extras = join(home, 'app', version, 'engine', `mcextras${EXE}`);
  check(existsSync(extras), 'extras engine unpacked');
  let usage = '';
  try { execFileSync(extras, [], { stdio: 'pipe' }); } catch (e) { usage = String(e.stdout) + String(e.stderr); }
  check(usage.includes('usage: mcextras'), 'extras engine runs');
  console.log('\nSmoke test passed.');
} finally {
  proc.kill();
  await sleep(500);
  rmSync(home, { recursive: true, force: true });
}
