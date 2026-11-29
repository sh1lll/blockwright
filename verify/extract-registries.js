// Extracts authoritative per-version registries (blocks with properties, items,
// entities, block entities, biomes, structures) from official server jars using
// Mojang's own data generator, into data/registries/<version>.json.
//
//   node verify/extract-registries.js [1.21.3 1.20.6 ...]

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openZip } from '../studios/modpack/zip.js';
import { javaFor, SERVERS, serverVersions } from '../core/mcserver.js';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'data', 'registries');
mkdirSync(OUT, { recursive: true });

// The game jar is nested inside the 1.18+ "bundler" server jar.
function innerJar(jarPath) {
  const outer = openZip(jarPath);
  const inner = outer.list().map(e => e.name ?? e).find(n => /^META-INF\/versions\/.+\/server-.+\.jar$/.test(n));
  return inner ? openZip(outer.read(inner)) : outer;
}

const strip = id => id.replace(/^minecraft:/, '');

// World-generation data that decides where structures can appear: placement
// (structure_set), each structure's biome tag, and the resolved biome tags.
function worldgen(game) {
  const files = game.list().map(e => e.name ?? e);
  const json = n => { try { return JSON.parse(game.readText(n)); } catch { return null; } };
  const under = dir => files.filter(n => n.startsWith(`data/minecraft/${dir}/`) && n.endsWith('.json'));
  const name = (n, dir) => n.slice(`data/minecraft/${dir}/`.length, -5);
  const structureSets = {};
  for (const f of under('worldgen/structure_set')) structureSets[name(f, 'worldgen/structure_set')] = json(f);
  const structures = {};
  for (const f of under('worldgen/structure')) {
    const j = json(f);
    if (j) structures[name(f, 'worldgen/structure')] = { type: j.type, biomes: j.biomes, step: j.step };
  }
  const rawTags = {};
  for (const f of under('tags/worldgen/biome')) rawTags[name(f, 'tags/worldgen/biome')] = json(f)?.values || [];
  const resolve = (tag, seen = new Set()) => {
    if (seen.has(tag)) return [];
    seen.add(tag);
    return (rawTags[tag] || []).flatMap(v => {
      const id = typeof v === 'string' ? v : v.id;
      return id.startsWith('#') ? resolve(strip(id.slice(1)), seen) : [strip(id)];
    });
  };
  const biomeTags = {};
  for (const t of Object.keys(rawTags)) if (t.startsWith('has_structure/')) biomeTags[t] = [...new Set(resolve(t))].sort();
  return { structureSets, structures, biomeTags };
}

function extract(version) {
  const jar = join(SERVERS, version, 'server.jar');
  const work = mkdtempSync(join(tmpdir(), `bw-reg-${version}-`));
  try {
    const game = innerJar(jar);
    const bundled = game !== null && openZip(jar).list().some(e => (e.name ?? e).startsWith('META-INF/versions/'));
    const args = bundled
      ? ['-DbundlerMainClass=net.minecraft.data.Main', '-jar', jar, '--reports', '--output', join(work, 'gen')]
      : ['-cp', jar, 'net.minecraft.data.Main', '--reports', '--output', join(work, 'gen')];
    execFileSync(javaFor(version), ['-Xmx1G', ...args], { cwd: work, stdio: 'pipe', timeout: 300000 });
    const reports = join(work, 'gen', 'reports');

    const versionJson = JSON.parse(game.readText('version.json'));
    const blocksRaw = JSON.parse(readFileSync(join(reports, 'blocks.json'), 'utf8'));
    const blocks = {};
    for (const [id, b] of Object.entries(blocksRaw)) {
      const def = b.states.find(s => s.default)?.properties || {};
      blocks[strip(id)] = { props: b.properties || {}, default: def };
    }
    const regs = JSON.parse(readFileSync(join(reports, 'registries.json'), 'utf8'));
    const reg = name => Object.keys(regs[`minecraft:${name}`]?.entries || {}).map(strip).sort();

    // Biomes / structures: datapack registries live as JSON files in the jar (1.19.3+),
    // in generated worldgen reports (1.18.x), or in the builtin registry list (older).
    const names = dir => game.list().map(e => e.name ?? e).filter(n => n.startsWith(`data/minecraft/${dir}/`) && n.endsWith('.json'))
      .map(n => n.slice(`data/minecraft/${dir}/`.length, -5)).sort();
    const reportNames = dir => {
      const p = join(reports, 'worldgen', 'minecraft', dir);
      return existsSync(p) ? readdirSync(p).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).sort() : [];
    };
    let biomes = names('worldgen/biome');
    if (!biomes.length) biomes = reportNames('worldgen/biome');
    if (!biomes.length) biomes = reg('worldgen/biome');
    let structures = names('worldgen/structure');
    if (!structures.length) structures = reportNames('worldgen/configured_structure_feature');
    if (!structures.length) structures = reg('worldgen/structure_feature');

    const out = {
      worldgen: worldgen(game),
      version,
      dataVersion: versionJson.world_version,
      protocol: versionJson.protocol_version,
      packFormat: versionJson.pack_version?.data ?? versionJson.pack_version,
      blocks,
      items: reg('item'),
      entities: reg('entity_type'),
      blockEntities: reg('block_entity_type'),
      components: reg('data_component_type'),
      biomes,
      structures,
      source: `Mojang data generator, server ${version}`,
    };
    writeFileSync(join(OUT, `${version}.json`), JSON.stringify(out));
    return out;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const wanted = process.argv.slice(2).length ? process.argv.slice(2) : serverVersions();
for (const v of wanted) {
  const r = extract(v);
  console.log(`${v}: DataVersion ${r.dataVersion}, ${Object.keys(r.blocks).length} blocks, ${r.items.length} items, ${r.entities.length} entities, ${r.blockEntities.length} block entities, ${r.biomes.length} biomes, ${r.structures.length} structures`);
}
