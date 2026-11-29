// Drives Mojang's official dedicated server headlessly: ground truth for verification,
// and the reference upgrader (--forceUpgrade) for world conversion.
// One server at a time, 1 GB heap, tiny view distance, localhost-only RCON.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERIFY } from './paths.js';

export const SERVERS = join(VERIFY, 'servers');
export const WORLDS = join(VERIFY, 'worlds');
// Homebrew, then JAVA_HOME (how Windows and Linux installs are usually found), then PATH.
const JAVA_HOME = process.env.JAVA_HOME ? [join(process.env.JAVA_HOME, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')] : [];
const JAVA = ['/opt/homebrew/opt/openjdk@21/bin/java', '/usr/local/opt/openjdk@21/bin/java', ...JAVA_HOME].find(existsSync) || 'java';
// Newest JDK for versions that need Java 25+ (26.x); 21 runs everything older.
const JAVA_NEW = ['/opt/homebrew/opt/openjdk/bin/java', '/opt/homebrew/opt/openjdk@26/bin/java', '/opt/homebrew/opt/openjdk@25/bin/java', '/usr/local/opt/openjdk/bin/java', ...JAVA_HOME].find(existsSync) || 'java';

export function javaFor(version) {
  const meta = join(SERVERS, version, 'meta.json');
  const need = existsSync(meta) ? JSON.parse(readFileSync(meta, 'utf8')).java : 21;
  return need > 21 ? JAVA_NEW : JAVA;
}

const RCON_PASSWORD = 'blockwright-local';

// Never leave servers running if this process exits or is interrupted.
const LIVE = new Set();
const killAll = () => { for (const s of LIVE) s.kill(); };
process.on('exit', killAll);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { killAll(); process.exit(130); });
let nextPort = 25600;

export class Server {
  // dir: the server's working dir (default verify/worlds/<name>); the world lives in dir/<levelName>.
  constructor({ version, name, seed, properties = {}, datapacks = [], dir, levelName = 'world' }) {
    this.version = version;
    this.dir = dir || join(WORLDS, name);
    this.levelName = levelName;
    this.seed = seed;
    this.properties = properties;
    this.datapacks = datapacks;
    this.port = nextPort++;
    this.log = [];
  }

  get worldDir() { return join(this.dir, this.levelName); }

  // fresh: wipe any previous world in this dir.
  prepare({ fresh = true } = {}) {
    if (fresh) rmSync(this.dir, { recursive: true, force: true });
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(join(this.dir, 'eula.txt'), 'eula=true\n');
    const props = {
      'level-seed': this.seed ?? '',
      'level-name': this.levelName,
      'server-ip': '127.0.0.1',
      'server-port': this.port + 1000,
      'enable-rcon': 'true',
      'rcon.port': this.port,
      'rcon.password': RCON_PASSWORD,
      'online-mode': 'false',
      'view-distance': 3,
      'simulation-distance': 3,
      'spawn-protection': 0,
      'max-players': 1,
      'sync-chunk-writes': 'false',
      'enable-query': 'false',
      'motd': 'blockwright-verify',
      ...this.properties,
    };
    writeFileSync(join(this.dir, 'server.properties'), Object.entries(props).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
    for (const { name, zip } of this.datapacks) {
      mkdirSync(join(this.worldDir, 'datapacks'), { recursive: true });
      writeFileSync(join(this.worldDir, 'datapacks', name), zip);
    }
    return this;
  }

  // Starts the server and resolves once it is ready ("Done (...)!") and RCON is connected.
  async start({ args = [], timeoutMs = 240000 } = {}) {
    const jar = join(SERVERS, this.version, 'server.jar');
    LIVE.add(this);
    this.proc = spawn(javaFor(this.version), ['-Xms512M', '-Xmx1G', '-XX:+UseSerialGC', '-jar', jar, 'nogui', ...args], { cwd: this.dir, stdio: ['pipe', 'pipe', 'pipe'] });
    this.exited = new Promise(res => this.proc.on('exit', code => res(code)));
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${this.version} server did not start in time:\n${this.tail()}`)), timeoutMs);
      // RCON opens just after "Done"; wait for it explicitly.
      const onLine = line => {
        this.log.push(line);
        if (/RCON running on/.test(line)) { clearTimeout(timer); resolve(); }
      };
      let buf = '';
      const feed = d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); } };
      this.proc.stdout.on('data', feed);
      this.proc.stderr.on('data', feed);
      this.exited.then(code => { clearTimeout(timer); reject(new Error(`${this.version} server exited (${code}) before ready:\n${this.tail()}`)); });
    });
    try {
      await ready;
      for (let attempt = 0; ; attempt++) {
        try { this.rcon = await Rcon.connect(this.port, RCON_PASSWORD); break; } catch (e) {
          if (attempt >= 20) throw e;
          await new Promise(r => setTimeout(r, 500));
        }
      }
    } catch (e) {
      this.kill();
      throw e;
    }
    return this;
  }

  // Runs the server to completion (e.g. with --forceUpgrade it upgrades and we stop it after "Done").
  command(cmd) { return this.rcon.send(cmd); }

  async stop() {
    try { await this.command('stop'); } catch { this.proc?.stdin.end('stop\n'); }
    this.rcon?.close();
    const code = await Promise.race([this.exited, new Promise(r => setTimeout(() => r('timeout'), 60000))]);
    if (code === 'timeout') this.proc.kill('SIGKILL');
    LIVE.delete(this);
    return code;
  }

  kill() {
    if (this.proc && this.proc.exitCode === null) this.proc.kill('SIGKILL');
    LIVE.delete(this);
  }

  tail(n = 25) { return this.log.slice(-n).join('\n'); }
  errors() { return this.log.filter(l => /\/(ERROR|FATAL)\]|Exception|Failed to (load|parse|read)|Couldn't load/i.test(l)); }
}

// Minimal Source RCON client (the protocol Minecraft uses).
class Rcon {
  static connect(port, password) {
    return new Promise((resolve, reject) => {
      const sock = connect(port, '127.0.0.1');
      const r = new Rcon(sock);
      sock.once('error', reject);
      sock.once('connect', async () => {
        try {
          await r.request(3, password);
          resolve(r);
        } catch (e) { reject(e); }
      });
    });
  }

  constructor(sock) {
    this.sock = sock;
    this.id = 1;
    this.pending = new Map();
    this.buf = Buffer.alloc(0);
    this.queue = Promise.resolve();
    sock.on('data', d => {
      this.buf = Buffer.concat([this.buf, d]);
      while (this.buf.length >= 4) {
        const len = this.buf.readInt32LE(0);
        if (this.buf.length < len + 4) break;
        const id = this.buf.readInt32LE(4);
        const body = this.buf.subarray(12, len + 2).toString('utf8');
        this.buf = this.buf.subarray(len + 4);
        const p = this.pending.get(id);
        if (id === -1) for (const q of this.pending.values()) q.reject(new Error('RCON auth failed'));
        if (p) { this.pending.delete(id); p.resolve(body); }
      }
    });
  }

  request(type, body) {
    const id = this.id++;
    const payload = Buffer.from(body, 'utf8');
    const pkt = Buffer.alloc(14 + payload.length);
    pkt.writeInt32LE(10 + payload.length, 0);
    pkt.writeInt32LE(id, 4);
    pkt.writeInt32LE(type, 8);
    payload.copy(pkt, 12);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.sock.write(pkt);
    });
  }

  // Serialize commands; the server answers in order but long outputs are simpler this way.
  send(cmd) {
    const run = this.queue.then(() => this.request(2, cmd));
    this.queue = run.catch(() => {});
    return run;
  }

  close() { this.sock.end(); }
}

export const javaPath = JAVA;
export const serverVersions = () => existsSync(SERVERS) ? readdirSync(SERVERS).filter(v => existsSync(join(SERVERS, v, 'server.jar'))) : [];
