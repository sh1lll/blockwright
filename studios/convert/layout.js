// World folder layout introduced in 26.1, and its reversal for downgrades.
//
// Learned empirically: a 1.21.11 world upgraded by the official 26.1 server
// (Mojang's own upgrader) moves these pieces; we move them back.
//
//   26.1+                                         1.21.11 and older
//   dimensions/minecraft/overworld/{region,..}    {region,entities,poi}
//   dimensions/minecraft/the_nether/...           DIM-1/...
//   dimensions/minecraft/the_end/...              DIM1/...
//   dimensions/<dim>/data/minecraft/raids.dat     <dim data>/raids.dat (End: raids_end.dat)
//     world_border.dat, chunk_tickets.dat         world_border.dat, chunks.dat
//   data/minecraft/{scoreboard,...}.dat           data/{scoreboard,...}.dat
//   data/minecraft/game_rules.dat                 level.dat Data.game_rules
//   data/minecraft/weather.dat                    Data.raining/rainTime/thundering/...
//   data/minecraft/world_clocks.dat               Data.DayTime
//   data/minecraft/world_gen_settings.dat         Data.WorldGenSettings (generate_features)
//   data/minecraft/custom_boss_events.dat         Data.CustomBossEvents
//   data/minecraft/scheduled_events.dat           Data.ScheduledEvents
//   data/minecraft/wandering_trader.dat           Data.WanderingTraderSpawnChance/Delay
//   the_end/data/minecraft/ender_dragon_fight.dat Data.DragonFight (PascalCase keys)
//   level.dat difficulty_settings                 Data.Difficulty/DifficultyLocked/hardcore
//   players/{data,advancements,stats}             {playerdata,advancements,stats}

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { get, readTyped, t, TAG, writeTyped } from './nbt-typed.js';
import { DATA } from '../../core/paths.js';

export const NEW_LAYOUT_DV = 4786; // 26.1

export const usesNewLayout = worldDir => existsSync(join(worldDir, 'dimensions', 'minecraft', 'overworld'));

const DIMS = { overworld: '', the_nether: 'DIM-1', the_end: 'DIM1' };
const DIFFICULTY = { peaceful: 0, easy: 1, normal: 2, hard: 3 };

function readDat(file) {
  const { name, root } = readTyped(gunzipSync(readFileSync(file)));
  return { name, root };
}
const writeDat = (file, name, root) => writeFileSync(file, gzipSync(writeTyped(name, root)));
const dataOf = file => (existsSync(file) ? get(readDat(file).root, 'data') : null);

function move(from, to, report) {
  if (!existsSync(from)) return;
  mkdirSync(dirname(to), { recursive: true });
  rmSync(to, { recursive: true, force: true });
  renameSync(from, to);
  report.push(`${from.split(/[\\/]/).slice(-4).join('/')} → ${to.split(/[\\/]/).slice(-3).join('/')}`);
}

// Rewrites a saved-data file's DataVersion so the older game accepts it.
function stampDataVersion(file, dv) {
  if (!existsSync(file)) return;
  const { name, root } = readDat(file);
  root.value.set('DataVersion', t.int(dv));
  writeDat(file, name, root);
}

const pascal = s => s.split('_').map(w => w[0].toUpperCase() + w.slice(1)).join('');

/** Moves a 26.1+ world back to the pre-26.1 layout (in place). Returns a list of changes. */
export function downgradeLayout(worldDir, targetDataVersion) {
  const report = [];
  const levelFile = join(worldDir, 'level.dat');
  const { name, root } = readDat(levelFile);
  const data = get(root, 'Data');
  const set = (k, v) => { data.value.set(k, v); };
  const shared = f => join(worldDir, 'data', 'minecraft', `${f}.dat`);

  // level.dat fields that 26.1 moved into their own files.
  const rules = dataOf(shared('game_rules'));
  if (rules) set('game_rules', rules);
  const weather = dataOf(shared('weather'));
  if (weather) {
    const w = k => get(weather, k);
    if (w('raining')) set('raining', t.byte(w('raining').value));
    if (w('rain_time')) set('rainTime', t.int(w('rain_time').value));
    if (w('thundering')) set('thundering', t.byte(w('thundering').value));
    if (w('thunder_time')) set('thunderTime', t.int(w('thunder_time').value));
    if (w('clear_weather_time')) set('clearWeatherTime', t.int(w('clear_weather_time').value));
  }
  const clocks = dataOf(shared('world_clocks'));
  const day = get(get(clocks, 'minecraft:overworld'), 'total_ticks');
  if (day) set('DayTime', t.long(day.value));
  const wgs = dataOf(shared('world_gen_settings'));
  if (wgs) {
    const gs = get(wgs, 'generate_structures');
    if (gs) { wgs.value.delete('generate_structures'); wgs.value.set('generate_features', gs); }
    set('WorldGenSettings', wgs);
  }
  const boss = dataOf(shared('custom_boss_events'));
  if (boss) set('CustomBossEvents', boss);
  const sched = dataOf(shared('scheduled_events'));
  set('ScheduledEvents', get(sched, 'events') || t.list([], TAG.Compound));
  const trader = dataOf(shared('wandering_trader'));
  if (trader) {
    if (get(trader, 'spawn_chance')) set('WanderingTraderSpawnChance', t.int(get(trader, 'spawn_chance').value));
    if (get(trader, 'spawn_delay')) set('WanderingTraderSpawnDelay', t.int(get(trader, 'spawn_delay').value));
  }
  const dragon = dataOf(join(worldDir, 'dimensions', 'minecraft', 'the_end', 'data', 'minecraft', 'ender_dragon_fight.dat'));
  if (dragon) set('DragonFight', t.compound(new Map([...dragon.value].map(([k, v]) => [pascal(k), v]))));
  const diff = get(data, 'difficulty_settings');
  if (diff) {
    const level = get(diff, 'difficulty')?.value;
    set('Difficulty', t.byte(DIFFICULTY[level] ?? 2));
    set('DifficultyLocked', t.byte(get(diff, 'locked')?.value ?? 0));
    set('hardcore', t.byte(get(diff, 'hardcore')?.value ?? 0));
    data.value.delete('difficulty_settings');
  }
  writeDat(levelFile, name, root);
  report.push('level.dat: game rules, weather, day time, world-gen settings, boss bars, scheduled events, trader timers, dragon fight and difficulty restored');
  for (const f of ['game_rules', 'weather', 'world_clocks', 'world_gen_settings', 'custom_boss_events', 'scheduled_events', 'wandering_trader']) rmSync(shared(f), { force: true });

  // Remaining shared saved data: data/minecraft/x.dat → data/x.dat
  const sharedDir = join(worldDir, 'data', 'minecraft');
  if (existsSync(sharedDir)) {
    for (const f of readdirSync(sharedDir)) {
      move(join(sharedDir, f), join(worldDir, 'data', f), report);
      stampDataVersion(join(worldDir, 'data', f), targetDataVersion);
    }
    rmSync(sharedDir, { recursive: true, force: true });
  }

  // Dimensions.
  for (const [dim, legacy] of Object.entries(DIMS)) {
    const src = join(worldDir, 'dimensions', 'minecraft', dim);
    if (!existsSync(src)) continue;
    const dest = legacy ? join(worldDir, legacy) : worldDir;
    for (const sub of ['region', 'entities', 'poi']) move(join(src, sub), join(dest, sub), report);
    const dd = join(src, 'data', 'minecraft');
    const names = { 'chunk_tickets.dat': 'chunks.dat', 'raids.dat': dim === 'the_end' ? 'raids_end.dat' : 'raids.dat', 'world_border.dat': 'world_border.dat' };
    if (existsSync(dd)) {
      for (const f of readdirSync(dd)) {
        if (f === 'ender_dragon_fight.dat') continue; // now in level.dat
        const out = join(dest, 'data', names[f] || f);
        move(join(dd, f), out, report);
        stampDataVersion(out, targetDataVersion);
      }
    }
    rmSync(src, { recursive: true, force: true });
  }
  // Custom (non-minecraft) dimensions keep living under dimensions/<ns>/<id>.
  const mcDims = join(worldDir, 'dimensions', 'minecraft');
  if (existsSync(mcDims) && !readdirSync(mcDims).length) rmSync(mcDims, { recursive: true, force: true });
  const dims = join(worldDir, 'dimensions');
  if (existsSync(dims) && !readdirSync(dims).length) rmSync(dims, { recursive: true, force: true });

  // Players.
  const players = join(worldDir, 'players');
  if (existsSync(players)) {
    const map = { data: 'playerdata', advancements: 'advancements', stats: 'stats' };
    for (const [from, to] of Object.entries(map)) move(join(players, from), join(worldDir, to), report);
    if (!readdirSync(players).length) rmSync(players, { recursive: true, force: true });
  }
  return report;
}

// ------------------------------------------------------------------ 1.21.11 level format
//
// Between 1.21.8 and 1.21.11 (learned the same way, from the official upgrader):
//   GameRules {keepInventory:"true", ...}  →  game_rules {"minecraft:keep_inventory":1b, ...}
//   SpawnX/Y/Z (int), SpawnAngle (float)    →  spawn {pos:[I;x,y,z], yaw, pitch, dimension}
//   Border* (doubles, warning in seconds)   →  data/world_border.dat (warning_time in ticks)
// The rule renames (some inverted, e.g. disableRaids ↔ raids) are in data/gamerules-1.21.11.json,
// produced by verify/learn-gamerules.js.

export const GAME_RULES_DV = 4671; // 1.21.11

const RULES_FILE = join(DATA, 'gamerules-1.21.11.json');

export function downgradeLevelFormat(worldDir) {
  const report = [];
  const levelFile = join(worldDir, 'level.dat');
  const { name, root } = readDat(levelFile);
  const data = get(root, 'Data');

  const rules = get(data, 'game_rules');
  if (rules) {
    if (!existsSync(RULES_FILE)) throw new Error('Game rule mapping missing; run: node verify/learn-gamerules.js');
    const { mapping, legacyDefaults } = JSON.parse(readFileSync(RULES_FILE, 'utf8'));
    const legacy = new Map(Object.entries(legacyDefaults).map(([k, v]) => [k, t.string(v)]));
    let kept = 0, dropped = 0;
    for (const [id, node] of rules.value) {
      const m = mapping[id];
      if (!m) { dropped++; continue; }
      if (m.type === 'fire_radius') {
        const r = Number(node.value);
        legacy.set('doFireTick', t.string(String(r !== 0)));
        legacy.set('allowFireTicksAwayFromPlayer', t.string(String(r < 0)));
        kept++;
        continue;
      }
      const value = m.type === 'bool' ? String(Boolean(node.value) !== Boolean(m.invert)) : String(node.value);
      legacy.set(m.legacy, t.string(value));
      kept++;
    }
    data.value.delete('game_rules');
    data.value.set('GameRules', t.compound(legacy));
    report.push(`game rules: ${kept} converted to the old names${dropped ? `, ${dropped} without an older equivalent left at defaults` : ''}`);
  }

  const spawn = get(data, 'spawn');
  if (spawn) {
    const pos = get(spawn, 'pos')?.value || [0, 64, 0];
    data.value.set('SpawnX', t.int(pos[0]));
    data.value.set('SpawnY', t.int(pos[1]));
    data.value.set('SpawnZ', t.int(pos[2]));
    data.value.set('SpawnAngle', t.float(get(spawn, 'yaw')?.value ?? 0));
    data.value.delete('spawn');
    report.push('spawn point moved back to SpawnX/Y/Z');
  }

  const borderFile = join(worldDir, 'data', 'world_border.dat');
  const border = dataOf(borderFile);
  if (border) {
    const b = (k, d) => Number(get(border, k)?.value ?? d);
    data.value.set('BorderCenterX', t.double(b('center_x', 0)));
    data.value.set('BorderCenterZ', t.double(b('center_z', 0)));
    data.value.set('BorderDamagePerBlock', t.double(b('damage_per_block', 0.2)));
    data.value.set('BorderWarningTime', t.double(b('warning_time', 300) / 20));
    data.value.set('BorderSize', t.double(b('size', 59999968)));
    data.value.set('BorderSafeZone', t.double(b('safe_zone', 5)));
    data.value.set('BorderWarningBlocks', t.double(b('warning_blocks', 5)));
    data.value.set('BorderSizeLerpTarget', t.double(b('lerp_target', 59999968)));
    data.value.set('BorderSizeLerpTime', t.long(BigInt(get(border, 'lerp_time')?.value ?? 0n)));
    report.push('world border moved back into level.dat');
  }
  for (const d of ['data', join('DIM-1', 'data'), join('DIM1', 'data')]) rmSync(join(worldDir, d, 'world_border.dat'), { force: true });
  writeDat(levelFile, name, root);
  return report;
}
