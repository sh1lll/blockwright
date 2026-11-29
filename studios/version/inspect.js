// World inspector for the Version & Conversion Studio.
//
// inspectWorld(path) reads a Java or Bedrock world's level.dat plus the folder
// layout around it and returns a JSON-safe object with a preservation `report`.
// Nothing in the world is modified; only level.dat is parsed (no chunk data).

import fs from 'node:fs';
import path from 'node:path';
import { readNbt, decompress } from './nbt.js';
import { dataVersionToRelease, MAX_KNOWN_DATA_VERSION } from './data-versions.js';

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Recursively convert NBT values into JSON-safe values (BigInt -> string). */
export function toJsonable(v) {
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof BigInt64Array) return Array.from(v, (x) => x.toString());
  if (ArrayBuffer.isView(v)) return Array.from(v);
  if (Array.isArray(v)) return v.map(toJsonable);
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) o[k] = toJsonable(x);
    return o;
  }
  return v;
}

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const listDir = (p) => { try { return fs.readdirSync(p, { withFileTypes: true }); } catch { return []; } };
const countFiles = (dir, re) => listDir(dir).filter((e) => e.isFile() && re.test(e.name)).length;
const num = (v) => (typeof v === 'bigint' ? Number(v) : v);
const bool = (v) => (v === undefined || v === null ? null : Boolean(num(v)));

const GAME_TYPES = { 0: 'survival', 1: 'creative', 2: 'adventure', 3: 'spectator', 5: 'default', 6: 'spectator' };
const DIFFICULTIES = { 0: 'peaceful', 1: 'easy', 2: 'normal', 3: 'hard' };

function gameTypeName(v, edition) {
  if (v === undefined || v === null) return null;
  const n = num(v);
  // Java uses 3 for spectator; Bedrock uses 6 (3 is unused there).
  if (edition === 'java' && n === 6) return `unknown(${n})`;
  return GAME_TYPES[n] ?? `unknown(${n})`;
}
function difficultyName(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'string') return v.replace(/^minecraft:/, '');
  return DIFFICULTIES[num(v)] ?? `unknown(${num(v)})`;
}

/** Epoch value -> ISO string, guarding against garbage. */
function toIso(v, unit = 'ms') {
  if (v === undefined || v === null) return null;
  const n = Number(v) * (unit === 's' ? 1000 : 1);
  if (!Number.isFinite(n) || n <= 0) return null;
  const d = new Date(n);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// ---------------------------------------------------------------------------
// Edition detection
// ---------------------------------------------------------------------------

function detectEdition(buf, worldDir) {
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) return { edition: 'java', compression: 'gzip' };
  if (buf.length >= 2 && buf[0] === 0x78 && ((buf[0] << 8) | buf[1]) % 31 === 0) return { edition: 'java', compression: 'zlib' };
  // Bedrock: int32 LE storage version, int32 LE payload length, then LE NBT.
  if (buf.length >= 9) {
    const len = buf.readInt32LE(4);
    if (len === buf.length - 8 && buf[8] === 0x0a) return { edition: 'bedrock', compression: 'none' };
    // Some tools write a stale length; accept if a db/ folder is present.
    if (buf[8] === 0x0a && isDir(path.join(worldDir, 'db'))) {
      return { edition: 'bedrock', compression: 'none', headerLengthMismatch: { declared: len, actual: buf.length - 8 } };
    }
  }
  if (buf.length >= 1 && buf[0] === 0x0a) return { edition: 'java', compression: 'none' };
  return { edition: 'unknown', compression: 'unknown' };
}

// ---------------------------------------------------------------------------
// Java
// ---------------------------------------------------------------------------

/** Turn a WorldGenSettings dimension generator into a compact summary. */
function summarizeGenerator(gen) {
  if (!gen || typeof gen !== 'object') return null;
  const out = { type: gen.type ?? null };
  if (typeof gen.settings === 'string') out.settings = gen.settings;
  else if (gen.settings && typeof gen.settings === 'object') {
    // Flat worlds and inline custom noise settings land here.
    out.settings = 'inline';
    if (Array.isArray(gen.settings.layers)) {
      out.layers = gen.settings.layers.map((l) => ({ block: l.block, height: num(l.height) }));
    }
    if (gen.settings.biome) out.biome = gen.settings.biome;
  }
  const bs = gen.biome_source;
  if (bs && typeof bs === 'object') {
    out.biomeSource = { type: bs.type ?? null };
    if (typeof bs.preset === 'string') out.biomeSource.preset = bs.preset;
    if (typeof bs.biome === 'string') out.biomeSource.biome = bs.biome;
    if (bs.large_biomes !== undefined) out.biomeSource.largeBiomes = bool(bs.large_biomes); // 1.16-1.17
  }
  return out;
}

/** Derive a human preset name ("default", "flat", "amplified", ...) from the overworld generator. */
function overworldPreset(ow) {
  if (!ow) return null;
  const type = String(ow.type ?? '').replace(/^minecraft:/, '');
  if (type === 'flat') return 'flat';
  if (type === 'debug') return 'debug';
  if (type === 'noise') {
    const s = String(ow.settings ?? '').replace(/^minecraft:/, '');
    if (s === 'overworld') return ow.biomeSource?.largeBiomes ? 'large_biomes' : 'default';
    if (s === 'large_biomes' || s === 'amplified') return s;
    if (ow.biomeSource?.type?.endsWith('fixed')) return 'single_biome';
    return s ? `custom(${s})` : 'custom';
  }
  return type ? `custom(${type})` : null;
}

function legacyPreset(name) {
  if (!name) return null;
  const n = String(name).toLowerCase();
  return { default: 'default', default_1_1: 'default_1_1', flat: 'flat', largebiomes: 'large_biomes', amplified: 'amplified',
    customized: 'customized', buffet: 'buffet', debug_all_block_states: 'debug' }[n] ?? `custom(${name})`;
}

function inspectJavaLevel(root) {
  const d = root?.Data ?? root ?? {};
  const level = {};

  level.levelName = d.LevelName ?? null;
  level.dataVersion = d.DataVersion !== undefined ? num(d.DataVersion) : null;
  if (d.Version && typeof d.Version === 'object') {
    level.version = {
      name: d.Version.Name ?? null,
      id: d.Version.Id !== undefined ? num(d.Version.Id) : null,
      snapshot: bool(d.Version.Snapshot),
      series: d.Version.Series ?? null,
    };
  } else level.version = null;
  level.storageFormatVersion = d.version !== undefined ? num(d.version) : null; // 19132 / 19133 (Anvil)

  // Seed: 1.16+ stores it in WorldGenSettings; older versions use RandomSeed.
  const wgs = d.WorldGenSettings;
  if (wgs && wgs.seed !== undefined) {
    level.seed = wgs.seed.toString();
    level.seedSource = 'Data.WorldGenSettings.seed';
  } else if (d.RandomSeed !== undefined) {
    level.seed = d.RandomSeed.toString();
    level.seedSource = 'Data.RandomSeed';
  } else {
    level.seed = null;
    level.seedSource = null;
  }

  // Generator
  if (wgs && wgs.dimensions && typeof wgs.dimensions === 'object') {
    const dims = {};
    for (const [id, dim] of Object.entries(wgs.dimensions)) {
      dims[id] = { type: typeof dim?.type === 'string' ? dim.type : (dim?.type ? 'inline' : null), generator: summarizeGenerator(dim?.generator) };
    }
    const ow = dims['minecraft:overworld']?.generator;
    level.generator = {
      source: 'WorldGenSettings',
      preset: overworldPreset(ow),
      generateFeatures: bool(wgs.generate_features),
      bonusChest: bool(wgs.bonus_chest),
      dimensions: dims,
    };
  } else if (d.generatorName !== undefined) {
    level.generator = {
      source: 'legacy',
      preset: legacyPreset(d.generatorName),
      generatorName: d.generatorName,
      generatorVersion: d.generatorVersion !== undefined ? num(d.generatorVersion) : null,
      // String pre-1.13; compound in 1.13-1.15.
      generatorOptions: d.generatorOptions !== undefined ? toJsonable(d.generatorOptions) : null,
      generateFeatures: bool(d.MapFeatures),
    };
  } else level.generator = null;

  level.gameType = gameTypeName(d.GameType, 'java');

  // Difficulty / hardcore: classic tags, plus a newer compound form if present.
  const ds = d.difficulty_settings;
  if (ds && typeof ds === 'object') {
    level.difficulty = difficultyName(ds.difficulty);
    level.hardcore = bool(ds.hardcore);
    level.difficultyLocked = bool(ds.locked);
  } else {
    level.difficulty = difficultyName(d.Difficulty);
    level.hardcore = bool(d.hardcore);
    level.difficultyLocked = bool(d.DifficultyLocked);
  }
  level.allowCommands = bool(d.allowCommands);

  level.lastPlayed = toIso(d.LastPlayed, 'ms');
  level.lastPlayedRaw = d.LastPlayed !== undefined ? d.LastPlayed.toString() : null;

  // Spawn: newer versions use a `spawn` compound; older use SpawnX/Y/Z.
  if (d.spawn && typeof d.spawn === 'object') {
    const s = d.spawn;
    const pos = s.pos ? Array.from(s.pos, num) : [num(s.x), num(s.y), num(s.z)];
    level.spawn = { x: pos[0] ?? null, y: pos[1] ?? null, z: pos[2] ?? null,
      dimension: s.dimension ?? null, yaw: s.yaw ?? null, pitch: s.pitch ?? null, source: 'Data.spawn' };
  } else if (d.SpawnX !== undefined) {
    level.spawn = { x: num(d.SpawnX), y: num(d.SpawnY), z: num(d.SpawnZ), angle: d.SpawnAngle ?? null, source: 'Data.SpawnX/Y/Z' };
  } else level.spawn = null;

  level.dataPacks = d.DataPacks
    ? { enabled: toJsonable(d.DataPacks.Enabled ?? []), disabled: toJsonable(d.DataPacks.Disabled ?? []) }
    : null;
  level.enabledFeatures = Array.isArray(d.enabled_features) ? d.enabled_features : null; // 1.19.3+
  level.wasModded = bool(d.WasModded);
  level.serverBrands = Array.isArray(d.ServerBrands) ? d.ServerBrands : null;
  return level;
}

/** Find dimension folders and count region files in each. */
function scanJavaFolder(worldDir) {
  const dimensions = [];
  const addDim = (id, rel) => {
    const regionDir = path.join(worldDir, rel, 'region');
    if (!isDir(regionDir)) return;
    dimensions.push({
      id,
      path: path.join(rel, 'region'),
      regionFiles: countFiles(regionDir, /\.mca$/i),
      legacyRegionFiles: countFiles(regionDir, /\.mcr$/i),
      entityFiles: countFiles(path.join(worldDir, rel, 'entities'), /\.mca$/i),
    });
  };
  addDim('minecraft:overworld', '.');
  addDim('minecraft:the_nether', 'DIM-1');
  addDim('minecraft:the_end', 'DIM1');

  // dimensions/<namespace>/<path...>/region  (path may contain slashes)
  const dimRoot = path.join(worldDir, 'dimensions');
  const walk = (rel, parts, depth) => {
    if (depth > 6) return;
    for (const e of listDir(path.join(dimRoot, rel))) {
      if (!e.isDirectory()) continue;
      if (e.name === 'region' && parts.length >= 2) {
        const id = `${parts[0]}:${parts.slice(1).join('/')}`;
        if (!dimensions.some((x) => x.id === id)) addDim(id, path.join('dimensions', rel));
      } else if (!['entities', 'poi', 'data', 'region'].includes(e.name)) {
        walk(path.join(rel, e.name), [...parts, e.name], depth + 1);
      }
    }
  };
  walk('', [], 0);
  for (const d of dimensions) d.path = d.path.split(path.sep).join('/').replace(/^\.\//, '');

  const datapackDir = path.join(worldDir, 'datapacks');
  return {
    dimensions,
    playerdataCount: countFiles(path.join(worldDir, 'playerdata'), /\.dat$/i) + countFiles(path.join(worldDir, 'players', 'data'), /\.dat$/i),
    legacyPlayersCount: countFiles(path.join(worldDir, 'players'), /\.dat$/i),
    hasDatapacksFolder: isDir(datapackDir),
    datapackEntries: listDir(datapackDir).map((e) => e.name).sort(),
    hasIcon: isFile(path.join(worldDir, 'icon.png')),
    hasLevelDatOld: isFile(path.join(worldDir, 'level.dat_old')),
    hasSessionLock: isFile(path.join(worldDir, 'session.lock')),
  };
}

function javaVersionInfo(level, warnings) {
  const vName = level.version?.name ?? null;
  const dv = level.dataVersion;
  const table = dv !== null ? dataVersionToRelease(dv) : null;

  if (table && !table.verified && !table.approximate) {
    warnings.push(`DataVersion ${dv} -> ${table.release} comes from an unverified table entry.`);
  }
  if (dv !== null && dv > MAX_KNOWN_DATA_VERSION) {
    warnings.push(`DataVersion ${dv} is newer than this tool's table (max ${MAX_KNOWN_DATA_VERSION}); fields may have moved.`);
  }
  if (level.version?.snapshot) warnings.push(`World was last saved by a snapshot (${vName ?? 'unknown'}); snapshot worlds may not open in releases.`);
  if (vName && table && !table.approximate && table.release !== vName && !level.version?.snapshot) {
    warnings.push(`Version.Name "${vName}" disagrees with DataVersion table (${dv} -> ${table.release}).`);
  }

  if (vName) {
    return { version: vName, versionConfidence: 'high', versionSource: 'level.dat Data.Version.Name', dataVersionLookup: table };
  }
  if (table && table.release && !table.approximate) {
    return { version: table.release, versionConfidence: table.verified ? 'medium' : 'low', versionSource: 'DataVersion table (exact match)', dataVersionLookup: table };
  }
  if (table && table.release) {
    return { version: `${table.release}+`, versionConfidence: 'low', versionSource: 'DataVersion table (nearest lower release)', dataVersionLookup: table };
  }
  return {
    version: 'pre-1.9', versionConfidence: 'unknown',
    versionSource: 'no DataVersion tag (worlds from before 1.9 / 15w32a lack it)', dataVersionLookup: table,
  };
}

function inspectJava(buf, worldDir, levelDatPath, detection) {
  const warnings = [];
  const nbt = readNbt(buf, { littleEndian: false });
  const level = inspectJavaLevel(nbt.value);
  // 26.1+ moved world-gen settings (and the seed) out of level.dat.
  const wgsFile = worldDir && path.join(worldDir, 'data', 'minecraft', 'world_gen_settings.dat');
  if (level.seed === null && wgsFile && fs.existsSync(wgsFile)) {
    try {
      const wgs = readNbt(fs.readFileSync(wgsFile)).value.data;
      if (wgs?.seed !== undefined) {
        level.seed = wgs.seed.toString();
        level.seedSource = 'data/minecraft/world_gen_settings.dat';
      }
    } catch { /* reported as missing seed below */ }
  }
  const folder = scanJavaFolder(worldDir);
  const ver = javaVersionInfo(level, warnings);

  if (detection.compression === 'none') warnings.push('level.dat was not gzip-compressed; unusual for Java worlds.');
  if (level.seed === null) warnings.push('No seed found in level.dat (neither WorldGenSettings.seed nor RandomSeed).');
  if (folder.dimensions.length === 0) warnings.push('No region folders found next to level.dat (level.dat-only input, or an empty/unexplored world).');
  if (folder.dimensions.some((d) => d.legacyRegionFiles > 0)) warnings.push('Legacy McRegion (.mcr) files present; world predates Anvil (1.2).');
  if (level.wasModded) warnings.push('World is flagged WasModded; modded blocks/dimensions may not survive conversion.');
  const brands = (level.serverBrands ?? []).filter((b) => b !== 'vanilla');
  if (brands.length) warnings.push(`Non-vanilla server brands recorded: ${brands.join(', ')}.`);
  const customDims = folder.dimensions.filter((d) => !d.id.startsWith('minecraft:'));
  if (customDims.length) warnings.push(`Custom dimensions present (${customDims.map((d) => d.id).join(', ')}); they depend on datapacks/mods.`);
  // "file/..." packs come from the world's datapacks/ folder; anything else
  // non-vanilla is a built-in feature pack (e.g. "bundle") or mod-provided.
  const enabledPacks = level.dataPacks?.enabled ?? [];
  const filePacks = enabledPacks.filter((p) => p.startsWith('file/'));
  const otherPacks = enabledPacks.filter((p) => p !== 'vanilla' && !p.startsWith('file/'));
  if (filePacks.length) warnings.push(`World datapacks enabled: ${filePacks.join(', ')}; worldgen may not be reproducible from the seed alone.`);
  if (otherPacks.length) warnings.push(`Built-in feature or mod-provided packs enabled: ${otherPacks.join(', ')}.`);
  if (level.generator && level.generator.preset && level.generator.preset !== 'default') {
    warnings.push(`Non-default world type "${level.generator.preset}"; seed tools assuming default generation will not match.`);
  }

  const limitations = [
    'Only level.dat and the folder layout were inspected; region/chunk contents were not parsed.',
    'Region file counts reflect explored area, not the full seed-generated world.',
    'Datapack and mod worldgen overrides are not evaluated; seed reproduction assumes vanilla generation.',
  ];
  if (ver.versionConfidence !== 'high') limitations.push('Version is inferred from DataVersion; snapshot/pre-release worlds map to the nearest lower release.');

  return {
    edition: 'java',
    paths: { world: worldDir, levelDat: levelDatPath },
    nbtRootName: nbt.name,
    compression: detection.compression,
    level,
    folder,
    report: {
      edition: 'java',
      version: ver.version,
      versionConfidence: ver.versionConfidence,
      versionSource: ver.versionSource,
      dataVersion: level.dataVersion,
      dataVersionLookup: ver.dataVersionLookup,
      levelName: level.levelName,
      seed: level.seed,
      seedSource: level.seedSource,
      generator: level.generator ? { preset: level.generator.preset, source: level.generator.source } : null,
      dimensions: folder.dimensions.map((d) => ({ id: d.id, regionFiles: d.regionFiles })),
      warnings,
      limitations,
    },
  };
}

// ---------------------------------------------------------------------------
// Bedrock
// ---------------------------------------------------------------------------

const BEDROCK_GENERATORS = { 0: 'legacy', 1: 'infinite', 2: 'flat', 5: 'void' };

/** [1,21,50,7,0] -> { short: "1.21.50", full: "1.21.50.7" } */
function formatBedrockVersion(list) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const nums = list.map(num);
  const full = [...nums];
  while (full.length > 3 && full[full.length - 1] === 0) full.pop();
  return { short: nums.slice(0, 3).join('.'), full: full.join('.'), raw: nums };
}

function inspectBedrock(buf, worldDir, levelDatPath, detection) {
  const warnings = [];
  const headerVersion = buf.readInt32LE(0);
  const declaredLength = buf.readInt32LE(4);
  const nbt = readNbt(buf.subarray(8), { littleEndian: true });
  const d = nbt.value ?? {};

  const lastOpened = formatBedrockVersion(d.lastOpenedWithVersion);
  const minClient = formatBedrockVersion(d.MinimumCompatibleClientVersion);

  // Experiments: keep toggles, drop bookkeeping key.
  let experiments = null;
  if (d.experiments && typeof d.experiments === 'object') {
    experiments = {};
    for (const [k, v] of Object.entries(d.experiments)) experiments[k] = typeof v === 'number' || typeof v === 'bigint' ? Boolean(num(v)) : toJsonable(v);
  }
  const enabledExperiments = experiments
    ? Object.entries(experiments).filter(([k, v]) => v === true && k !== 'experiments_ever_used' && k !== 'saved_with_toggled_experiments').map(([k]) => k)
    : [];

  const genNum = d.Generator !== undefined ? num(d.Generator) : null;
  const level = {
    levelName: d.LevelName ?? null,
    seed: d.RandomSeed !== undefined ? d.RandomSeed.toString() : null,
    generator: genNum === null ? null : { id: genNum, name: BEDROCK_GENERATORS[genNum] ?? `unknown(${genNum})`,
      flatWorldLayers: d.FlatWorldLayers ?? null },
    lastOpenedWithVersion: lastOpened,
    minimumCompatibleClientVersion: minClient,
    storageVersion: d.StorageVersion !== undefined ? num(d.StorageVersion) : null,
    networkVersion: d.NetworkVersion !== undefined ? num(d.NetworkVersion) : null,
    headerStorageVersion: headerVersion,
    gameType: gameTypeName(d.GameType, 'bedrock'),
    difficulty: difficultyName(d.Difficulty),
    hardcore: bool(d.IsHardcore),
    lastPlayed: toIso(d.LastPlayed, 's'),
    spawn: d.SpawnX !== undefined ? { x: num(d.SpawnX), y: num(d.SpawnY), z: num(d.SpawnZ) } : null,
    experiments,
    enabledExperiments,
  };

  const dbDir = path.join(worldDir, 'db');
  const folder = {
    hasDb: isDir(dbDir),
    ldbFiles: countFiles(dbDir, /\.ldb$/i),
    logFiles: countFiles(dbDir, /\.log$/i),
    levelnameTxt: (() => { try { return fs.readFileSync(path.join(worldDir, 'levelname.txt'), 'utf8').trim(); } catch { return null; } })(),
    hasIcon: isFile(path.join(worldDir, 'world_icon.jpeg')),
    hasBehaviorPacks: isDir(path.join(worldDir, 'behavior_packs')),
    hasResourcePacks: isDir(path.join(worldDir, 'resource_packs')),
  };

  if (detection.headerLengthMismatch) {
    warnings.push(`level.dat header length (${declaredLength}) does not match payload (${buf.length - 8}).`);
  }
  if (!folder.hasDb) warnings.push('No db/ folder found; chunk data is missing (level.dat-only input?).');
  if (enabledExperiments.length) warnings.push(`Experimental toggles enabled: ${enabledExperiments.join(', ')}; such worlds cannot have experiments turned off.`);
  if (level.generator && level.generator.name !== 'infinite') warnings.push(`Non-default generator "${level.generator.name}".`);
  if (level.seed === null) warnings.push('No RandomSeed found in level.dat.');
  if (folder.hasBehaviorPacks) warnings.push('World contains behavior packs; add-on content will not carry over to Java.');

  return {
    edition: 'bedrock',
    paths: { world: worldDir, levelDat: levelDatPath },
    nbtRootName: nbt.name,
    compression: 'none',
    level,
    folder,
    report: {
      edition: 'bedrock',
      version: lastOpened ? lastOpened.full : null,
      versionConfidence: lastOpened ? 'medium' : 'unknown',
      versionSource: lastOpened
        ? 'level.dat lastOpenedWithVersion (last client that opened the world, not the creation version)'
        : 'no lastOpenedWithVersion tag',
      levelName: level.levelName ?? folder.levelnameTxt,
      seed: level.seed,
      seedSource: level.seed !== null ? 'RandomSeed' : null,
      generator: level.generator ? { preset: level.generator.name, source: 'Generator' } : null,
      // Bedrock dimensions live inside LevelDB keys, which are not parsed.
      dimensions: folder.hasDb ? [{ id: 'unknown (stored in LevelDB)', regionFiles: null }] : [],
      warnings,
      limitations: [
        'Bedrock chunk data in LevelDB (db/) not parsed; dimensions and explored area are not enumerated.',
        'Seed search tools only support Java; Bedrock seeds are reported but not analysed.',
        'The same seed generates similar terrain on Java and Bedrock since 1.18, but structures and features differ.',
        'Version is the last client version that opened the world, not the version that created it.',
      ],
    },
  };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Inspect a world folder or a level.dat file.
 * @param {string} inputPath
 * @returns {object} JSON-safe inspection result with a `report` section.
 */
export function inspectWorld(inputPath) {
  const abs = path.resolve(inputPath);
  let stat;
  try { stat = fs.statSync(abs); } catch { throw new Error(`Path not found: ${abs}`); }

  let worldDir, levelDatPath;
  const preWarnings = [];
  if (stat.isDirectory()) {
    worldDir = abs;
    levelDatPath = path.join(abs, 'level.dat');
    if (!isFile(levelDatPath)) {
      const old = path.join(abs, 'level.dat_old');
      if (isFile(old)) {
        levelDatPath = old;
        preWarnings.push('level.dat missing; used level.dat_old (may be one save behind).');
      } else {
        throw new Error(`No level.dat in ${abs}`);
      }
    }
  } else {
    levelDatPath = abs;
    worldDir = path.dirname(abs);
  }

  const buf = fs.readFileSync(levelDatPath);
  const detection = detectEdition(buf, worldDir);

  let result;
  if (detection.edition === 'java') result = inspectJava(buf, worldDir, levelDatPath, detection);
  else if (detection.edition === 'bedrock') result = inspectBedrock(buf, worldDir, levelDatPath, detection);
  else {
    // Last resort: maybe compressed by something else; report honestly.
    let hint = '';
    try { decompress(buf); } catch (e) { hint = ` (${e.message})`; }
    throw new Error(`Unrecognised level.dat format${hint}: first bytes ${buf.subarray(0, 8).toString('hex')}`);
  }
  result.report.warnings.unshift(...preWarnings);
  return result;
}
