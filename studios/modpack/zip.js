// Minimal ZIP reader (no dependencies). Supports stored (0) and deflate (8)
// entries. Zip64 archives are detected and rejected with a clear error.
import { inflateRawSync } from 'node:zlib';
import { readFileSync } from 'node:fs';

const SIG_EOCD = 0x06054b50;
const SIG_CDH = 0x02014b50;
const SIG_LFH = 0x04034b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;

export class ZipError extends Error {
  constructor(message) { super(message); this.name = 'ZipError'; }
}

/** Locate the End Of Central Directory record (scanning back over a comment). */
function findEOCD(buf) {
  const min = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) return i;
  }
  throw new ZipError('Not a ZIP archive: end of central directory not found');
}

/**
 * Open a zip from a Buffer or file path.
 * Returns { entries: Map<name, entry>, list(): entry[], read(name): Buffer|null, has(name) }.
 */
export function openZip(input) {
  const buf = Buffer.isBuffer(input) ? input : readFileSync(input);
  const eocd = findEOCD(buf);

  // A zip64 locator sits immediately before the EOCD.
  if (eocd >= 20 && buf.readUInt32LE(eocd - 20) === SIG_ZIP64_LOCATOR) {
    throw new ZipError('Zip64 archives are not supported');
  }
  const total = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new ZipError('Zip64 archives are not supported');
  }
  if (cdOffset + cdSize > buf.length) throw new ZipError('Corrupt ZIP: central directory out of range');

  const entries = new Map();
  let p = cdOffset;
  for (let i = 0; i < total; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== SIG_CDH) {
      throw new ZipError(`Corrupt ZIP: bad central directory header #${i}`);
    }
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc32 = buf.readUInt32LE(p + 16);
    const compressedSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) {
      throw new ZipError('Zip64 entries are not supported');
    }
    // Bit 11 = UTF-8 names; otherwise CP437, but latin1 is a fine approximation.
    const nameBuf = buf.subarray(p + 46, p + 46 + nameLen);
    const name = nameBuf.toString(flags & 0x800 ? 'utf8' : 'latin1');
    entries.set(name, {
      name, method, flags, crc32, compressedSize, size, localOffset,
      isDirectory: name.endsWith('/'),
    });
    p += 46 + nameLen + extraLen + commentLen;
  }

  function read(name) {
    const e = entries.get(name);
    if (!e || e.isDirectory) return null;
    if (e.flags & 0x1) throw new ZipError(`Encrypted entry not supported: ${name}`);
    const lp = e.localOffset;
    if (buf.readUInt32LE(lp) !== SIG_LFH) throw new ZipError(`Corrupt ZIP: bad local header for ${name}`);
    // Local header name/extra lengths may differ from the central directory.
    const dataStart = lp + 30 + buf.readUInt16LE(lp + 26) + buf.readUInt16LE(lp + 28);
    const raw = buf.subarray(dataStart, dataStart + e.compressedSize);
    if (e.method === 0) return Buffer.from(raw);
    if (e.method === 8) return inflateRawSync(raw);
    throw new ZipError(`Unsupported compression method ${e.method} for ${name}`);
  }

  return {
    buffer: buf,
    entries,
    list: () => [...entries.values()],
    has: (name) => entries.has(name),
    read,
    readText: (name) => { const b = read(name); return b ? b.toString('utf8').replace(/^﻿/, '') : null; },
  };
}
