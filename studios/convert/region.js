// Anvil region files (r.<rx>.<rz>.mca).
//
// Layout: 4 KiB location table (1024 x [3-byte sector offset, 1-byte sector
// count]), 4 KiB timestamp table (1024 x int32 seconds), then 4 KiB sectors.
// Each chunk starts with int32 length (counting the type byte) + 1 type byte +
// payload. Type: 1 gzip, 2 zlib, 3 uncompressed, 4 LZ4 (1.20.5+), 127 custom.
// Bit 128 on the type means the payload lives in c.<chunkX>.<chunkZ>.mcc next
// to the region file (chunkX/Z are absolute chunk coordinates); used when a
// chunk needs more than 255 sectors.

import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync, inflateSync, gzipSync, deflateSync } from 'node:zlib';

export const SECTOR = 4096;
export const COMPRESSION = Object.freeze({ gzip: 1, zlib: 2, none: 3, lz4: 4, custom: 127 });
const EXTERNAL_FLAG = 128;
const MAX_SECTORS = 255;

/** Thrown for valid-but-unsupported data (e.g. LZ4-compressed chunks). */
export class UnsupportedError extends Error {
  constructor(message) { super(message); this.name = 'UnsupportedError'; }
}

/** Parse "r.X.Z.mca" (or .mcr) → { x, z } region coordinates, or null. */
export function regionCoords(filename) {
  const m = /^r\.(-?\d+)\.(-?\d+)\.mc[ar]$/.exec(path.basename(filename));
  return m ? { x: Number(m[1]), z: Number(m[2]) } : null;
}

function decompressChunk(type, payload) {
  switch (type) {
    case COMPRESSION.gzip: return gunzipSync(payload);
    case COMPRESSION.zlib: return inflateSync(payload);
    case COMPRESSION.none: return Buffer.from(payload);
    case COMPRESSION.lz4:
      throw new UnsupportedError('LZ4 chunk compression (region-file-compression=lz4, 1.20.5+) is not supported; ' +
        're-save the world with region-file-compression=deflate');
    case COMPRESSION.custom:
      throw new UnsupportedError('custom chunk compression (type 127) is not supported');
    default:
      throw new Error(`unknown chunk compression type ${type}`);
  }
}

function compressChunk(type, data) {
  switch (type) {
    case COMPRESSION.gzip: return gzipSync(data);
    case COMPRESSION.zlib: return deflateSync(data);
    case COMPRESSION.none: return data;
    default: throw new UnsupportedError(`cannot write chunk compression type ${type}`);
  }
}

/**
 * Lazily iterate the chunks of a region file, one decompressed chunk at a time.
 * Per-chunk problems are reported as `{ ..., data: null, error }` instead of
 * throwing, so callers can keep going (see readRegion for the strict variant).
 *
 * @param {string|Buffer} source  path to an .mca file, or its bytes
 * @param {{dir?: string, regionX?: number, regionZ?: number}} [opts]
 *   dir/regionX/regionZ are needed to locate external .mcc chunks when
 *   `source` is a Buffer (derived from the path otherwise).
 * @yields {{x, z, cx?, cz?, timestamp, compression, external, data: Buffer|null, error?: Error}}
 */
export function* iterateRegion(source, opts = {}) {
  let buf, dir = opts.dir, rc = null;
  if (typeof source === 'string') {
    buf = fs.readFileSync(source);
    dir ??= path.dirname(source);
    rc = regionCoords(source);
  } else {
    buf = Buffer.isBuffer(source) ? source : Buffer.from(source);
  }
  if (opts.regionX !== undefined && opts.regionZ !== undefined) rc = { x: opts.regionX, z: opts.regionZ };
  if (buf.length === 0) return; // vanilla leaves empty files for never-saved regions
  if (buf.length < 2 * SECTOR) throw new Error(`region file too short (${buf.length} bytes, header needs ${2 * SECTOR})`);

  for (let i = 0; i < 1024; i++) {
    const loc = buf.readUInt32BE(i * 4);
    if (loc === 0) continue;
    const offset = loc >>> 8, count = loc & 0xff;
    const x = i & 31, z = i >> 5;
    const entry = {
      x, z,
      timestamp: buf.readUInt32BE(SECTOR + i * 4),
      compression: 0,
      external: false,
      data: null,
    };
    if (rc) { entry.cx = rc.x * 32 + x; entry.cz = rc.z * 32 + z; }
    try {
      if (offset < 2) throw new Error(`chunk sector offset ${offset} overlaps the header`);
      const start = offset * SECTOR;
      if (start + 5 > buf.length) throw new Error(`chunk at sector ${offset} lies beyond end of file`);
      const length = buf.readUInt32BE(start);
      const rawType = buf[start + 4];
      entry.external = (rawType & EXTERNAL_FLAG) !== 0;
      entry.compression = rawType & ~EXTERNAL_FLAG;
      if (length === 0) throw new Error('chunk length is 0');
      let payload;
      if (entry.external) {
        if (!dir || !rc) throw new Error('external chunk (.mcc) but region directory/coordinates are unknown');
        const mcc = path.join(dir, `c.${entry.cx}.${entry.cz}.mcc`);
        if (!fs.existsSync(mcc)) throw new Error(`external chunk file ${path.basename(mcc)} is missing`);
        payload = fs.readFileSync(mcc);
      } else {
        if (start + 4 + length > buf.length) throw new Error(`chunk length ${length} runs past end of file`);
        if (length + 4 > count * SECTOR) throw new Error(`chunk length ${length} exceeds its ${count} allocated sectors`);
        payload = buf.subarray(start + 5, start + 4 + length);
      }
      entry.data = decompressChunk(entry.compression, payload);
    } catch (error) {
      entry.error = error;
    }
    yield entry;
  }
}

/**
 * Read every chunk of a region file. Throws on the first broken chunk
 * (UnsupportedError for LZ4/custom compression).
 * @returns {Array<{x, z, cx?, cz?, timestamp, compression, external, data: Buffer}>}
 */
export function readRegion(source, opts = {}) {
  const out = [];
  for (const entry of iterateRegion(source, opts)) {
    if (entry.error) {
      const e = entry.error;
      e.message = `chunk ${entry.x},${entry.z}: ${e.message}`;
      throw e;
    }
    out.push(entry);
  }
  return out;
}

/**
 * Write a region file.
 * @param {string} file  destination r.X.Z.mca path (coordinates are needed for .mcc names)
 * @param {Array<{x, z, data: Buffer, timestamp?: number}>} chunks
 *   x/z are local (0..31); data is uncompressed NBT.
 * @param {{compression?: 1|2|3, timestamp?: number}} [opts]
 * @returns {{chunks: number, external: number, sectors: number}}
 */
export function writeRegion(file, chunks, { compression = COMPRESSION.zlib, timestamp } = {}) {
  const rc = regionCoords(file);
  const dir = path.dirname(file);
  const now = timestamp ?? Math.floor(Date.now() / 1000);
  const header = Buffer.alloc(2 * SECTOR);
  const parts = [header];
  let nextSector = 2, external = 0;
  const seen = new Set();

  for (const c of chunks) {
    if (!(c.x >= 0 && c.x < 32 && c.z >= 0 && c.z < 32)) throw new RangeError(`chunk coords ${c.x},${c.z} outside 0..31`);
    const idx = c.x + c.z * 32;
    if (seen.has(idx)) throw new Error(`duplicate chunk ${c.x},${c.z}`);
    seen.add(idx);

    const payload = compressChunk(compression, c.data);
    let sectors = Math.ceil((payload.length + 5) / SECTOR);
    let body;
    const mccName = rc ? `c.${rc.x * 32 + c.x}.${rc.z * 32 + c.z}.mcc` : null;
    if (sectors > MAX_SECTORS) {
      // Oversized: payload goes to c.X.Z.mcc, region keeps just length=1 + flagged type.
      if (!rc) throw new Error(`chunk ${c.x},${c.z} needs an external .mcc file but "${file}" is not named r.X.Z.mca`);
      writeAtomic(path.join(dir, mccName), payload);
      body = Buffer.alloc(SECTOR);
      body.writeUInt32BE(1, 0);
      body[4] = compression | EXTERNAL_FLAG;
      sectors = 1;
      external++;
    } else {
      if (mccName) fs.rmSync(path.join(dir, mccName), { force: true }); // stale external copy
      body = Buffer.alloc(sectors * SECTOR); // zero padding to the sector boundary
      body.writeUInt32BE(payload.length + 1, 0);
      body[4] = compression;
      payload.copy(body, 5);
    }
    header.writeUInt32BE(((nextSector << 8) | sectors) >>> 0, idx * 4);
    header.writeUInt32BE((c.timestamp ?? now) >>> 0, SECTOR + idx * 4);
    parts.push(body);
    nextSector += sectors;
    if (nextSector > 0xffffff) throw new RangeError('region file exceeds the 24-bit sector offset limit');
  }

  writeAtomic(file, Buffer.concat(parts));
  return { chunks: seen.size, external, sectors: nextSector };
}

function writeAtomic(file, data) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}
