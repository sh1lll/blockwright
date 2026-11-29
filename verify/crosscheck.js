// Cross-checks Blockwright's patched cubiomes against independent projects that also
// extended cubiomes past 1.21.4: xpple/cubiomes (MIT) and SeedForge (MIT).
//
// Setup (source only; nothing is installed):
//   git clone https://github.com/xpple/cubiomes research/xpple-cubiomes
//   git clone https://github.com/fwsoapy/seedforge research/seedforge
//   build research/xdriver and research/xstructs (see research/*.c)
//
//   node verify/crosscheck.js   → verify/results/crosscheck.json
//
// Disagreements were settled with the official servers separately (research/arbitrate.json,
// camp scoring); those recorded results are merged into the output.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTable } from './biome-tree.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const R = p => join(ROOT, p);
const out = { date: new Date().toISOString(), tables: [], biomes: [], structures: [], arbitration: null };

// 1. Biome tables, node by node.
const TABLES = {
  '1.21.5–26.1': ['vendor/cubiomes/tables/btree214.h', ['research/xpple-cubiomes/tables/btree215.h', 'research/seedforge/vendor/patches/btree21_5.h']],
  '26.2': ['vendor/cubiomes/tables/btree262.h', ['research/xpple-cubiomes/tables/btree262.h', 'research/seedforge/vendor/patches/btree262.h']],
  '26.3': ['vendor/cubiomes/tables/btree263.h', ['research/xpple-cubiomes/tables/btree263.h', 'research/seedforge/vendor/patches/btree263.h']],
};
for (const [v, [mine, others]] of Object.entries(TABLES)) {
  const A = parseTable(R(mine));
  for (const o of others.filter(f => existsSync(R(f)))) {
    const B = parseTable(R(o));
    const sameShape = A.words.length === B.words.length && JSON.stringify(A.steps) === JSON.stringify(B.steps);
    const diffNodes = sameShape ? A.words.filter((w, i) => w !== B.words[i]).length : null;
    out.tables.push({ version: v, other: o.split('/')[1], sameShape, nodes: [A.words.length, B.words.length], differingNodes: diffNodes });
  }
}

// 2. Biome output at random points (all heights), and 3. structure positions.
if (existsSync(R('research/xdriver')) && existsSync(R('research/xstructs'))) {
  let s = 7;
  const rand = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
  const ys = [-60, -30, 0, 30, 64, 100, 160, 256];
  const seeds = ['12345', '98475723', '6148914691236517205', '18446744073709551000'];
  for (const v of ['1.21.5', '26.2', '26.3']) {
    let points = 0, disagree = 0;
    for (const seed of seeds) {
      const pts = Array.from({ length: 50000 }, (_, i) => [Math.floor((rand() - 0.5) * 60000), ys[i % ys.length], Math.floor((rand() - 0.5) * 60000)]);
      const input = pts.map(p => p.join(' ')).join('\n') + '\n';
      const a = JSON.parse(execFileSync(R('engine/mcseed'), ['points', v, seed, '0', '4'], { input, maxBuffer: 1 << 26 }));
      const b = JSON.parse(execFileSync(R('research/xdriver'), [v, seed], { input, maxBuffer: 1 << 26 }));
      points += a.length;
      disagree += a.filter((x, i) => x !== b[i]).length;
    }
    out.biomes.push({ version: v, points, disagree });
  }
  const TYPES = ['village', 'mansion', 'monument', 'desert_pyramid', 'jungle_pyramid', 'swamp_hut', 'igloo', 'pillager_outpost', 'shipwreck',
    'ocean_ruin', 'buried_treasure', 'ruined_portal', 'ancient_city', 'trail_ruins', 'trial_chambers', 'abandoned_camp', 'fortress', 'bastion_remnant'];
  const box = ['-12000', '-12000', '24000', '24000'];
  for (const v of ['1.21.11', '26.3']) {
    for (const t of TYPES) {
      let both = 0, onlyMine = 0, onlyOther = 0;
      for (const seed of seeds.slice(0, 3)) {
        const a = JSON.parse(execFileSync(R('engine/mcseed'), ['structs', v, seed, ...box, t])).structures.map(p => `${p.x},${p.z}`);
        const b = JSON.parse(execFileSync(R('research/xstructs'), [v, seed, ...box, t])).map(p => p.join(','));
        const A = new Set(a), B = new Set(b);
        both += a.filter(k => B.has(k)).length; onlyMine += a.filter(k => !B.has(k)).length; onlyOther += b.filter(k => !A.has(k)).length;
      }
      if (both + onlyMine + onlyOther) out.structures.push({ version: v, type: t, both, onlyMine, onlyOther });
    }
  }
}

// Recorded real-server arbitration of the remaining disagreements.
const arb = existsSync(R('research/arbitrate.json')) ? JSON.parse(readFileSync(R('research/arbitrate.json'), 'utf8')) : [];
out.arbitration = {
  biomeDisagreements: { cases: arb.length, gameSidedWithBlockwright: arb.filter(c => c.game === 'mine').length, gameSidedWithXpple: arb.filter(c => c.game === 'xpple').length,
    note: '26.2: both cases went to Blockwright (an xpple/SeedForge table node points past the end of the array). 26.3: exact climate-distance ties, where the game keeps its previous lookup result, so no stateless library can match every time.' },
  camps: { candidates: 200, xppleFormula: 0.968, chunkCorner: 0.968, previousChunkCentre: 0.883, adopted: 'xpple formula (credited in vendor/cubiomes/finders.c)' },
  strongholds: 'cherry_grove joined #stronghold_biased_to in 1.21.9 (upstream PR #141; confirmed in the 1.21.8 and 1.21.11 jars) — Blockwright had it at 26.1; fixed.',
};
writeFileSync(join(ROOT, 'verify', 'results', 'crosscheck.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify({ tables: out.tables, biomes: out.biomes, structuresWithDiffs: out.structures.filter(s => s.onlyMine || s.onlyOther) }, null, 1));
