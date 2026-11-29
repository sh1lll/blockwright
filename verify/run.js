// Verifies Blockwright against Mojang's official server (ground truth).
//
//   node verify/run.js [--versions 1.21.3,1.20.6] [--seeds 12345,glacier] [--quick]
//
// For each version × seed it starts a fresh server world and checks:
//   structures — /locate from several points vs the engine's viable positions
//   biomes     — the biome at the exact point /locate biome reports vs the engine
//   spawn      — the real world spawn vs the engine's estimate
//   inspector  — inspectWorld() on the real level.dat
// Plus one datapack world: the exported structure datapack loads and moves
// structures exactly where the engine (with the same overrides) predicts.
// Results go to verify/results/<timestamp>.json and verify/results/latest.json.

import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { toSigned, toUnsigned } from '../core/engine.js';
import { inspectWorld } from '../studios/version/inspect.js';
import { buildStructureDatapack } from '../studios/world-creator/datapack.js';
import { Server, serverVersions } from './server.js';

const ROOT = dirname(fileURLToPath(import.meta.url));
const BIN = join(ROOT, '..', 'engine', 'mcseed');
const run = promisify(execFile);

// Game version → engine version id and command syntax.
const VERSIONS = {
  '1.21.3': { engine: '1.21.3', syntax: 'modern', since: 20 },
  '1.20.6': { engine: '1.20', syntax: 'modern', since: 19 },
  '1.18.2': { engine: '1.18', syntax: '1.18', since: 17 },
  '1.16.5': { engine: '1.16', syntax: '1.16', since: 15 },
  '1.21.4': { engine: '1.21.4', syntax: 'modern' },
  '1.21.5': { engine: '1.21.5', syntax: 'modern' },
  '1.21.8': { engine: '1.21.8', syntax: 'modern' },
  '1.21.11': { engine: '1.21.11', syntax: 'modern' },
  '26.1': { engine: '26.1', syntax: 'modern' },
  '26.2': { engine: '26.2', syntax: 'modern' },
  '26.3': { engine: '26.3', syntax: 'modern' },
};
const ERA = { '1.21.3': 21.3, '1.20.6': 20.6, '1.18.2': 18.2, '1.16.5': 16.5, '1.21.4': 21.4, '1.21.5': 21.5, '1.21.8': 21.8, '1.21.11': 21.11, '26.1': 26.1, '26.2': 26.2, '26.3': 26.3 };

const STRUCTS = [
  { engine: 'village', id: '#minecraft:village', old: 'village' },
  { engine: 'stronghold', id: 'minecraft:stronghold', old: 'stronghold' },
  { engine: 'mansion', id: 'minecraft:mansion', old: 'mansion' },
  { engine: 'monument', id: 'minecraft:monument', old: 'monument' },
  { engine: 'desert_pyramid', id: 'minecraft:desert_pyramid', old: 'desert_pyramid' },
  { engine: 'jungle_pyramid', id: 'minecraft:jungle_pyramid', old: 'jungle_pyramid' },
  { engine: 'swamp_hut', id: 'minecraft:swamp_hut', old: 'swamp_hut' },
  { engine: 'igloo', id: 'minecraft:igloo', old: 'igloo' },
  { engine: 'pillager_outpost', id: 'minecraft:pillager_outpost', old: 'pillager_outpost' },
  { engine: 'shipwreck', id: '#minecraft:shipwreck', old: 'shipwreck' },
  { engine: 'ocean_ruin', id: '#minecraft:ocean_ruin', old: 'ocean_ruin' },
  { engine: 'buried_treasure', id: 'minecraft:buried_treasure', old: 'buried_treasure' },
  { engine: 'ruined_portal', id: 'minecraft:ruined_portal', old: 'ruined_portal' },
  { engine: 'ancient_city', id: 'minecraft:ancient_city', min: 19.2 },
  { engine: 'trail_ruins', id: 'minecraft:trail_ruins', min: 20 },
  { engine: 'trial_chambers', id: 'minecraft:trial_chambers', min: 21.1 },
  { engine: 'abandoned_camp', id: '#minecraft:abandoned_camp', min: 26.3 },
  { engine: 'fortress', id: 'minecraft:fortress', old: 'fortress', dim: 'the_nether' },
  { engine: 'bastion_remnant', id: 'minecraft:bastion_remnant', old: 'bastion_remnant', dim: 'the_nether' },
];

const BIOMES_MODERN = ['plains', 'forest', 'desert', 'taiga', 'snowy_plains', 'jungle', 'savanna', 'badlands', 'swamp', 'dark_forest',
  'mushroom_fields', 'ice_spikes', 'meadow', 'jagged_peaks', 'stony_peaks', 'deep_ocean', 'warm_ocean', 'birch_forest',
  'flower_forest', 'lush_caves', 'dripstone_caves', 'windswept_hills', 'old_growth_pine_taiga'];
const BIOMES_119 = ['mangrove_swamp', 'deep_dark'];
const BIOMES_120 = ['cherry_grove'];
const BIOMES_214 = ['pale_garden'];
const BIOMES_262 = ['sulfur_caves'];
const BIOMES_263 = ['dappled_forest'];
const BIOMES_116 = ['plains', 'forest', 'desert', 'taiga', 'snowy_tundra', 'jungle', 'savanna', 'badlands', 'swamp', 'dark_forest',
  'mushroom_fields', 'ice_spikes', 'mountains', 'giant_tree_taiga', 'deep_ocean', 'warm_ocean', 'birch_forest', 'flower_forest',
  'bamboo_jungle', 'sunflower_plains', 'wooded_badlands_plateau', 'snowy_taiga_mountains'];

const POINTS = [[0, 0], [2000, -1500], [-3500, 2500]];
const LOCATE_RE = /is at \[(-?\d+), (~|-?\d+), (-?\d+)\] \((\d+) blocks? away\)/;

const args = Object.fromEntries(process.argv.slice(2).join(' ').split('--').filter(Boolean).map(a => a.trim().split(/\s+/)).map(([k, v]) => [k, v ?? true]));
const versions = (args.versions ? String(args.versions).split(',') : Object.keys(VERSIONS)).filter(v => serverVersions().includes(v));
const seeds = args['only-datapack'] ? [] : args.seeds ? String(args.seeds).split(',') : ['12345', '-4172144997902289642', 'glacier'];
const quick = !!args.quick;

const engine = async (...a) => JSON.parse((await run(BIN, a, { maxBuffer: 64 << 20 })).stdout);
const enginePoints = (ver, seed, dim, pts) => new Promise((resolve, reject) => {
  const child = execFile(BIN, ['points', ver, seed, String(dim), '4'], (err, out) => err ? reject(err) : resolve(JSON.parse(out)));
  child.stdin.end(pts.map(p => p.join(' ')).join('\n') + '\n');
});

function locateCmd(syntax, s, [x, z], dim = 'overworld') {
  const target = syntax === 'modern' ? `locate structure ${s.id}` : syntax === '1.18' ? `locate ${s.id}` : `locate ${s.old}`;
  return `execute in minecraft:${dim} positioned ${x} 64 ${z} run ${target}`;
}
function locateBiomeCmd(syntax, b, [x, z]) {
  const cmd = syntax === 'modern' ? 'locate biome' : 'locatebiome';
  return `execute positioned ${x} 64 ${z} run ${cmd} minecraft:${b}`;
}
const parse = out => {
  const m = out.match(LOCATE_RE);
  return m ? { x: +m[1], y: m[2] === '~' ? null : +m[2], z: +m[3], dist: +m[4] } : null;
};
const chunk = p => `${Math.floor(p.x / 16)},${Math.floor(p.z / 16)}`;
const sameChunk = (a, b) => chunk(a) === chunk(b);
const near = (a, b, tol) => Math.abs(a.x - b.x) <= tol && Math.abs(a.z - b.z) <= tol;

async function engineNearest(ver, useed, s, [px, pz], radius, overrides) {
  const r = Math.min(Math.max(radius, 600), 29000);
  const a = ['structs', ver, useed, String(px - r), String(pz - r), String(2 * r), String(2 * r), s.engine];
  if (overrides) a.push(overrides);
  const { structures } = await engine(...a);
  return structures.map(e => ({ ...e, d: Math.hypot(e.x - px, e.z - pz) })).sort((a, b) => a.d - b.d);
}

// Structures: classify each (point, type) pair.
async function checkStructures(srv, ver, cfg, useed, overrides = null, only = null) {
  const out = [];
  const list = STRUCTS.filter(s => (!s.min || ERA[ver] >= s.min) && (cfg.syntax === 'modern' || cfg.syntax === '1.18' || s.old) && (!only || only.includes(s.engine)));
  for (const s of list) {
    for (const p of quick ? POINTS.slice(0, 1) : POINTS) {
      const game = parse(await srv.command(locateCmd(cfg.syntax, s, p, s.dim)));
      // Strongholds and nether structures report chunk-level positions; allow a chunk of slack.
      const tol = s.engine === 'stronghold' ? 112 : 15;
      const eng = await engineNearest(cfg.engine, useed, s, p, game ? game.dist + 600 : 3000, overrides);
      const e = eng[0];
      let result;
      if (!game && !e) result = 'both_none';
      else if (!game) result = 'game_none';
      else if (e && (sameChunk(game, e) || near(game, e, tol))) result = 'match';
      else if (!eng.some(x => sameChunk(game, x) || near(game, x, tol))) result = 'engine_missed';
      else {
        // Engine's nearest differs: ask the game whether a structure really is at the engine's spot.
        const at = parse(await srv.command(locateCmd(cfg.syntax, s, [e.x, e.z], s.dim)));
        result = at && (sameChunk(at, e) || near(at, e, tol)) ? 'match_search_order' : 'engine_false_positive';
      }
      out.push({ type: s.engine, from: p, game, engine: e ? { x: e.x, z: e.z, d: Math.round(e.d) } : null, result });
    }
  }
  return out;
}

async function checkBiomes(srv, ver, cfg, useed) {
  const names = ERA[ver] < 17 ? BIOMES_116 : [...BIOMES_MODERN, ...(ERA[ver] >= 19.2 ? BIOMES_119 : []), ...(ERA[ver] >= 20 ? BIOMES_120 : []),
    ...(ERA[ver] >= 21.4 ? BIOMES_214 : []), ...(ERA[ver] >= 26.2 ? BIOMES_262 : []), ...(ERA[ver] >= 26.3 ? BIOMES_263 : [])];
  const table = Object.fromEntries((await engine('biomes', cfg.engine)).biomes.map(b => [b.id, b.name]));
  const found = [];
  for (const b of quick ? names.slice(0, 6) : names) {
    for (const p of quick ? POINTS.slice(0, 1) : POINTS.slice(0, 2)) {
      const g = parse(await srv.command(locateBiomeCmd(cfg.syntax, b, p)));
      if (g) found.push({ biome: b, from: p, game: g });
    }
  }
  const ids = await enginePoints(cfg.engine, useed, 0, found.map(f => [f.game.x, f.game.y ?? 64, f.game.z]));
  return found.map((f, i) => ({ ...f, engine: table[ids[i]], result: table[ids[i]] === f.biome ? 'match' : 'mismatch' }));
}

function summarize(items) {
  const counts = {};
  for (const i of items) counts[i.result] = (counts[i.result] || 0) + 1;
  return counts;
}

async function verifyWorld(ver, seedInput) {
  const cfg = VERSIONS[ver];
  const name = `${ver}_${String(seedInput).replace(/[^a-z0-9-]/gi, '_')}`;
  const srv = new Server({ version: ver, name, seed: seedInput }).prepare();
  const t0 = Date.now();
  await srv.start();
  const startMs = Date.now() - t0;
  const useed = toUnsigned(seedInput);
  const result = { version: ver, seedInput, seed: toSigned(useed), startMs };
  try {
    const seedOut = await srv.command('seed');
    const gameSeed = seedOut.match(/\[(-?\d+)\]/)?.[1];
    result.seedCheck = { game: gameSeed, engine: toSigned(useed), result: gameSeed === toSigned(useed) ? 'match' : 'mismatch' };
    result.structures = await checkStructures(srv, ver, cfg, useed);
    result.biomes = await checkBiomes(srv, ver, cfg, useed);
    await srv.command('save-all flush');
  } finally {
    await srv.stop();
  }
  const world = inspectWorld(srv.worldDir);
  const spawn = await engine('spawn', cfg.engine, useed);
  const real = world.level.spawn;
  result.spawn = { game: real && { x: real.x, z: real.z }, engine: spawn, distance: real ? Math.round(Math.hypot(real.x - spawn.x, real.z - spawn.z)) : null };
  const r = world.report;
  result.inspector = {
    edition: r.edition, version: r.version, dataVersion: r.dataVersion, seed: r.seed,
    result: r.edition === 'java' && r.version === ver && r.seed === toSigned(useed) ? 'match' : 'mismatch',
  };
  result.serverErrors = srv.errors().slice(0, 10);
  result.summary = {
    structures: summarize(result.structures), biomes: summarize(result.biomes),
    seed: result.seedCheck.result, inspector: result.inspector.result, spawnDistance: result.spawn.distance,
  };
  return result;
}

async function verifyDatapack() {
  const ver = '1.21.3', seed = '12345';
  const overrides = { mansion: { spacing: 16, separation: 4 }, village: { spacing: 12, separation: 3 } };
  const pack = buildStructureDatapack({ version: VERSIONS[ver].engine, overrides });
  const srv = new Server({ version: ver, name: 'datapack_1.21.3', seed, datapacks: [{ name: pack.name, zip: pack.zip }] }).prepare();
  await srv.start();
  try {
    const list = await srv.command('datapack list enabled');
    const enabled = list.includes(pack.name);
    const ov = Object.entries(overrides).map(([k, o]) => `${k}:${o.spacing}:${o.separation}`).join(',');
    const structures = await checkStructures(srv, ver, VERSIONS[ver], toUnsigned(seed), ov, ['mansion', 'village']);
    return { pack: pack.name, applied: pack.applied, enabled, datapackList: list, structures, summary: summarize(structures), serverErrors: srv.errors().slice(0, 10) };
  } finally {
    await srv.stop();
  }
}

// --only-datapack keeps the seed results from the previous full run.
const previous = (args['only-datapack'] || args.merge) ? JSON.parse(readFileSync(join(ROOT, 'results', 'latest.json'), 'utf8')) : null;
const report = { startedAt: new Date().toISOString(), versions, seeds, quick, worlds: (previous?.worlds || []).filter(w => !versions.includes(w.version) || args['only-datapack']), datapack: previous?.datapack || null };
const outDir = join(ROOT, 'results');
mkdirSync(outDir, { recursive: true });
const save = () => {
  writeFileSync(join(outDir, 'latest.json'), JSON.stringify(report, null, 2));
};

for (const ver of versions) {
  for (const seed of seeds) {
    process.stdout.write(`${ver} seed ${seed} … `);
    try {
      const r = await verifyWorld(ver, seed);
      report.worlds.push(r);
      console.log(JSON.stringify(r.summary));
    } catch (e) {
      report.worlds.push({ version: ver, seedInput: seed, error: e.message.slice(0, 2000) });
      console.log(`ERROR ${e.message.split('\n')[0]}`);
    }
    save();
  }
}
if (!args['no-datapack'] && versions.includes('1.21.3')) {
  process.stdout.write('datapack world … ');
  try {
    report.datapack = await verifyDatapack();
    console.log(JSON.stringify({ enabled: report.datapack.enabled, ...report.datapack.summary }));
  } catch (e) {
    report.datapack = { error: e.message.slice(0, 2000) };
    console.log(`ERROR ${e.message.split('\n')[0]}`);
  }
}
report.finishedAt = new Date().toISOString();
save();
writeFileSync(join(outDir, `${report.startedAt.replace(/[:.]/g, '-')}.json`), JSON.stringify(report, null, 2));
console.log('wrote verify/results/latest.json');
