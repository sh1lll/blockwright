// Seed tools for the Version & Conversion Studio:
//   compareSeed  — how one seed's spawn, biomes and structures differ across versions
//   adaptSeed    — find a *different* seed in a target version that reproduces the
//                  important characteristics of a seed from another version
//   preservationRecord — what to write down so a world can be regenerated faithfully

import { BIOME_GROUPS, JAVA_VERSIONS, modernBiome, STRUCTURES, VERSION_LABELS, versionAtLeast } from '../../core/catalog.js';
import { validateDesign } from '../../core/constraints.js';
import { biomeMap, biomeTable, search, spawnPoint, structures } from '../../core/engine.js';

// Structures worth comparing near spawn (overworld, common enough to matter).
const LANDMARKS = ['village', 'outpost', 'desert_pyramid', 'jungle_temple', 'swamp_hut', 'igloo', 'monument',
  'mansion', 'ruined_portal', 'shipwreck', 'ancient_city', 'trail_ruins', 'trial_chambers', 'stronghold'];

async function snapshot(version, seed, radius) {
  const spawn = await spawnPoint(version, seed);
  const types = LANDMARKS.map(id => STRUCTURES.find(s => s.id === id))
    .filter(s => versionAtLeast(version, s.since)).map(s => s.engine);
  const { structures: list } = await structures({ version, seed, x: spawn.x - radius, z: spawn.z - radius, w: radius * 2, h: radius * 2, types });
  const map = await biomeMap({ version, seed, x: (spawn.x >> 4) - 8, z: (spawn.z >> 4) - 8, w: 17, h: 17, scale: 16 });
  // Name biomes with current ids/names so pre-1.18 names ("taiga_mountains") line up.
  const { biomes } = await biomeTable(JAVA_VERSIONS[JAVA_VERSIONS.length - 1]);
  const name = id => modernBiome(biomes.find(b => b.id === id)?.name || String(id));
  const spawnBiome = name(map.ids[8 * 17 + 8]);
  const counts = {};
  for (const id of map.ids) counts[name(id)] = (counts[name(id)] || 0) + 1;
  const nearbyBiomes = Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([biome, n]) => ({ biome, share: n / map.ids.length }));
  return { version, label: VERSION_LABELS[version] || version, spawn, spawnBiome, nearbyBiomes, structures: list };
}

const near = (a, b, tol) => Math.hypot(a.x - b.x, a.z - b.z) <= tol;

export async function compareSeed(seed, versions, { radius = 1500 } = {}) {
  const list = versions.filter(v => JAVA_VERSIONS.includes(v));
  if (list.length < 2) throw new Error('Pick at least two supported versions to compare.');
  const snaps = [];
  for (const v of list) snaps.push(await snapshot(v, seed, radius));
  const base = snaps[0];
  const comparisons = snaps.slice(1).map(s => {
    const kept = [], moved = [], gone = [], added = [];
    for (const a of base.structures) {
      const same = s.structures.find(b => b.type === a.type && near(a, b, 32));
      if (same) kept.push(a);
      else if (s.structures.some(b => b.type === a.type && near(a, b, 256))) moved.push(a);
      else gone.push(a);
    }
    for (const b of s.structures) {
      if (!base.structures.some(a => a.type === b.type && near(a, b, 256))) added.push(b);
    }
    const biomeOverlap = overlap(base.nearbyBiomes, s.nearbyBiomes);
    const structureMatch = base.structures.length ? kept.length / base.structures.length : 1;
    const spawnShift = Math.round(Math.hypot(base.spawn.x - s.spawn.x, base.spawn.z - s.spawn.z));
    const similarity = Math.round((biomeOverlap * 0.45 + structureMatch * 0.4 + (spawnShift < 64 ? 0.15 : spawnShift < 256 ? 0.07 : 0)) * 100);
    return {
      from: base.version, to: s.version, similarity, spawnShift,
      spawnBiome: { from: base.spawnBiome, to: s.spawnBiome },
      biomeOverlap: Math.round(biomeOverlap * 100),
      structures: { kept, moved, gone, added },
      verdict: similarity >= 80 ? 'Seed carries over well' : similarity >= 45 ? 'Partly similar — expect visible differences' : 'Effectively a different world',
    };
  });
  return { seed: String(seed), radius, snapshots: snaps, comparisons };
}

function overlap(a, b) {
  const m = Object.fromEntries(b.map(x => [x.biome, x.share]));
  return a.reduce((s, x) => s + Math.min(x.share, m[x.biome] || 0), 0);
}

// Builds a design that describes the source world, then searches the target version.
export async function adaptSeed(seed, from, to, { radius = 1200, ms = 15000 } = {}) {
  if (!JAVA_VERSIONS.includes(from) || !JAVA_VERSIONS.includes(to)) throw new Error('Unsupported version.');
  const src = await snapshot(from, seed, radius);
  const requirements = [];
  const group = BIOME_GROUPS.find(g => g.biomes.includes(src.spawnBiome) && versionAtLeast(to, g.since));
  if (group) requirements.push({ id: 'spawn_biome', kind: 'biome', value: group.id, anchor: 'spawn', distance: 0, priority: 'must', text: `spawn in ${group.name.toLowerCase()}` });

  // The dominant landscape around spawn (beyond the spawn biome itself).
  for (const { biome, share } of src.nearbyBiomes.slice(0, 4)) {
    const g = BIOME_GROUPS.find(x => x.biomes.includes(biome) && versionAtLeast(to, x.since));
    if (!g || g.id === group?.id || share < 0.12) continue;
    requirements.push({ id: 'landscape', kind: 'biome', value: g.id, anchor: 'spawn', distance: 1000, coverage: +(share * 0.6).toFixed(2), priority: 'should', text: `${Math.round(share * 100)}% ${g.name.toLowerCase()} around spawn` });
    break;
  }

  // Closest instance of each structure type near spawn becomes a distance requirement.
  const closest = {};
  for (const s of src.structures) {
    const d = Math.hypot(s.x - src.spawn.x, s.z - src.spawn.z);
    if (!closest[s.type] || d < closest[s.type].d) closest[s.type] = { ...s, d };
  }
  const ranked = Object.values(closest).sort((a, b) => a.d - b.d);
  ranked.forEach((s, i) => {
    const entry = STRUCTURES.find(e => e.engine === s.type);
    if (!entry || !versionAtLeast(to, entry.since)) return;
    requirements.push({
      id: entry.id, kind: 'structure', value: entry.id, anchor: 'spawn',
      distance: Math.round(s.d * 1.25 + 150),
      priority: i < 2 ? 'must' : 'should',
      text: `${entry.name.toLowerCase()} about ${Math.round(s.d)} blocks from spawn`,
    });
  });
  const { design, issues } = validateDesign({ target: { edition: 'java', version: to }, requirements });
  if (issues.length) throw new Error(issues.join(' '));
  const result = await search(design, { ms, top: 8 });
  return { source: src, design, ...result };
}

export function preservationRecord({ seed, version, largeBiomes = false, world = null }) {
  return {
    schema: 'blockwright.seed-record/1',
    seed: String(seed),
    edition: 'java',
    version,
    versionLabel: VERSION_LABELS[version] || version,
    generator: { type: 'default', largeBiomes },
    world: world ? { name: world.levelName, dataVersion: world.dataVersion, datapacks: world.dataPacks } : null,
    limitations: [
      'The same seed only reproduces this world in the same edition and version family.',
      'Datapacks, mods and custom generator settings change generation and must be preserved alongside the seed.',
      'Explored chunks keep the terrain of the version that generated them; only new chunks use newer rules.',
    ],
  };
}
