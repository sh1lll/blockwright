// Learns how 1.21.11 renamed game rules, from Mojang's own upgrader: set legacy
// rules in a 1.21.8 world, upgrade it with the official 1.21.11 server, and see
// where each value lands. Booleans are flipped in binary patterns (6 runs give
// every rule a unique signature); numbers get distinct values in one run.
// Writes data/gamerules-1.21.11.json, used to downgrade worlds to 1.21.10 and older.

import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server, WORLDS } from '../core/mcserver.js';
import { readNbt } from '../studios/version/nbt.js';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'data', 'gamerules-1.21.11.json');
const RUNS = 6;

async function upgradeWith(sets, tag) {
  const src = new Server({ version: '1.21.8', name: `gamerules/${tag}-src`, seed: '1' }).prepare();
  await src.start();
  let legacy;
  try {
    for (const [k, v] of Object.entries(sets)) await src.command(`gamerule ${k} ${v}`);
    await src.command('save-all flush');
  } finally { await src.stop(); }
  legacy = readNbt(readFileSync(join(src.worldDir, 'level.dat'))).value.Data.GameRules;
  const upDir = join(WORLDS, 'gamerules', `${tag}-up`);
  rmSync(upDir, { recursive: true, force: true });
  cpSync(src.worldDir, join(upDir, 'world'), { recursive: true });
  const up = new Server({ version: '1.21.11', dir: upDir, levelName: 'world' });
  up.prepare({ fresh: false });
  await up.start({ args: ['--forceUpgrade'] });
  await up.stop();
  const modern = readNbt(readFileSync(join(upDir, 'world', 'level.dat'))).value.Data.game_rules;
  return { legacy, modern };
}

// Baseline: defaults on both sides.
const base = await upgradeWith({}, 'base');
const legacyNames = Object.keys(base.legacy);
const isBool = v => v === 'true' || v === 'false';
const bools = legacyNames.filter(k => isBool(base.legacy[k]));
const ints = legacyNames.filter(k => !isBool(base.legacy[k]));

// Boolean signatures.
const sig = Object.fromEntries(Object.keys(base.modern).map(k => [k, '']));
for (let run = 0; run < RUNS; run++) {
  const sets = {};
  bools.forEach((k, i) => { if (((i + 1) >> run) & 1) sets[k] = base.legacy[k] === 'true' ? 'false' : 'true'; });
  const r = await upgradeWith(sets, `bits${run}`);
  for (const k of Object.keys(base.modern)) sig[k] += String(Number(r.modern[k] !== base.modern[k]));
  console.log(`run ${run + 1}/${RUNS} done`);
}
const mapping = {};
bools.forEach((legacy, i) => {
  const code = Array.from({ length: RUNS }, (_, run) => String(((i + 1) >> run) & 1)).join('');
  const modern = Object.keys(sig).filter(k => sig[k] === code);
  if (modern.length === 1) {
    const m = modern[0];
    // Same truth value at defaults → same meaning; otherwise the rule was inverted.
    const invert = (base.legacy[legacy] === 'true') !== (base.modern[m] === 1);
    mapping[m] = { legacy, type: 'bool', invert };
  }
});

// Numbers: distinct values in one run.
const sets = {};
ints.forEach((k, i) => { sets[k] = String(Number(base.legacy[k]) + 3 + i); });
const r = await upgradeWith(sets, 'ints');
for (const k of ints) {
  const m = Object.keys(r.modern).find(x => typeof r.modern[x] === 'number' && r.modern[x] === Number(sets[k]) && !mapping[x]);
  if (m) mapping[m] = { legacy: k, type: 'int' };
}

// 1.21.11 merged two fire rules into one number: 128 = defaults,
// 0 = doFireTick false, -1 = allowFireTicksAwayFromPlayer true (checked with the upgrader).
mapping['minecraft:fire_spread_radius_around_player'] = { legacy: 'doFireTick,allowFireTicksAwayFromPlayer', type: 'fire_radius' };

const unmappedLegacy = legacyNames.filter(k => !Object.values(mapping).some(m => m.legacy === k));
const unmappedModern = Object.keys(base.modern).filter(k => !mapping[k]);
writeFileSync(OUT, JSON.stringify({ source: 'Learned from the official 1.21.8 → 1.21.11 upgrader', mapping, legacyDefaults: base.legacy, unmappedLegacy, unmappedModern }, null, 2));
console.log(`mapped ${Object.keys(mapping).length} rules; legacy without a modern rule: ${unmappedLegacy.join(', ') || 'none'}; modern without a legacy rule: ${unmappedModern.join(', ') || 'none'}`);
console.log('inverted:', Object.entries(mapping).filter(([, m]) => m.invert).map(([k, m]) => `${m.legacy}↔${k}`).join(', '));
