// Drives Mojang's official Bedrock Dedicated Server (Linux x86-64) inside a Colima
// container (Rosetta), through its console: commands go to stdin, replies are read
// from stdout. Used to verify Bedrock seed search and Java↔Bedrock conversions.

import { spawn, execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { TOOLS, VERIFY } from './paths.js';

export const BDS_DIR = join(TOOLS, 'bds', 'server');
export const BDS_WORLDS = join(VERIFY, 'worlds', 'bedrock');
const CONTEXT = 'colima-blockwright';
const IMAGE = 'blockwright-bds';

export const bedrockAvailable = () => existsSync(join(BDS_DIR, 'bedrock_server'));
export const bedrockVersion = () => {
  const f = join(BDS_DIR, '..', 'VERSION');
  return existsSync(f) ? readFileSync(f, 'utf8').trim() : null;
};

export class BedrockServer {
  // world: optional existing Bedrock world folder to copy in (e.g. a Chunker output).
  constructor({ name, seed = '', world = null, properties = {} }) {
    this.dir = join(BDS_WORLDS, name);
    this.seed = seed;
    this.world = world;
    this.properties = properties;
    this.lines = [];
    this.waiters = [];
  }

  get worldDir() { return join(this.dir, 'worlds', 'world'); }

  prepare() {
    rmSync(this.dir, { recursive: true, force: true });
    mkdirSync(this.dir, { recursive: true });
    // The server writes next to its binary, so give each instance its own copy.
    cpSync(BDS_DIR, this.dir, { recursive: true });
    if (this.world) cpSync(this.world, this.worldDir, { recursive: true });
    const props = {
      'server-name': 'blockwright-verify', 'gamemode': 'creative', 'level-name': 'world', 'level-seed': this.seed,
      'online-mode': 'false', 'allow-list': 'false', 'allow-cheats': 'true', 'view-distance': 5, 'tick-distance': 4, 'max-players': 1,
      'server-port': 19132, 'server-portv6': 19133, 'content-log-file-enabled': 'false', ...this.properties,
    };
    const base = readFileSync(join(BDS_DIR, 'server.properties'), 'utf8').split('\n').filter(l => !Object.keys(props).some(k => l.startsWith(`${k}=`)));
    writeFileSync(join(this.dir, 'server.properties'), [...base, ...Object.entries(props).map(([k, v]) => `${k}=${v}`)].join('\n') + '\n');
    return this;
  }

  async start({ timeoutMs = 300000 } = {}) {
    this.proc = spawn('docker', ['--context', CONTEXT, 'run', '--rm', '-i', '--platform', 'linux/amd64', '--name', `bw-bds-${process.pid}`,
      '-v', `${this.dir}:/bds`, '-e', 'LD_LIBRARY_PATH=/bds', IMAGE, './bedrock_server'], { stdio: ['pipe', 'pipe', 'pipe'] });
    LIVE.add(this);
    let buf = '';
    const feed = d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '');
        buf = buf.slice(i + 1);
        this.lines.push(line);
        for (const w of [...this.waiters]) if (w.re.test(line)) { this.waiters.splice(this.waiters.indexOf(w), 1); w.resolve(line); }
      }
    };
    this.proc.stdout.on('data', feed);
    this.proc.stderr.on('data', feed);
    this.exited = new Promise(r => this.proc.on('exit', r));
    try {
      await this.waitFor(/Server started/, timeoutMs);
    } catch (e) {
      this.kill();
      throw new Error(`Bedrock server did not start: ${e.message}\n${this.lines.slice(-15).join('\n')}`);
    }
    return this;
  }

  waitFor(re, timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
      const w = { re, resolve };
      this.waiters.push(w);
      setTimeout(() => { const i = this.waiters.indexOf(w); if (i >= 0) { this.waiters.splice(i, 1); reject(new Error(`timeout waiting for ${re}`)); } }, timeoutMs);
    });
  }

  // Sends a console command and returns the lines printed until `until` matches (or the quiet timeout).
  async command(cmd, { until = null, quietMs = 1500, timeoutMs = 60000 } = {}) {
    const start = this.lines.length;
    this.proc.stdin.write(`${cmd}\n`);
    if (until) await this.waitFor(until, timeoutMs).catch(() => {});
    else await new Promise(r => setTimeout(r, quietMs));
    return this.lines.slice(start).join('\n');
  }

  async stop() {
    try { this.proc.stdin.write('stop\n'); } catch { /* already gone */ }
    const code = await Promise.race([this.exited, new Promise(r => setTimeout(() => r('timeout'), 60000))]);
    if (code === 'timeout') this.kill();
    LIVE.delete(this);
    return code;
  }

  kill() {
    try { execFileSync('docker', ['--context', CONTEXT, 'rm', '-f', `bw-bds-${process.pid}`], { stdio: 'ignore' }); } catch { /* not running */ }
    this.proc?.kill('SIGKILL');
    LIVE.delete(this);
  }

  // Real problems only: ERROR-level log lines and exceptions (INFO lines can mention "errorMessage").
  errors() { return this.lines.filter(l => /\bERROR\]|Exception|Failed to (load|read|open)/.test(l)); }
}

const LIVE = new Set();
process.on('exit', () => { for (const s of LIVE) s.kill(); });
