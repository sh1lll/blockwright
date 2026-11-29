// Java ↔ Bedrock, and Java downgrades below 1.18, through Chunker by Hive Games
// (MIT, github.com/HiveGamesOSS/Chunker), run as its official command-line jar.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { javaFor } from '../../core/mcserver.js';
import { TOOLS } from '../../core/paths.js';

const JAR = join(TOOLS, 'chunker', 'chunker-cli.jar');
export const CHUNKER_VERSION = '1.21.0';
const CHUNKER_URL = `https://github.com/HiveGamesOSS/Chunker/releases/download/${CHUNKER_VERSION}/chunker-cli-${CHUNKER_VERSION}.jar`;

// Installed already, or downloadable on first use (the packaged app does not bundle it).
export const chunkerAvailable = () => true;
export const chunkerInstalled = () => existsSync(JAR);

export async function ensureChunker(onProgress = () => {}) {
  if (existsSync(JAR)) return JAR;
  onProgress(`Downloading Chunker ${CHUNKER_VERSION} (MIT, Hive Games, about 32 MB) — first use only`);
  const res = await fetch(CHUNKER_URL, { redirect: 'follow' });
  if (!res.ok) throw new Error(`Could not download Chunker (${res.status}).`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 1e6 || buf[0] !== 0x50 || buf[1] !== 0x4b) throw new Error('The Chunker download was not a valid jar.');
  mkdirSync(dirname(JAR), { recursive: true });
  writeFileSync(`${JAR}.partial`, buf);
  renameSync(`${JAR}.partial`, JAR);
  return JAR;
}

// Targets offered in the UI (Chunker supports more; these are the useful ones).
export const CHUNKER_TARGETS = {
  java: ['1.8.8', '1.12.2', '1.13.2', '1.14.4', '1.15.2', '1.16.5', '1.17.1'],
  bedrock: ['1.20.80', '1.21.50', '1.21.100', '1.26.30', '1.26.50'],
};

// "1.16.5" → JAVA_1_16_5;  bedrock "1.26.50" → BEDROCK_R26_50, "1.21.100" → BEDROCK_R21_100
export function chunkerFormat(edition, version) {
  if (edition === 'java') return `JAVA_${version.replace(/\./g, '_')}`;
  const [, minor, patch] = version.split('.');
  return `BEDROCK_R${minor}${patch && patch !== '0' ? `_${patch}` : ''}`;
}

export function runChunker(input, output, format, { onLine = () => {}, timeoutMs = 3600000 } = {}) {
  return new Promise((resolve, reject) => {
    const log = [];
    const p = spawn(javaFor('26.3'), ['-Xmx2G', '-jar', JAR, '-i', input, '-o', output, '-f', format], { stdio: ['ignore', 'pipe', 'pipe'] });
    const feed = d => { for (const l of String(d).split('\n').filter(Boolean)) { log.push(l); onLine(l); } };
    p.stdout.on('data', feed);
    p.stderr.on('data', feed);
    const timer = setTimeout(() => { p.kill('SIGKILL'); reject(new Error('Chunker timed out')); }, timeoutMs);
    p.on('exit', code => {
      clearTimeout(timer);
      const errors = log.filter(l => /Exception|ERROR|Failed/i.test(l));
      if (code === 0) resolve({ log, errors });
      else reject(Object.assign(new Error(`Chunker exited with ${code}: ${errors.slice(-3).join(' | ') || log.slice(-3).join(' | ')}`), { log }));
    });
  });
}
