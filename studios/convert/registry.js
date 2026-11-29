// Per-version registries extracted from official server jars (verify/extract-registries.js).

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA } from '../../core/paths.js';

const DIR = join(DATA, 'registries');
const cache = new Map();

export const availableRegistries = () =>
  existsSync(DIR) ? readdirSync(DIR).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)) : [];

export function loadRegistry(version) {
  if (!cache.has(version)) {
    const file = join(DIR, `${version}.json`);
    if (!existsSync(file)) throw new Error(`No registry data for ${version}. Extract it with: node verify/extract-registries.js ${version}`);
    const r = JSON.parse(readFileSync(file, 'utf8'));
    // Content gated behind an experiment (found by verify/probe-features.js) is
    // dropped by a normal world, so the converter treats it as missing.
    const off = r.disabled || { blocks: [], items: [], entities: [] };
    const without = (list, gone) => { const g = new Set(gone); return list.filter(x => !g.has(x)); };
    r.blockSet = new Set(without(Object.keys(r.blocks), off.blocks));
    r.itemSet = new Set(without(r.items, off.items));
    r.entitySet = new Set(without(r.entities, off.entities));
    r.blockEntitySet = new Set(r.blockEntities);
    r.biomeSet = new Set(r.biomes);
    r.structureSet = new Set(r.structures);
    cache.set(version, r);
  }
  return cache.get(version);
}

// Registry for the newest extracted version whose DataVersion is <= dv (for source worlds).
export function registryForDataVersion(dv) {
  const all = availableRegistries().map(loadRegistry).sort((a, b) => a.dataVersion - b.dataVersion);
  return all.filter(r => r.dataVersion <= dv).pop() || null;
}
