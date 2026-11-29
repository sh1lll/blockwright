// Lossless ("typed") NBT reader/writer for the converter.
//
// studios/version/nbt.js is great for inspection but collapses byte/short/int/
// float/double into plain JS numbers, so it cannot be written back faithfully.
// This module keeps every tag type and the exact byte encoding:
//
//   node = { type: TAG.x, value }
//     Byte/Short/Int/Float/Double -> number
//     Long                        -> BigInt
//     String                      -> string
//     ByteArray/IntArray/LongArray-> Int8Array / Int32Array / BigInt64Array
//     List      -> { type: 9,  itemType, value: node[] }
//     Compound  -> { type: 10, value: Map<string, node> }   (Map keeps key order,
//                  including numeric-looking keys that plain objects would reorder)
//
// Rare byte-level quirks are preserved so writeTyped(readTyped(x)) === x:
//   - strings whose bytes are not canonical Java modified UTF-8 keep `raw` (Buffer)
//     (compound keys that are non-canonical keep `rawKeys: Map<key, Buffer>`)
//   - NaN floats/doubles keep their exact payload in `bits` (number / BigInt)
// Strings are written as Java modified UTF-8 (what Minecraft Java writes).

import { TAG, decompress } from '../version/nbt.js';

export { TAG, decompress };

// ---------------------------------------------------------------------------
// Modified UTF-8

/** Encode a JS string as Java modified UTF-8. */
export function encodeMutf8(s) {
  // Fast path: pure ASCII without NUL.
  let ascii = true;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c === 0 || c > 0x7f) { ascii = false; break; } }
  if (ascii) return Buffer.from(s, 'latin1');
  const out = [];
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i); // UTF-16 code unit; surrogates are encoded individually
    if (c !== 0 && c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
  }
  return Buffer.from(out);
}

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
      const cp = ((a & 0x07) << 18) | ((bytes[i + 1] & 0x3f) << 12) | ((bytes[i + 2] & 0x3f) << 6) | (bytes[i + 3] & 0x3f);
      out += String.fromCodePoint(cp); i += 4;
    } else { out += '�'; i += 1; }
  }
  return out;
}

/** Decode bytes; returns { str, raw } where raw is set only when re-encoding would differ. */
function readStringBytes(bytes) {
  let ascii = true;
  for (let i = 0; i < bytes.length; i++) if (bytes[i] === 0 || bytes[i] > 0x7f) { ascii = false; break; }
  if (ascii) return { str: bytes.toString('latin1'), raw: null };
  const str = decodeMutf8(bytes);
  const canonical = encodeMutf8(str);
  return { str, raw: canonical.equals(bytes) ? null : Buffer.from(bytes) };
}

// ---------------------------------------------------------------------------
// Reader

class TypedReader {
  constructor(buf) { this.buf = buf; this.pos = 0; }
  need(n) {
    if (this.pos + n > this.buf.length) throw new RangeError(`NBT: unexpected end of data at offset ${this.pos} (need ${n} bytes)`);
  }
  u8() { this.need(1); return this.buf[this.pos++]; }
  i32() { this.need(4); const v = this.buf.readInt32BE(this.pos); this.pos += 4; return v; }
  len() { const n = this.i32(); if (n < 0) throw new RangeError(`NBT: negative length ${n} at offset ${this.pos - 4}`); return n; }
  strBytes() {
    this.need(2); const n = this.buf.readUInt16BE(this.pos); this.pos += 2;
    this.need(n); const b = this.buf.subarray(this.pos, this.pos + n); this.pos += n;
    return readStringBytes(b);
  }

  node(type, depth) {
    if (depth > 512) throw new RangeError('NBT: nesting too deep');
    const b = this.buf;
    switch (type) {
      case TAG.Byte: this.need(1); return { type, value: b.readInt8(this.pos++) };
      case TAG.Short: { this.need(2); const value = b.readInt16BE(this.pos); this.pos += 2; return { type, value }; }
      case TAG.Int: return { type, value: this.i32() };
      case TAG.Long: { this.need(8); const value = b.readBigInt64BE(this.pos); this.pos += 8; return { type, value }; }
      case TAG.Float: {
        this.need(4); const value = b.readFloatBE(this.pos);
        const n = { type, value };
        if (Number.isNaN(value)) n.bits = b.readUInt32BE(this.pos);
        this.pos += 4; return n;
      }
      case TAG.Double: {
        this.need(8); const value = b.readDoubleBE(this.pos);
        const n = { type, value };
        if (Number.isNaN(value)) n.bits = b.readBigUInt64BE(this.pos);
        this.pos += 8; return n;
      }
      case TAG.String: {
        const { str, raw } = this.strBytes();
        return raw ? { type, value: str, raw } : { type, value: str };
      }
      case TAG.ByteArray: {
        const n = this.len(); this.need(n);
        const value = new Int8Array(n);
        value.set(new Int8Array(b.buffer, b.byteOffset + this.pos, n));
        this.pos += n; return { type, value };
      }
      case TAG.IntArray: {
        const n = this.len(); this.need(n * 4);
        const value = new Int32Array(n);
        for (let i = 0, p = this.pos; i < n; i++, p += 4) value[i] = b.readInt32BE(p);
        this.pos += n * 4; return { type, value };
      }
      case TAG.LongArray: {
        const n = this.len(); this.need(n * 8);
        const value = new BigInt64Array(n);
        for (let i = 0, p = this.pos; i < n; i++, p += 8) value[i] = b.readBigInt64BE(p);
        this.pos += n * 8; return { type, value };
      }
      case TAG.List: {
        const itemType = this.u8();
        const n = this.len();
        if (itemType === TAG.End && n > 0) throw new TypeError('NBT: non-empty list of TAG_End');
        const value = new Array(n);
        for (let i = 0; i < n; i++) value[i] = this.node(itemType, depth + 1);
        return { type, itemType, value };
      }
      case TAG.Compound: {
        const value = new Map();
        let rawKeys = null;
        for (;;) {
          const t = this.u8();
          if (t === TAG.End) break;
          const { str, raw } = this.strBytes();
          if (raw) (rawKeys ??= new Map()).set(str, raw);
          value.set(str, this.node(t, depth + 1));
        }
        return rawKeys ? { type, value, rawKeys } : { type, value };
      }
      default:
        throw new TypeError(`NBT: unknown tag type ${type} at offset ${this.pos}`);
    }
  }
}

/**
 * Parse an (optionally gzip/zlib-compressed) big-endian NBT document losslessly.
 * @returns {{name: string, root: object|null, bytesRead: number, rawName?: Buffer}}
 */
export function readTyped(buffer) {
  const buf = decompress(buffer);
  const r = new TypedReader(buf);
  const type = r.u8();
  if (type === TAG.End) return { name: '', root: null, bytesRead: r.pos };
  const { str, raw } = r.strBytes();
  const root = r.node(type, 0);
  const out = { name: str, root, bytesRead: r.pos };
  if (raw) out.rawName = raw;
  return out;
}

// ---------------------------------------------------------------------------
// Writer

class TypedWriter {
  constructor(size = 1 << 16) { this.buf = Buffer.allocUnsafe(size); this.pos = 0; }
  ensure(n) {
    if (this.pos + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.pos + n) size *= 2;
    const next = Buffer.allocUnsafe(size);
    this.buf.copy(next, 0, 0, this.pos);
    this.buf = next;
  }
  u8(v) { this.ensure(1); this.buf[this.pos++] = v; }
  i32(v) { this.ensure(4); this.buf.writeInt32BE(v, this.pos); this.pos += 4; }
  bytes(b) { this.ensure(b.length); this.buf.set(b, this.pos); this.pos += b.length; }
  str(s, raw) {
    const b = raw ?? encodeMutf8(s);
    if (b.length > 0xffff) throw new RangeError(`NBT: string too long (${b.length} bytes)`);
    this.ensure(2); this.buf.writeUInt16BE(b.length, this.pos); this.pos += 2;
    this.bytes(b);
  }

  node(n) {
    const { type, value } = n;
    switch (type) {
      case TAG.Byte: this.ensure(1); this.buf.writeInt8(value, this.pos); this.pos += 1; return;
      case TAG.Short: this.ensure(2); this.buf.writeInt16BE(value, this.pos); this.pos += 2; return;
      case TAG.Int: return this.i32(value);
      case TAG.Long: this.ensure(8); this.buf.writeBigInt64BE(BigInt(value), this.pos); this.pos += 8; return;
      case TAG.Float:
        this.ensure(4);
        if (n.bits !== undefined && Number.isNaN(value)) this.buf.writeUInt32BE(n.bits, this.pos);
        else this.buf.writeFloatBE(value, this.pos);
        this.pos += 4; return;
      case TAG.Double:
        this.ensure(8);
        if (n.bits !== undefined && Number.isNaN(value)) this.buf.writeBigUInt64BE(n.bits, this.pos);
        else this.buf.writeDoubleBE(value, this.pos);
        this.pos += 8; return;
      case TAG.String:
        // Only trust `raw` if the value was not edited since reading.
        return this.str(value, n.raw && decodeMutf8(n.raw) === value ? n.raw : undefined);
      case TAG.ByteArray:
        this.i32(value.length);
        this.bytes(new Uint8Array(value.buffer, value.byteOffset, value.length));
        return;
      case TAG.IntArray:
        this.i32(value.length); this.ensure(value.length * 4);
        for (let i = 0; i < value.length; i++, this.pos += 4) this.buf.writeInt32BE(value[i], this.pos);
        return;
      case TAG.LongArray:
        this.i32(value.length); this.ensure(value.length * 8);
        for (let i = 0; i < value.length; i++, this.pos += 8) this.buf.writeBigInt64BE(BigInt(value[i]), this.pos);
        return;
      case TAG.List: {
        const itemType = value.length ? (n.itemType ?? value[0].type) : (n.itemType ?? TAG.End);
        this.u8(itemType); this.i32(value.length);
        for (const item of value) {
          if (item.type !== itemType) throw new TypeError(`NBT: list of type ${itemType} contains tag ${item.type}`);
          this.node(item);
        }
        return;
      }
      case TAG.Compound:
        for (const [key, child] of value) {
          this.u8(child.type);
          this.str(key, n.rawKeys?.get(key));
          this.node(child);
        }
        this.u8(TAG.End);
        return;
      default:
        throw new TypeError(`NBT: unknown tag type ${type}`);
    }
  }
}

/** Serialize a named typed root node to an uncompressed big-endian Buffer. */
export function writeTyped(name, root, { rawName } = {}) {
  const w = new TypedWriter();
  if (root == null) { w.u8(TAG.End); return Buffer.from(w.buf.subarray(0, w.pos)); }
  w.u8(root.type);
  w.str(name, rawName);
  w.node(root);
  return Buffer.from(w.buf.subarray(0, w.pos));
}

// ---------------------------------------------------------------------------
// Builders and helpers

/** Typed node constructors, e.g. t.compound({ Y: t.byte(-4) }). */
export const t = {
  byte: (v) => ({ type: TAG.Byte, value: v }),
  short: (v) => ({ type: TAG.Short, value: v }),
  int: (v) => ({ type: TAG.Int, value: v }),
  long: (v) => ({ type: TAG.Long, value: BigInt(v) }),
  float: (v) => ({ type: TAG.Float, value: v }),
  double: (v) => ({ type: TAG.Double, value: v }),
  string: (v) => ({ type: TAG.String, value: v }),
  byteArray: (v) => ({ type: TAG.ByteArray, value: v instanceof Int8Array ? v : Int8Array.from(v) }),
  intArray: (v) => ({ type: TAG.IntArray, value: v instanceof Int32Array ? v : Int32Array.from(v) }),
  longArray: (v) => ({ type: TAG.LongArray, value: v instanceof BigInt64Array ? v : BigInt64Array.from(v, BigInt) }),
  list: (items, itemType = items[0]?.type ?? TAG.End) => ({ type: TAG.List, itemType, value: items }),
  /** Accepts a Map or a plain object (plain-object key order rules apply). */
  compound: (entries) => ({ type: TAG.Compound, value: entries instanceof Map ? entries : new Map(Object.entries(entries)) }),
};

/** True when x looks like a typed node produced by this module. */
export function isTyped(x) {
  return x != null && typeof x === 'object' && typeof x.type === 'number' && 'value' in x;
}

/** Child of a typed compound (or undefined). */
export function get(node, key) {
  return node?.type === TAG.Compound ? node.value.get(key) : undefined;
}

/** Convert a typed node to the same plain shape readNbt() returns. */
export function toPlain(node) {
  if (node == null) return node;
  switch (node.type) {
    case TAG.List: return node.value.map(toPlain);
    case TAG.Compound: {
      const o = {};
      for (const [k, v] of node.value) o[k] = toPlain(v);
      return o;
    }
    default: return node.value;
  }
}

/** Deep copy of a typed node (typed arrays are copied too). */
export function cloneTyped(node) {
  const out = { ...node };
  if (node.type === TAG.List) out.value = node.value.map(cloneTyped);
  else if (node.type === TAG.Compound) {
    out.value = new Map();
    for (const [k, v] of node.value) out.value.set(k, cloneTyped(v));
    if (node.rawKeys) out.rawKeys = new Map(node.rawKeys);
  } else if (ArrayBuffer.isView(node.value)) out.value = node.value.slice();
  return out;
}
