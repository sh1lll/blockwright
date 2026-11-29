// Version parsing and range matching for Fabric/Quilt (semver-ish) and
// Forge/NeoForge (Maven) ranges. Deliberately lenient: anything we cannot
// parse yields 'unknown' instead of a false negative.

export const UNKNOWN = 'unknown';

/**
 * Parse a version leniently: a numeric dotted core, optional "-prerelease",
 * optional "+build". "v1.2" and "1.20.1-0.5.3+mc1.20.1" are accepted.
 * Returns null when there is no numeric core (e.g. "23w31a", "${version}").
 */
export function parseVersion(v) {
  if (v == null) return null;
  const s = String(v).trim().replace(/^v(?=\d)/i, '');
  const m = /^(\d+(?:\.\d+)*)(?:-([^+]*))?(?:\+(.*))?$/.exec(s);
  if (!m) {
    // Last resort: a numeric core followed by junk without a separator ("1.2a").
    const loose = /^(\d+(?:\.\d+)+)([A-Za-z].*)?$/.exec(s); // needs a dot: rejects "23w31a"
    if (!loose) return null;
    return { core: loose[1].split('.').map(Number), pre: loose[2] ? [loose[2]] : null, raw: s };
  }
  return {
    core: m[1].split('.').map(Number),
    // "1.20-" (empty prerelease) is the lowest possible 1.20 version.
    pre: m[2] !== undefined ? m[2].split('.') : null,
    raw: s,
  };
}

function cmpIdent(a, b) {
  if (a === '' || b === '') return a === b ? 0 : a === '' ? -1 : 1; // "1.20-" floor
  const na = /^\d+$/.test(a), nb = /^\d+$/.test(b);
  if (na && nb) return Math.sign(Number(a) - Number(b));
  if (na !== nb) return na ? -1 : 1; // numeric identifiers sort before alphanumeric
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Compare two parsed versions (semver precedence, cores zero-padded). */
export function compareParsed(a, b) {
  const n = Math.max(a.core.length, b.core.length);
  for (let i = 0; i < n; i++) {
    const d = (a.core[i] ?? 0) - (b.core[i] ?? 0);
    if (d) return Math.sign(d);
  }
  if (!a.pre && !b.pre) return 0;
  if (!a.pre) return 1; // release > prerelease
  if (!b.pre) return -1;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    if (a.pre[i] === undefined) return -1;
    if (b.pre[i] === undefined) return 1;
    const c = cmpIdent(a.pre[i], b.pre[i]);
    if (c) return c;
  }
  return 0;
}

/** Compare two version strings; returns -1/0/1 or null if either is unparsable. */
export function compareVersions(a, b) {
  const pa = parseVersion(a), pb = parseVersion(b);
  return pa && pb ? compareParsed(pa, pb) : null;
}

// ---------------------------------------------------------------------------
// Fabric / Quilt style ranges

const OPS = ['>=', '<=', '>', '<', '=', '~', '^'];

/** Evaluate one predicate like ">=1.2", "~1.20", "1.20.x", "*". */
function evalPredicate(pv, rawVersion, pred) {
  if (pred === '*' || pred === '') return true;
  let op = '';
  for (const o of OPS) if (pred.startsWith(o)) { op = o; break; }
  let target = pred.slice(op.length).trim();

  // Wildcards: "1.20.x", "1.20.X", "1.20.*" -> prefix match on the core.
  const wild = /^(\d+(?:\.\d+)*)\.[xX*]$/.exec(target);
  if (wild) {
    if (op && op !== '=') return UNKNOWN; // ">=1.20.x" is ambiguous; don't guess
    const prefix = wild[1].split('.').map(Number);
    return prefix.every((n, i) => (pv.core[i] ?? 0) === n);
  }

  const pt = parseVersion(target);
  if (!pt) {
    // Non-numeric targets (snapshots etc.): only plain equality can be checked.
    if (op === '' || op === '=') return target === rawVersion ? true : UNKNOWN;
    return UNKNOWN;
  }
  const c = compareParsed(pv, pt);
  switch (op) {
    case '>=': return c >= 0;
    case '<=': return c <= 0;
    case '>': return c > 0;
    case '<': return c < 0;
    case '':
    case '=': return c === 0;
    case '~': { // same major.minor, >= target
      const upper = { core: [pt.core[0], (pt.core[1] ?? 0) + 1], pre: [''] };
      return c >= 0 && compareParsed(pv, upper) < 0;
    }
    case '^': { // same major, >= target
      const upper = { core: [pt.core[0] + 1], pre: [''] };
      return c >= 0 && compareParsed(pv, upper) < 0;
    }
  }
  return UNKNOWN;
}

/** AND of space-separated predicates. true/false/'unknown'. */
function evalConjunction(pv, raw, str) {
  // Join operators separated from their version by a space: ">= 1.2" -> ">=1.2".
  const preds = str.trim().replace(/(>=|<=|>|<|=|~|\^)\s+/g, '$1').split(/\s+/).filter(Boolean);
  if (!preds.length) return true;
  let unknown = false;
  for (const p of preds) {
    const r = evalPredicate(pv, raw, p);
    if (r === false) return false;
    if (r === UNKNOWN) unknown = true;
  }
  return unknown ? UNKNOWN : true;
}

function satisfiesFabric(version, range) {
  const alternatives = (Array.isArray(range) ? range : [range])
    .flatMap((r) => String(r).split('||'));
  if (!alternatives.length) return true; // empty array: Fabric treats as "any"
  if (alternatives.some((a) => a.trim() === '*')) return true;
  const pv = parseVersion(version);
  if (!pv) {
    // Unparsable installed version: exact string equality is the only check.
    return alternatives.some((a) => a.trim() === String(version).trim()) ? true : UNKNOWN;
  }
  let unknown = false;
  for (const alt of alternatives) {
    const r = evalConjunction(pv, String(version), alt);
    if (r === true) return true;
    if (r === UNKNOWN) unknown = true;
  }
  return unknown ? UNKNOWN : false;
}

// ---------------------------------------------------------------------------
// Maven style ranges: "[1.20,1.21)", "[47,)", "(,1.20]", "[1.20.1]",
// unions "[1,2),[3,)". A bare version ("1.20.1") is a Maven *soft*
// requirement and matches anything, exactly as Forge's loader treats it.

function parseMavenRange(range) {
  const s = String(range).replace(/\s+/g, '');
  if (s === '' || s === '*') return { any: true };
  if (!/^[[(]/.test(s)) return { any: true, soft: s };
  const sets = [];
  const re = /([[(])([^\])]*)([\])])/g;
  let m, consumed = 0;
  while ((m = re.exec(s))) {
    const between = s.slice(consumed, m.index).replace(/,/g, '');
    if (between) return null; // garbage between groups
    consumed = re.lastIndex;
    const parts = m[2].split(',');
    if (parts.length === 1) {
      if (m[1] !== '[' || m[3] !== ']') return null; // "(1.0)" is invalid
      sets.push({ lo: parts[0], hi: parts[0], loInc: true, hiInc: true });
    } else if (parts.length === 2) {
      sets.push({ lo: parts[0] || null, hi: parts[1] || null, loInc: m[1] === '[', hiInc: m[3] === ']' });
    } else return null;
  }
  if (s.slice(consumed) || !sets.length) return null;
  return { sets };
}

// Maven (ComparableVersion-like): only well-known qualifiers sort *below* the
// release ("1.0-beta" < "1.0"); any other qualifier, notably a numeric one as
// in Forge's "1.20.1-4.2.0", sorts *above* it.
const MAVEN_PRE = /^(alpha|a|beta|b|milestone|m|rc|cr|pre|snapshot)[\d-]*$/i;
function mavenRank(p) { return !p.pre ? 0 : MAVEN_PRE.test(p.pre[0]) ? -1 : 1; }
function compareMaven(a, b) {
  const core = compareParsed({ core: a.core, pre: null }, { core: b.core, pre: null });
  if (core) return core;
  const ra = mavenRank(a), rb = mavenRank(b);
  if (ra !== rb) return Math.sign(ra - rb);
  return ra === 0 ? 0 : compareParsed(a, b);
}

function satisfiesMaven(version, range) {
  const parsed = parseMavenRange(range);
  if (!parsed) return UNKNOWN;
  if (parsed.any) return true;
  const pv = parseVersion(version);
  if (!pv) return UNKNOWN;
  let unknown = false;
  for (const r of parsed.sets) {
    let ok = true;
    for (const [bound, inc, dir] of [[r.lo, r.loInc, 1], [r.hi, r.hiInc, -1]]) {
      if (bound == null) continue;
      const pb = parseVersion(bound);
      if (!pb) { ok = UNKNOWN; break; }
      // Maven treats 1.20 and 1.20.0 as equal; prereleases sort below release.
      const c = compareMaven(pv, pb) * dir;
      if (c < 0 || (c === 0 && !inc)) { ok = false; break; }
    }
    if (ok === true) return true;
    if (ok === UNKNOWN) unknown = true;
  }
  return unknown ? UNKNOWN : false;
}

/** Guess the range style from its syntax. */
export function detectStyle(range) {
  if (Array.isArray(range)) return 'fabric';
  return /^\s*[[(]/.test(String(range ?? '')) ? 'maven' : 'fabric';
}

/**
 * Does `version` satisfy `range`?
 * @param {string} version
 * @param {string|string[]|null} range  null/undefined/'*' = any
 * @param {'fabric'|'quilt'|'semver'|'maven'|'forge'|'neoforge'|'auto'} [style='auto']
 * @returns {true|false|'unknown'}
 */
export function satisfies(version, range, style = 'auto') {
  if (range == null) return true;
  if (version == null || version === '') return UNKNOWN;
  let st = style === 'auto' ? detectStyle(range) : style;
  if (st === 'forge' || st === 'neoforge' || st === 'legacy-forge') st = 'maven';
  // Forge metadata occasionally uses fabric-style operators; fall back gracefully.
  if (st === 'maven' && !Array.isArray(range) && /^\s*[<>=~^]/.test(range)) st = 'fabric';
  return st === 'maven' ? satisfiesMaven(version, range) : satisfiesFabric(version, range);
}

/** Pull concrete version-looking tokens out of a range (used for inference). */
export function versionsMentioned(range) {
  const list = Array.isArray(range) ? range : [range ?? ''];
  const out = [];
  for (const r of list) for (const m of String(r).matchAll(/\d+\.\d+(?:\.\d+)?/g)) out.push(m[0]);
  return out;
}
