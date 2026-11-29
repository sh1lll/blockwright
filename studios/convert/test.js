// Tests for the converter storage layer.
// Run: node studios/convert/test.js

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { readNbt } from '../version/nbt.js';
import { writeNbt, T } from '../version/nbt-write.js';
import { readTyped, writeTyped, toPlain, t, get, TAG } from './nbt-typed.js';
import { readRegion, iterateRegion, writeRegion, regionCoords, UnsupportedError, SECTOR } from './region.js';
import {
  decodeSection, encodeSection, chunkInfo, packIndices, unpackIndices, packedLength, blockBits, biomeBits,
} from './chunk.js';
import { scanWorld } from './world.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'blockwright-convert-test-'));

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.stack.split('\n').slice(0, 5).join('\n     ')}`); }
}
const mkdir = (...p) => { const d = path.join(tmpRoot, ...p); fs.mkdirSync(d, { recursive: true }); return d; };

// Deterministic PRNG (mulberry32).
function rng(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

// Reference packer using BigInt, independent from chunk.js.
function refPack(indices, bits) {
  const per = Math.floor(64 / bits);
  const out = [];
  for (let i = 0; i < indices.length; i += per) {
    let v = 0n;
    for (let k = 0; k < per && i + k < indices.length; k++) v |= BigInt(indices[i + k]) << BigInt(k * bits);
    out.push(BigInt.asIntN(64, v));
  }
  return BigInt64Array.from(out);
}

// ---------------------------------------------------------------------------
// Synthetic 1.18+ chunk builder (typed nodes)

const blk = (Name, Properties) => t.compound(Properties
  ? { Name: t.string(Name), Properties: t.compound(Object.fromEntries(Object.entries(Properties).map(([k, v]) => [k, t.string(v)]))) }
  : { Name: t.string(Name) });

/** Section from per-entry palette indices; omits data for single-entry palettes (like vanilla). */
function makeSection(y, palette, indices, biomePalette, biomeIdx) {
  const bs = new Map([['palette', t.list(palette)]]);
  if (palette.length > 1) bs.set('data', t.longArray(refPack(indices, blockBits(palette.length))));
  const bi = new Map([['palette', t.list(biomePalette.map(t.string))]]);
  if (biomePalette.length > 1) bi.set('data', t.longArray(refPack(biomeIdx, biomeBits(biomePalette.length))));
  return t.compound(new Map([['Y', t.byte(y)], ['block_states', t.compound(bs)], ['biomes', t.compound(bi)]]));
}

/**
 * A chunk with: a 5-entry block palette section (incl. Properties), a 17-entry
 * section (5-bit indices that straddle the 32-bit halves), a single-entry
 * air section, multi- and single-entry biome palettes, and block entities.
 * Returns { root, expected: {blocks, biomes} }.
 */
function makeChunk(cx, cz, seed = 1, dataVersion = 3955) {
  const rand = rng(seed);
  const expectedBlocks = {}, expectedBiomes = {};
  const add = (o, k, n) => { o[k] = (o[k] ?? 0) + n; };

  // Section -4: terrain mix
  const pal1 = [blk('minecraft:stone'), blk('minecraft:dirt'), blk('minecraft:grass_block', { snowy: 'false' }),
    blk('minecraft:air'), blk('minecraft:water', { level: '0' })];
  const idx1 = Array.from({ length: 4096 }, () => Math.floor(rand() * pal1.length));
  const bpal1 = ['minecraft:plains', 'minecraft:forest', 'minecraft:river'];
  const bidx1 = Array.from({ length: 64 }, () => Math.floor(rand() * bpal1.length));

  // Section -3: 17 distinct blocks -> 5 bits per entry
  const pal2 = Array.from({ length: 17 }, (_, i) => blk(`minecraft:test_block_${i}`));
  const idx2 = Array.from({ length: 4096 }, (_, i) => i % 17);
  const bpal2 = ['minecraft:plains'];

  // Section -2: all air
  const pal3 = [blk('minecraft:air')];
  const bpal3 = ['minecraft:the_void'];

  const secs = [
    [-4, pal1, idx1, bpal1, bidx1],
    [-3, pal2, idx2, bpal2, new Array(64).fill(0)],
    [-2, pal3, new Array(4096).fill(0), bpal3, new Array(64).fill(0)],
  ];
  for (const [, pal, idx, bpal, bidx] of secs) {
    for (const i of idx) add(expectedBlocks, get(pal[i], 'Name').value, 1);
    for (const i of bidx) add(expectedBiomes, bpal[i], 1);
  }

  const root = t.compound(new Map([
    ['DataVersion', t.int(dataVersion)],
    ['xPos', t.int(cx)], ['zPos', t.int(cz)], ['yPos', t.int(-4)],
    ['Status', t.string('minecraft:full')],
    ['LastUpdate', t.long(123456789n)],
    ['InhabitedTime', t.long(0)],
    ['sections', t.list(secs.map((s) => makeSection(...s)))],
    ['block_entities', t.list([
      t.compound({ id: t.string('minecraft:chest'), x: t.int(cx * 16 + 1), y: t.int(-60), z: t.int(cz * 16 + 2), keepPacked: t.byte(0) }),
      t.compound({ id: t.string('minecraft:furnace'), x: t.int(cx * 16 + 3), y: t.int(-61), z: t.int(cz * 16 + 4), keepPacked: t.byte(0) }),
    ])],
    ['Heightmaps', t.compound({ MOTION_BLOCKING: t.longArray(new Array(37).fill(0n)) })],
    ['isLightOn', t.byte(1)],
    ['PostProcessing', t.list([t.list([], TAG.Short)])],
    ['fluid_ticks', t.list([], TAG.Compound)],
  ]));
  return { root, expected: { blocks: expectedBlocks, biomes: expectedBiomes } };
}
const chunkBytes = (root) => writeTyped('', root);

// ---------------------------------------------------------------------------
// Typed NBT

test('typed NBT: byte-identical round-trip with every tag type and quirks', () => {
  const nanF = Buffer.from([0x7f, 0xc0, 0x12, 0x34]);    // NaN float with payload
  const nanD = Buffer.from([0x7f, 0xf8, 0, 0, 0, 0, 0xbe, 0xef]);
  const strUtf8 = Buffer.from('😀 ok', 'utf8');            // 4-byte UTF-8 (non-canonical for Java)
  const strNul = Buffer.from([0x61, 0xc0, 0x80, 0x62]);   // MUTF-8 NUL
  const parts = [];
  const u8 = (v) => parts.push(Buffer.from([v]));
  const str = (b) => { const l = Buffer.alloc(2); l.writeUInt16BE(b.length); parts.push(l, Buffer.from(b)); };
  const named = (type, name) => { u8(type); str(Buffer.from(name)); };
  named(TAG.Compound, 'root');
  named(TAG.Float, 'nanf'); parts.push(nanF);
  named(TAG.Double, 'nand'); parts.push(nanD);
  named(TAG.String, 'utf8'); str(strUtf8);
  named(TAG.String, 'nul'); str(strNul);
  named(TAG.Byte, '1'); u8(0xff);   // numeric keys after non-numeric: plain objects would reorder
  named(TAG.Byte, '0'); u8(0x01);
  u8(TAG.End);
  const quirky = Buffer.concat(parts);
  const q = readTyped(quirky);
  assert.deepEqual([...q.root.value.keys()], ['nanf', 'nand', 'utf8', 'nul', '1', '0']);
  assert.equal(get(q.root, 'nul').value, 'a\0b');
  assert.ok(writeTyped(q.name, q.root).equals(quirky), 'quirky doc must round-trip');

  const doc = t.compound(new Map([
    ['b', t.byte(-5)], ['s', t.short(-300)], ['i', t.int(-70000)], ['l', t.long(-(2n ** 62n))],
    ['f', t.float(1.5)], ['d', t.double(Math.PI)], ['str', t.string('héllo ✓')],
    ['ba', t.byteArray([-1, 0, 127])], ['ia', t.intArray([1, -2, 2 ** 31 - 1])],
    ['la', t.longArray([1n, -1n, 2n ** 63n - 1n])],
    ['empty', t.list([])], ['nested', t.list([t.list([t.int(1)]), t.list([], TAG.Int)])],
    ['c', t.compound({ x: t.float(0.1) })],
  ]));
  const bytes = writeTyped('', doc);
  const back = readTyped(bytes);
  assert.ok(writeTyped(back.name, back.root).equals(bytes));
  // Compatible with the version module's reader...
  assert.deepEqual(readNbt(bytes).value, toPlain(back.root));
  // ...and its writer (for ASCII strings both encodings agree).
  const viaVersion = writeNbt('n', T.compound({ a: T.byte(1), b: T.list([T.short(2)]), c: T.longArray([5]) }));
  const r = readTyped(viaVersion);
  assert.ok(writeTyped(r.name, r.root).equals(viaVersion));
});

test('typed NBT: synthetic chunk round-trips byte-identically (also compressed input)', () => {
  const { root } = makeChunk(3, -7);
  const bytes = chunkBytes(root);
  const back = readTyped(deflateSync(bytes));
  assert.ok(writeTyped(back.name, back.root).equals(bytes));
});

// ---------------------------------------------------------------------------
// Bit packing

test('packing: known vector and random round-trips for 1..16 bits', () => {
  const v = packIndices(Array.from({ length: 16 }, (_, i) => i), 4);
  assert.equal(BigInt.asUintN(64, v[0]), 0xfedcba9876543210n);
  const rand = rng(42);
  for (let bits = 1; bits <= 16; bits++) {
    for (const count of [64, 4096, 77]) {
      const idx = Uint16Array.from({ length: count }, () => Math.floor(rand() * 2 ** bits));
      const packed = packIndices(idx, bits);
      assert.equal(packed.length, packedLength(count, bits));
      assert.deepEqual(packed, refPack(idx, bits), `pack bits=${bits}`);
      assert.deepEqual(unpackIndices(packed, count, bits), idx, `unpack bits=${bits}`);
    }
  }
  assert.equal(packedLength(4096, 4), 256);
  assert.equal(packedLength(4096, 5), 342); // 12 per long, entries don't span longs
  assert.equal(packedLength(64, 1), 1);
  assert.equal(blockBits(1), 4); assert.equal(blockBits(17), 5); assert.equal(biomeBits(1), 0); assert.equal(biomeBits(3), 2);
});

// ---------------------------------------------------------------------------
// Sections

test('sections: decode values match source, encode is byte-identical', () => {
  const { root } = makeChunk(0, 0, 7);
  const sections = get(root, 'sections').value;
  const d0 = decodeSection(sections[0]);
  assert.equal(d0.y, -4);
  assert.equal(d0.blockPalette.length, 5);
  assert.equal(d0.biomePalette.length, 3);
  assert.ok(d0.blocks instanceof Uint16Array && d0.blocks.length === 4096);
  assert.ok(d0.biomes instanceof Uint8Array && d0.biomes.length === 64);
  const d1 = decodeSection(sections[1]);
  for (let i = 0; i < 4096; i++) assert.equal(d1.blocks[i], i % 17);
  const d2 = decodeSection(sections[2]);
  assert.equal(d2.blocks.every((x) => x === 0), true);
  assert.equal(d2.biomePalette.length, 1);

  for (const s of sections) {
    const enc = encodeSection(decodeSection(s), { base: s });
    assert.ok(writeTyped('', enc).equals(writeTyped('', s)), `section ${get(s, 'Y').value}`);
  }
  // Whole chunk rebuilt from re-encoded sections is byte-identical.
  const rebuilt = t.compound(new Map(root.value));
  rebuilt.value.set('sections', t.list(sections.map((s) => encodeSection(decodeSection(s), { base: s }))));
  assert.ok(chunkBytes(rebuilt).equals(chunkBytes(root)));
  // Decoding from the plain (readNbt) flavour gives the same indices.
  const plain = readNbt(chunkBytes(root)).value;
  assert.deepEqual(decodeSection(plain.sections[0]).blocks, d0.blocks);
  assert.equal(decodeSection(plain.sections[0]).blockPalette[2].Properties.snowy, 'false');
});

test('sections: encode drops unused palette entries and omits data for size 1', () => {
  const s = decodeSection(makeSection(0,
    [blk('minecraft:air'), blk('minecraft:stone'), blk('minecraft:unused'), blk('minecraft:dirt')],
    Array.from({ length: 4096 }, (_, i) => (i < 100 ? 3 : i % 2)), ['a', 'b'], new Array(64).fill(1)));
  const enc = toPlain(encodeSection(s));
  assert.deepEqual(enc.block_states.palette.map((p) => p.Name), ['minecraft:air', 'minecraft:stone', 'minecraft:dirt']);
  assert.equal(enc.block_states.data.length, 256);           // 3 entries -> 4 bits minimum
  assert.deepEqual(enc.biomes.palette, ['b']);
  assert.equal('data' in enc.biomes, false);
  const re = decodeSection(enc);
  for (let i = 0; i < 4096; i++) assert.equal(re.blockPalette[re.blocks[i]].Name, s.blockPalette[s.blocks[i]].value.get('Name').value);

  // Plain palettes (with Properties) encode too; a now-single-entry palette drops data.
  const allStone = encodeSection({ y: 2, blocks: new Uint16Array(4096).fill(1),
    blockPalette: [{ Name: 'minecraft:air' }, { Name: 'minecraft:log', Properties: { axis: 'y' } }],
    biomes: new Uint8Array(64), biomePalette: ['minecraft:plains'] });
  const p = toPlain(allStone);
  assert.deepEqual(p, { Y: 2, block_states: { palette: [{ Name: 'minecraft:log', Properties: { axis: 'y' } }] },
    biomes: { palette: ['minecraft:plains'] } });
});

test('sections: bad data length / out-of-range index throw descriptive errors', () => {
  const bad = { Y: 0, block_states: { palette: [{ Name: 'a' }, { Name: 'b' }], data: new BigInt64Array(3) } };
  assert.throws(() => decodeSection(bad), /data has 3 longs, expected 256/);
  const oob = { Y: 0, block_states: { palette: [{ Name: 'a' }, { Name: 'b' }], data: packIndices(new Uint16Array(4096).fill(9), 4) } };
  assert.throws(() => decodeSection(oob), /out of palette range/);
});

// ---------------------------------------------------------------------------
// chunkInfo

test('chunkInfo: 1.18+ chunk counts blocks, biomes, block entities', () => {
  const { root, expected } = makeChunk(5, -2, 11);
  for (const flavour of [root, readNbt(chunkBytes(root)).value]) {
    const info = chunkInfo(flavour);
    assert.equal(info.format, 'anvil118');
    assert.equal(info.dataVersion, 3955);
    assert.equal(info.x, 5); assert.equal(info.z, -2);
    assert.equal(info.status, 'minecraft:full');
    assert.equal(info.minY, -64);
    assert.equal(info.sectionCount, 3);
    assert.deepEqual(Object.fromEntries(info.blockCounts), expected.blocks);
    assert.deepEqual(Object.fromEntries(info.biomeCounts), expected.biomes);
    assert.deepEqual(info.blockEntities.map((b) => b.id), ['minecraft:chest', 'minecraft:furnace']);
    assert.deepEqual(info.blockEntities[0], { id: 'minecraft:chest', x: 81, y: -60, z: -30 });
    assert.equal(info.entities, null);
    assert.deepEqual(info.errors, []);
  }
});

test('chunkInfo: legacy (Level) chunk is reported, not decoded', () => {
  const legacy = { DataVersion: 2730, Level: { xPos: 1, zPos: 2, Status: 'full',
    Sections: [{ Y: 0, Palette: [{ Name: 'minecraft:stone' }], BlockStates: new BigInt64Array(256) }, { Y: 1 }],
    TileEntities: [{ id: 'minecraft:sign', x: 1, y: 2, z: 3 }], Entities: [{ id: 'minecraft:pig', Pos: [1, 2, 3] }] } };
  const info = chunkInfo(legacy);
  assert.equal(info.format, 'legacy');
  assert.equal(info.dataVersion, 2730);
  assert.equal(info.x, 1); assert.equal(info.sectionCount, 2);
  assert.equal(info.blockCounts.size, 0);
  assert.deepEqual(info.entities, [{ id: 'minecraft:pig', x: 1, y: 2, z: 3 }]);
  assert.equal(info.blockEntities[0].id, 'minecraft:sign');
});

// ---------------------------------------------------------------------------
// Region files

test('regionCoords parses r.X.Z.mca', () => {
  assert.deepEqual(regionCoords('r.0.0.mca'), { x: 0, z: 0 });
  assert.deepEqual(regionCoords('/a/b/r.-3.12.mca'), { x: -3, z: 12 });
  assert.equal(regionCoords('r.1.mca'), null);
  assert.equal(regionCoords('c.1.2.mcc'), null);
});

test('region: write/read round-trip for gzip, zlib and none; valid layout', () => {
  const dir = mkdir('region-basic');
  const chunks = [[0, 0], [31, 31], [5, 17], [12, 0]].map(([x, z], i) => ({
    x, z, timestamp: 1700000000 + i, data: chunkBytes(makeChunk(x - 32, z + 64, i + 1).root),
  }));
  for (const compression of [1, 2, 3]) {
    const file = path.join(dir, `r.-1.2.mca`);
    writeRegion(file, chunks, { compression });
    const buf = fs.readFileSync(file);
    assert.equal(buf.length % SECTOR, 0, 'file is sector aligned');
    // Sectors don't overlap and are in range.
    const used = new Set();
    for (let i = 0; i < 1024; i++) {
      const loc = buf.readUInt32BE(i * 4);
      if (!loc) continue;
      for (let s = loc >>> 8; s < (loc >>> 8) + (loc & 0xff); s++) { assert.ok(s >= 2 && !used.has(s)); used.add(s); }
    }
    const back = readRegion(file);
    assert.equal(back.length, chunks.length);
    for (const c of chunks) {
      const r = back.find((b) => b.x === c.x && b.z === c.z);
      assert.equal(r.compression, compression);
      assert.equal(r.timestamp, c.timestamp);
      assert.equal(r.external, false);
      assert.equal(r.cx, -32 + c.x); assert.equal(r.cz, 64 + c.z);
      assert.ok(r.data.equals(c.data));
      // Decode + re-encode every section of the chunk read from disk: byte-identical.
      const { root } = readTyped(r.data);
      const secs = get(root, 'sections');
      secs.value = secs.value.map((s) => encodeSection(decodeSection(s), { base: s }));
      assert.ok(writeTyped('', root).equals(c.data));
    }
    // Same result from a Buffer source.
    assert.equal(readRegion(buf).length, chunks.length);
  }
});

test('region: oversized chunk goes to external .mcc and reads back', () => {
  const dir = mkdir('region-external');
  const file = path.join(dir, 'r.1.-1.mca');
  const big = t.compound({ DataVersion: t.int(3955), xPos: t.int(33), zPos: t.int(-30),
    Status: t.string('minecraft:full'), sections: t.list([], TAG.Compound),
    junk: t.byteArray(new Int8Array(randomBytes(1_200_000).buffer)) });
  const bigBytes = writeTyped('', big);
  const small = chunkBytes(makeChunk(32, -32).root);
  const res = writeRegion(file, [{ x: 1, z: 2, data: bigBytes }, { x: 0, z: 0, data: small }]);
  assert.equal(res.external, 1);
  const mcc = path.join(dir, 'c.33.-30.mcc'); // absolute chunk coords: 1*32+1, -1*32+2
  assert.ok(fs.existsSync(mcc));
  const buf = fs.readFileSync(file);
  const loc = buf.readUInt32BE((1 + 2 * 32) * 4);
  assert.equal(loc & 0xff, 1, 'external chunk occupies one sector');
  const start = (loc >>> 8) * SECTOR;
  assert.equal(buf.readUInt32BE(start), 1);
  assert.equal(buf[start + 4], 2 | 128);

  const back = readRegion(file);
  const ext = back.find((c) => c.x === 1);
  assert.equal(ext.external, true);
  assert.ok(ext.data.equals(bigBytes));
  assert.ok(back.find((c) => c.x === 0).data.equals(small));
  // A Buffer source needs dir + region coordinates for external chunks.
  assert.ok(readRegion(buf, { dir, regionX: 1, regionZ: -1 }).find((c) => c.x === 1).data.equals(bigBytes));
  assert.throws(() => readRegion(buf), /external chunk/);

  // Rewriting the chunk small removes the stale .mcc.
  writeRegion(file, [{ x: 1, z: 2, data: small }]);
  assert.equal(fs.existsSync(mcc), false);
  // A missing .mcc is a per-chunk error.
  writeRegion(file, [{ x: 1, z: 2, data: bigBytes }]);
  fs.rmSync(mcc);
  assert.match([...iterateRegion(file)][0].error.message, /missing/);
});

/** Hand-craft a region with one chunk using a raw compression byte. */
function rawRegion(file, entries) {
  const header = Buffer.alloc(2 * SECTOR);
  const parts = [header];
  let sector = 2;
  for (const { x, z, type, payload } of entries) {
    const n = Math.ceil((payload.length + 5) / SECTOR);
    const body = Buffer.alloc(n * SECTOR);
    body.writeUInt32BE(payload.length + 1); body[4] = type; payload.copy(body, 5);
    header.writeUInt32BE((sector << 8) | n, (x + z * 32) * 4);
    parts.push(body); sector += n;
  }
  fs.writeFileSync(file, Buffer.concat(parts));
}

test('region: LZ4 chunks throw UnsupportedError; empty file has no chunks', () => {
  const dir = mkdir('region-lz4');
  const file = path.join(dir, 'r.0.0.mca');
  rawRegion(file, [{ x: 0, z: 0, type: 4, payload: Buffer.from('LZ4Block....') }]);
  assert.throws(() => readRegion(file), (e) => e instanceof UnsupportedError && /LZ4/.test(e.message));
  const [entry] = [...iterateRegion(file)];
  assert.ok(entry.error instanceof UnsupportedError);
  fs.writeFileSync(path.join(dir, 'r.0.1.mca'), '');
  assert.deepEqual(readRegion(path.join(dir, 'r.0.1.mca')), []);
});

// ---------------------------------------------------------------------------
// World scan

test('scanWorld: synthetic world with dimensions, entities, poi and bad chunks', () => {
  const world = mkdir('world');
  const over = mkdir('world', 'region');
  const c1 = makeChunk(0, 0, 1), c2 = makeChunk(1, 0, 2, 3700);
  writeRegion(path.join(over, 'r.0.0.mca'), [
    { x: 0, z: 0, data: chunkBytes(c1.root) },
    { x: 1, z: 0, data: chunkBytes(c2.root) },
  ]);
  // Region with one corrupt zlib chunk, one LZ4 chunk, and one legacy chunk.
  rawRegion(path.join(over, 'r.-1.0.mca'), [
    { x: 0, z: 0, type: 2, payload: Buffer.from('definitely not zlib') },
    { x: 1, z: 0, type: 4, payload: Buffer.from('lz4') },
    { x: 2, z: 0, type: 2, payload: deflateSync(writeNbt('', T.compound({ DataVersion: T.int(2586),
      Level: T.compound({ xPos: T.int(-30), zPos: T.int(0), Status: T.string('full'), Sections: T.list([], 10) }) }))) },
  ]);
  fs.writeFileSync(path.join(over, 'r.5.5.mca'), ''); // empty region (vanilla does this)
  const nether = mkdir('world', 'DIM-1', 'region');
  writeRegion(path.join(nether, 'r.0.0.mca'), [{ x: 3, z: 3, data: chunkBytes(makeChunk(3, 3, 3).root) }]);
  const custom = mkdir('world', 'dimensions', 'mymod', 'sky', 'region');
  writeRegion(path.join(custom, 'r.0.0.mca'), [{ x: 0, z: 0, data: chunkBytes(makeChunk(0, 0, 4).root) }]);
  const ents = mkdir('world', 'entities');
  writeRegion(path.join(ents, 'r.0.0.mca'), [{ x: 0, z: 0, data: writeTyped('', t.compound({
    DataVersion: t.int(3955), Position: t.intArray([0, 0]),
    Entities: t.list([
      t.compound({ id: t.string('minecraft:cow') }),
      t.compound({ id: t.string('minecraft:skeleton_horse'), Passengers: t.list([t.compound({ id: t.string('minecraft:skeleton') })]) }),
      t.compound({ id: t.string('minecraft:cow') }),
    ]) })) }]);
  const poi = mkdir('world', 'poi');
  writeRegion(path.join(poi, 'r.0.0.mca'), [{ x: 0, z: 0, data: writeTyped('', t.compound({
    DataVersion: t.int(3955), Sections: t.compound({ 4: t.compound({ Valid: t.byte(1), Records: t.list([
      t.compound({ type: t.string('minecraft:home'), free_tickets: t.int(1), pos: t.intArray([1, 70, 2]) })]) }) }) })) }]);

  const progress = [];
  const res = scanWorld(world, { onProgress: (p) => progress.push(p) });
  const ow = res.dimensions['minecraft:overworld'];
  assert.deepEqual(Object.keys(res.dimensions).sort(), ['minecraft:overworld', 'minecraft:the_nether', 'mymod:sky']);
  assert.equal(ow.regionFiles, 3);
  assert.equal(ow.emptyRegionFiles, 1);
  assert.equal(ow.chunkCount, 3);
  assert.deepEqual(ow.dataVersions, { 2586: 1, 3700: 1, 3955: 1 });
  assert.deepEqual(ow.formats, { anvil118: 2, legacy: 1 });
  const expectStone = c1.expected.blocks['minecraft:stone'] + c2.expected.blocks['minecraft:stone'];
  assert.equal(ow.blocks['minecraft:stone'], expectStone);
  assert.equal(Object.values(ow.blocks).reduce((a, b) => a + b, 0), 2 * 3 * 4096);
  assert.equal(Object.values(ow.biomes).reduce((a, b) => a + b, 0), 2 * 3 * 64);
  assert.deepEqual(ow.blockEntities, { 'minecraft:chest': 2, 'minecraft:furnace': 2 });
  assert.deepEqual(ow.entities, { 'minecraft:cow': 2, 'minecraft:skeleton': 1, 'minecraft:skeleton_horse': 1 });
  assert.equal(ow.entityRegionFiles, 1); assert.equal(ow.entityChunkCount, 1);
  assert.deepEqual(ow.poi, { 'minecraft:home': 1 });
  assert.equal(ow.unreadable.length, 2);
  assert.match(ow.unreadable.find((u) => u.x === 1).reason, /^unsupported: LZ4/);
  assert.equal(ow.unreadable.find((u) => u.x === 0).file, path.join('region', 'r.-1.0.mca'));
  assert.equal(res.dimensions['minecraft:the_nether'].chunkCount, 1);
  assert.equal(res.dimensions['mymod:sky'].chunkCount, 1);
  assert.equal(res.totals.chunkCount, 5);
  assert.equal(res.totals.unreadable, 2);
  assert.equal(progress.length, 7);
  assert.equal(progress.at(-1).total, 7);
  JSON.stringify(res); // must be serializable (no BigInt / Map)
});

// ---------------------------------------------------------------------------
// Optional: real worlds produced by a vanilla server (not required to pass).

const realRoot = path.resolve(here, '../../verify/worlds');
if (fs.existsSync(realRoot)) {
  for (const name of fs.readdirSync(realRoot)) {
    for (const cand of [path.join(realRoot, name, 'world'), path.join(realRoot, name)]) {
      if (!fs.existsSync(path.join(cand, 'level.dat'))) continue;
      test(`real world ${path.relative(realRoot, cand)}: scan + lossless chunk round-trip`, () => {
        const t0 = Date.now();
        const res = scanWorld(cand);
        for (const [dim, s] of Object.entries(res.dimensions)) {
          console.log(`     ${dim}: ${s.regionFiles} regions (${s.emptyRegionFiles} empty), ${s.chunkCount} chunks, DV ${JSON.stringify(s.dataVersions)}, ` +
            `${Object.keys(s.blocks).length} block ids, ${Object.keys(s.biomes).length} biomes, ` +
            `entities ${Object.values(s.entities).reduce((a, b) => a + b, 0)}, unreadable ${s.unreadable.length}`);
        }
        console.log(`     scanned in ${Date.now() - t0} ms`);
        // Every chunk of the first overworld region must re-encode byte-identically.
        const regionDir = path.join(cand, 'region');
        const first = fs.existsSync(regionDir) && fs.readdirSync(regionDir).find((f) => f.endsWith('.mca') && fs.statSync(path.join(regionDir, f)).size);
        if (first) {
          let n = 0;
          for (const c of readRegion(path.join(regionDir, first))) {
            const { name: nm, root } = readTyped(c.data);
            const secs = get(root, 'sections');
            if (secs) secs.value = secs.value.map((s) => encodeSection(decodeSection(s), { base: s }));
            assert.ok(writeTyped(nm, root).equals(c.data), `chunk ${c.x},${c.z} of ${first}`);
            n++;
          }
          console.log(`     ${n} chunks of ${first} decoded+re-encoded byte-identically`);
        }
      });
      break;
    }
  }
}

fs.rmSync(tmpRoot, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
