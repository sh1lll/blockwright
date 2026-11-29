// World Creator, first slice: when a design cannot exist in a natural seed, build a
// Java datapack that overrides vanilla structure placement (structure_set) so the
// requested structures generate more often. Applies to newly generated chunks only.
//
// Placement values mirror vanilla 1.21 worldgen data; verify/run.js loads an exported
// pack in the official server and checks structures land where the engine predicts.

import { deflateRawSync, crc32 } from 'node:zlib';
import { versionAtLeast, VERSION_LABELS } from '../../core/catalog.js';

const VANILLA = {
  village: {
    set: 'villages', salt: 10387312, spacing: 34, separation: 8,
    structures: ['village_plains', 'village_desert', 'village_savanna', 'village_snowy', 'village_taiga'],
  },
  mansion: { set: 'woodland_mansions', salt: 10387319, spacing: 80, separation: 20, spread: 'triangular', structures: ['mansion'] },
  monument: { set: 'ocean_monuments', salt: 10387313, spacing: 32, separation: 5, spread: 'triangular', structures: ['monument'] },
  ancient_city: { set: 'ancient_cities', salt: 20083232, spacing: 24, separation: 8, structures: ['ancient_city'], since: '1.19.2' },
  trial_chambers: { set: 'trial_chambers', salt: 94251327, spacing: 34, separation: 12, structures: ['trial_chambers'], since: '1.21.1' },
};

// Datapack pack_format per engine version (worldgen datapacks need 1.19+ to be portable).
const PACK_FORMAT = { '1.19.2': 10, '1.19': 12, '1.20': 41, '1.21.1': 48, '1.21.3': 57, '1.21 WD': 61 };

export const OVERRIDABLE = Object.keys(VANILLA);

// overrides: { village: { spacing: 12 } , mansion: { spacing: 20 } }  (spacing in chunks)
export function buildStructureDatapack({ version, overrides, name = 'blockwright-structures' }) {
  const fmt = PACK_FORMAT[version];
  if (!fmt) throw new Error(`Structure datapacks are supported for Java 1.19.2 and later (got ${VERSION_LABELS[version] || version}).`);
  const files = {};
  const applied = [];
  for (const [id, o] of Object.entries(overrides || {})) {
    const v = VANILLA[id];
    if (!v) throw new Error(`"${id}" cannot be overridden yet. Supported: ${OVERRIDABLE.join(', ')}.`);
    if (v.since && !versionAtLeast(version, v.since)) throw new Error(`${id} does not exist in ${VERSION_LABELS[version] || version}.`);
    const spacing = Math.max(2, Math.min(4096, Math.round(o.spacing ?? v.spacing)));
    const separation = Math.max(0, Math.min(spacing - 1, Math.round(o.separation ?? Math.floor(spacing * v.separation / v.spacing))));
    files[`data/minecraft/worldgen/structure_set/${v.set}.json`] = JSON.stringify({
      structures: v.structures.map(s => ({ structure: `minecraft:${s}`, weight: 1 })),
      placement: {
        type: 'minecraft:random_spread',
        salt: v.salt,
        spacing,
        separation,
        ...(v.spread ? { spread_type: v.spread } : {}),
      },
    }, null, 2);
    applied.push({ id, set: v.set, spacing, separation, vanilla: { spacing: v.spacing, separation: v.separation }, averageGapBlocks: spacing * 16 });
  }
  if (!applied.length) throw new Error('No overrides given.');
  files['pack.mcmeta'] = JSON.stringify({ pack: { pack_format: fmt, description: `Blockwright structure overrides (${applied.map(a => a.id).join(', ')})` } }, null, 2);
  return {
    name: `${name}.zip`,
    zip: zipStore(files),
    applied,
    notes: [
      'Place the zip in <world>/datapacks before creating the world (or select it on the Create World screen).',
      'Only chunks generated after enabling the pack are affected; explored terrain is unchanged.',
      'Changing placement changes where these structures appear, so seed-search results for them no longer apply.',
    ],
  };
}

// Minimal ZIP writer (deflate). Enough for datapacks; no zip64.
function zipStore(files) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const [path, text] of Object.entries(files)) {
    const name = Buffer.from(path, 'utf8');
    const data = Buffer.from(text, 'utf8');
    const comp = deflateRawSync(data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8); local.writeUInt32LE(0, 10); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8); central.writeUInt16LE(8, 10); central.writeUInt32LE(0, 12);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(comp.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, name, comp);
    centrals.push(central, name);
    offset += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
