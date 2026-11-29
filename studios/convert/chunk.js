// Chunk NBT (Java Edition, 1.18+ "anvil" layout, DataVersion >= 2860).
//
//   { DataVersion, xPos, zPos, yPos, Status, sections: [
//       { Y, block_states: { palette: [{Name, Properties?}], data?: long[] },
//            biomes:       { palette: [string],            data?: long[] } } ],
//     block_entities: [...], ... }
//
// Palette indices are packed 1.16+-style: each long holds floor(64/bits)
// entries starting at the least significant bit, entries never span longs.
// Blocks: 4096 entries (index = y<<8 | z<<4 | x), bits = max(4, ceil(log2 n)).
// Biomes: 64 entries (4x4x4 cells, index = y<<4 | z<<2 | x), bits = ceil(log2 n).
// A single-entry palette has no `data` array.
//
// Older chunks wrap everything in a "Level" compound; they are reported as
// format 'legacy' by chunkInfo() but their sections are not decoded.
//
// Section inputs may be plain objects (readNbt) or typed nodes (nbt-typed.js);
// decodeSection returns palettes in the same flavour, encodeSection always
// returns typed nodes so the result can be written back losslessly.

import os from 'node:os';
import { isTyped, get, toPlain, cloneTyped, t } from './nbt-typed.js';

export const BLOCKS_PER_SECTION = 4096;
export const BIOMES_PER_SECTION = 64;
export const FIRST_ANVIL_118_DATA_VERSION = 2860;

// The packed longs are accessed as pairs of 32-bit words through a Uint32Array
// view, so no BigInt is allocated per long or per entry.
const LE = os.endianness() === 'LE';
const LO = LE ? 0 : 1, HI = LE ? 1 : 0;

/** ceil(log2(n)) for n >= 1 (0 for n <= 1). */
export function ceilLog2(n) { return n <= 1 ? 0 : 32 - Math.clz32(n - 1); }

export function blockBits(paletteSize) { return Math.max(4, ceilLog2(paletteSize)); }
export function biomeBits(paletteSize) { return ceilLog2(paletteSize); }

/** Number of longs needed for `count` entries of `bits` bits. */
export function packedLength(count, bits) {
  return bits === 0 ? 0 : Math.ceil(count / Math.floor(64 / bits));
}

function asLongs(data) {
  if (data instanceof BigInt64Array) return data;
  return BigInt64Array.from(data, BigInt);
}

/**
 * Unpack `count` indices of width `bits` from a long array.
 * @returns {Uint16Array}
 */
export function unpackIndices(longs, count, bits) {
  const out = new Uint16Array(count);
  if (bits === 0) return out;
  if (bits > 16) throw new RangeError(`unsupported index width ${bits}`);
  const arr = asLongs(longs);
  const words = new Uint32Array(arr.buffer, arr.byteOffset, arr.length * 2);
  const perLong = Math.floor(64 / bits);
  const mask = (1 << bits) - 1;
  for (let l = 0, i = 0; l < arr.length && i < count; l++) {
    const lo = words[2 * l + LO], hi = words[2 * l + HI];
    for (let k = 0, off = 0; k < perLong && i < count; k++, off += bits, i++) {
      let v;
      if (off + bits <= 32) v = lo >>> off;
      else if (off >= 32) v = hi >>> (off - 32);
      else v = (lo >>> off) | (hi << (32 - off)); // straddles the 32-bit halves
      out[i] = v & mask;
    }
  }
  return out;
}

/**
 * Pack indices into a BigInt64Array (1.16+ layout, unused high bits zero).
 * @param {ArrayLike<number>} indices
 */
export function packIndices(indices, bits) {
  const count = indices.length;
  const n = packedLength(count, bits);
  const arr = new BigInt64Array(n);
  if (n === 0) return arr;
  const words = new Uint32Array(arr.buffer);
  const perLong = Math.floor(64 / bits);
  for (let l = 0, i = 0; l < n; l++) {
    let lo = 0, hi = 0;
    for (let k = 0, off = 0; k < perLong && i < count; k++, off += bits, i++) {
      const v = indices[i];
      if (off + bits <= 32) lo |= v << off;
      else if (off >= 32) hi |= v << (off - 32);
      else { lo |= v << off; hi |= v >>> (32 - off); }
    }
    words[2 * l + LO] = lo >>> 0;
    words[2 * l + HI] = hi >>> 0;
  }
  return arr;
}

// --- accessors that work for both plain objects and typed nodes ------------

function field(obj, key) {
  if (obj == null) return undefined;
  if (isTyped(obj)) return get(obj, key);
  return obj[key];
}
function listItems(v) {
  if (v == null) return null;
  return isTyped(v) ? v.value : v;
}
function scalar(v) { return isTyped(v) ? v.value : v; }

/** Block name of a palette entry (plain {Name} or typed compound). */
export function paletteName(entry) {
  return isTyped(entry) ? get(entry, 'Name')?.value : entry?.Name;
}

/** Decode one paletted container; tolerates a non-canonical bit width if the data length implies one. */
function decodeContainer(container, count, bitsFor, what) {
  const palette = listItems(field(container, 'palette'));
  if (!palette || palette.length === 0) throw new Error(`${what}: empty or missing palette`);
  const dataField = field(container, 'data');
  const data = dataField == null ? null : scalar(dataField);
  if (palette.length === 1 && (!data || data.length === 0)) return { indices: new Uint16Array(count), palette };
  if (!data) throw new Error(`${what}: palette has ${palette.length} entries but no data`);

  let bits = bitsFor(palette.length);
  if (packedLength(count, bits) !== data.length) {
    // Some tools use a wider width than vanilla; infer it from the array length.
    const min = Math.max(1, ceilLog2(palette.length));
    bits = 0;
    for (let b = min; b <= 16; b++) if (packedLength(count, b) === data.length) { bits = b; break; }
    if (!bits) throw new Error(`${what}: data has ${data.length} longs, expected ${packedLength(count, bitsFor(palette.length))} for palette size ${palette.length}`);
  }
  const indices = unpackIndices(data, count, bits);
  for (let i = 0; i < count; i++) {
    if (indices[i] >= palette.length) throw new Error(`${what}: index ${indices[i]} out of palette range (${palette.length})`);
  }
  return { indices, palette };
}

/**
 * Decode a 1.18+ section.
 * @returns {{y: number, blocks: Uint16Array|null, blockPalette: Array|null,
 *            biomes: Uint8Array|null, biomePalette: Array|null}}
 *   blocks/biomes are palette indices; null when the container is absent.
 */
export function decodeSection(section) {
  const y = scalar(field(section, 'Y'));
  const out = { y, blocks: null, blockPalette: null, biomes: null, biomePalette: null };
  const bs = field(section, 'block_states');
  if (bs != null) {
    const r = decodeContainer(bs, BLOCKS_PER_SECTION, blockBits, `section ${y} block_states`);
    out.blocks = r.indices; out.blockPalette = r.palette;
  }
  const bi = field(section, 'biomes');
  if (bi != null) {
    const r = decodeContainer(bi, BIOMES_PER_SECTION, biomeBits, `section ${y} biomes`);
    out.biomes = Uint8Array.from(r.indices); out.biomePalette = r.palette;
  }
  return out;
}

/** Drop unused palette entries (keeping order) and remap indices. */
function compact(indices, palette) {
  const used = new Uint8Array(palette.length);
  for (let i = 0; i < indices.length; i++) used[indices[i]] = 1;
  const remap = new Int32Array(palette.length).fill(-1);
  const newPalette = [];
  for (let p = 0; p < palette.length; p++) if (used[p]) { remap[p] = newPalette.length; newPalette.push(palette[p]); }
  if (newPalette.length === palette.length) return { indices, palette };
  const out = new Uint16Array(indices.length);
  for (let i = 0; i < indices.length; i++) out[i] = remap[indices[i]];
  return { indices: out, palette: newPalette };
}

function blockEntryNode(e) {
  if (isTyped(e)) return e;
  const m = new Map([['Name', t.string(e.Name)]]);
  if (e.Properties && Object.keys(e.Properties).length) {
    m.set('Properties', t.compound(Object.fromEntries(Object.entries(e.Properties).map(([k, v]) => [k, t.string(String(v))]))));
  }
  return t.compound(m);
}
const biomeEntryNode = (e) => (isTyped(e) ? e : t.string(e));

function encodeContainer(base, indices, palette, bits, toNode) {
  const c = compact(indices, palette);
  const node = base ? cloneTyped(base) : t.compound(new Map());
  node.value.set('palette', t.list(c.palette.map(toNode)));
  if (c.palette.length > 1) node.value.set('data', t.longArray(packIndices(c.indices, bits(c.palette.length))));
  else node.value.delete('data');
  return node;
}

/**
 * Re-encode a decoded section into a typed section compound.
 * @param {{y?, blocks?, blockPalette?, biomes?, biomePalette?}} decoded
 * @param {{base?: object}} [opts] base: the original typed section node; its
 *   other keys and key order are preserved (block_states/biomes replaced).
 */
export function encodeSection(decoded, { base } = {}) {
  const node = base ? cloneTyped(base) : t.compound(new Map());
  if (!base && decoded.y !== undefined) node.value.set('Y', t.byte(decoded.y));
  if (decoded.blocks) {
    node.value.set('block_states', encodeContainer(node.value.get('block_states'), decoded.blocks,
      decoded.blockPalette, blockBits, blockEntryNode));
  }
  if (decoded.biomes) {
    node.value.set('biomes', encodeContainer(node.value.get('biomes'), decoded.biomes,
      decoded.biomePalette, biomeBits, biomeEntryNode));
  }
  return node;
}

// ---------------------------------------------------------------------------

function inc(map, key, n = 1) { map.set(key, (map.get(key) ?? 0) + n); }

function summarizeEntities(list) {
  return (list ?? []).map((e) => {
    const pos = e.Pos ?? [];
    return { id: e.id ?? null, x: pos[0], y: pos[1], z: pos[2] };
  });
}

/**
 * Summarize a chunk.
 * @param {object} root  chunk root as plain object (readNbt().value) or typed node
 * @param {{decode?: boolean}} [opts] decode=false skips block/biome counting
 * @returns {{format: 'anvil118'|'legacy', dataVersion, x, z, status, minY,
 *   sectionCount, blockCounts: Map, biomeCounts: Map,
 *   blockEntities: Array<{id,x,y,z}>, entities: Array<{id,x,y,z}>|null,
 *   errors: string[]}}
 */
export function chunkInfo(root, { decode = true } = {}) {
  const r = isTyped(root) ? toPlain(root) : root;
  if (r == null || typeof r !== 'object') throw new TypeError('chunk root is not a compound');
  const dataVersion = r.DataVersion ?? null;
  const info = {
    format: 'anvil118', dataVersion, x: null, z: null, status: null, minY: null,
    sectionCount: 0, blockCounts: new Map(), biomeCounts: new Map(),
    blockEntities: [], entities: null, errors: [],
  };

  if (r.Level && typeof r.Level === 'object') {
    // Pre-1.18 layout: report metadata only.
    const L = r.Level;
    info.format = 'legacy';
    info.x = L.xPos ?? null; info.z = L.zPos ?? null;
    info.status = L.Status ?? null;
    const sections = Array.isArray(L.Sections) ? L.Sections : [];
    info.sectionCount = sections.length;
    info.minY = sections.length ? Math.min(...sections.map((s) => s.Y ?? 0)) * 16 : 0;
    info.blockEntities = (L.TileEntities ?? []).map((e) => ({ id: e.id ?? null, x: e.x, y: e.y, z: e.z }));
    if (Array.isArray(L.Entities)) info.entities = summarizeEntities(L.Entities);
    return info;
  }

  info.x = r.xPos ?? null; info.z = r.zPos ?? null;
  info.status = r.Status ?? null;
  const sections = Array.isArray(r.sections) ? r.sections : [];
  info.sectionCount = sections.length;
  info.minY = r.yPos != null ? r.yPos * 16
    : sections.length ? Math.min(...sections.map((s) => s.Y ?? 0)) * 16 : null;
  info.blockEntities = (r.block_entities ?? []).map((e) => ({ id: e.id ?? null, x: e.x, y: e.y, z: e.z }));
  if (Array.isArray(r.entities)) info.entities = summarizeEntities(r.entities); // proto-chunks only
  if (Array.isArray(r.Entities)) info.entities = summarizeEntities(r.Entities);

  if (decode) {
    for (const s of sections) {
      let d;
      try { d = decodeSection(s); } catch (e) { info.errors.push(e.message); continue; }
      if (d.blocks) {
        const counts = new Uint32Array(d.blockPalette.length);
        for (let i = 0; i < d.blocks.length; i++) counts[d.blocks[i]]++;
        for (let p = 0; p < counts.length; p++) if (counts[p]) inc(info.blockCounts, paletteName(d.blockPalette[p]) ?? '?', counts[p]);
      }
      if (d.biomes) {
        const counts = new Uint32Array(d.biomePalette.length);
        for (let i = 0; i < d.biomes.length; i++) counts[d.biomes[i]]++;
        for (let p = 0; p < counts.length; p++) if (counts[p]) inc(info.biomeCounts, String(scalar(d.biomePalette[p])), counts[p]);
      }
    }
  }
  return info;
}
