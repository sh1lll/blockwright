// Thin wrapper around the native seed engine (engine/mcseed).

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cpus } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JAVA_VERSIONS, STRUCTURES } from './catalog.js';
import { compileJob, explain } from './constraints.js';
import { ENGINE } from './paths.js';

const BIN = join(ENGINE, process.platform === 'win32' ? 'mcseed.exe' : 'mcseed');
const SEED_RE = /^-?\d{1,20}$/;

export const engineAvailable = () => existsSync(BIN);

function run(args, input = '', timeout = 120000) {
  return new Promise((resolve, reject) => {
    const child = execFile(BIN, args, { maxBuffer: 256 * 1024 * 1024, timeout }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr.trim() || err.message));
      else resolve(stdout);
    });
    child.stdin.end(input);
  });
}

const lines = out => out.split('\n').filter(Boolean).map(l => JSON.parse(l));

// Minecraft seeds are signed 64-bit; the engine wants the unsigned form.
// Like the game, anything that isn't a valid 64-bit number is a text seed and
// becomes Java's String.hashCode() (over UTF-16 code units).
export function toUnsigned(seed) {
  const s = String(seed).trim();
  if (!s) throw new Error('Enter a seed.');
  let n = SEED_RE.test(s) ? BigInt(s) : null;
  if (n === null || n < -(1n << 63n) || n >= 1n << 63n) {
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
    n = BigInt(h);
  }
  return BigInt.asUintN(64, n).toString();
}
export function toSigned(seed) {
  const n = BigInt(seed);
  return (n >= 1n << 63n ? n - (1n << 64n) : n).toString();
}

function checkVersion(v) {
  if (!JAVA_VERSIONS.includes(v)) throw new Error(`Unsupported version ${v}`);
  return v;
}
const int = (v, lo, hi) => {
  const n = Math.trunc(Number(v));
  if (!Number.isFinite(n) || n < lo || n > hi) throw new Error(`Value ${v} out of range`);
  return String(n);
};

export async function search(design, opts = {}) {
  const threads = Math.max(1, Math.min(opts.threads || cpus().length, 32));
  const { job, used, skipped } = compileJob(design, { ...opts, threads });
  if (!used.length) return { candidates: [], summary: null, skipped, job };
  const out = lines(await run(['search'], job, (opts.ms || 15000) + 30000));
  const summary = out.find(o => o.type === 'summary');
  const candidates = out.filter(o => o.type === 'candidate').map(c => decorate(design, c));
  return { candidates, summary, skipped, job };
}

export async function evaluate(design, seed) {
  const { job, skipped } = compileJob(design, { threads: 1 });
  const [c] = lines(await run(['eval', toUnsigned(seed)], job));
  return { candidate: decorate(design, c), skipped };
}

function decorate(design, c) {
  const byId = Object.fromEntries(design.requirements.map(r => [r.id, r]));
  return {
    seed: toSigned(c.seed),
    score: c.score,
    complete: c.complete,
    spawn: c.spawn,
    results: c.results.map(r => ({ ...r, kind: byId[r.id].kind, name: byId[r.id].name, priority: byId[r.id].priority, explanation: explain(byId[r.id], r) })),
  };
}

export async function biomeMap({ version, seed, dim = 0, x, z, w, h, scale }) {
  const out = await run(['map', checkVersion(version), toUnsigned(seed), int(dim, -1, 1), int(x, -3e7, 3e7), int(z, -3e7, 3e7), int(w, 1, 1024), int(h, 1, 1024), int(scale, 1, 256)]);
  return JSON.parse(out);
}

export async function structures({ version, seed, x, z, w, h, types, edition = 'java' }) {
  const known = new Set(STRUCTURES.filter(s => edition !== 'bedrock' || s.bedrock).map(s => s.engine));
  const list = (types || []).filter(t => known.has(t));
  if (!list.length) return { structures: [] };
  const out = await run([edition === 'bedrock' ? 'bstructs' : 'structs', checkVersion(version), toUnsigned(seed), int(x, -3e7, 3e7), int(z, -3e7, 3e7), int(w, 1, 60000), int(h, 1, 60000), list.join(',')]);
  return JSON.parse(out);
}

export async function spawnPoint(version, seed) {
  return JSON.parse(await run(['spawn', checkVersion(version), toUnsigned(seed)]));
}

const biomeCache = new Map();
export async function biomeTable(version) {
  checkVersion(version);
  if (!biomeCache.has(version)) biomeCache.set(version, JSON.parse(await run(['biomes', version])));
  return biomeCache.get(version);
}
