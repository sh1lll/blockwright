// NBT (Named Binary Tag) reader.
//
// readNbt(buffer, { littleEndian }) -> { name, value, type }
//   - compounds  -> plain objects
//   - lists      -> arrays
//   - long       -> BigInt
//   - byte/short/int/float/double -> number
//   - byte/int/long arrays -> Int8Array / Int32Array / BigInt64Array
//
// Compression is auto-detected: gzip (1f 8b), zlib (78 xx) or raw.
// Bedrock's 8-byte level.dat header is NOT handled here (see inspect.js).

import { gunzipSync, inflateSync } from 'node:zlib';

export const TAG = Object.freeze({
  End: 0, Byte: 1, Short: 2, Int: 3, Long: 4, Float: 5, Double: 6,
  ByteArray: 7, String: 8, List: 9, Compound: 10, IntArray: 11, LongArray: 12,
});

/** Return the decompressed buffer (or the input when it is raw). */
export function decompress(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) return gunzipSync(buf);
  // zlib header: CMF 0x78 and (CMF*256 + FLG) % 31 === 0
  if (buf.length >= 2 && buf[0] === 0x78 && ((buf[0] << 8) | buf[1]) % 31 === 0) {
    try { return inflateSync(buf); } catch { /* fall through: treat as raw */ }
  }
  return buf;
}

/** Decode Java "modified UTF-8" (CESU-8 style surrogates, 0xC0 0x80 for NUL). */
function decodeMutf8(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length;) {
    const a = bytes[i];
    if (a < 0x80) { out += String.fromCharCode(a); i += 1; }
    else if ((a & 0xe0) === 0xc0 && i + 1 < bytes.length) {
      out += String.fromCharCode(((a & 0x1f) << 6) | (bytes[i + 1] & 0x3f)); i += 2;
    } else if ((a & 0xf0) === 0xe0 && i + 2 < bytes.length) {
      out += String.fromCharCode(((a & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f)); i += 3;
    } else if ((a & 0xf8) === 0xf0 && i + 3 < bytes.length) {
      // Plain 4-byte UTF-8 (Bedrock writes standard UTF-8); tolerate it.
      const cp = ((a & 0x07) << 18) | ((bytes[i + 1] & 0x3f) << 12) | ((bytes[i + 2] & 0x3f) << 6) | (bytes[i + 3] & 0x3f);
      out += String.fromCodePoint(cp); i += 4;
    } else { out += '�'; i += 1; }
  }
  return out;
}

class Reader {
  constructor(buf, littleEndian) {
    this.buf = buf;
    this.le = littleEndian;
    this.pos = 0;
  }
  need(n) {
    if (this.pos + n > this.buf.length) {
      throw new RangeError(`NBT: unexpected end of data at offset ${this.pos} (need ${n} bytes)`);
    }
  }
  byte() { this.need(1); return this.buf.readInt8(this.pos++); }
  ubyte() { this.need(1); return this.buf.readUInt8(this.pos++); }
  short() { this.need(2); const v = this.le ? this.buf.readInt16LE(this.pos) : this.buf.readInt16BE(this.pos); this.pos += 2; return v; }
  ushort() { this.need(2); const v = this.le ? this.buf.readUInt16LE(this.pos) : this.buf.readUInt16BE(this.pos); this.pos += 2; return v; }
  int() { this.need(4); const v = this.le ? this.buf.readInt32LE(this.pos) : this.buf.readInt32BE(this.pos); this.pos += 4; return v; }
  long() { this.need(8); const v = this.le ? this.buf.readBigInt64LE(this.pos) : this.buf.readBigInt64BE(this.pos); this.pos += 8; return v; }
  float() { this.need(4); const v = this.le ? this.buf.readFloatLE(this.pos) : this.buf.readFloatBE(this.pos); this.pos += 4; return v; }
  double() { this.need(8); const v = this.le ? this.buf.readDoubleLE(this.pos) : this.buf.readDoubleBE(this.pos); this.pos += 8; return v; }
  string() {
    const len = this.ushort();
    this.need(len);
    const s = decodeMutf8(this.buf.subarray(this.pos, this.pos + len));
    this.pos += len;
    return s;
  }
  length() {
    const n = this.int();
    if (n < 0) throw new RangeError(`NBT: negative length ${n} at offset ${this.pos - 4}`);
    return n;
  }

  payload(type, depth) {
    if (depth > 512) throw new RangeError('NBT: nesting too deep');
    switch (type) {
      case TAG.Byte: return this.byte();
      case TAG.Short: return this.short();
      case TAG.Int: return this.int();
      case TAG.Long: return this.long();
      case TAG.Float: return this.float();
      case TAG.Double: return this.double();
      case TAG.String: return this.string();
      case TAG.ByteArray: {
        const n = this.length(); this.need(n);
        const arr = Int8Array.from(this.buf.subarray(this.pos, this.pos + n), (b) => (b << 24) >> 24);
        this.pos += n;
        return arr;
      }
      case TAG.IntArray: {
        const n = this.length(); this.need(n * 4);
        const arr = new Int32Array(n);
        for (let i = 0; i < n; i++) arr[i] = this.int();
        return arr;
      }
      case TAG.LongArray: {
        const n = this.length(); this.need(n * 8);
        const arr = new BigInt64Array(n);
        for (let i = 0; i < n; i++) arr[i] = this.long();
        return arr;
      }
      case TAG.List: {
        const itemType = this.ubyte();
        const n = this.length();
        if (itemType === TAG.End && n > 0) throw new TypeError('NBT: non-empty list of TAG_End');
        const out = new Array(n);
        for (let i = 0; i < n; i++) out[i] = this.payload(itemType, depth + 1);
        return out;
      }
      case TAG.Compound: {
        const obj = {};
        for (;;) {
          const t = this.ubyte();
          if (t === TAG.End) break;
          const name = this.string();
          obj[name] = this.payload(t, depth + 1);
        }
        return obj;
      }
      default:
        throw new TypeError(`NBT: unknown tag type ${type} at offset ${this.pos}`);
    }
  }
}

/**
 * Parse an NBT document.
 * @param {Buffer|Uint8Array} buffer  possibly-compressed NBT bytes
 * @param {{littleEndian?: boolean}} [opts]
 * @returns {{name: string, type: number, value: any, bytesRead: number}}
 */
export function readNbt(buffer, { littleEndian = false } = {}) {
  const buf = decompress(buffer);
  const r = new Reader(buf, littleEndian);
  const type = r.ubyte();
  if (type === TAG.End) return { name: '', type, value: null, bytesRead: r.pos };
  const name = r.string();
  const value = r.payload(type, 0);
  return { name, type, value, bytesRead: r.pos };
}
