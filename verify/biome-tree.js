// Generates a cubiomes biome table (tables/btreeXX.h) from the biome search tree in
// an official, unobfuscated server jar (26.1+), and checks it against a reference.
//
//   node verify/biome-tree.js 26.3 btree263            # writes vendor/cubiomes/tables/btree263.h
//   node verify/biome-tree.js 26.1 --compare btree21wd  # must equal cubiomes' 1.21 WD table

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { javaFor, SERVERS } from '../core/mcserver.js';
import { openZip } from '../studios/modpack/zip.js';

const ROOT = dirname(fileURLToPath(import.meta.url));
const TABLES = join(ROOT, '..', 'vendor', 'cubiomes', 'tables');

// cubiomes biome ids (biomes.h); new biomes get ids appended after pale_garden.
export const CUBIOMES_IDS = {
  ocean: 0, plains: 1, desert: 2, windswept_hills: 3, forest: 4, taiga: 5, swamp: 6, river: 7, frozen_ocean: 10,
  frozen_river: 11, snowy_plains: 12, mushroom_fields: 14, beach: 16, jungle: 21, sparse_jungle: 23, deep_ocean: 24,
  stony_shore: 25, snowy_beach: 26, birch_forest: 27, dark_forest: 29, snowy_taiga: 30, old_growth_pine_taiga: 32,
  windswept_forest: 34, savanna: 35, savanna_plateau: 36, badlands: 37, wooded_badlands: 38, warm_ocean: 44,
  lukewarm_ocean: 45, cold_ocean: 46, deep_lukewarm_ocean: 48, deep_cold_ocean: 49, deep_frozen_ocean: 50,
  sunflower_plains: 129, windswept_gravelly_hills: 131, flower_forest: 132, ice_spikes: 140, old_growth_birch_forest: 155,
  old_growth_spruce_taiga: 160, windswept_savanna: 163, eroded_badlands: 165, bamboo_jungle: 168,
  dripstone_caves: 174, lush_caves: 175, meadow: 177, grove: 178, snowy_slopes: 179, jagged_peaks: 180, frozen_peaks: 181,
  stony_peaks: 182, deep_dark: 183, mangrove_swamp: 184, cherry_grove: 185, pale_garden: 186,
  sulfur_caves: 187, dappled_forest: 188,
};

function classpath(version, work) {
  const outer = openZip(join(SERVERS, version, 'server.jar'));
  const names = outer.list().map(e => e.name ?? e);
  const jars = [];
  for (const n of names.filter(n => n.endsWith('.jar') && (n.startsWith('META-INF/versions/') || n.startsWith('META-INF/libraries/')))) {
    const out = join(work, 'cp', n.replace(/\//g, '_'));
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, outer.read(n));
    jars.push(out);
  }
  return jars.join(':');
}

export function dumpTree(version) {
  const work = mkdtempSync(join(tmpdir(), `bw-tree-${version}-`));
  try {
    const cp = classpath(version, work);
    const java = javaFor(version);
    const javac = join(dirname(java), 'javac');
    execFileSync(javac, ['-cp', cp, '-d', work, join(ROOT, 'tools', 'DumpBiomeTree.java')], { stdio: 'pipe' });
    const file = join(work, 'tree.json');
    execFileSync(java, ['-Xmx1G', '-cp', `${work}:${cp}`, 'DumpBiomeTree', file], { cwd: work, stdio: ['ignore', 'ignore', 'pipe'] });
    return JSON.parse(readFileSync(file, 'utf8'));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// Encodes the tree the way cubiomes stores it: nodes in depth-first order, each a
// uint64 of six parameter-range indices (temperature in the low byte ... weirdness)
// plus either 0xFF<biome> (leaf) or the index of the first child.
export function encode(tree, name) {
  const nodes = [];
  const walk = (n, depth) => {
    const rec = { n, depth, id: nodes.length };
    nodes.push(rec);
    if (n.c) rec.children = n.c.map(c => walk(c, depth + 1));
    return rec;
  };
  walk(tree.root, 0);
  // cubiomes stores the root's ranges as zeros (they are never used in a lookup).
  nodes[0].n = { ...nodes[0].n, p: nodes[0].n.p.map(() => [0, 0]) };
  const offsets = new Set();
  for (const r of nodes) if (r.n.p[6] && (r.n.p[6][0] !== 0 || r.n.p[6][1] !== 0) && !r.children) offsets.add(r.n.b);
  if (offsets.size) throw new Error(`Leaves with a non-zero offset (not representable in cubiomes): ${[...offsets]}`);

  const order = Math.max(...nodes.filter(r => r.children).map(r => r.children.length));
  const maxDepth = Math.max(...nodes.map(r => r.depth));
  const steps = [];
  for (let k = maxDepth; k >= 1; k--) steps.push((order ** k - 1) / (order - 1));
  steps.push(0);

  // cubiomes finds child i of a node at firstChild + i * steps[depth]; every
  // generated table must satisfy that, or lookups would silently go wrong.
  // Mirrors get_resulting_node(): the stride shrinks near the end of the array.
  const len = nodes.length;
  const violations = [];
  const check = (r, depth) => {
    if (!r.children || steps[depth] === 0) return;
    let step;
    do { step = steps[depth]; depth++; } while (r.id + step >= len && steps[depth] !== undefined && depth < steps.length);
    const expect = [];
    for (let i = 0, c = r.children[0].id; i < order && c < len; i++, c += step) expect.push(c);
    if (expect.join() !== r.children.map(c => c.id).join()) violations.push(r.id);
    for (const c of r.children) check(c, depth);
  };
  check(nodes[0], 0);
  if (violations.length) throw new Error(`Tree layout does not fit cubiomes' stride indexing at ${violations.length} nodes (e.g. ${violations.slice(0, 5)}).`);

  const key = ([a, b]) => `${a},${b}`;
  const ranges = [...new Map(nodes.flatMap(r => r.n.p.slice(0, 6)).map(p => [key(p), p])).values()]
    .sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  if (ranges.length > 255) throw new Error(`Too many parameter ranges (${ranges.length}) for one byte.`);
  const rangeIndex = new Map(ranges.map((p, i) => [key(p), i]));

  const unknown = new Set();
  const words = nodes.map(r => {
    let top;
    if (r.children) top = BigInt(r.children[0].id);
    else {
      const b = r.n.b.replace(/^minecraft:/, '');
      if (!(b in CUBIOMES_IDS)) unknown.add(b);
      top = 0xFF00n + BigInt(CUBIOMES_IDS[b] ?? 0);
    }
    let w = top << 48n;
    r.n.p.slice(0, 6).forEach((p, i) => { w |= BigInt(rangeIndex.get(key(p))) << BigInt(8 * i); });
    return w;
  });
  if (unknown.size) throw new Error(`Biomes without a cubiomes id: ${[...unknown]}`);

  const fmtRange = p => `{${String(p[0]).padStart(6)},${String(p[1]).padStart(6)}}`;
  let paramLines = '';
  for (let i = 0; i < ranges.length; i += 4) {
    const chunk = ranges.slice(i, i + 4);
    paramLines += `    ${chunk.map(fmtRange).join(',')}, // ${i.toString(16).toUpperCase().padStart(2, '0')}-${(i + chunk.length - 1).toString(16).toUpperCase().padStart(2, '0')}\n`;
  }
  let nodeLines = '';
  for (let i = 0; i < words.length; i += 4) nodeLines += `    ${words.slice(i, i + 4).map(w => `0x${w.toString(16).toUpperCase().padStart(16, '0')}`).join(',')},\n`;
  return {
    order, steps, ranges, words,
    header: `#include <inttypes.h>

// Generated by verify/biome-tree.js from the official server jar's Climate.RTree.

enum { ${name}_order = ${order} };

static const uint32_t ${name}_steps[] = { ${steps.join(', ')} };

static const int32_t ${name}_param[][2] =
{
${paramLines}};

static const uint64_t ${name}_nodes[] =
{
${nodeLines}};
`,
  };
}

// Parses an existing cubiomes table so generated output can be compared to it.
export function parseTable(file) {
  const src = readFileSync(file, 'utf8');
  const steps = src.match(/_steps\[\] = \{([^}]*)\}/)[1].split(',').map(s => Number(s.trim())).filter(n => !Number.isNaN(n));
  const paramBody = src.match(/_param\[\]\[2\] =\s*\{([\s\S]*?)\};/)[1].replace(/\/\/.*$/gm, '');
  const ranges = [...paramBody.matchAll(/\{\s*(-?\d+),\s*(-?\d+)\}/g)].map(m => [Number(m[1]), Number(m[2])]);
  const nodeBody = src.match(/_nodes\[\] =\s*\{([\s\S]*?)\};/)[1].replace(/\/\/.*$/gm, '');
  const words = [...nodeBody.matchAll(/0x([0-9A-Fa-f]{16})/g)].map(m => BigInt(`0x${m[1]}`));
  return { steps, ranges, words };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [version, a, b] = process.argv.slice(2);
  const tree = dumpTree(version);
  if (a === '--compare') {
    const enc = encode(tree, b);
    const ref = parseTable(join(TABLES, `${b}.h`));
    const same = JSON.stringify(enc.steps) === JSON.stringify(ref.steps)
      && JSON.stringify(enc.ranges) === JSON.stringify(ref.ranges)
      && enc.words.length === ref.words.length && enc.words.every((w, i) => w === ref.words[i]);
    const diff = enc.words.findIndex((w, i) => w !== ref.words[i]);
    console.log(`${version} (${tree.points} parameter points) vs ${b}: ${same ? 'IDENTICAL' : 'DIFFERENT'}`);
    if (!same) console.log({ steps: [enc.steps, ref.steps], ranges: [enc.ranges.length, ref.ranges.length], nodes: [enc.words.length, ref.words.length], firstDiff: diff, ours: enc.words[diff]?.toString(16), theirs: ref.words[diff]?.toString(16) });
    process.exit(same ? 0 : 1);
  } else {
    const name = a;
    const enc = encode(tree, name);
    writeFileSync(join(TABLES, `${name}.h`), enc.header);
    console.log(`${version}: ${tree.points} parameter points → ${enc.words.length} nodes, ${enc.ranges.length} ranges → tables/${name}.h`);
  }
}
