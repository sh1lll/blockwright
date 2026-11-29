// Detect and parse mod / datapack / resource pack metadata from a jar, zip or
// folder, normalizing every loader's format into one shape:
//   { file, kind, loader, id, name, version, minecraft, depends, conflicts,
//     breaks, provides, bundled, packFormat, supportedFormats, sha1, variants, errors }
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, basename, relative, sep } from 'node:path';
import { openZip } from './zip.js';
import { Sha1, sha1 } from './hash.js';

/** Dependency ids that refer to the game/loader/runtime rather than a mod. */
export const PLATFORM_IDS = new Set([
  'minecraft', 'java', 'fabricloader', 'fabric-loader', 'quilt_loader', 'forge', 'neoforge',
]);
export const isPlatformId = (id) => PLATFORM_IDS.has(id);

// ---------------------------------------------------------------------------
// TOML subset parser: tables, arrays of tables (incl. dotted, e.g.
// [[dependencies.mymod]]), dotted keys, basic/literal/multi-line strings,
// booleans, integers, floats, arrays and inline tables. Dates are kept as
// strings. Enough for mods.toml / neoforge.mods.toml.

export function parseToml(text) {
  const root = {};
  let cur = root;
  let i = 0;
  const src = text.replace(/\r\n?/g, '\n');
  const fail = (msg) => {
    const line = src.slice(0, i).split('\n').length;
    throw new SyntaxError(`TOML: ${msg} (line ${line})`);
  };

  const skipWs = () => { while (src[i] === ' ' || src[i] === '\t') i++; };
  const skipComment = () => { if (src[i] === '#') while (i < src.length && src[i] !== '\n') i++; };
  // Skip whitespace, newlines and comments (used inside arrays/between statements).
  const skipAll = () => {
    for (;;) {
      skipWs(); skipComment();
      if (src[i] === '\n') { i++; continue; }
      return;
    }
  };

  const ESC = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };
  function parseBasicString(multi) {
    let out = '';
    const end = multi ? '"""' : '"';
    if (multi && src[i] === '\n') i++; // newline right after opening is trimmed
    while (i < src.length) {
      if (src.startsWith(end, i)) {
        if (!multi) { i++; return out; }
        // A run of 4-5 quotes means 1-2 quotes of content followed by the closer.
        let n = 0;
        while (src[i + n] === '"' && n < 5) n++;
        out += '"'.repeat(n - 3);
        i += n;
        return out;
      }
      const ch = src[i];
      if (!multi && ch === '\n') fail('newline in string');
      if (ch === '\\') {
        const n = src[i + 1];
        if (multi && (n === '\n' || n === ' ' || n === '\t')) {
          // Line-ending backslash: trim following whitespace/newlines.
          i++;
          while (/[ \t\n]/.test(src[i] ?? '')) i++;
          continue;
        }
        if (n === 'u' || n === 'U') {
          const len = n === 'u' ? 4 : 8;
          out += String.fromCodePoint(parseInt(src.substr(i + 2, len), 16));
          i += 2 + len; continue;
        }
        if (!(n in ESC)) fail(`bad escape \\${n}`);
        out += ESC[n]; i += 2; continue;
      }
      out += ch; i++;
    }
    fail('unterminated string');
  }
  function parseLiteralString(multi) {
    const end = multi ? "'''" : "'";
    if (multi && src[i] === '\n') i++;
    const close = src.indexOf(end, i);
    if (close < 0) fail('unterminated string');
    const out = src.slice(i, close);
    if (!multi && out.includes('\n')) fail('newline in string');
    i = close + end.length;
    return out;
  }

  function parseValue() {
    if (src.startsWith('"""', i)) { i += 3; return parseBasicString(true); }
    if (src.startsWith("'''", i)) { i += 3; return parseLiteralString(true); }
    if (src[i] === '"') { i++; return parseBasicString(false); }
    if (src[i] === "'") { i++; return parseLiteralString(false); }
    if (src[i] === '[') {
      i++;
      const arr = [];
      for (;;) {
        skipAll();
        if (src[i] === ']') { i++; return arr; }
        arr.push(parseValue());
        skipAll();
        if (src[i] === ',') { i++; continue; }
        if (src[i] === ']') { i++; return arr; }
        fail('expected , or ] in array');
      }
    }
    if (src[i] === '{') {
      i++;
      const obj = {};
      skipWs();
      if (src[i] === '}') { i++; return obj; }
      for (;;) {
        skipWs();
        const keys = parseKey();
        skipWs();
        if (src[i] !== '=') fail('expected = in inline table');
        i++; skipWs();
        setPath(obj, keys, parseValue());
        skipWs();
        if (src[i] === ',') { i++; continue; }
        if (src[i] === '}') { i++; return obj; }
        fail('expected , or } in inline table');
      }
    }
    // Bare scalar: read up to a delimiter.
    const m = /^[^\s,\]}#]+/.exec(src.slice(i, i + 200));
    if (!m) fail('expected a value');
    const tok = m[0];
    i += tok.length;
    if (tok === 'true') return true;
    if (tok === 'false') return false;
    if (/^[+-]?(inf|nan)$/.test(tok)) return Number(tok.replace('inf', 'Infinity').replace(/nan/, 'NaN'));
    const num = tok.replace(/_/g, '');
    if (/^[+-]?0x[0-9a-f]+$/i.test(num)) return parseInt(num, 16);
    if (/^[+-]?0o[0-7]+$/i.test(num)) return parseInt(num.replace(/0o/i, ''), 8);
    if (/^[+-]?0b[01]+$/i.test(num)) return parseInt(num.replace(/0b/i, ''), 2);
    if (/^[+-]?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(num)) return Number(num);
    if (/^\d{4}-\d{2}-\d{2}/.test(tok)) return tok; // date/time kept as text
    fail(`unrecognized value "${tok}"`);
  }

  function parseKey() {
    const keys = [];
    for (;;) {
      skipWs();
      if (src[i] === '"') { i++; keys.push(parseBasicString(false)); }
      else if (src[i] === "'") { i++; keys.push(parseLiteralString(false)); }
      else {
        const m = /^[A-Za-z0-9_-]+/.exec(src.slice(i, i + 256));
        if (!m) fail('expected a key');
        keys.push(m[0]); i += m[0].length;
      }
      skipWs();
      if (src[i] === '.') { i++; continue; }
      return keys;
    }
  }

  // Walk/create nested tables. For arrays of tables, descend into the last element.
  function descend(obj, keys) {
    let o = obj;
    for (const k of keys) {
      if (o[k] === undefined) o[k] = {};
      o = o[k];
      if (Array.isArray(o)) o = o[o.length - 1];
      if (typeof o !== 'object' || o === null) fail(`key "${k}" is not a table`);
    }
    return o;
  }
  function setPath(obj, keys, value) {
    const parent = descend(obj, keys.slice(0, -1));
    parent[keys[keys.length - 1]] = value;
  }

  while (i < src.length) {
    skipAll();
    if (i >= src.length) break;
    if (src.startsWith('[[', i)) {
      i += 2;
      const keys = parseKey();
      if (!src.startsWith(']]', i)) fail('expected ]]');
      i += 2;
      const parent = descend(root, keys.slice(0, -1));
      const last = keys[keys.length - 1];
      if (parent[last] === undefined) parent[last] = [];
      if (!Array.isArray(parent[last])) fail(`"${last}" is not an array of tables`);
      cur = {};
      parent[last].push(cur);
    } else if (src[i] === '[') {
      i++;
      const keys = parseKey();
      if (src[i] !== ']') fail('expected ]');
      i++;
      cur = descend(root, keys);
    } else {
      const keys = parseKey();
      if (src[i] !== '=') fail('expected =');
      i++; skipWs();
      setPath(cur, keys, parseValue());
    }
    skipWs(); skipComment();
    if (i < src.length && src[i] !== '\n') fail('expected end of line');
  }
  return root;
}

// ---------------------------------------------------------------------------
// Sources: uniform read access to a zip/jar or an unpacked folder.

function zipSource(buf) {
  const zip = openZip(buf);
  return {
    has: (p) => zip.has(p),
    hasPrefix: (prefix) => zip.list().some((e) => e.name.startsWith(prefix)),
    readText: (p) => zip.readText(p),
    read: (p) => zip.read(p),
  };
}

function dirSource(dir) {
  const full = (p) => join(dir, ...p.split('/'));
  return {
    has: (p) => existsSync(full(p)) && statSync(full(p)).isFile(),
    hasPrefix: (prefix) => existsSync(full(prefix)) && statSync(full(prefix)).isDirectory(),
    readText: (p) => (existsSync(full(p)) ? readFileSync(full(p), 'utf8').replace(/^﻿/, '') : null),
    read: (p) => (existsSync(full(p)) ? readFileSync(full(p)) : null),
  };
}

/** Deterministic SHA-1 of a folder: sorted relative paths + contents. */
export function hashDirectory(dir) {
  const h = new Sha1();
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) {
        h.update(relative(dir, p).split(sep).join('/') + '\0');
        h.update(readFileSync(p));
        h.update('\0');
      }
    }
  };
  walk(dir);
  return h.digestHex();
}

// JSON in mod metadata is often sloppy (comments, trailing commas, raw newlines).
function parseLooseJson(text) {
  try { return JSON.parse(text); } catch { /* fall through */ }
  let out = '', inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (c === '\\') { out += c + (text[++i] ?? ''); continue; }
      if (c === '"') inStr = false;
      out += c === '\n' ? '\\n' : c === '\t' ? '\\t' : c;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n'; continue; }
    if (c === '/' && text[i + 1] === '*') { const e = text.indexOf('*/', i + 2); i = e < 0 ? text.length : e + 1; continue; }
    out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

// ---------------------------------------------------------------------------
// Loader-specific parsers. Each returns a partial normalized record.

const dep = (id, range, mandatory, extra = {}) => ({
  id, range: range ?? '*', mandatory, platform: isPlatformId(id), ...extra,
});

/** Fabric dependency map: { id: "range" | ["r1", "r2"] }. */
function fabricDeps(map, mandatory, kind) {
  return Object.entries(map ?? {}).map(([id, r]) => dep(id, r, mandatory, { kind }));
}

function parseFabric(json) {
  const depends = [
    ...fabricDeps(json.depends, true, 'depends'),
    ...fabricDeps(json.recommends, false, 'recommends'),
    ...fabricDeps(json.suggests, false, 'suggests'),
  ];
  const mc = depends.find((d) => d.id === 'minecraft');
  return {
    loader: 'fabric',
    id: json.id ?? null,
    name: json.name ?? json.id ?? null,
    version: json.version != null ? String(json.version) : null,
    minecraft: mc ? mc.range : null,
    depends,
    breaks: fabricDeps(json.breaks, true, 'breaks'),
    conflicts: fabricDeps(json.conflicts, false, 'conflicts'),
    provides: (json.provides ?? []).map(String),
    nestedJars: (json.jars ?? []).map((j) => j?.file).filter(Boolean),
  };
}

/** Quilt version specifier: string | array (OR) | {any:[...]} | {all:[...]}. */
function quiltRange(v) {
  if (v == null) return '*';
  if (typeof v === 'string' || Array.isArray(v)) return Array.isArray(v) ? v.map(quiltRange).flat() : v;
  if (v.any) return v.any.map(quiltRange).flat();
  if (v.all) return v.all.map(quiltRange).flat().join(' ');
  return '*';
}
function quiltDeps(list, mandatory, kind) {
  const out = [];
  for (const d of list ?? []) {
    if (typeof d === 'string') out.push(dep(d, '*', mandatory, { kind }));
    else if (Array.isArray(d)) out.push(...quiltDeps(d, false, kind)); // array = any-of; approximate as optional
    else if (d && d.id) {
      // Quilt ids may be "maven.group:id"; the mod id is the part after ':'.
      const id = d.id.includes(':') ? d.id.split(':').pop() : d.id;
      out.push(dep(id, quiltRange(d.versions), mandatory && !d.optional, { kind }));
    }
  }
  return out;
}

function parseQuilt(json) {
  const q = json.quilt_loader ?? {};
  const depends = quiltDeps(q.depends, true, 'depends');
  const mc = depends.find((d) => d.id === 'minecraft');
  return {
    loader: 'quilt',
    id: q.id ?? null,
    name: q.metadata?.name ?? q.id ?? null,
    version: q.version != null ? String(q.version) : null,
    minecraft: mc ? mc.range : null,
    depends,
    breaks: quiltDeps(q.breaks, true, 'breaks'),
    conflicts: [],
    provides: (q.provides ?? []).map((p) => (typeof p === 'string' ? p : p.id)).filter(Boolean),
    nestedJars: (q.jars ?? []).map((j) => (typeof j === 'string' ? j : j?.file)).filter(Boolean),
  };
}

function readManifest(src) {
  const text = src.readText('META-INF/MANIFEST.MF');
  const out = {};
  if (!text) return out;
  // Continuation lines start with a single space.
  for (const line of text.replace(/\r?\n /g, '').split(/\r?\n/)) {
    const m = /^([^:]+):\s*(.*)$/.exec(line);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

function parseForgeToml(toml, loader, src) {
  const manifest = readManifest(src);
  const mods = toml.mods ?? [];
  const primary = mods[0] ?? {};
  // "${file.jarVersion}" is substituted from the jar manifest at load time.
  const resolve = (v) => (v === '${file.jarVersion}' ? manifest['Implementation-Version'] ?? null : v ?? null);
  const depsTable = toml.dependencies ?? {};
  const depends = [], breaks = [], conflicts = [];
  for (const m of mods) {
    for (const d of depsTable[m.modId] ?? []) {
      if (!d.modId) continue;
      const range = d.versionRange ?? '*';
      // NeoForge: type = required|optional|incompatible|discouraged; Forge: mandatory = bool
      const type = String(d.type ?? (d.mandatory === false ? 'optional' : 'required')).toLowerCase();
      if (type === 'incompatible') breaks.push(dep(d.modId, range, true, { kind: 'incompatible', side: d.side }));
      else if (type === 'discouraged') conflicts.push(dep(d.modId, range, false, { kind: 'discouraged', side: d.side }));
      else depends.push(dep(d.modId, range, type === 'required', { kind: type, side: d.side, for: m.modId }));
    }
  }
  const mc = depends.find((d) => d.id === 'minecraft');
  return {
    loader,
    id: primary.modId ?? null,
    name: primary.displayName ?? primary.modId ?? null,
    version: resolve(primary.version),
    minecraft: mc ? mc.range : null,
    loaderVersion: toml.loaderVersion ?? null,
    depends,
    breaks,
    conflicts,
    // Additional [[mods]] in the same jar act as provided ids.
    provides: mods.slice(1).map((m) => m.modId).filter(Boolean),
    providedVersions: Object.fromEntries(mods.slice(1).map((m) => [m.modId, resolve(m.version)])),
    nestedJars: jarJarPaths(src),
  };
}

/** Forge/NeoForge jar-in-jar: META-INF/jarjar/metadata.json. */
function jarJarPaths(src) {
  const text = src.readText('META-INF/jarjar/metadata.json');
  if (!text) return [];
  try { return (parseLooseJson(text).jars ?? []).map((j) => j.path).filter(Boolean); } catch { return []; }
}

function parseMcmodInfo(json) {
  const list = Array.isArray(json) ? json : json.modList ?? json.modlist ?? [];
  const m = list[0] ?? {};
  const depIds = new Set([...(m.requiredMods ?? []), ...(m.dependencies ?? [])]);
  // Legacy entries may be "modid@[1.0,)".
  const depends = [...depIds].map((s) => {
    const [id, range] = String(s).split('@');
    return dep(id, range ?? '*', true, { kind: 'required' });
  });
  return {
    loader: 'legacy-forge',
    id: m.modid ?? null,
    name: m.name ?? m.modid ?? null,
    version: m.version != null ? String(m.version) : null,
    minecraft: m.mcversion ? String(m.mcversion) : null,
    depends,
    breaks: [],
    conflicts: [],
    provides: list.slice(1).map((x) => x.modid).filter(Boolean),
    nestedJars: [],
  };
}

/** pack.mcmeta: pack_format plus optional supported_formats / min_format / max_format. */
function parsePackMeta(text) {
  const json = parseLooseJson(text);
  const pack = json.pack ?? {};
  const major = (v) => (Array.isArray(v) ? v[0] : v);
  let supported = null;
  const sf = pack.supported_formats;
  if (typeof sf === 'number') supported = [sf, sf];
  else if (Array.isArray(sf) && sf.length === 2) supported = [sf[0], sf[1]];
  else if (sf && typeof sf === 'object') supported = [sf.min_inclusive, sf.max_inclusive];
  // 1.21.9+ format: min_format / max_format (int or [major, minor]).
  if (pack.min_format != null || pack.max_format != null) {
    supported = [major(pack.min_format ?? pack.pack_format), major(pack.max_format ?? pack.pack_format)];
  }
  const packFormat = pack.pack_format ?? (pack.min_format != null ? major(pack.min_format) : null);
  const description = typeof pack.description === 'string' ? pack.description : pack.description?.text ?? null;
  return { packFormat: packFormat ?? null, supportedFormats: supported, description };
}

// ---------------------------------------------------------------------------

function emptyRecord(file) {
  return {
    file, kind: null, loader: null, id: null, name: null, version: null, minecraft: null,
    depends: [], conflicts: [], breaks: [], provides: [], bundled: [],
    packFormat: null, supportedFormats: null, sha1: null, variants: [], errors: [],
  };
}

const MOD_PARSERS = [
  ['fabric.mod.json', 'fabric', (t) => parseFabric(parseLooseJson(t))],
  ['quilt.mod.json', 'quilt', (t) => parseQuilt(parseLooseJson(t))],
  ['META-INF/neoforge.mods.toml', 'neoforge', (t, src) => parseForgeToml(parseToml(t), 'neoforge', src)],
  ['META-INF/mods.toml', 'forge', (t, src) => parseForgeToml(parseToml(t), 'forge', src)],
  ['mcmod.info', 'legacy-forge', (t) => parseMcmodInfo(parseLooseJson(t))],
];

/**
 * Parse metadata from a source (zip or dir). `hint` is the folder kind the
 * file was found in ('mods'|'datapacks'|'resourcepacks'|null) and only breaks
 * ties when a pack contains both data/ and assets/.
 */
function parseSource(src, file, hint, depth) {
  const rec = emptyRecord(file);

  // Mod metadata: collect every loader variant (multi-loader jars exist).
  for (const [path, loader, parse] of MOD_PARSERS) {
    const text = src.readText(path);
    if (text == null) continue;
    try {
      const v = parse(text, src);
      v.bundled = depth < 2 ? readNested(src, v.nestedJars, depth) : [];
      delete v.nestedJars;
      rec.variants.push(v);
    } catch (e) {
      rec.errors.push(`${path}: ${e.message}`);
      if (!rec.loader) rec.loader = loader;
    }
  }
  if (rec.variants.length) {
    // The first variant is primary; analyze() may switch to the target loader's variant.
    Object.assign(rec, rec.variants[0], { kind: 'mod' });
    return rec;
  }
  if (rec.errors.length) { rec.kind = 'mod'; return rec; }

  // Packs.
  const meta = src.readText('pack.mcmeta');
  if (meta != null) {
    try { Object.assign(rec, parsePackMeta(meta)); } catch (e) { rec.errors.push(`pack.mcmeta: ${e.message}`); }
    const hasData = src.hasPrefix('data/'), hasAssets = src.hasPrefix('assets/');
    if (hasData && hasAssets) rec.kind = hint === 'resourcepacks' ? 'resourcepack' : 'datapack';
    else if (hasData) rec.kind = 'datapack';
    else if (hasAssets) rec.kind = 'resourcepack';
    else rec.kind = hint === 'datapacks' ? 'datapack' : 'resourcepack';
    rec.id = basename(file).replace(/\.(zip|jar)$/i, '');
    rec.name = rec.description ?? rec.id;
    delete rec.description;
    return rec;
  }
  rec.kind = 'unknown';
  return rec;
}

/** Parse jar-in-jar entries into {id, version, provides, loader} (best effort). */
function readNested(src, paths, depth) {
  const out = [];
  for (const p of paths ?? []) {
    try {
      const buf = src.read(p);
      if (!buf) continue;
      const r = parseSource(zipSource(buf), p, 'mods', depth + 1);
      if (r.kind !== 'mod' || !r.id) continue;
      out.push({ id: r.id, version: r.version, provides: r.provides, path: p });
      for (const b of r.bundled) out.push(b); // flatten deeper nesting
    } catch { /* unreadable nested jar: ignore */ }
  }
  return out;
}

/**
 * Parse a jar/zip file or a pack folder.
 * @param {string} path absolute path on disk
 * @param {{hint?: string, displayPath?: string}} [opts]
 */
export function parseFile(path, opts = {}) {
  const file = opts.displayPath ?? basename(path);
  let st;
  try { st = statSync(path); } catch (e) { const r = emptyRecord(file); r.kind = 'unknown'; r.errors.push(e.message); return r; }
  if (st.isDirectory()) {
    const rec = parseSource(dirSource(path), file, opts.hint ?? null, 0);
    rec.sha1 = hashDirectory(path);
    return rec;
  }
  const buf = readFileSync(path);
  return parseBuffer(buf, file, opts.hint ?? null);
}

/** Parse an in-memory jar/zip. */
export function parseBuffer(buf, file, hint = null) {
  let rec;
  try {
    rec = parseSource(zipSource(buf), file, hint, 0);
  } catch (e) {
    rec = emptyRecord(file);
    rec.kind = 'unknown';
    rec.errors.push(e.message);
  }
  rec.sha1 = sha1(buf);
  return rec;
}
