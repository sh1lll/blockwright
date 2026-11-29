// Minimal NBT writer, used by the tests to build synthetic level.dat files.
//
// Values are explicitly typed with the helpers in `T`, e.g.
//   writeNbt('', T.compound({ Data: T.compound({ LevelName: T.string('x') }) }))
// Strings are written as plain UTF-8 (fine for BMP text without NULs).

import { TAG } from './nbt.js';

export const T = {
  byte: (v) => ({ t: TAG.Byte, v }),
  short: (v) => ({ t: TAG.Short, v }),
  int: (v) => ({ t: TAG.Int, v }),
  long: (v) => ({ t: TAG.Long, v: BigInt(v) }),
  float: (v) => ({ t: TAG.Float, v }),
  double: (v) => ({ t: TAG.Double, v }),
  string: (v) => ({ t: TAG.String, v }),
  byteArray: (v) => ({ t: TAG.ByteArray, v }),
  intArray: (v) => ({ t: TAG.IntArray, v }),
  longArray: (v) => ({ t: TAG.LongArray, v: v.map(BigInt) }),
  /** items are typed values of the same tag type; itemType needed for empty lists */
  list: (items, itemType = items[0]?.t ?? TAG.End) => ({ t: TAG.List, v: items, itemType }),
  compound: (obj) => ({ t: TAG.Compound, v: obj }),
};

class Writer {
  constructor(le) { this.le = le; this.chunks = []; }
  raw(b) { this.chunks.push(b); }
  num(size, fn, v) { const b = Buffer.alloc(size); b[fn + (size > 1 ? (this.le ? 'LE' : 'BE') : '')](v, 0); this.raw(b); }
  u8(v) { this.num(1, 'writeUInt8', v); }
  i8(v) { this.num(1, 'writeInt8', v); }
  i16(v) { this.num(2, 'writeInt16', v); }
  u16(v) { this.num(2, 'writeUInt16', v); }
  i32(v) { this.num(4, 'writeInt32', v); }
  i64(v) { this.num(8, 'writeBigInt64', v); }
  f32(v) { this.num(4, 'writeFloat', v); }
  f64(v) { this.num(8, 'writeDouble', v); }
  str(s) { const b = Buffer.from(s, 'utf8'); this.u16(b.length); this.raw(b); }

  payload({ t, v, itemType }) {
    switch (t) {
      case TAG.Byte: return this.i8(v);
      case TAG.Short: return this.i16(v);
      case TAG.Int: return this.i32(v);
      case TAG.Long: return this.i64(v);
      case TAG.Float: return this.f32(v);
      case TAG.Double: return this.f64(v);
      case TAG.String: return this.str(v);
      case TAG.ByteArray: this.i32(v.length); for (const x of v) this.i8(x); return;
      case TAG.IntArray: this.i32(v.length); for (const x of v) this.i32(x); return;
      case TAG.LongArray: this.i32(v.length); for (const x of v) this.i64(x); return;
      case TAG.List:
        this.u8(itemType); this.i32(v.length);
        for (const item of v) {
          if (item.t !== itemType) throw new TypeError('list items must share one tag type');
          this.payload(item);
        }
        return;
      case TAG.Compound:
        for (const [name, child] of Object.entries(v)) { this.u8(child.t); this.str(name); this.payload(child); }
        this.u8(TAG.End);
        return;
      default: throw new TypeError(`unknown tag ${t}`);
    }
  }
}

/** Serialize a named root tag to an uncompressed Buffer. */
export function writeNbt(name, root, { littleEndian = false } = {}) {
  const w = new Writer(littleEndian);
  w.u8(root.t);
  w.str(name);
  w.payload(root);
  return Buffer.concat(w.chunks);
}
