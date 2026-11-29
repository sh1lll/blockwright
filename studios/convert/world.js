// World scanner: walks every dimension's region/, entities/ and poi/ folders
// and aggregates chunk statistics. Streams one region file at a time and one
// chunk at a time, so memory stays bounded by the largest region file.

import fs from 'node:fs';
import path from 'node:path';
import { readNbt } from '../version/nbt.js';
import { iterateRegion, regionCoords } from './region.js';
import { chunkInfo } from './chunk.js';

/**
 * Find dimension folders: { name, dir } where dir contains region/ (and maybe
 * entities/, poi/).
 */
export function findDimensions(worldDir) {
  const dims = [];
  const add = (name, dir) => {
    if (['region', 'entities', 'poi'].some((s) => isDir(path.join(dir, s)))) dims.push({ name, dir });
  };
  add('minecraft:overworld', worldDir);
  add('minecraft:the_nether', path.join(worldDir, 'DIM-1'));
  add('minecraft:the_end', path.join(worldDir, 'DIM1'));
  const custom = path.join(worldDir, 'dimensions');
  for (const ns of listDirs(custom)) {
    for (const id of listDirs(path.join(custom, ns))) {
      const dir = path.join(custom, ns, id);
      // Vanilla overworld/nether/end already live at the legacy paths above.
      if (dims.some((d) => d.name === `${ns}:${id}`)) continue;
      add(`${ns}:${id}`, dir);
    }
  }
  return dims;
}

function isDir(p) { try { return fs.statSync(p).isDirectory(); } catch { return false; } }
function listDirs(p) {
  try { return fs.readdirSync(p, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort(); }
  catch { return []; }
}
function regionFiles(dir) {
  try {
    return fs.readdirSync(dir).filter((f) => regionCoords(f) && f.endsWith('.mca')).sort()
      .map((f) => path.join(dir, f));
  } catch { return []; }
}

function inc(obj, key, n = 1) { obj[key] = (obj[key] ?? 0) + n; }
/** Sort a counts object by descending count (stable output for JSON/UI). */
function sorted(obj) {
  return Object.fromEntries(Object.entries(obj).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)));
}

function emptyDimStats(name, dir) {
  return {
    name,
    dir,
    regionFiles: 0,
    emptyRegionFiles: 0,   // 0-byte .mca placeholders (vanilla creates many)
    chunkCount: 0,
    formats: {},           // 'anvil118' | 'legacy' -> chunk count
    dataVersions: {},      // DataVersion -> chunk count
    statuses: {},          // chunk Status -> chunk count
    blocks: {},            // block id -> block count
    biomes: {},            // biome id -> 4x4x4 cell count
    blockEntities: {},     // block entity id -> count
    entities: {},          // entity id -> count (entities/*.mca + inline legacy/proto entities)
    entityRegionFiles: 0,
    entityChunkCount: 0,
    poiRegionFiles: 0,
    poiChunkCount: 0,
    poi: {},               // POI type -> count
    unreadable: [],        // { file, x, z, kind, reason }
  };
}

/**
 * Scan a Java world folder.
 * @param {string} dir  world folder (contains level.dat / region/)
 * @param {{onProgress?: (p: {dimension, kind, file, index, total}) => void, decode?: boolean}} [opts]
 * @returns {{dir, dimensions: Object<string, DimStats>, totals: {regionFiles, chunkCount, unreadable}}}
 */
export function scanWorld(dir, { onProgress, decode = true } = {}) {
  const result = { dir: path.resolve(dir), dimensions: {}, totals: { regionFiles: 0, chunkCount: 0, unreadable: 0 } };

  // Collect the job list first so progress can report totals.
  const jobs = [];
  for (const dim of findDimensions(dir)) {
    result.dimensions[dim.name] = emptyDimStats(dim.name, dim.dir);
    for (const kind of ['region', 'entities', 'poi']) {
      for (const file of regionFiles(path.join(dim.dir, kind))) jobs.push({ dim: dim.name, kind, file });
    }
  }

  jobs.forEach((job, index) => {
    onProgress?.({ dimension: job.dim, kind: job.kind, file: job.file, index, total: jobs.length });
    const s = result.dimensions[job.dim];
    if (job.kind === 'region') {
      s.regionFiles++;
      try { if (fs.statSync(job.file).size === 0) s.emptyRegionFiles++; } catch { /* reported below */ }
    }
    else if (job.kind === 'entities') s.entityRegionFiles++;
    else s.poiRegionFiles++;
    const rel = path.relative(dir, job.file);
    const bad = (x, z, reason) => s.unreadable.push({ file: rel, x, z, kind: job.kind, reason });

    let iter;
    try { iter = iterateRegion(job.file); } catch (e) { bad(null, null, e.message); return; }
    try {
      for (const entry of iter) {
        if (entry.error) { bad(entry.x, entry.z, `${entry.error.name === 'UnsupportedError' ? 'unsupported: ' : ''}${entry.error.message}`); continue; }
        let root;
        try { root = readNbt(entry.data).value; } catch (e) { bad(entry.x, entry.z, `NBT: ${e.message}`); continue; }
        if (root == null || typeof root !== 'object') { bad(entry.x, entry.z, 'chunk root is not a compound'); continue; }
        try {
          if (job.kind === 'region') addTerrainChunk(s, root, decode, (reason) => bad(entry.x, entry.z, reason));
          else if (job.kind === 'entities') addEntityChunk(s, root);
          else addPoiChunk(s, root);
        } catch (e) { bad(entry.x, entry.z, e.message); }
      }
    } catch (e) {
      bad(null, null, e.message); // header-level failure (e.g. truncated file)
    }
  });

  for (const s of Object.values(result.dimensions)) {
    for (const k of ['dataVersions', 'statuses', 'blocks', 'biomes', 'blockEntities', 'entities', 'poi']) s[k] = sorted(s[k]);
    result.totals.regionFiles += s.regionFiles;
    result.totals.chunkCount += s.chunkCount;
    result.totals.unreadable += s.unreadable.length;
  }
  return result;
}

function addTerrainChunk(s, root, decode, bad) {
  const info = chunkInfo(root, { decode });
  s.chunkCount++;
  inc(s.formats, info.format);
  inc(s.dataVersions, String(info.dataVersion ?? 'unknown'));
  if (info.status != null) inc(s.statuses, String(info.status));
  for (const [id, n] of info.blockCounts) inc(s.blocks, id, n);
  for (const [id, n] of info.biomeCounts) inc(s.biomes, id, n);
  for (const be of info.blockEntities) inc(s.blockEntities, be.id ?? 'unknown');
  for (const e of info.entities ?? []) inc(s.entities, e.id ?? 'unknown');
  if (info.errors.length) bad(info.errors.join('; '));
}

function addEntityChunk(s, root) {
  s.entityChunkCount++;
  // 1.17+: { DataVersion, Position: int[2], Entities: [ { id, Passengers?: [...] } ] }
  const walk = (list) => {
    for (const e of list ?? []) {
      inc(s.entities, e?.id ?? 'unknown');
      if (Array.isArray(e?.Passengers)) walk(e.Passengers);
    }
  };
  walk(root.Entities);
}

function addPoiChunk(s, root) {
  s.poiChunkCount++;
  // { DataVersion, Sections: { "<y>": { Valid, Records: [ { type, pos, free_tickets } ] } } }
  for (const sec of Object.values(root.Sections ?? {})) {
    for (const rec of sec?.Records ?? []) inc(s.poi, rec?.type ?? 'unknown');
  }
}
