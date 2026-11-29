// Structural NBT diff between the same world saved by two versions (e.g. a world and
// its copy upgraded by the official server). Reports keys and tag types that differ,
// with list/compound paths generalised, so format changes can be reversed precisely.
//
//   node verify/format-diff.js <worldA> <worldB> [chunkX chunkZ]

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { readTyped, TAG } from '../studios/convert/nbt-typed.js';
import { iterateRegion } from '../studios/convert/region.js';

const NAMES = Object.fromEntries(Object.entries(TAG).map(([k, v]) => [v, k]));

// Flattens a typed tree to "path → type" with list indices replaced by [].
function shape(node, path = '', out = new Map()) {
  const add = (p, s) => { if (!out.has(p)) out.set(p, new Set()); out.get(p).add(s); };
  if (node.type === TAG.Compound) {
    add(path || '/', 'Compound');
    for (const [k, v] of node.value) shape(v, `${path}/${k}`, out);
  } else if (node.type === TAG.List) {
    add(path, `List<${NAMES[node.itemType]}>`);
    for (const v of node.value) shape(v, `${path}[]`, out);
  } else add(path, NAMES[node.type]);
  return out;
}

const chunkRoot = (world, sub, cx, cz) => {
  const dirs = [join(world, sub), join(world, 'dimensions', 'minecraft', 'overworld', sub)];
  const dir = dirs.find(existsSync);
  if (!dir) return null;
  for (const c of iterateRegion(join(dir, `r.${cx >> 5}.${cz >> 5}.mca`))) if (c.cx === cx && c.cz === cz && c.data) return readTyped(c.data).root;
  return null;
};

export function diff(a, b) {
  const A = shape(a), B = shape(b);
  const lines = [];
  for (const [p, t] of A) if (!B.has(p)) lines.push(`- ${p}: ${[...t]}`);
  for (const [p, t] of B) if (!A.has(p)) lines.push(`+ ${p}: ${[...t]}`);
  for (const [p, t] of A) if (B.has(p) && [...t].sort().join() !== [...B.get(p)].sort().join()) lines.push(`~ ${p}: ${[...t]} → ${[...B.get(p)]}`);
  return lines.sort((x, y) => x.slice(2).localeCompare(y.slice(2)));
}

if (process.argv[1] === new URL(import.meta.url).pathname || process.argv[1]?.endsWith('format-diff.js')) {
  const [a, b, x = '0', z = '0'] = process.argv.slice(2);
  const cx = Number(x), cz = Number(z);
  for (const sub of ['region', 'entities']) {
    const ra = chunkRoot(a, sub, cx, cz), rb = chunkRoot(b, sub, cx, cz);
    console.log(`== ${sub} chunk ${cx},${cz}`);
    if (ra && rb) for (const l of diff(ra, rb)) console.log(l);
  }
  const level = w => readTyped(gunzipSync(readFileSync(join(w, 'level.dat')))).root;
  console.log('== level.dat');
  for (const l of diff(level(a), level(b))) console.log(l);
}
