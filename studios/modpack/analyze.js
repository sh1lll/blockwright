// Folder scanning, conflict/dependency analysis and reproducible profiles.
import { readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { parseFile, isPlatformId } from './metadata.js';
import { satisfies, compareVersions, versionsMentioned, UNKNOWN } from './versions.js';
import { sha1 } from './hash.js';

// ---------------------------------------------------------------------------
// pack_format table. `verified: false` rows are from memory of recent
// releases and should be double-checked; issues derived from them are
// downgraded to 'info'.

export const PACK_FORMATS = [
  { versions: ['1.16.2', '1.16.3', '1.16.4', '1.16.5'], resource: 6, data: 6, verified: true },
  { versions: ['1.17', '1.17.1'], resource: 7, data: 7, verified: true },
  { versions: ['1.18', '1.18.1'], resource: 8, data: 8, verified: true },
  { versions: ['1.18.2'], resource: 8, data: 9, verified: true },
  { versions: ['1.19', '1.19.1', '1.19.2'], resource: 9, data: 10, verified: true },
  { versions: ['1.19.3'], resource: 12, data: 10, verified: true },
  { versions: ['1.19.4'], resource: 13, data: 12, verified: true },
  { versions: ['1.20', '1.20.1'], resource: 15, data: 15, verified: true },
  { versions: ['1.20.2'], resource: 18, data: 18, verified: true },
  { versions: ['1.20.3', '1.20.4'], resource: 22, data: 26, verified: true },
  { versions: ['1.20.5', '1.20.6'], resource: 32, data: 41, verified: true },
  { versions: ['1.21', '1.21.1'], resource: 34, data: 48, verified: true },
  { versions: ['1.21.2', '1.21.3'], resource: 42, data: 57, verified: true },
  { versions: ['1.21.4'], resource: 46, data: 61, verified: true },
  { versions: ['1.21.5'], resource: 55, data: 71, verified: true },
  { versions: ['1.21.6'], resource: 63, data: 80, verified: false },
  { versions: ['1.21.7', '1.21.8'], resource: 64, data: 81, verified: false },
  { versions: ['1.21.9', '1.21.10'], resource: 69, data: 88, verified: false },
];
const KNOWN_MC = PACK_FORMATS.flatMap((r) => r.versions);

/** { resource, data, verified } for a Minecraft version, or null if not in the table. */
export function packFormatFor(mc) {
  const row = PACK_FORMATS.find((r) => r.versions.includes(String(mc)));
  return row ? { resource: row.resource, data: row.data, verified: row.verified } : null;
}

// ---------------------------------------------------------------------------
// Scanning

// Locale-independent string order (profiles must be byte-identical everywhere).
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const toPosix = (p) => p.split(sep).join('/');
const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const list = (d) => (isDir(d) ? readdirSync(d).sort() : []);

/**
 * Find mods, datapacks and resource packs in a modpack/instance folder.
 * Accepts: an instance root (mods/, datapacks/, resourcepacks/, saves/<w>/datapacks/),
 * a MultiMC/Prism instance (.minecraft/ or minecraft/ inside), or a flat folder of jars.
 * Returns parsed metadata records sorted by file path (paths relative to `dir`).
 */
export function scanFolder(dir) {
  if (!isDir(dir)) throw new Error(`Not a directory: ${dir}`);
  let root = dir;
  for (const sub of ['.minecraft', 'minecraft']) {
    if (isDir(join(dir, sub, 'mods')) || isDir(join(dir, sub, 'resourcepacks'))) { root = join(dir, sub); break; }
  }
  const found = []; // [absPath, hint]
  const addPacks = (folder, hint) => {
    for (const name of list(folder)) {
      const p = join(folder, name);
      if (/\.zip$/i.test(name) || (isDir(p) && existsSync(join(p, 'pack.mcmeta')))) found.push([p, hint]);
    }
  };

  if (isDir(join(root, 'mods'))) {
    for (const name of list(join(root, 'mods'))) if (/\.jar$/i.test(name)) found.push([join(root, 'mods', name), 'mods']);
  }
  addPacks(join(root, 'datapacks'), 'datapacks');
  addPacks(join(root, 'resourcepacks'), 'resourcepacks');
  for (const world of list(join(root, 'saves'))) addPacks(join(root, 'saves', world, 'datapacks'), 'datapacks');

  // Flat folder: jars (and zips classified by content) directly inside.
  if (!found.length) {
    for (const name of list(root)) {
      const p = join(root, name);
      if (/\.jar$/i.test(name)) found.push([p, 'mods']);
      else if (/\.zip$/i.test(name)) found.push([p, null]);
    }
  }

  return found
    .map(([p, hint]) => parseFile(p, { hint, displayPath: toPosix(relative(dir, p)) }))
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

// ---------------------------------------------------------------------------
// Target inference

const FABRIC_FAMILY = new Set(['fabric', 'quilt']);
const FORGE_FAMILY = new Set(['forge', 'neoforge', 'legacy-forge']);

/** Pick the loader that can run the most mods. */
export function inferLoader(mods) {
  const counts = {};
  for (const m of mods) for (const v of variantsOf(m)) if (v.loader) counts[v.loader] = (counts[v.loader] ?? 0) + 1;
  const fam = (set) => Object.entries(counts).filter(([l]) => set.has(l)).reduce((n, [, c]) => n + c, 0);
  const fabric = fam(FABRIC_FAMILY), forge = fam(FORGE_FAMILY);
  if (!fabric && !forge) return null;
  if (fabric >= forge) return counts.quilt ? 'quilt' : 'fabric'; // Quilt also runs Fabric mods
  if (counts.neoforge) return 'neoforge';
  return counts.forge ? 'forge' : 'legacy-forge';
}

/** Pick the Minecraft version satisfying the most mods (ties: most explicitly mentioned, then newest). */
export function inferMinecraft(entries) {
  const mods = entries.filter((e) => e.kind === 'mod' && e.minecraft != null);
  if (mods.length) {
    const mentions = {};
    for (const m of mods) for (const v of versionsMentioned(m.minecraft)) mentions[v] = (mentions[v] ?? 0) + 1;
    const candidates = [...new Set([...KNOWN_MC, ...Object.keys(mentions)])];
    let best = null;
    for (const c of candidates) {
      const score = mods.filter((m) => mcSatisfies(c, m) === true).length;
      const key = [score, mentions[c] ?? 0];
      if (!best || key[0] > best.key[0] || (key[0] === best.key[0] && key[1] > best.key[1]) ||
          (key[0] === best.key[0] && key[1] === best.key[1] && compareVersions(c, best.v) > 0)) {
        best = { v: c, key };
      }
    }
    if (best && best.key[0] > 0) return best.v;
  }
  // No usable mod ranges: fall back to the most common pack_format.
  const votes = {};
  for (const e of entries) {
    if (e.packFormat == null || (e.kind !== 'datapack' && e.kind !== 'resourcepack')) continue;
    const field = e.kind === 'datapack' ? 'data' : 'resource';
    const rows = PACK_FORMATS.filter((r) => r[field] === e.packFormat);
    const row = rows[rows.length - 1];
    if (row) { const v = row.versions[row.versions.length - 1]; votes[v] = (votes[v] ?? 0) + 1; }
  }
  const top = Object.entries(votes).sort((a, b) => b[1] - a[1] || compareVersions(b[0], a[0]))[0];
  return top ? top[0] : null;
}

// ---------------------------------------------------------------------------
// Analysis helpers

function variantsOf(e) { return e.variants?.length ? e.variants : [e]; }

function mcSatisfies(mc, mod) {
  // mcmod.info "mcversion" is an exact version, not a Maven soft requirement.
  const style = mod.loader === 'legacy-forge' && !/^[[(]/.test(mod.minecraft) ? 'fabric' : 'auto';
  return satisfies(mc, mod.minecraft, style);
}

/** Can a mod built for `modLoader` run on `target`? true | false | 'partial'. */
function loaderCompatible(modLoader, target, mc) {
  if (!target || !modLoader || modLoader === target) return true;
  if (target === 'quilt' && modLoader === 'fabric') return true;
  if (target === 'neoforge' && modLoader === 'forge') {
    // NeoForge still read Forge's mods.toml up to 1.20.4; 1.20.1 NeoForge is a Forge fork.
    const c = mc ? compareVersions(mc, '1.20.4') : null;
    return c != null && c <= 0 ? 'partial' : false;
  }
  if (target === 'forge' && modLoader === 'legacy-forge') {
    const c = mc ? compareVersions(mc, '1.13') : null;
    return c != null && c < 0;
  }
  return false;
}

/** Choose the metadata variant matching the target loader (multi-loader jars). */
function selectVariant(e, loader, mc) {
  if (!e.variants?.length) return e;
  const v = e.variants.find((x) => x.loader === loader) ??
    e.variants.find((x) => loaderCompatible(x.loader, loader, mc) === true) ?? e.variants[0];
  return { ...e, ...v };
}

const SEVERITY_RANK = { error: 0, warning: 1, info: 2 };
const fmtRange = (r) => (Array.isArray(r) ? r.join(' || ') : String(r));

/**
 * Analyze parsed entries against a target.
 * @param {object[]} entries records from scanFolder()/parseFile()
 * @param {{minecraft?: string, loader?: string}} [target]
 * @returns {{target, summary, issues, profile}}
 */
export function analyze(entries, target = {}) {
  const issues = [];
  const issue = (severity, code, message, files) =>
    issues.push({ severity, code, message, files: [...new Set(files)].sort() });

  const rawMods = entries.filter((e) => e.kind === 'mod');
  const loader = target.loader ?? inferLoader(rawMods);
  const minecraft = target.minecraft ?? inferMinecraft(entries.map((e) => (e.kind === 'mod' ? selectVariant(e, loader, null) : e)));
  const inferred = { minecraft: target.minecraft == null, loader: target.loader == null };
  if (inferred.minecraft || inferred.loader) {
    issue('info', 'TARGET_INFERRED',
      `Target inferred from contents: minecraft=${minecraft ?? '?'}, loader=${loader ?? '?'}`, []);
  }

  const mods = rawMods.map((e) => selectVariant(e, loader, minecraft));
  const depStyle = (m) => (m.loader === 'fabric' || m.loader === 'quilt' ? 'fabric' : 'auto');

  // Parse errors / unrecognized files.
  for (const e of entries) {
    for (const err of e.errors ?? []) issue('error', 'PARSE_ERROR', `Could not read metadata: ${err}`, [e.file]);
    if (e.kind === 'unknown' && !(e.errors ?? []).length) {
      issue('warning', 'UNRECOGNIZED_FILE', 'No mod, datapack or resource pack metadata found', [e.file]);
    }
  }

  // Index of everything that provides a mod id: id -> [{version, file, via}]
  const provided = new Map();
  const provide = (id, version, file, via) => {
    if (!id) return;
    if (!provided.has(id)) provided.set(id, []);
    provided.get(id).push({ version, file, via });
  };
  for (const m of mods) {
    provide(m.id, m.version, m.file, 'self');
    for (const p of m.provides ?? []) provide(p, m.providedVersions?.[p] ?? m.version, m.file, 'provides');
    for (const b of m.bundled ?? []) {
      provide(b.id, b.version, m.file, 'bundled');
      for (const p of b.provides ?? []) provide(p, b.version, m.file, 'bundled');
    }
  }

  // Duplicate mod ids across top-level files.
  const byId = new Map();
  for (const m of mods) if (m.id) byId.set(m.id, [...(byId.get(m.id) ?? []), m]);
  for (const [id, list] of byId) {
    if (list.length > 1) {
      issue('error', 'DUPLICATE_MOD', `Mod id "${id}" is present in ${list.length} files (versions: ${list.map((m) => m.version ?? '?').join(', ')})`, list.map((m) => m.file));
    }
  }

  // Loaders.
  const loadersPresent = [...new Set(mods.map((m) => m.loader).filter(Boolean))].sort();
  if (loadersPresent.length > 1) {
    issue('warning', 'MIXED_LOADERS', `Mods target multiple loaders: ${loadersPresent.join(', ')}`,
      mods.filter((m) => m.loader !== loader).map((m) => m.file));
  }
  for (const m of mods) {
    const ok = loaderCompatible(m.loader, loader, minecraft);
    if (ok === false) issue('error', 'LOADER_MISMATCH', `${m.id ?? m.file} is a ${m.loader} mod; target loader is ${loader}`, [m.file]);
    else if (ok === 'partial') issue('warning', 'LOADER_MISMATCH', `${m.id ?? m.file} is a ${m.loader} mod; it may load on ${loader} ${minecraft} but is not guaranteed`, [m.file]);
  }

  // Minecraft version compatibility.
  for (const m of mods) {
    if (m.minecraft == null || !minecraft) continue;
    const r = mcSatisfies(minecraft, m);
    if (r === false) issue('error', 'MC_INCOMPATIBLE', `${m.id} requires minecraft ${fmtRange(m.minecraft)}; target is ${minecraft}`, [m.file]);
    else if (r === UNKNOWN) issue('info', 'MC_UNVERIFIED', `Could not check ${m.id}'s minecraft range "${fmtRange(m.minecraft)}" against ${minecraft}`, [m.file]);
  }

  // Dependencies.
  for (const m of mods) {
    for (const d of m.depends ?? []) {
      if (d.platform || isPlatformId(d.id) || d.id === m.id) continue;
      const providers = provided.get(d.id) ?? [];
      if (!providers.length) {
        if (d.mandatory) issue('error', 'MISSING_DEPENDENCY', `${m.id} requires ${d.id} ${fmtRange(d.range)} which is not installed`, [m.file]);
        else if (d.kind === 'recommends') issue('info', 'MISSING_RECOMMENDED', `${m.id} recommends ${d.id} ${fmtRange(d.range)}`, [m.file]);
        continue;
      }
      const results = providers.map((p) => satisfies(p.version, d.range, depStyle(m)));
      if (results.includes(true)) continue;
      const files = [m.file, ...providers.map((p) => p.file)];
      const have = providers.map((p) => p.version ?? '?').join(', ');
      if (results.includes(UNKNOWN)) {
        issue('info', 'VERSION_UNVERIFIED', `Could not verify ${m.id} → ${d.id} ${fmtRange(d.range)} (installed: ${have})`, files);
      } else {
        // Forge/NeoForge reject a present-but-wrong optional dep too; Fabric only warns for recommends.
        const sev = d.mandatory || FORGE_FAMILY.has(m.loader) ? 'error' : 'warning';
        issue(sev, 'VERSION_MISMATCH', `${m.id} needs ${d.id} ${fmtRange(d.range)} but ${have} is installed`, files);
      }
    }

    // Declared incompatibilities that are present.
    for (const [list, sevOn, code] of [[m.breaks, 'error', 'BREAKS'], [m.conflicts, 'warning', 'CONFLICTS']]) {
      for (const d of list ?? []) {
        if (d.id === m.id) continue;
        for (const p of provided.get(d.id) ?? []) {
          if (p.file === m.file) continue;
          const r = satisfies(p.version, d.range, depStyle(m));
          if (r === false) continue;
          const verb = code === 'BREAKS' ? 'is incompatible with' : 'conflicts with';
          issue(r === true ? sevOn : 'warning', code,
            `${m.id} ${verb} ${d.id} ${fmtRange(d.range)} (installed: ${p.version ?? '?'}${r === UNKNOWN ? ', version unverified' : ''})`,
            [m.file, p.file]);
        }
      }
    }
  }

  // Pack formats.
  const fmt = minecraft ? packFormatFor(minecraft) : null;
  for (const e of entries) {
    if (e.kind !== 'datapack' && e.kind !== 'resourcepack') continue;
    const field = e.kind === 'datapack' ? 'data' : 'resource';
    if (e.packFormat == null) { issue('warning', 'PACK_FORMAT_MISSING', `${e.kind} has no pack_format`, [e.file]); continue; }
    if (!minecraft) continue;
    if (!fmt) { issue('info', 'PACK_FORMAT_UNKNOWN', `No pack_format table entry for minecraft ${minecraft}; cannot check ${e.kind}`, [e.file]); continue; }
    const want = fmt[field];
    const [lo, hi] = e.supportedFormats ?? [e.packFormat, e.packFormat];
    if (want >= lo && want <= hi) continue;
    const declared = e.supportedFormats ? `${lo}-${hi}` : `${e.packFormat}`;
    issue(fmt.verified ? 'warning' : 'info', 'PACK_FORMAT_MISMATCH',
      `${e.kind} declares pack_format ${declared}; minecraft ${minecraft} expects ${want}${fmt.verified ? '' : ' (unverified table entry)'}`, [e.file]);
  }

  issues.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
    cmpStr(a.code, b.code) || cmpStr(a.message, b.message));

  const summary = {
    mods: mods.length,
    datapacks: entries.filter((e) => e.kind === 'datapack').length,
    resourcepacks: entries.filter((e) => e.kind === 'resourcepack').length,
    unknown: entries.filter((e) => e.kind === 'unknown').length,
    errors: issues.filter((i) => i.severity === 'error').length,
    warnings: issues.filter((i) => i.severity === 'warning').length,
    infos: issues.filter((i) => i.severity === 'info').length,
  };

  return { target: { minecraft, loader, inferred }, summary, issues, profile: buildProfile(entries, mods, minecraft, loader) };
}

/** Reproducible profile: stable ordering, content hashes, and an overall fingerprint. */
export function buildProfile(entries, mods, minecraft, loader) {
  const cmp = (a, b) => cmpStr((a.id ?? ''), b.id ?? '') || cmpStr(a.file, b.file);
  const packs = (kind) => entries.filter((e) => e.kind === kind)
    .map((e) => ({ id: e.id, file: e.file, packFormat: e.packFormat, sha1: e.sha1 })).sort(cmp);
  const body = {
    schema: 'blockwright.modpack-profile/1',
    minecraft: minecraft ?? null,
    loader: loader ?? null,
    mods: mods.map((m) => ({ id: m.id, version: m.version, loader: m.loader, file: m.file, sha1: m.sha1 })).sort(cmp),
    datapacks: packs('datapack'),
    resourcepacks: packs('resourcepack'),
    other: entries.filter((e) => e.kind === 'unknown').map((e) => ({ file: e.file, sha1: e.sha1 }))
      .sort((a, b) => cmpStr(a.file, b.file)),
  };
  return { ...body, fingerprint: sha1(JSON.stringify(body)) };
}
