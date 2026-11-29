// Tests for the Version & Conversion Studio inspector.
// Run: node studios/version/test.js

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync, deflateSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { readNbt } from './nbt.js';
import { writeNbt, T } from './nbt-write.js';
import { dataVersionToRelease, DATA_VERSIONS } from './data-versions.js';
import { inspectWorld } from './inspect.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'blockwright-version-test-'));

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.stack.split('\n').slice(0, 4).join('\n     ')}`); }
}

const touch = (p, content = '') => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content); };
const mkWorld = (name) => { const d = path.join(tmpRoot, name); fs.mkdirSync(d, { recursive: true }); return d; };

// ---------------------------------------------------------------------------
// NBT
// ---------------------------------------------------------------------------

const sample = T.compound({
  b: T.byte(-5), s: T.short(-300), i: T.int(123456), l: T.long(-9223372036854775807n),
  f: T.float(1.5), d: T.double(Math.PI), str: T.string('héllo ✓'),
  ba: T.byteArray([1, -1, 127]), ia: T.intArray([7, -8]), la: T.longArray([1n, -2n]),
  list: T.list([T.int(1), T.int(2)]), empty: T.list([], 0),
  nested: T.compound({ x: T.list([T.compound({ y: T.string('z') })]) }),
});

for (const littleEndian of [false, true]) {
  for (const [label, wrap] of [['raw', (b) => b], ['gzip', gzipSync], ['zlib', deflateSync]]) {
    test(`nbt round-trip (${littleEndian ? 'LE' : 'BE'}, ${label})`, () => {
      const r = readNbt(wrap(writeNbt('root', sample, { littleEndian })), { littleEndian });
      assert.equal(r.name, 'root');
      const v = r.value;
      assert.equal(v.b, -5); assert.equal(v.s, -300); assert.equal(v.i, 123456);
      assert.equal(v.l, -9223372036854775807n);
      assert.equal(v.f, 1.5); assert.equal(v.d, Math.PI); assert.equal(v.str, 'héllo ✓');
      assert.ok(v.ba instanceof Int8Array); assert.deepEqual(Array.from(v.ba), [1, -1, 127]);
      assert.ok(v.ia instanceof Int32Array); assert.deepEqual(Array.from(v.ia), [7, -8]);
      assert.ok(v.la instanceof BigInt64Array); assert.deepEqual(Array.from(v.la), [1n, -2n]);
      assert.deepEqual(v.list, [1, 2]); assert.deepEqual(v.empty, []);
      assert.equal(v.nested.x[0].y, 'z');
    });
  }
}

test('nbt truncated input throws RangeError', () => {
  const buf = writeNbt('', sample);
  assert.throws(() => readNbt(buf.subarray(0, 20)), RangeError);
});

// ---------------------------------------------------------------------------
// DataVersion table
// ---------------------------------------------------------------------------

test('data versions: exact matches', () => {
  assert.equal(dataVersionToRelease(169).release, '1.9');
  assert.equal(dataVersionToRelease(1343).release, '1.12.2');
  assert.equal(dataVersionToRelease(2586).release, '1.16.5');
  assert.equal(dataVersionToRelease(3700).release, '1.20.4');
  assert.equal(dataVersionToRelease(3953).release, '1.21');
  assert.equal(dataVersionToRelease(4189).release, '1.21.4');
  assert.equal(dataVersionToRelease(3700).approximate, false);
});

test('data versions: nearest-lower and out-of-range', () => {
  const snap = dataVersionToRelease(3800); // a 1.20.5 snapshot
  assert.equal(snap.release, '1.20.4'); assert.equal(snap.approximate, true);
  const future = dataVersionToRelease(99999);
  assert.equal(future.approximate, true); assert.match(future.note, /newer/);
  const old = dataVersionToRelease(100);
  assert.equal(old.release, null); assert.equal(old.approximate, true);
});

test('data versions: table sorted, unique, covers 1.9..1.21.x', () => {
  for (let i = 1; i < DATA_VERSIONS.length; i++) assert.ok(DATA_VERSIONS[i].dataVersion > DATA_VERSIONS[i - 1].dataVersion);
  const names = new Set(DATA_VERSIONS.map((e) => e.release));
  for (const n of ['1.9', '1.10', '1.11', '1.12', '1.13', '1.14', '1.15', '1.16', '1.17', '1.18', '1.19', '1.20', '1.21', '1.21.1', '1.21.4', '1.21.5']) {
    assert.ok(names.has(n), `missing ${n}`);
  }
});

// ---------------------------------------------------------------------------
// Java world (1.20.4, WorldGenSettings)
// ---------------------------------------------------------------------------

function javaModernLevel() {
  const noise = (settings, biomeSource) => T.compound({
    type: T.string('minecraft:noise'), settings: T.string(settings), biome_source: biomeSource,
  });
  return T.compound({ Data: T.compound({
    LevelName: T.string('Preserve Me'),
    DataVersion: T.int(3700),
    version: T.int(19133),
    Version: T.compound({ Name: T.string('1.20.4'), Id: T.int(3700), Snapshot: T.byte(0), Series: T.string('main') }),
    WorldGenSettings: T.compound({
      seed: T.long(-4172144997902289642n),
      generate_features: T.byte(1),
      bonus_chest: T.byte(0),
      dimensions: T.compound({
        'minecraft:overworld': T.compound({ type: T.string('minecraft:overworld'),
          generator: noise('minecraft:overworld', T.compound({ type: T.string('minecraft:multi_noise'), preset: T.string('minecraft:overworld') })) }),
        'minecraft:the_nether': T.compound({ type: T.string('minecraft:the_nether'),
          generator: noise('minecraft:nether', T.compound({ type: T.string('minecraft:multi_noise'), preset: T.string('minecraft:nether') })) }),
        'minecraft:the_end': T.compound({ type: T.string('minecraft:the_end'),
          generator: noise('minecraft:end', T.compound({ type: T.string('minecraft:the_end') })) }),
      }),
    }),
    GameType: T.int(0), hardcore: T.byte(1), Difficulty: T.byte(3), DifficultyLocked: T.byte(0),
    allowCommands: T.byte(0),
    LastPlayed: T.long(1700000000000n),
    SpawnX: T.int(16), SpawnY: T.int(72), SpawnZ: T.int(-32), SpawnAngle: T.float(0),
    DataPacks: T.compound({ Enabled: T.list([T.string('vanilla'), T.string('file/terra.zip')]), Disabled: T.list([T.string('bundle')]) }),
    WasModded: T.byte(0), ServerBrands: T.list([T.string('vanilla')]),
  }) });
}

test('java world folder (1.20.4)', () => {
  const w = mkWorld('java-modern');
  fs.writeFileSync(path.join(w, 'level.dat'), gzipSync(writeNbt('', javaModernLevel())));
  touch(path.join(w, 'region', 'r.0.0.mca')); touch(path.join(w, 'region', 'r.-1.0.mca'));
  touch(path.join(w, 'DIM-1', 'region', 'r.0.0.mca'));
  touch(path.join(w, 'DIM1', 'region', 'r.0.0.mca')); touch(path.join(w, 'DIM1', 'region', 'r.0.1.mca')); touch(path.join(w, 'DIM1', 'region', 'r.1.1.mca'));
  touch(path.join(w, 'dimensions', 'terra', 'sky', 'islands', 'region', 'r.0.0.mca'));
  touch(path.join(w, 'playerdata', '0000-1111.dat')); touch(path.join(w, 'playerdata', '0000-1111.dat_old')); touch(path.join(w, 'playerdata', '2222.dat'));
  touch(path.join(w, 'datapacks', 'terra.zip'));
  touch(path.join(w, 'icon.png'));

  const r = inspectWorld(w);
  assert.doesNotThrow(() => JSON.stringify(r));
  assert.equal(r.edition, 'java');
  assert.equal(r.compression, 'gzip');
  assert.equal(r.level.levelName, 'Preserve Me');
  assert.equal(r.level.seed, '-4172144997902289642');
  assert.equal(r.level.seedSource, 'Data.WorldGenSettings.seed');
  assert.equal(r.level.gameType, 'survival');
  assert.equal(r.level.hardcore, true);
  assert.equal(r.level.difficulty, 'hard');
  assert.equal(r.level.lastPlayed, new Date(1700000000000).toISOString());
  assert.deepEqual({ x: r.level.spawn.x, y: r.level.spawn.y, z: r.level.spawn.z }, { x: 16, y: 72, z: -32 });
  assert.deepEqual(r.level.dataPacks, { enabled: ['vanilla', 'file/terra.zip'], disabled: ['bundle'] });
  assert.equal(r.level.generator.preset, 'default');
  assert.equal(r.level.generator.dimensions['minecraft:the_nether'].generator.settings, 'minecraft:nether');

  const dims = Object.fromEntries(r.folder.dimensions.map((d) => [d.id, d.regionFiles]));
  assert.deepEqual(dims, { 'minecraft:overworld': 2, 'minecraft:the_nether': 1, 'minecraft:the_end': 3, 'terra:sky/islands': 1 });
  assert.equal(r.folder.playerdataCount, 2);
  assert.equal(r.folder.hasDatapacksFolder, true);
  assert.deepEqual(r.folder.datapackEntries, ['terra.zip']);
  assert.equal(r.folder.hasIcon, true);

  const rep = r.report;
  assert.equal(rep.edition, 'java');
  assert.equal(rep.version, '1.20.4');
  assert.equal(rep.versionConfidence, 'high');
  assert.equal(rep.seed, '-4172144997902289642');
  assert.equal(rep.generator.preset, 'default');
  assert.equal(rep.dimensions.length, 4);
  assert.ok(rep.warnings.some((x) => x.includes('file/terra.zip')));
  assert.ok(rep.warnings.some((x) => x.includes('terra:sky/islands')));
  assert.ok(rep.limitations.length > 0);
});

// ---------------------------------------------------------------------------
// Java legacy (pre-1.9, flat) given as a level.dat path
// ---------------------------------------------------------------------------

test('java legacy level.dat file (pre-1.9 flat, RandomSeed)', () => {
  const w = mkWorld('java-legacy');
  const levelDat = path.join(w, 'level.dat');
  fs.writeFileSync(levelDat, gzipSync(writeNbt('', T.compound({ Data: T.compound({
    LevelName: T.string('Old Flat'), version: T.int(19133),
    RandomSeed: T.long(12345n), generatorName: T.string('flat'), generatorVersion: T.int(0),
    generatorOptions: T.string('3;minecraft:bedrock,2*minecraft:dirt,minecraft:grass;1;village'),
    MapFeatures: T.byte(1), GameType: T.int(1), Difficulty: T.byte(2), hardcore: T.byte(0),
    LastPlayed: T.long(1400000000000n), SpawnX: T.int(0), SpawnY: T.int(4), SpawnZ: T.int(0),
  }) }))));

  const r = inspectWorld(levelDat);
  assert.equal(r.edition, 'java');
  assert.equal(r.level.seed, '12345');
  assert.equal(r.level.seedSource, 'Data.RandomSeed');
  assert.equal(r.level.generator.source, 'legacy');
  assert.equal(r.level.generator.preset, 'flat');
  assert.match(r.level.generator.generatorOptions, /^3;minecraft:bedrock/);
  assert.equal(r.level.gameType, 'creative');
  assert.equal(r.report.version, 'pre-1.9');
  assert.equal(r.report.versionConfidence, 'unknown');
  assert.deepEqual(r.report.dimensions, []);
  assert.ok(r.report.warnings.some((x) => /No region folders/.test(x)));
  assert.ok(r.report.warnings.some((x) => /flat/.test(x)));
});

// ---------------------------------------------------------------------------
// Java: snapshot DataVersion without Version.Name, newer spawn compound,
// zlib-compressed, amplified world.
// ---------------------------------------------------------------------------

test('java snapshot DataVersion + spawn compound + amplified', () => {
  const w = mkWorld('java-snapshot');
  fs.writeFileSync(path.join(w, 'level.dat'), deflateSync(writeNbt('', T.compound({ Data: T.compound({
    LevelName: T.string('Snap'), DataVersion: T.int(4100),
    WorldGenSettings: T.compound({ seed: T.long(42n), dimensions: T.compound({
      'minecraft:overworld': T.compound({ type: T.string('minecraft:overworld'), generator: T.compound({
        type: T.string('minecraft:noise'), settings: T.string('minecraft:amplified'),
        biome_source: T.compound({ type: T.string('minecraft:multi_noise'), preset: T.string('minecraft:overworld') }) }) }),
    }) }),
    spawn: T.compound({ pos: T.intArray([5, 70, -5]), dimension: T.string('minecraft:overworld'), yaw: T.float(90), pitch: T.float(0) }),
  }) }))));
  touch(path.join(w, 'region', 'r.0.0.mca'));

  const r = inspectWorld(w);
  assert.equal(r.compression, 'zlib');
  assert.equal(r.report.version, '1.21.3+');
  assert.equal(r.report.versionConfidence, 'low');
  assert.equal(r.report.dataVersionLookup.approximate, true);
  assert.equal(r.report.generator.preset, 'amplified');
  assert.deepEqual([r.level.spawn.x, r.level.spawn.y, r.level.spawn.z], [5, 70, -5]);
  assert.equal(r.level.spawn.dimension, 'minecraft:overworld');
  assert.equal(r.level.spawn.source, 'Data.spawn');
});

// ---------------------------------------------------------------------------
// Bedrock
// ---------------------------------------------------------------------------

function bedrockLevelDat(storageVersion = 10) {
  const body = writeNbt('', T.compound({
    LevelName: T.string('Bedrock Keep'),
    RandomSeed: T.long(-1234567890123n),
    Generator: T.int(1),
    lastOpenedWithVersion: T.list([T.int(1), T.int(21), T.int(50), T.int(7), T.int(0)]),
    MinimumCompatibleClientVersion: T.list([T.int(1), T.int(21), T.int(0), T.int(0), T.int(0)]),
    StorageVersion: T.int(storageVersion),
    NetworkVersion: T.int(766),
    GameType: T.int(0), Difficulty: T.int(2),
    LastPlayed: T.long(1730000000n),
    SpawnX: T.int(0), SpawnY: T.int(32767), SpawnZ: T.int(0),
    experiments: T.compound({ experiments_ever_used: T.byte(1), saved_with_toggled_experiments: T.byte(1), gametest: T.byte(1), data_driven_items: T.byte(0) }),
  }), { littleEndian: true });
  const header = Buffer.alloc(8);
  header.writeInt32LE(storageVersion, 0);
  header.writeInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

test('bedrock world folder', () => {
  const w = mkWorld('bedrock');
  fs.writeFileSync(path.join(w, 'level.dat'), bedrockLevelDat());
  touch(path.join(w, 'db', 'CURRENT', 'MANIFEST-000001'));
  touch(path.join(w, 'db', '000005.ldb')); touch(path.join(w, 'db', '000006.log'));
  touch(path.join(w, 'levelname.txt'), 'Bedrock Keep\n');
  touch(path.join(w, 'world_icon.jpeg'));

  const r = inspectWorld(w);
  assert.doesNotThrow(() => JSON.stringify(r));
  assert.equal(r.edition, 'bedrock');
  assert.equal(r.level.levelName, 'Bedrock Keep');
  assert.equal(r.level.seed, '-1234567890123');
  assert.equal(r.level.generator.name, 'infinite');
  assert.equal(r.level.lastOpenedWithVersion.short, '1.21.50');
  assert.equal(r.level.lastOpenedWithVersion.full, '1.21.50.7');
  assert.equal(r.level.storageVersion, 10);
  assert.equal(r.level.headerStorageVersion, 10);
  assert.equal(r.level.gameType, 'survival');
  assert.equal(r.level.lastPlayed, new Date(1730000000000).toISOString());
  assert.deepEqual(r.level.enabledExperiments, ['gametest']);
  assert.equal(r.folder.hasDb, true);
  assert.equal(r.folder.ldbFiles, 1);
  assert.equal(r.folder.levelnameTxt, 'Bedrock Keep');

  const rep = r.report;
  assert.equal(rep.edition, 'bedrock');
  assert.equal(rep.version, '1.21.50.7');
  assert.equal(rep.seed, '-1234567890123');
  assert.equal(rep.generator.preset, 'infinite');
  assert.ok(rep.limitations.some((x) => /LevelDB/.test(x)));
  assert.ok(rep.limitations.some((x) => /only support Java/.test(x)));
  assert.ok(rep.warnings.some((x) => /gametest/.test(x)));
});

test('bedrock level.dat alone warns about missing db/', () => {
  const w = mkWorld('bedrock-lone');
  const p = path.join(w, 'level.dat');
  fs.writeFileSync(p, bedrockLevelDat(9));
  const r = inspectWorld(p);
  assert.equal(r.edition, 'bedrock');
  assert.ok(r.report.warnings.some((x) => /No db\//.test(x)));
});

// ---------------------------------------------------------------------------
// Errors + CLI
// ---------------------------------------------------------------------------

test('missing path / missing level.dat throw', () => {
  assert.throws(() => inspectWorld(path.join(tmpRoot, 'nope')), /Path not found/);
  assert.throws(() => inspectWorld(mkWorld('empty')), /No level\.dat/);
});

test('cli prints JSON', () => {
  const out = execFileSync(process.execPath, [path.join(here, 'cli.js'), path.join(tmpRoot, 'java-modern')], { encoding: 'utf8' });
  const j = JSON.parse(out);
  assert.equal(j.report.seed, '-4172144997902289642');
});

fs.rmSync(tmpRoot, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
