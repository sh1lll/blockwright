// Run: node studios/modpack/test.js
import assert from 'node:assert/strict';
import { deflateRawSync, crc32 } from 'node:zlib';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openZip } from './zip.js';
import { parseToml, parseFile } from './metadata.js';
import { satisfies, compareVersions } from './versions.js';
import { scanFolder, analyze } from './analyze.js';
import { sha1 } from './hash.js';

// ---------------------------------------------------------------------------
// Tiny ZIP writer: files = { name: string|Buffer }. Alternates stored/deflate.

function makeZip(files, { forceMethod } = {}) {
  const locals = [], centrals = [];
  let offset = 0, n = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const method = forceMethod ?? (n++ % 2 ? 0 : 8);
    const body = method === 8 ? deflateRawSync(data) : data;
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x800, 6);
    lh.writeUInt16LE(method, 8); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nameBuf.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x800, 8);
    ch.writeUInt16LE(method, 10); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(body.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    locals.push(lh, nameBuf, body);
    centrals.push(ch, nameBuf);
    offset += 30 + nameBuf.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8); eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const fabricJar = (meta, extra = {}) => makeZip({ 'fabric.mod.json': JSON.stringify({ schemaVersion: 1, ...meta }), ...extra });

// ---------------------------------------------------------------------------
// Minimal test runner

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok   ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}\n       ${e.stack.split('\n').slice(0, 3).join('\n       ')}`); }
}
const codes = (report, code) => report.issues.filter((i) => i.code === code);

const tmp = mkdtempSync(join(tmpdir(), 'modpack-test-'));
const write = (rel, data) => { const p = join(tmp, rel); mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, data); return p; };

try {
  console.log('zip');
  test('reads stored and deflated entries', () => {
    const big = 'x'.repeat(5000) + 'end';
    const z = openZip(makeZip({ 'a.txt': big, 'dir/b.txt': 'hello', 'c.bin': Buffer.from([0, 1, 2]) }));
    assert.deepEqual(z.list().map((e) => e.name), ['a.txt', 'dir/b.txt', 'c.bin']);
    assert.equal(z.list()[0].method, 8);
    assert.equal(z.list()[1].method, 0);
    assert.equal(z.readText('a.txt'), big);
    assert.equal(z.readText('dir/b.txt'), 'hello');
    assert.deepEqual([...z.read('c.bin')], [0, 1, 2]);
    assert.equal(z.read('missing'), null);
  });
  test('rejects zip64 and non-zip input clearly', () => {
    const z = makeZip({ 'a': 'b' });
    z.writeUInt16LE(0xffff, z.length - 22 + 10);
    assert.throws(() => openZip(z), /Zip64/);
    assert.throws(() => openZip(Buffer.from('not a zip at all, definitely not')), /Not a ZIP/);
  });

  console.log('hash');
  test('sha1 known vectors', () => {
    assert.equal(sha1(''), 'da39a3ee5e6b4b0d3255bfef95601890afd80709');
    assert.equal(sha1('abc'), 'a9993e364706816aba3e25717850c26c9cd0d89d');
    assert.equal(sha1('a'.repeat(1000)), '291e9a6c66994949b57ba5e650361e98fc36b1ba');
  });

  console.log('versions');
  test('fabric/semver ranges', () => {
    assert.equal(satisfies('1.20.1', '>=1.20'), true);
    assert.equal(satisfies('1.20.1', '~1.20'), true);
    assert.equal(satisfies('1.21', '~1.20'), false);
    assert.equal(satisfies('1.20.4', '1.20.x'), true);
    assert.equal(satisfies('1.19.2', '1.20.x'), false);
    assert.equal(satisfies('1.20.1', '*'), true);
    assert.equal(satisfies('1.20.1', ['1.19.x', '1.20.x']), true);       // array = OR
    assert.equal(satisfies('1.20.1', '>=1.19 <1.20'), false);           // space = AND
    assert.equal(satisfies('2.5.0', '^2.1'), true);
    assert.equal(satisfies('3.0.0', '^2.1'), false);
    assert.equal(satisfies('1.20.1-0.5.3+mc1.20.1', '>=1.20'), true);  // lenient parse
    assert.equal(satisfies('0.5.3+mc1.20.1', '>=0.5.0'), true);
  });
  test('maven ranges', () => {
    assert.equal(satisfies('1.20.1', '[1.20,1.21)'), true);
    assert.equal(satisfies('1.21', '[1.20,1.21)'), false);
    assert.equal(satisfies('47.2.0', '[47,)'), true);
    assert.equal(satisfies('46.0.1', '[47,)'), false);
    assert.equal(satisfies('1.20.1', '[1.20.1]'), true);
    assert.equal(satisfies('1.19', '(,1.20]'), true);
    assert.equal(satisfies('1.20.1-4.2.0', '[1.20.1,)', 'maven'), true); // numeric qualifier > release
    assert.equal(satisfies('2.0-beta', '[2.0,)', 'maven'), false);
    assert.equal(satisfies('5.0', '[1,2),[4,)'), true);
  });
  test('unparsable versions report unknown', () => {
    assert.equal(satisfies('23w31a', '>=1.20'), 'unknown');
    assert.equal(satisfies('${version}', '[1,2)'), 'unknown');
    assert.equal(satisfies('1.0', '[1.0,foo)'), 'unknown');
    assert.equal(compareVersions('1.20', '1.20.0'), 0);
  });

  console.log('toml');
  test('parses a mods.toml subset', () => {
    const t = parseToml(`modLoader="javafml"
loaderVersion="[47,)"
[[mods]]
modId="core" # comment
version="1.0"
enabled=true
weight=1_000
description='''
Line one
Line "two"'''
[[dependencies.core]]
  modId="forge"
  mandatory=true
  versionRange="[47,)"
[[dependencies.core]]
  modId="minecraft"
  mandatory=false
  versionRange="[1.20.1,1.21)"
`);
    assert.equal(t.mods[0].modId, 'core');
    assert.equal(t.mods[0].enabled, true);
    assert.equal(t.mods[0].weight, 1000);
    assert.equal(t.mods[0].description, 'Line one\nLine "two"');
    assert.equal(t.dependencies.core.length, 2);
    assert.equal(t.dependencies.core[1].mandatory, false);
    assert.throws(() => parseToml('key = "unterminated'), /TOML/);
  });

  // -------------------------------------------------------------------------
  // Fabric pack: missing dep, duplicates, MC incompatibility, breaks, packs
  const fab = join(tmp, 'fabric-pack');
  write('fabric-pack/mods/fabric-api.jar', fabricJar(
    { id: 'fabric-api', version: '0.92.0+1.20.1', provides: ['fabric'], depends: { minecraft: '>=1.20.1 <1.20.2' },
      jars: [{ file: 'META-INF/jars/fabric-api-base.jar' }] },
    { 'META-INF/jars/fabric-api-base.jar': fabricJar({ id: 'fabric-api-base', version: '0.4.31' }) }));
  write('fabric-pack/mods/alpha.jar', fabricJar({
    id: 'alpha', name: 'Alpha', version: '1.2.0',
    depends: { fabricloader: '>=0.14', minecraft: '~1.20', java: '>=17', fabric: '*', 'fabric-api-base': '>=0.4', missinglib: '>=1.0' },
  }));
  write('fabric-pack/mods/dupe-1.0.jar', fabricJar({ id: 'dupe', version: '1.0.0', depends: { minecraft: '1.20.1' } }));
  write('fabric-pack/mods/dupe-1.1.jar', fabricJar({ id: 'dupe', version: '1.1.0', depends: { minecraft: '1.20.1' } }));
  write('fabric-pack/mods/oldmod.jar', fabricJar({ id: 'oldmod', version: '3.0', depends: { minecraft: '1.16.x' } }));
  write('fabric-pack/mods/breaker.jar', fabricJar({ id: 'breaker', version: '1.0', breaks: { alpha: '<2.0' }, conflicts: { oldmod: '*' } }));
  write('fabric-pack/mods/needs-new-alpha.jar', fabricJar({ id: 'addon', version: '1.0', depends: { alpha: '>=2.0' } }));
  write('fabric-pack/mods/forge-only.jar', makeZip({ 'META-INF/mods.toml': 'modLoader="javafml"\n[[mods]]\nmodId="forgething"\nversion="1.0"\n' }));
  write('fabric-pack/mods/readme.jar', makeZip({ 'readme.txt': 'nothing here' }));
  write('fabric-pack/datapacks/old-dp.zip', makeZip({ 'pack.mcmeta': '{"pack":{"pack_format":10,"description":"old"}}', 'data/x/functions/a.mcfunction': 'say hi' }));
  write('fabric-pack/datapacks/good-dp/pack.mcmeta', '{"pack":{"pack_format":15,"description":"good"}}');
  write('fabric-pack/datapacks/good-dp/data/x/tags/functions/load.json', '{"values":[]}');
  write('fabric-pack/resourcepacks/multi.zip', makeZip({ 'pack.mcmeta': '{"pack":{"pack_format":13,"supported_formats":[13,22]}}', 'assets/minecraft/lang/en_us.json': '{}' }));

  console.log('fabric pack');
  const entries = scanFolder(fab);
  const report = analyze(entries, { minecraft: '1.20.1', loader: 'fabric' });

  test('scanFolder classifies files with posix relative paths', () => {
    const kinds = Object.fromEntries(entries.map((e) => [e.file, e.kind]));
    assert.equal(kinds['mods/alpha.jar'], 'mod');
    assert.equal(kinds['datapacks/old-dp.zip'], 'datapack');
    assert.equal(kinds['datapacks/good-dp'], 'datapack');
    assert.equal(kinds['resourcepacks/multi.zip'], 'resourcepack');
    assert.equal(kinds['mods/readme.jar'], 'unknown');
    const alpha = entries.find((e) => e.id === 'alpha');
    assert.equal(alpha.loader, 'fabric');
    assert.equal(alpha.minecraft, '~1.20');
    assert.equal(alpha.depends.find((d) => d.id === 'minecraft').platform, true);
    assert.equal(alpha.depends.find((d) => d.id === 'java').platform, true);
    assert.equal(alpha.depends.find((d) => d.id === 'missinglib').platform, false);
    assert.match(alpha.sha1, /^[0-9a-f]{40}$/);
    assert.deepEqual(entries.find((e) => e.id === 'fabric-api').bundled.map((b) => b.id), ['fabric-api-base']);
  });
  test('missing mandatory dependency', () => {
    const miss = codes(report, 'MISSING_DEPENDENCY');
    assert.equal(miss.length, 1);
    assert.match(miss[0].message, /missinglib/);
    assert.equal(miss[0].severity, 'error');
    assert.deepEqual(miss[0].files, ['mods/alpha.jar']);
    // "fabric" (via provides) and "fabric-api-base" (bundled) count as present; platform deps are skipped
    assert.ok(!report.issues.some((i) => i.code !== "MC_INCOMPATIBLE" && /requires (fabric|fabric-api-base|minecraft|java|fabricloader) /.test(i.message)));
  });
  test('duplicate mod ids', () => {
    const d = codes(report, 'DUPLICATE_MOD');
    assert.equal(d.length, 1);
    assert.deepEqual(d[0].files, ['mods/dupe-1.0.jar', 'mods/dupe-1.1.jar']);
  });
  test('incompatible minecraft range', () => {
    const m = codes(report, 'MC_INCOMPATIBLE');
    assert.deepEqual(m.map((i) => i.files[0]), ['mods/oldmod.jar']);
  });
  test('version-range violation and declared breaks/conflicts', () => {
    const v = codes(report, 'VERSION_MISMATCH');
    assert.equal(v.length, 1);
    assert.match(v[0].message, /addon needs alpha >=2\.0 but 1\.2\.0/);
    assert.equal(codes(report, 'BREAKS')[0].severity, 'error');
    assert.deepEqual(codes(report, 'BREAKS')[0].files, ['mods/alpha.jar', 'mods/breaker.jar']);
    assert.equal(codes(report, 'CONFLICTS')[0].severity, 'warning');
  });
  test('mixed loaders and unrecognized files', () => {
    assert.equal(codes(report, 'MIXED_LOADERS').length, 1);
    assert.deepEqual(codes(report, 'LOADER_MISMATCH').map((i) => i.files[0]), ['mods/forge-only.jar']);
    assert.deepEqual(codes(report, 'UNRECOGNIZED_FILE').map((i) => i.files[0]), ['mods/readme.jar']);
  });
  test('datapack with wrong pack_format', () => {
    const p = codes(report, 'PACK_FORMAT_MISMATCH');
    assert.deepEqual(p.map((i) => i.files[0]), ['datapacks/old-dp.zip']); // multi.zip's 13-22 range covers 15
    assert.equal(p[0].severity, 'warning');
    assert.match(p[0].message, /pack_format 10; minecraft 1\.20\.1 expects 15/);
  });
  test('issues are sorted by severity', () => {
    const ranks = report.issues.map((i) => ({ error: 0, warning: 1, info: 2 })[i.severity]);
    assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b));
    assert.equal(report.summary.errors, report.issues.filter((i) => i.severity === 'error').length);
  });
  test('profile is reproducible', () => {
    const again = analyze(scanFolder(fab), { minecraft: '1.20.1', loader: 'fabric' });
    assert.deepEqual(again.profile, report.profile);
    assert.match(report.profile.fingerprint, /^[0-9a-f]{40}$/);
    const ids = report.profile.mods.map((m) => m.id);
    assert.deepEqual(ids, [...ids].sort());
    assert.equal(report.profile.minecraft, '1.20.1');
    assert.equal(report.profile.datapacks.length, 2);
    // Changing a file changes the fingerprint.
    write('fabric-pack/mods/oldmod.jar', fabricJar({ id: 'oldmod', version: '3.1', depends: { minecraft: '1.16.x' } }));
    const changed = analyze(scanFolder(fab), { minecraft: '1.20.1', loader: 'fabric' });
    assert.notEqual(changed.profile.fingerprint, report.profile.fingerprint);
  });
  test('infers minecraft and loader when omitted', () => {
    const r = analyze(entries);
    assert.equal(r.target.loader, 'fabric');
    assert.equal(r.target.minecraft, '1.20.1');
    assert.deepEqual(r.target.inferred, { minecraft: true, loader: true });
    assert.equal(codes(r, 'TARGET_INFERRED').length, 1);
  });

  // -------------------------------------------------------------------------
  // Forge / NeoForge pack
  const forge = join(tmp, 'forge-instance');
  write('forge-instance/.minecraft/mods/corelib.jar', makeZip({
    'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\r\nImplementation-Version: 2.1.0\r\n',
    'META-INF/mods.toml': `modLoader="javafml"
loaderVersion="[47,)"
license="MIT"
[[mods]]
modId="corelib"
version="\${file.jarVersion}"
displayName="Core Lib"
description='''
A library.
'''
[[mods]]
modId="corelib_extras"
version="2.1.0"
[[dependencies.corelib]]
    modId="forge"
    mandatory=true
    versionRange="[47,)"
    ordering="NONE"
    side="BOTH"
[[dependencies.corelib]]
    modId="minecraft"
    mandatory=true
    versionRange="[1.20.1,1.21)"
    ordering="NONE"
    side="BOTH"
`,
  }));
  write('forge-instance/.minecraft/mods/addon.jar', makeZip({
    'META-INF/mods.toml': `modLoader="javafml"
loaderVersion="[47,)"
[[mods]]
modId="addon"
version="1.0.0"
[[dependencies.addon]]
    modId="corelib"
    mandatory=true
    versionRange="[2.0,3.0)"
[[dependencies.addon]]
    modId="corelib_extras"
    mandatory=true
    versionRange="[2,)"
[[dependencies.addon]]
    modId="jei"
    mandatory=false
    versionRange="[15,)"
[[dependencies.addon]]
    modId="minecraft"
    mandatory=true
    versionRange="[1.20,1.21)"
`,
    'pack.mcmeta': '{"pack":{"pack_format":15}}', // mods often ship one; must stay kind 'mod'
  }));
  write('forge-instance/.minecraft/mods/neo.jar', makeZip({
    'META-INF/neoforge.mods.toml': `modLoader="javafml"
[[mods]]
modId="neomod"
version="1.0"
[[dependencies.neomod]]
modId="corelib"
type="incompatible"
versionRange="[2,)"
`,
  }));

  console.log('forge pack');
  const fEntries = scanFolder(forge);
  const fReport = analyze(fEntries, { minecraft: '1.20.1', loader: 'forge' });
  test('mods.toml parsed and normalized', () => {
    const core = fEntries.find((e) => e.id === 'corelib');
    assert.equal(core.file, '.minecraft/mods/corelib.jar');
    assert.equal(core.loader, 'forge');
    assert.equal(core.version, '2.1.0'); // from MANIFEST via ${file.jarVersion}
    assert.equal(core.minecraft, '[1.20.1,1.21)');
    assert.deepEqual(core.provides, ['corelib_extras']);
    const addon = fEntries.find((e) => e.id === 'addon');
    assert.equal(addon.kind, 'mod');
    assert.deepEqual(addon.depends.find((d) => d.id === 'jei'), { id: 'jei', range: '[15,)', mandatory: false, platform: false, kind: 'optional', side: undefined, for: 'addon' });
  });
  test('mandatory dependency satisfied, optional absent is fine', () => {
    const depIssues = fReport.issues.filter((i) => /DEPENDENCY|VERSION/.test(i.code) && i.files.includes('.minecraft/mods/addon.jar'));
    assert.deepEqual(depIssues, []);
    assert.equal(codes(fReport, 'MC_INCOMPATIBLE').length, 0);
  });
  test('neoforge incompatible dependency + loader mismatch on forge', () => {
    assert.equal(codes(fReport, 'BREAKS').length, 1);
    assert.match(codes(fReport, 'BREAKS')[0].message, /neomod is incompatible with corelib/);
    assert.deepEqual(codes(fReport, 'LOADER_MISMATCH').map((i) => i.files[0]), ['.minecraft/mods/neo.jar']);
  });
  test('mandatory dependency version violation on forge', () => {
    write('forge-instance/.minecraft/mods/addon2.jar', makeZip({
      'META-INF/mods.toml': '[[mods]]\nmodId="addon2"\nversion="1"\n[[dependencies.addon2]]\nmodId="corelib"\nmandatory=true\nversionRange="[3.0,)"\n',
    }));
    const r = analyze(scanFolder(forge), { minecraft: '1.20.1', loader: 'forge' });
    const v = codes(r, 'VERSION_MISMATCH');
    assert.equal(v.length, 1);
    assert.equal(v[0].severity, 'error');
  });
  test('legacy mcmod.info is parsed', () => {
    const p = write('legacy/mods/old.jar', makeZip({ 'mcmod.info': '[{"modid":"oldie","name":"Oldie","version":"1.0","mcversion":"1.12.2","requiredMods":["baubles"]}]' }));
    const rec = parseFile(p);
    assert.equal(rec.loader, 'legacy-forge');
    assert.equal(rec.minecraft, '1.12.2');
    const r = analyze([rec], { minecraft: '1.20.1', loader: 'forge' });
    assert.equal(codes(r, 'MC_INCOMPATIBLE').length, 1);
    assert.equal(codes(r, 'MISSING_DEPENDENCY').length, 1);
  });
  test('quilt mod metadata', () => {
    const p = write('q/mods/q.jar', makeZip({ 'quilt.mod.json': JSON.stringify({
      schema_version: 1,
      quilt_loader: { id: 'qmod', version: '2.0.0', metadata: { name: 'Q' },
        depends: ['quilt_loader', { id: 'minecraft', versions: '>=1.20' }, { id: 'qsl', versions: { any: ['6.x', '7.x'] } }, { id: 'opt', optional: true }],
        provides: [{ id: 'q-alias', version: '2.0.0' }] },
    }) }));
    const rec = parseFile(p);
    assert.equal(rec.loader, 'quilt');
    assert.equal(rec.minecraft, '>=1.20');
    assert.deepEqual(rec.provides, ['q-alias']);
    assert.deepEqual(rec.depends.find((d) => d.id === 'qsl').range, ['6.x', '7.x']);
    assert.equal(rec.depends.find((d) => d.id === 'opt').mandatory, false);
    assert.equal(rec.depends.find((d) => d.id === 'quilt_loader').platform, true);
  });
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
