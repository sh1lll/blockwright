// End-to-end Chunker conversions, each loaded and checked in the official target server.
//   node verify/chunker-test.js
// Writes verify/results/chunker-latest.json.

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BedrockServer } from '../core/bedrockserver.js';
import { Server, WORLDS } from '../core/mcserver.js';
import { convertWorld } from '../studios/convert/converter.js';

const ROOT = dirname(fileURLToPath(import.meta.url));
const OUT = join(WORLDS, 'chunker');
const Y = 150;
const results = { cases: [] };
const save = () => { mkdirSync(join(ROOT, 'results'), { recursive: true }); writeFileSync(join(ROOT, 'results', 'chunker-latest.json'), JSON.stringify(results, null, 2)); };

const JAVA_BUILD = [
  `setblock 0 ${Y} 0 minecraft:cherry_log[axis=x]`, `setblock 1 ${Y} 0 minecraft:oak_stairs[facing=east]`,
  `setblock 2 ${Y} 0 minecraft:glass`, `setblock 3 ${Y} 0 minecraft:stone_bricks`, `setblock 4 ${Y} 0 minecraft:copper_block`,
  `setblock 6 ${Y} 0 minecraft:chest[facing=north]{Items:[{Slot:0b,id:"minecraft:diamond_sword",count:1,components:{"minecraft:enchantments":{levels:{"minecraft:sharpness":5}}}},{Slot:1b,id:"minecraft:stone",count:64}]}`,
  `summon minecraft:armor_stand 8.5 ${Y} 0.5 {NoGravity:1b,Tags:["bw"]}`,
];

async function buildJava(version, name, commands) {
  const srv = new Server({ version, name: `chunker/${name}`, seed: '12345' }).prepare();
  await srv.start();
  try {
    await srv.command('forceload add 0 0 15 15');
    for (const c of commands) await srv.command(c);
    await srv.command('save-all flush');
  } finally { await srv.stop(); }
  return srv.worldDir;
}

async function checkJava(worldDir, version, checks) {
  const srv = new Server({ version, dir: dirname(worldDir), levelName: 'world' });
  srv.prepare({ fresh: false });
  await srv.start();
  const out = [];
  try {
    await srv.command(`forceload add 0 0 15 15`);
    for (let i = 0; i < 20 && !/Test passed/.test(await srv.command('execute if entity @e[type=minecraft:armor_stand]')); i++) await new Promise(r => setTimeout(r, 500));
    for (const [name, cmd, re] of checks) { const r = await srv.command(cmd); out.push({ name, reply: r.slice(0, 300), pass: re.test(r) }); }
  } finally { await srv.stop(); }
  return { checks: out, serverErrors: srv.errors().slice(0, 10) };
}

async function checkBedrock(worldDir, checks) {
  const srv = new BedrockServer({ name: 'chunker_check', world: worldDir }).prepare();
  await srv.start();
  const out = [];
  try {
    await srv.command('tickingarea add 0 0 0 15 255 15 bwcheck', { quietMs: 5000 });
    await new Promise(r => setTimeout(r, 5000));
    for (const [name, cmd, re] of checks) { const r = await srv.command(cmd, { quietMs: 3000 }); out.push({ name, reply: r.split('\n').filter(Boolean).slice(-1)[0] || '', pass: re.test(r) }); }
  } finally { await srv.stop(); }
  return { checks: out, serverErrors: srv.errors().slice(0, 10) };
}

async function runCase(name, fn) {
  process.stdout.write(`${name} … `);
  try {
    const r = await fn();
    const ok = (r.checks?.checks || []).every(c => c.pass) && (r.validation?.ok ?? true);
    results.cases.push({ name, ok, ...r });
    console.log(ok ? 'PASS' : 'FAIL', (r.checks?.checks || []).filter(c => !c.pass).map(c => `${c.name}: ${c.reply.slice(0, 120)}`).join(' | '));
  } catch (e) {
    results.cases.push({ name, ok: false, error: e.stack.slice(0, 2000) });
    console.log('ERROR', e.message.split('\n')[0]);
  }
  save();
}

rmSync(OUT, { recursive: true, force: true });
let javaWorld, bedrockWorld;
const J = (x, block) => [`block ${x} is ${block}`, `execute if block ${x} ${Y} 0 ${block}`, /Test passed/];
const B = (x, block) => [`block ${x} is ${block}`, `testforblock ${x} ${Y} 0 ${block}`, /Successfully found the block/];

await runCase('build Java 1.21.3 source', async () => { javaWorld = await buildJava('1.21.3', 'src-1.21.3', JAVA_BUILD); return {}; });

await runCase('Java 1.21.3 → Bedrock 1.26.50 (Chunker)', async () => {
  const dest = join(OUT, 'to-bedrock', 'world');
  const c = await convertWorld(javaWorld, dest, 'bedrock:1.26.50');
  const checks = await checkBedrock(dest, [B(0, 'cherry_log'), B(1, 'oak_stairs'), B(2, 'glass'), B(3, 'stone_bricks'), B(4, 'copper_block'), B(6, 'chest')]);
  return { validation: c.validation, checks };
});

await runCase('Java 1.21.3 → Java 1.16.5 (Chunker, below 1.18)', async () => {
  const dest = join(OUT, 'to-1.16.5', 'world');
  const c = await convertWorld(javaWorld, dest, 'java:1.16.5');
  const checks = await checkJava(dest, '1.16.5', [
    J(1, 'minecraft:oak_stairs[facing=east]'), J(2, 'minecraft:glass'), J(3, 'minecraft:stone_bricks'),
    J(0, 'minecraft:birch_log[axis=x]'),
    ['chest keeps items', `data get block 6 ${Y} 0 Items`, /diamond_sword[\s\S]*sharpness[\s\S]*stone/],
    // Chunker documents that entities (except paintings/item frames) are not converted.
  ]);
  return { validation: c.validation, checks };
});

await runCase('build Bedrock source (official BDS)', async () => {
  const srv = new BedrockServer({ name: 'chunker_src', seed: '12345' }).prepare();
  await srv.start();
  try {
    await srv.command('tickingarea add 0 0 0 15 255 15 bwsrc', { quietMs: 5000 });
    await new Promise(r => setTimeout(r, 8000));
    for (const c of [`setblock 0 ${Y} 0 cherry_log`, `setblock 1 ${Y} 0 oak_stairs`, `setblock 2 ${Y} 0 glass`, `setblock 3 ${Y} 0 stone_bricks`, `setblock 6 ${Y} 0 chest`]) await srv.command(c, { quietMs: 1500 });
    await srv.command('save hold', { quietMs: 3000 });
    await srv.command('save resume', { quietMs: 2000 });
  } finally { await srv.stop(); }
  bedrockWorld = srv.worldDir;
  return {};
});

await runCase('Bedrock 1.26.50 → Java 1.21.3 (Chunker)', async () => {
  const dest = join(OUT, 'from-bedrock', 'world');
  const c = await convertWorld(bedrockWorld, dest, 'java:1.21.3');
  const checks = await checkJava(dest, '1.21.3', [J(0, 'minecraft:cherry_log'), J(2, 'minecraft:glass'), J(3, 'minecraft:stone_bricks'), J(6, 'minecraft:chest')]);
  return { validation: c.validation, checks };
});

console.log('wrote verify/results/chunker-latest.json');
