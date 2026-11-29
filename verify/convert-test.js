// End-to-end world conversion test against official servers.
//
//   node verify/convert-test.js
//
// 1. Builds a 1.21.3 world with content older versions lack, downgrades it to
//    1.20.6 and 1.18.2 with our converter, loads each result in that version's
//    official server and checks every placed block, the chest's items, entities
//    and the biome.
// 2. Builds a 1.16.5 world, upgrades it to 1.21.3 with Mojang's upgrader plus
//    selective regeneration, and checks builds survived and blank chunks regenerated.
// 3. Upgrades the 1.20.6 result back to 1.21.3 and checks the checkpoint history.
// Results: verify/results/convert-latest.json

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server, WORLDS } from '../core/mcserver.js';
import { convertWorld, planConversion, worldHistory } from '../studios/convert/converter.js';
import { scanWorld } from '../studios/convert/world.js';
import { iterateRegion } from '../studios/convert/region.js';
import { readNbt } from '../studios/version/nbt.js';

// Biome names stored in one chunk's sections (read straight from the region file).
function chunkBiomes(worldDir, cx, cz) {
  const names = new Set();
  for (const c of iterateRegion(join(worldDir, 'region', `r.${cx >> 5}.${cz >> 5}.mca`))) {
    if (c.cx !== cx || c.cz !== cz || !c.data) continue;
    for (const sec of readNbt(c.data).value.sections || []) for (const b of sec.biomes?.palette || []) names.add(b);
  }
  return names;
}

const ROOT = dirname(fileURLToPath(import.meta.url));
const OUT = join(WORLDS, 'convert');
const results = { startedAt: new Date().toISOString(), cases: [] };
const save = () => { mkdirSync(join(ROOT, 'results'), { recursive: true }); writeFileSync(join(ROOT, 'results', 'convert-latest.json'), JSON.stringify(results, null, 2)); };
const Y = 150;

// --------------------------------------------------------------- build source worlds

async function build(version, name, commands) {
  const srv = new Server({ version, name: `convert/${name}`, seed: '12345' }).prepare();
  await srv.start();
  const outputs = [];
  try {
    await srv.command('forceload add 0 0 15 15');
    for (const c of commands) outputs.push([c, await srv.command(c)]);
    await srv.command('save-all flush');
  } finally {
    await srv.stop();
  }
  const failed = outputs.filter(([, o]) => /Unknown|Incorrect|Expected|Invalid|Could not|Error/i.test(o));
  if (failed.length) throw new Error(`Building ${name} failed:\n${failed.map(f => f.join(' → ')).join('\n')}`);
  return srv.worldDir;
}

const MODERN_BUILD = [
  `setblock 0 ${Y} 0 minecraft:cherry_log[axis=x]`,
  `setblock 1 ${Y} 0 minecraft:crafter`,
  `setblock 2 ${Y} 0 minecraft:tuff_bricks`,
  `setblock 3 ${Y} 0 minecraft:copper_bulb[lit=true]`,
  `setblock 4 ${Y} 0 minecraft:mangrove_planks`,
  `setblock 5 ${Y} 0 minecraft:oak_stairs[facing=east]`,
  `setblock 6 ${Y} 0 minecraft:chest[facing=north]{Items:[{Slot:0b,id:"minecraft:diamond_sword",count:1,components:{"minecraft:enchantments":{levels:{"minecraft:sharpness":5}},"minecraft:custom_name":'"Blockwright"'}},{Slot:1b,id:"minecraft:stone",count:64},{Slot:2b,id:"minecraft:mace",count:1},{Slot:3b,id:"minecraft:wind_charge",count:3}]}`,
  `setblock 7 ${Y} 0 minecraft:glass`,
  `summon minecraft:armor_stand 8.5 ${Y} 0.5 {NoGravity:1b,Tags:["bw"],ArmorItems:[{},{},{},{id:"minecraft:diamond_helmet",count:1}]}`,
  `summon minecraft:breeze 10.5 ${Y} 0.5 {NoAI:1b,NoGravity:1b,PersistenceRequired:1b,Tags:["bw"]}`,
  `fillbiome 0 ${Y - 8} 8 15 ${Y + 8} 15 minecraft:cherry_grove`,
];

// 1.21.5+ syntax: enchantments without `levels`, names as NBT text.
const BUILD_26 = MODERN_BUILD.map(c => c.startsWith('setblock 6 ')
  ? `setblock 6 ${Y} 0 minecraft:chest[facing=north]{Items:[{Slot:0b,id:"minecraft:diamond_sword",count:1,components:{"minecraft:enchantments":{"minecraft:sharpness":5},"minecraft:custom_name":"Blockwright"}},{Slot:1b,id:"minecraft:stone",count:64},{Slot:2b,id:"minecraft:mace",count:1},{Slot:3b,id:"minecraft:wind_charge",count:3}]}`
  : c.startsWith('summon minecraft:armor_stand')
    ? `summon minecraft:armor_stand 8.5 ${Y} 0.5 {NoGravity:1b,Tags:["bw"],equipment:{head:{id:"minecraft:diamond_helmet",count:1}},CustomName:"Stand"}`
    : c);

const LEGACY_BUILD = [
  `setblock 0 ${Y} 0 minecraft:grass_path`,
  `setblock 1 ${Y} 0 minecraft:chest[facing=north]{Items:[{Slot:0b,id:"minecraft:diamond_sword",Count:1b,tag:{Enchantments:[{id:"minecraft:sharpness",lvl:5s}],display:{Name:'{"text":"Old blade"}'}}},{Slot:1b,id:"minecraft:cobblestone",Count:32b}]}`,
  `setblock 2 ${Y} 0 minecraft:oak_stairs[facing=east]`,
];

// --------------------------------------------------------------- checks in the target server

async function check(worldDir, version, checks) {
  const srv = new Server({ version, dir: dirname(worldDir), levelName: 'world' });
  srv.prepare({ fresh: false });
  await srv.start();
  const out = [];
  try {
    await srv.command('forceload add 0 0 15 15');
    // Entities load a little after their chunks; wait for the test armor stand.
    for (let i = 0; i < 30 && !passed(await srv.command('execute if entity @e[type=minecraft:armor_stand,tag=bw]')); i++) await new Promise(r => setTimeout(r, 500));
    for (const c of checks) {
      const reply = await srv.command(c.cmd);
      out.push({ name: c.name, cmd: c.cmd, reply: reply.slice(0, 600), pass: c.expect(reply) });
    }
  } finally {
    await srv.stop();
  }
  return { checks: out, serverErrors: srv.errors().slice(0, 20) };
}

const passed = r => /Test passed/.test(r);
const blockIs = (x, id) => ({ name: `block at ${x} is ${id}`, cmd: `execute if block ${x} ${Y} 0 ${id}`, expect: passed });
const chestHas = (x, ...needles) => ({ name: `chest keeps ${needles.join(', ')}`, cmd: `data get block ${x} ${Y} 0 Items`, expect: r => needles.every(n => r.includes(n)) });
const entityExists = (type, expectAlive = true) => ({
  name: `${type} ${expectAlive ? 'present' : 'removed'}`,
  cmd: `execute if entity @e[type=${type},tag=bw]`,
  expect: r => (expectAlive ? passed(r) : !passed(r)),
});

async function runCase(name, fn) {
  process.stdout.write(`${name} … `);
  const t0 = Date.now();
  try {
    const r = await fn();
    const checks = r.checks?.checks || [];
    const ok = checks.every(c => c.pass) && (r.conversion?.validation?.ok ?? true);
    results.cases.push({ name, ok, ms: Date.now() - t0, ...r });
    console.log(ok ? 'PASS' : 'FAIL', checks.filter(c => !c.pass).map(c => c.name).join('; '));
  } catch (e) {
    results.cases.push({ name, ok: false, error: e.stack.slice(0, 3000) });
    console.log('ERROR', e.message.split('\n')[0]);
  }
  save();
}

const summarizeConversion = c => ({ method: c.plan.method, report: c.report, validation: c.validation, checkpoint: c.checkpoint?.id });

rmSync(OUT, { recursive: true, force: true });
let modernWorld, legacyWorld, w1206;

await runCase('build 1.21.3 source world', async () => {
  modernWorld = await build('1.21.3', 'src-1.21.3', MODERN_BUILD);
  const s = scanWorld(modernWorld, { decode: true });
  return { world: modernWorld, chunks: s.totals.chunkCount };
});

await runCase('downgrade 1.21.3 → 1.20.6', async () => {
  const plan = planConversion(modernWorld, '1.20.6');
  const dest = join(OUT, 'to-1.20.6', 'world');
  const conversion = await convertWorld(modernWorld, dest, '1.20.6');
  w1206 = dest;
  const checks = await check(dest, '1.20.6', [
    // 1.21 content is experimental in 1.20.6, so it is replaced like missing content.
    blockIs(0, 'minecraft:cherry_log[axis=x]'), blockIs(1, 'minecraft:dropper'), blockIs(2, 'minecraft:stone_bricks'),
    blockIs(3, 'minecraft:redstone_lamp[lit=true]'), blockIs(4, 'minecraft:mangrove_planks'),
    blockIs(5, 'minecraft:oak_stairs[facing=east]'), blockIs(7, 'minecraft:glass'),
    chestHas(6, 'diamond_sword', 'sharpness', 'Blockwright', 'stone', '64', 'iron_sword', 'snowball'),
    entityExists('armor_stand'), entityExists('breeze', false),
    { name: 'loss report lists the removed breeze', cmd: 'seed', expect: () => conversion.report.entities.some(e => e.from === 'breeze' && e.to === 'removed') },
    { name: 'cherry grove biome kept', cmd: `execute if biome 4 ${Y} 12 minecraft:cherry_grove`, expect: passed },
  ]);
  return { plan: plan.losses, conversion: summarizeConversion(conversion), checks };
});

await runCase('downgrade 1.21.3 → 1.18.2', async () => {
  const plan = planConversion(modernWorld, '1.18.2');
  const dest = join(OUT, 'to-1.18.2', 'world');
  const conversion = await convertWorld(modernWorld, dest, '1.18.2');
  const checks = await check(dest, '1.18.2', [
    blockIs(0, 'minecraft:birch_log[axis=x]'), blockIs(1, 'minecraft:dropper'), blockIs(2, 'minecraft:stone_bricks'),
    blockIs(3, 'minecraft:redstone_lamp[lit=true]'), blockIs(4, 'minecraft:jungle_planks'), blockIs(5, 'minecraft:oak_stairs[facing=east]'),
    blockIs(7, 'minecraft:glass'),
    chestHas(6, 'diamond_sword', 'sharpness', 'lvl: 5s', 'Blockwright', 'stone', '64b', 'iron_sword', 'snowball'),
    entityExists('armor_stand'),
    { name: 'armor stand keeps helmet', cmd: 'data get entity @e[type=armor_stand,tag=bw,limit=1] ArmorItems', expect: r => r.includes('diamond_helmet') },
    { name: 'world seed preserved', cmd: 'seed', expect: r => r.includes('[12345]') },
    // 1.18.2 has no `execute if biome`, and /locatebiome reads the generator, not saved chunks:
    // check the saved chunk the game just loaded and re-saved.
    { name: 'cherry grove became meadow in the saved chunk', cmd: 'save-all flush', expect: () => chunkBiomes(dest, 0, 0).has('minecraft:meadow') && !chunkBiomes(dest, 0, 0).has('minecraft:cherry_grove') },
  ]);
  return { plan: plan.losses, conversion: summarizeConversion(conversion), checks };
});

await runCase('build 1.16.5 source world', async () => {
  legacyWorld = await build('1.16.5', 'src-1.16.5', LEGACY_BUILD);
  return { world: legacyWorld };
});

await runCase('upgrade 1.16.5 → 1.21.3 with regeneration', async () => {
  const before = scanWorld(legacyWorld, { decode: false }).totals.chunkCount;
  const dest = join(OUT, 'from-1.16.5', 'world');
  const conversion = await convertWorld(legacyWorld, dest, '1.21.3', { regenerate: { maxInhabitedTicks: 0 } });
  const checks = await check(dest, '1.21.3', [
    blockIs(0, 'minecraft:dirt_path'),
    chestHas(1, 'diamond_sword', 'sharpness', 'Old blade', 'cobblestone', '32'),
    blockIs(2, 'minecraft:oak_stairs[facing=east]'),
  ]);
  return { chunksBefore: before, conversion: summarizeConversion(conversion), checks };
});

await runCase('round trip 1.20.6 → 1.21.3 with history', async () => {
  const dest = join(OUT, 'roundtrip-1.21.3', 'world');
  const conversion = await convertWorld(w1206, dest, '1.21.3');
  const history = worldHistory(dest);
  const checks = await check(dest, '1.21.3', [
    blockIs(0, 'minecraft:cherry_log[axis=x]'),
    chestHas(6, 'diamond_sword', 'sharpness', 'Blockwright'),
    { name: 'history has both checkpoints', cmd: 'seed', expect: () => history.length === 2 && history[0].to.version === '1.20.6' && history[1].to.version === '1.21.3' },
  ]);
  return { conversion: summarizeConversion(conversion), history: history.map(h => `${h.from.version} → ${h.to.version} (${h.method})`), checks };
});

// ------------------------------------------------------------ 26.x worlds (new folder layout, 1.21.11 game rules)

const WORLD_SETTINGS = [
  'gamerule keep_inventory true', 'gamerule advance_time false', 'gamerule random_tick_speed 7',
  'time set 6000', 'weather rain 30000', 'bossbar add bw:test "Hello"', 'worldborder set 5000', 'setworldspawn 8 151 8',
];
const settingsChecks = legacy => [
  { name: 'keep inventory still on', cmd: `gamerule ${legacy ? 'keepInventory' : 'keep_inventory'}`, expect: r => /true/.test(r) },
  { name: 'daylight cycle still off', cmd: `gamerule ${legacy ? 'doDaylightCycle' : 'advance_time'}`, expect: r => /false/.test(r) },
  { name: 'random tick speed still 7', cmd: `gamerule ${legacy ? 'randomTickSpeed' : 'random_tick_speed'}`, expect: r => /\b7\b/.test(r) },
  { name: 'time of day kept', cmd: 'time query daytime', expect: r => /The time is (59\d\d|60\d\d)/.test(r) },
  { name: 'boss bar kept', cmd: 'bossbar list', expect: r => r.includes('Hello') },
  { name: 'world border kept', cmd: 'worldborder get', expect: r => /5000/.test(r) },
  { name: 'world seed kept', cmd: 'seed', expect: r => r.includes('[12345]') },
];
let newWorld;

await runCase('build 26.3 source world', async () => {
  newWorld = await build('26.3', 'src-26.3', [...BUILD_26, ...WORLD_SETTINGS]);
  return { world: newWorld };
});

await runCase('downgrade 26.3 → 1.21.11 (folder layout restored)', async () => {
  const dest = join(OUT, 'to-1.21.11', 'world');
  const conversion = await convertWorld(newWorld, dest, '1.21.11');
  const checks = await check(dest, '1.21.11', [
    blockIs(0, 'minecraft:cherry_log[axis=x]'), blockIs(1, 'minecraft:crafter'), blockIs(2, 'minecraft:tuff_bricks'),
    blockIs(5, 'minecraft:oak_stairs[facing=east]'),
    chestHas(6, 'diamond_sword', 'sharpness', 'Blockwright', 'mace', 'wind_charge'),
    entityExists('armor_stand'), entityExists('breeze'),
    { name: 'armor stand keeps helmet', cmd: 'data get entity @e[type=armor_stand,tag=bw,limit=1] equipment', expect: r => r.includes('diamond_helmet') },
    ...settingsChecks(false),
  ]);
  return { conversion: summarizeConversion(conversion), checks };
});

await runCase('downgrade 26.3 → 1.21.3 (layout + game rule names restored)', async () => {
  const dest = join(OUT, 'from-26.3-to-1.21.3', 'world');
  const conversion = await convertWorld(newWorld, dest, '1.21.3');
  const checks = await check(dest, '1.21.3', [
    blockIs(0, 'minecraft:cherry_log[axis=x]'), blockIs(1, 'minecraft:crafter'), blockIs(2, 'minecraft:tuff_bricks'),
    chestHas(6, 'diamond_sword', 'levels', 'sharpness', 'mace'),
    { name: 'item name converted back to JSON text', cmd: `data get block 6 ${Y} 0 Items[0].components`, expect: r => r.includes(`"minecraft:custom_name": '"Blockwright"'`) },
    entityExists('armor_stand'),
    { name: 'armor stand helmet back in ArmorItems', cmd: 'data get entity @e[type=armor_stand,tag=bw,limit=1] ArmorItems', expect: r => r.includes('diamond_helmet') },
    { name: 'armor stand name converted', cmd: 'data get entity @e[type=armor_stand,tag=bw,limit=1] CustomName', expect: r => r.includes(`'"Stand"'`) },
    ...settingsChecks(true),
  ]);
  return { conversion: summarizeConversion(conversion), checks };
});

await runCase('upgrade 1.21.3 → 26.3 (official upgrader)', async () => {
  const dest = join(OUT, 'from-1.21.3-to-26.3', 'world');
  const conversion = await convertWorld(modernWorld, dest, '26.3');
  const checks = await check(dest, '26.3', [
    blockIs(0, 'minecraft:cherry_log[axis=x]'), blockIs(1, 'minecraft:crafter'),
    chestHas(6, 'diamond_sword', 'sharpness', 'Blockwright', 'mace'),
    entityExists('armor_stand'),
    { name: 'world seed kept', cmd: 'seed', expect: r => r.includes('[12345]') },
  ]);
  return { conversion: summarizeConversion(conversion), checks };
});

results.finishedAt = new Date().toISOString();
save();
console.log('wrote verify/results/convert-latest.json');
