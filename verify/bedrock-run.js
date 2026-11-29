// Verifies Bedrock seed search against Mojang's official Bedrock Dedicated Server.
//   node verify/bedrock-run.js [--seeds 12345,...]
// Writes verify/results/bedrock-latest.json.

import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BedrockServer, bedrockVersion } from '../core/bedrockserver.js';

const ROOT = dirname(fileURLToPath(import.meta.url));
const BIN = join(ROOT, '..', 'engine', 'mcseed');
const ENGINE_VERSION = '26.3'; // biome rules Bedrock 26.5x shares with Java 26.3

// [engine type, candidate Bedrock locate ids (first one the server finds wins), dimension]
const TYPES = [
  ['village', ['village']], ['mansion', ['mansion']], ['monument', ['monument', 'ocean_monument']], ['ancient_city', ['ancient_city']],
  ['pillager_outpost', ['pillager_outpost']], ['buried_treasure', ['buried_treasure']], ['ocean_ruin', ['ocean_ruins', 'ruins', 'ocean_ruin']],
  ['shipwreck', ['shipwreck']], ['desert_pyramid', ['desert_pyramid', 'desert_temple', 'temple']], ['igloo', ['igloo']],
  ['swamp_hut', ['swamp_hut', 'witch_hut']], ['jungle_pyramid', ['jungle_temple', 'jungle_pyramid', 'temple']],
  ['ruined_portal', ['ruined_portal']], ['fortress', ['fortress'], 'nether'], ['bastion_remnant', ['bastion_remnant'], 'nether'],
];
const POINTS = [[0, 0], [2000, -1500], [-3500, 2500]];
const BIOMES = ['plains', 'desert', 'forest', 'taiga', 'savanna', 'swamp', 'jungle', 'badlands', 'ice_spikes', 'mushroom_fields', 'cherry_grove', 'mangrove_swamp',
  'deep_dark', 'pale_garden', 'flower_forest', 'jagged_peaks', 'meadow', 'dark_forest', 'lush_caves', 'dripstone_caves', 'warm_ocean', 'deep_ocean'];
const BIOME_RE = /nearest minecraft:(\S+) is at block (-?\d+), (-?\d+), (-?\d+)/;
const RE = /nearest (?:minecraft:)?(\S+) is at block (-?\d+), \(?(?:y\?|-?\d+)\)?, (-?\d+) \((\d+) blocks? away\)/;

const args = process.argv.slice(2).join(' ');
const seeds = (args.match(/--seeds\s+(\S+)/)?.[1] || '12345,8675309').split(',');
const engine = (...a) => JSON.parse(execFileSync(BIN, a));
const near = (a, b) => Math.abs(a.x - b.x) <= 16 && Math.abs(a.z - b.z) <= 16;

const report = { bedrockServer: bedrockVersion(), engineBiomeRules: ENGINE_VERSION, worlds: [] };
for (const seed of seeds) {
  const srv = new BedrockServer({ name: `seed_${seed}`, seed }).prepare();
  await srv.start();
  const world = { seed, structures: [], biomes: [] };
  try {
    for (const [engineType, candidates, dim] of TYPES) {
      // Find the id this server answers to (from the origin).
      let beType = candidates[0];
      for (const c of candidates) {
        const probe = await srv.command(`${dim === 'nether' ? 'execute in nether positioned 0 64 0 run ' : ''}locate structure ${c}`, { until: /nearest|Could not find|rror|Unknown|Syntax/, timeoutMs: 90000 });
        if (RE.test(probe)) { beType = c; break; }
      }
      world.ids = { ...(world.ids || {}), [engineType]: beType };
      for (const [px, pz] of POINTS) {
        const where = dim === 'nether' ? `execute in nether positioned ${px} 64 ${pz} run` : `execute positioned ${px} 64 ${pz} run`;
        const out = await srv.command(`${where} locate structure ${beType}`, { until: /nearest|Could not find|rror|Unknown|Syntax/, timeoutMs: 60000 });
        const m = out.match(RE);
        const game = m ? { x: +m[2], z: +m[3], dist: +m[4] } : null;
        const r = Math.min(29000, Math.max(800, (game?.dist ?? 3000) + 600));
        const list = engine('bstructs', ENGINE_VERSION, seed, String(px - r), String(pz - r), String(2 * r), String(2 * r), engineType).structures
          .map(s => ({ ...s, d: Math.hypot(s.x - px, s.z - pz) })).sort((a, b) => a.d - b.d);
        const e = list[0];
        let result;
        if (!game && !e) result = 'both_none';
        else if (!game) result = /Syntax|Unknown/.test(out) ? 'command_error' : 'game_none';
        else if (e && near(game, e)) result = 'match';
        else if (!list.some(x => near(game, x))) result = 'engine_missed';
        else {
          const at = (await srv.command(`${dim === 'nether' ? 'execute in nether ' : 'execute '}positioned ${e.x} 64 ${e.z} run locate structure ${beType}`, { until: /nearest|Could not find/ })).match(RE);
          result = at && near({ x: +at[2], z: +at[3] }, e) ? 'match_search_order' : 'engine_false_positive';
        }
        world.structures.push({ type: engineType, from: [px, pz], game, engine: e ? { x: e.x, z: e.z } : null, result, reply: m ? undefined : out.split('\n').slice(-1)[0] });
      }
    }
    // Bedrock needs the namespace. Check the engine's biome at the exact block the game reports.
    const found = [];
    for (const b of BIOMES) {
      const out = await srv.command(`locate biome minecraft:${b}`, { until: /nearest|Could not find|rror|Syntax/, timeoutMs: 60000 });
      const m = out.match(BIOME_RE);
      if (m) found.push({ name: b, x: +m[2], y: +m[3], z: +m[4] });
      else world.biomes.push({ name: b, result: 'game_none', reply: out.split('\n').filter(Boolean).slice(-1)[0] });
    }
    if (found.length) {
      const names = Object.fromEntries(JSON.parse(execFileSync(BIN, ['biomes', ENGINE_VERSION])).biomes.map(x => [x.id, x.name]));
      const input = found.map(f => `${f.x} ${f.y} ${f.z}`).join('\n') + '\n';
      const block = JSON.parse(execFileSync(BIN, ['points', ENGINE_VERSION, seed, '0', '1'], { input }));
      const cell = JSON.parse(execFileSync(BIN, ['points', ENGINE_VERSION, seed, '0', '4'], { input }));
      found.forEach((f, i) => world.biomes.push({ ...f, engineBlock: names[block[i]], engineCell: names[cell[i]],
        result: names[block[i]] === f.name || names[cell[i]] === f.name ? 'match' : 'mismatch' }));
    }
  } finally {
    await srv.stop();
  }
  const sum = {};
  for (const s of world.structures) sum[s.result] = (sum[s.result] || 0) + 1;
  world.summary = sum;
  world.biomeSummary = world.biomes.reduce((a, b) => ({ ...a, [b.result]: (a[b.result] || 0) + 1 }), {});
  report.worlds.push(world);
  console.log(seed, JSON.stringify(sum), 'biomes', JSON.stringify(world.biomeSummary));
}
mkdirSync(join(ROOT, 'results'), { recursive: true });
writeFileSync(join(ROOT, 'results', 'bedrock-latest.json'), JSON.stringify(report, null, 2));
console.log('wrote verify/results/bedrock-latest.json');
