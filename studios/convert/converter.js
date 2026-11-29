// World conversion for Java Edition.
//
//   upgrade    — Mojang's own upgrader: the official server of the target version
//                re-reads and rewrites every chunk (--forceUpgrade). Optional selective
//                regeneration deletes barely-visited chunks first so newer terrain
//                generates there.
//   downgrade  — our rewrite, within the 1.18+ chunk format (DataVersion >= 2860):
//                blocks, block properties, biomes, block entities, entities, items,
//                scheduled ticks and structure references the target lacks are
//                remapped or removed, and every change is counted in the loss report.
//
// The source world is never modified: conversions write a new folder, and each one
// records a checkpoint (settings, loss report, validation) in <world>/blockwright/.

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { Server, serverVersions } from '../../core/mcserver.js';
import { inspectWorld } from '../version/inspect.js';
import { decodeSection, encodeSection, FIRST_ANVIL_118_DATA_VERSION } from './chunk.js';
import { makeMapper } from './mapping.js';
import { get, readTyped, t, TAG, writeTyped } from './nbt-typed.js';
import { iterateRegion, writeRegion } from './region.js';
import { downgradeLayout, downgradeLevelFormat, GAME_RULES_DV, NEW_LAYOUT_DV, usesNewLayout } from './layout.js';
import { CHUNKER_TARGETS, chunkerAvailable, chunkerFormat, chunkerInstalled, ensureChunker, runChunker } from './chunker.js';
import { BedrockServer, bedrockAvailable, bedrockVersion } from '../../core/bedrockserver.js';
import { availableRegistries, loadRegistry } from './registry.js';
import { findDimensions, scanWorld } from './world.js';

const ITEM_COMPONENTS_DV = 3837; // 1.20.5: item stacks moved from NBT `tag` to `components`
const SEED_PER_DIMENSION_UNTIL_DV = 3105; // before 1.19 each dimension generator stored its own seed
// Format boundaries learned by diffing worlds upgraded with the official servers
// (verify/format-diff.js):
const FORMAT_1_21_5_DV = 4325; // enchantments lost `levels`, text became NBT, entity `equipment`, fall_distance
const PALETTE_V2_DV = 5023;    // 26.3: block palette entries are "id" strings or {id, properties}

// ----------------------------------------------------------------- 1.21.5 format reversal

const TEXT_BOOLEANS = new Set(['bold', 'italic', 'underlined', 'strikethrough', 'obfuscated', 'interpret']);
function textPlain(node) {
  if (node.type === TAG.String) return node.value;
  if (node.type === TAG.List) return node.value.map(textPlain);
  if (node.type === TAG.Compound) {
    const o = {};
    for (const [k, v] of node.value) o[k === '' ? 'text' : k] = TEXT_BOOLEANS.has(k) && v.type === TAG.Byte ? !!v.value : textPlain(v);
    return o;
  }
  return node.value;
}
// 1.21.5+ stores text as NBT; older versions expect a JSON string.
const textToJson = node => t.string(JSON.stringify(textPlain(node)));

function downgradeTextComponents(comps) {
  for (const key of ['minecraft:custom_name', 'minecraft:item_name']) {
    const v = comps.value.get(key);
    if (v) comps.value.set(key, textToJson(v));
  }
  const lore = comps.value.get('minecraft:lore');
  if (lore?.type === TAG.List) comps.value.set('minecraft:lore', t.list(lore.value.map(textToJson), TAG.String));
  for (const key of ['minecraft:enchantments', 'minecraft:stored_enchantments']) {
    const v = comps.value.get(key);
    if (isCompound(v) && !v.value.has('levels')) comps.value.set(key, t.compound({ levels: v }));
  }
}

const EQUIP_ARMOR = ['feet', 'legs', 'chest', 'head'];
const EQUIP_HANDS = ['mainhand', 'offhand'];
function downgradeEntity(e, ctx) {
  const eq = cget(e, 'equipment');
  if (isCompound(eq)) {
    const slot = k => eq.value.get(k) || t.compound({});
    e.value.set('ArmorItems', t.list(EQUIP_ARMOR.map(slot), TAG.Compound));
    e.value.set('HandItems', t.list(EQUIP_HANDS.map(slot), TAG.Compound));
    e.value.delete('equipment');
    ctx.report.add(ctx.report.itemData, 'equipment→ArmorItems/HandItems');
  }
  const fall = cget(e, 'fall_distance');
  if (fall) { e.value.set('FallDistance', t.float(fall.value)); e.value.delete('fall_distance'); }
  const name = cget(e, 'CustomName');
  if (name) e.value.set('CustomName', textToJson(name));
}

// Players kept armor in Inventory slots before 1.21.5.
function downgradePlayer(p, ctx) {
  const eq = cget(p, 'equipment');
  const inv = cget(p, 'Inventory');
  if (!isCompound(eq) || inv?.type !== TAG.List) return;
  const slots = { feet: 100, legs: 101, chest: 102, head: 103, offhand: -106 };
  for (const [k, s] of Object.entries(slots)) {
    const item = eq.value.get(k);
    if (!item) continue;
    item.value.set('Slot', t.byte(s));
    inv.value.push(item);
  }
  inv.itemType = TAG.Compound;
  p.value.delete('equipment');
  ctx.report.add(ctx.report.itemData, 'player equipment→Inventory slots');
}

// Reads a palette entry in any format: {Name, Properties}, "id", {"": "id"} or {id, properties}.
function paletteEntry(entry) {
  if (entry.type === TAG.String) return { name: entry.value, props: null };
  const wrapped = cget(entry, '');
  if (wrapped) return { name: wrapped.value, props: null };
  const name = str(cget(entry, 'Name')) ?? str(cget(entry, 'id'));
  const propsNode = cget(entry, 'Properties') ?? cget(entry, 'properties');
  const props = propsNode ? Object.fromEntries([...propsNode.value].map(([k, n]) => [k, n.value])) : null;
  return { name, props };
}
const strip = id => String(id).replace(/^minecraft:/, '');
const ns = id => (String(id).includes(':') ? id : `minecraft:${id}`);

// ----------------------------------------------------------------- loss report

class Report {
  constructor() {
    this.blocks = new Map(); this.blockProps = new Map(); this.biomes = new Map();
    this.entities = new Map(); this.blockEntities = new Map(); this.items = new Map();
    this.itemData = new Map(); this.components = new Map(); this.structures = new Map();
    this.ticks = 0; this.chunks = 0; this.regions = 0; this.errors = []; this.regenerated = 0;
  }
  add(map, key, n = 1) { map.set(key, (map.get(key) || 0) + n); }
  toJSON() {
    const list = (m, [a, b]) => [...m].sort((x, y) => y[1] - x[1]).map(([k, n]) => { const [from, to] = k.split('→'); return { [a]: from, [b]: to ?? null, count: n }; });
    return {
      chunks: this.chunks, regions: this.regions, regenerated: this.regenerated,
      blocks: list(this.blocks, ['from', 'to']), blockProperties: list(this.blockProps, ['block', 'dropped']),
      biomes: list(this.biomes, ['from', 'to']), entities: list(this.entities, ['from', 'to']),
      blockEntities: list(this.blockEntities, ['from', 'to']), items: list(this.items, ['from', 'to']),
      itemData: list(this.itemData, ['field', 'outcome']), components: list(this.components, ['component', 'outcome']),
      structures: list(this.structures, ['structure', 'outcome']), scheduledTicksRemoved: this.ticks,
      layout: this.layout || [],
      errors: this.errors.slice(0, 50),
    };
  }
}

// ----------------------------------------------------------------- typed helpers

const cget = (node, key) => get(node, key);
const str = node => (node?.type === TAG.String ? node.value : undefined);
const isCompound = n => n?.type === TAG.Compound;

// ----------------------------------------------------------------- items

// Converts one item stack compound in place (returns false to remove it).
function convertItem(node, ctx) {
  const id = str(cget(node, 'id'));
  if (!id) return true;
  const m = ctx.map.item(id);
  if (m.changed) ctx.report.add(ctx.report.items, `${strip(id)}→${m.id ?? 'removed'}`);
  if (!m.id) return false;
  node.value.set('id', t.string(ns(m.id)));

  const sourceModern = node.value.has('count') || node.value.has('components');
  const targetModern = ctx.target.dataVersion >= ITEM_COMPONENTS_DV;
  if (sourceModern && targetModern) {
    const comps = cget(node, 'components');
    if (ctx.fmt1215 && isCompound(comps)) downgradeTextComponents(comps);
    if (isCompound(comps) && ctx.target.components) {
      for (const k of [...comps.value.keys()]) {
        const known = ctx.target.components.has(strip(k.replace(/^!/, '')));
        if (!known) { comps.value.delete(k); ctx.report.add(ctx.report.components, `${strip(k)}→removed`); }
      }
    }
    walkItems(comps, ctx); // bundles, containers inside items
  } else if (sourceModern && !targetModern) {
    // 1.20.5+ → older: rebuild the legacy shape, keeping what has a direct equivalent.
    const count = cget(node, 'count')?.value ?? 1;
    const comps = cget(node, 'components');
    const tag = new Map();
    if (isCompound(comps)) {
      for (const [k, v] of comps.value) {
        const key = strip(k);
        if (key === 'damage') { tag.set('Damage', t.int(v.value)); ctx.report.add(ctx.report.itemData, 'damage→kept'); }
        else if (key === 'custom_name') { tag.set('display', t.compound({ Name: ctx.fmt1215 ? textToJson(v) : t.string(v.value) })); ctx.report.add(ctx.report.itemData, 'custom_name→kept'); }
        else if (key === 'enchantments' || key === 'stored_enchantments') {
          const levels = cget(v, 'levels') ?? v;
          const list = isCompound(levels) ? [...levels.value].map(([e, l]) => t.compound({ id: t.string(ns(e)), lvl: t.short(l.value) })) : [];
          tag.set(key === 'enchantments' ? 'Enchantments' : 'StoredEnchantments', t.list(list, TAG.Compound));
          ctx.report.add(ctx.report.itemData, `${key}→kept`);
        } else ctx.report.add(ctx.report.itemData, `${key}→lost`);
      }
    }
    const legacy = new Map([['id', node.value.get('id')], ['Count', t.byte(Math.min(127, count))]]);
    if (node.value.has('Slot')) legacy.set('Slot', node.value.get('Slot'));
    if (tag.size) legacy.set('tag', t.compound(tag));
    node.value = legacy;
  } else {
    walkItems(cget(node, 'tag'), ctx);
  }
  return true;
}

// Finds item stacks anywhere below `node` (containers, armor, hands, item frames...).
function walkItems(node, ctx) {
  if (!node) return;
  if (node.type === TAG.Compound) {
    for (const [k, v] of node.value) {
      if (isItemStack(v)) { if (!convertItem(v, ctx)) node.value.delete(k); }
      else walkItems(v, ctx);
    }
  } else if (node.type === TAG.List && node.itemType === TAG.Compound) {
    node.value = node.value.filter(v => !isItemStack(v) || convertItem(v, ctx));
    for (const v of node.value) if (!isItemStack(v)) walkItems(v, ctx);
  }
}
const isItemStack = n => isCompound(n) && n.value.has('id') && (n.value.has('count') || n.value.has('Count')) && !n.value.has('Pos');

// ----------------------------------------------------------------- entities

function convertEntityList(list, ctx) {
  if (!list || list.type !== TAG.List) return;
  list.value = list.value.filter(e => {
    const id = str(cget(e, 'id'));
    if (!id) return true;
    const m = ctx.map.entity(id);
    if (m.changed) ctx.report.add(ctx.report.entities, `${strip(id)}→${m.id ?? 'removed'}`);
    if (!m.id) return false;
    e.value.set('id', t.string(ns(m.id)));
    if (ctx.fmt1215) downgradeEntity(e, ctx);
    convertEntityList(cget(e, 'Passengers'), ctx);
    walkItems(e, ctx);
    return true;
  });
}

// ----------------------------------------------------------------- chunks

function convertChunk(root, ctx) {
  const v = root.value;
  v.set('DataVersion', t.int(ctx.target.dataVersion));

  for (const sec of cget(root, 'sections')?.value || []) {
    const d = decodeSection(sec);
    if (d.blockPalette) {
      d.blockPalette = d.blockPalette.map(entry => {
        const { name, props } = paletteEntry(entry);
        const m = ctx.map.block(name);
        const p = ctx.map.props(m.id, props);
        if (m.changed) entry.__changed = `${strip(name)}→${m.id}`;
        if (!m.changed) for (const k of p.dropped) entry.__dropped = [...(entry.__dropped || []), `${m.id}→${k}`];
        const out = new Map([['Name', t.string(ns(m.id))]]);
        if (p.properties) out.set('Properties', t.compound(Object.fromEntries(Object.entries(p.properties).map(([k, val]) => [k, t.string(val)]))));
        const node = t.compound(out);
        node.__changed = entry.__changed;
        node.__dropped = entry.__dropped;
        return node;
      });
      // Count changes by block occurrences, not palette entries.
      if (d.blockPalette.some(e => e.__changed || e.__dropped)) {
        const counts = new Uint32Array(d.blockPalette.length);
        if (d.blocks) for (const i of d.blocks) counts[i]++; else counts[0] = 4096;
        d.blockPalette.forEach((e, i) => {
          if (!counts[i]) return;
          if (e.__changed) ctx.report.add(ctx.report.blocks, e.__changed, counts[i]);
          for (const k of e.__dropped || []) ctx.report.add(ctx.report.blockProps, k, counts[i]);
        });
      }
      for (const e of d.blockPalette) { delete e.__changed; delete e.__dropped; }
      if (!d.blocks) d.blocks = new Uint16Array(4096);
    }
    if (d.biomePalette) {
      d.biomePalette = d.biomePalette.map(b => {
        const name = str(b) ?? b;
        const m = ctx.map.biome(name);
        if (m.changed) ctx.report.add(ctx.report.biomes, `${strip(name)}→${m.id}`);
        return t.string(ns(m.id));
      });
      if (!d.biomes) d.biomes = new Uint8Array(64);
    }
    const enc = encodeSection(d, { base: sec });
    sec.value = enc.value;
  }

  const bes = cget(root, 'block_entities');
  if (bes?.type === TAG.List) {
    bes.value = bes.value.filter(be => {
      const id = str(cget(be, 'id'));
      // "DUMMY" marks block entities still pending in partly generated chunks.
      // A block entity is only valid if its block is available too (not experiment-gated).
      const usable = x => ctx.target.blockEntitySet.has(x) && (!(x in ctx.target.blocks) || ctx.target.blockSet.has(x));
      if (ctx.fmt1215 && cget(be, 'CustomName')) be.value.set('CustomName', textToJson(cget(be, 'CustomName')));
      if (!id || id === 'DUMMY' || usable(strip(id))) { walkItems(be, ctx); return true; }
      // Keep the data when the replacement block has a block entity of the same kind.
      const block = ctx.map.block(strip(id)).id;
      if (usable(block)) {
        be.value.set('id', t.string(ns(block)));
        ctx.report.add(ctx.report.blockEntities, `${strip(id)}→${block}`);
        walkItems(be, ctx);
        return true;
      }
      ctx.report.add(ctx.report.blockEntities, `${strip(id)}→removed`);
      return false;
    });
  }
  convertEntityList(cget(root, 'entities'), ctx); // proto-chunk entities

  for (const key of ['block_ticks', 'fluid_ticks']) {
    const ticks = cget(root, key);
    if (ticks?.type !== TAG.List) continue;
    const before = ticks.value.length;
    ticks.value = ticks.value.filter(tk => {
      const id = strip(str(cget(tk, 'i')) || '');
      return !id || ctx.target.blockSet.has(id);
    });
    ctx.report.ticks += before - ticks.value.length;
  }

  const structs = cget(root, 'structures');
  for (const key of ['starts', 'References']) {
    const m = cget(structs, key);
    if (!isCompound(m)) continue;
    for (const id of [...m.value.keys()]) {
      if (!ctx.target.structureSet.has(strip(id))) { m.value.delete(id); ctx.report.add(ctx.report.structures, `${strip(id)}→removed`); }
    }
  }
  // Ask the older game to recompute lighting rather than trust newer light data.
  if (v.has('isLightOn')) v.set('isLightOn', t.byte(0));
}

// ----------------------------------------------------------------- whole world

function regionFiles(dir) {
  return existsSync(dir) ? readdirSync(dir).filter(f => /^r\.-?\d+\.-?\d+\.mca$/.test(f)).map(f => join(dir, f)) : [];
}

function rewriteRegions(dir, fn, ctx, { dryRun }) {
  for (const file of regionFiles(dir)) {
    const out = [];
    let touched = false;
    for (const c of iterateRegion(file)) {
      if (c.error) { ctx.report.errors.push(`${basename(file)} ${c.x},${c.z}: ${c.error.message}`); continue; }
      const { name, root } = readTyped(c.data);
      const keep = fn(root, c);
      touched = true;
      if (keep === false) continue;
      out.push({ x: c.x, z: c.z, timestamp: c.timestamp, data: dryRun ? null : writeTyped(name, root) });
    }
    ctx.report.regions++;
    if (!dryRun && touched) writeRegion(file, out);
  }
}

// 1.18.x reads the seed from every noise generator (and the End biome source);
// without it the game discards the settings and could generate with the wrong seed.
function addDimensionSeeds(wgs) {
  const seed = cget(wgs, 'seed');
  const dims = cget(wgs, 'dimensions');
  if (!seed || !isCompound(dims)) return;
  for (const dim of dims.value.values()) {
    const gen = cget(dim, 'generator');
    if (!isCompound(gen) || /flat|debug/.test(str(cget(gen, 'type')) || '')) continue;
    if (!gen.value.has('seed')) gen.value.set('seed', t.long(seed.value));
    const bs = cget(gen, 'biome_source');
    if (isCompound(bs) && /the_end/.test(str(cget(bs, 'type')) || '') && !bs.value.has('seed')) bs.value.set('seed', t.long(seed.value));
  }
}

function convertDatFile(file, ctx, { dryRun, player }) {
  if (!existsSync(file)) return;
  const raw = readFileSync(file);
  const { name, root } = readTyped(gunzipSync(raw));
  const data = player ? root : cget(root, 'Data');
  if (!data) return;
  if (player) {
    data.value.set('DataVersion', t.int(ctx.target.dataVersion));
    if (ctx.fmt1215) { downgradePlayer(data, ctx); downgradeEntity(data, ctx); }
    walkItems(data, ctx);
  } else {
    data.value.set('DataVersion', t.int(ctx.target.dataVersion));
    const ver = cget(data, 'Version');
    if (isCompound(ver)) {
      ver.value.set('Id', t.int(ctx.target.dataVersion));
      ver.value.set('Name', t.string(ctx.target.version));
      ver.value.set('Snapshot', t.byte(0));
    }
    const p = cget(data, 'Player');
    if (p) {
      p.value.set('DataVersion', t.int(ctx.target.dataVersion));
      if (ctx.fmt1215) { downgradePlayer(p, ctx); downgradeEntity(p, ctx); }
      walkItems(p, ctx);
    }
    const gw = cget(cget(data, 'DragonFight'), 'Gateways');
    if (ctx.fmt1215 && gw?.type === TAG.List) cget(data, 'DragonFight').value.set('Gateways', t.intArray(gw.value.map(n => n.value)));
    if (ctx.target.dataVersion < SEED_PER_DIMENSION_UNTIL_DV) addDimensionSeeds(cget(data, 'WorldGenSettings'));
  }
  if (!dryRun) writeFileSync(file, gzipSync(writeTyped(name, root)));
}

function downgradeWorld(worldDir, ctx, { dryRun, regenerate }) {
  for (const dim of findDimensions(worldDir)) {
    rewriteRegions(join(dim.dir, 'region'), (root, c) => {
      if (shouldRegenerate(root, regenerate)) { ctx.report.regenerated++; return false; }
      ctx.report.chunks++;
      convertChunk(root, ctx);
    }, ctx, { dryRun });
    rewriteRegions(join(dim.dir, 'entities'), root => {
      root.value.set('DataVersion', t.int(ctx.target.dataVersion));
      convertEntityList(cget(root, 'Entities'), ctx);
    }, ctx, { dryRun });
    // Points of interest are rebuilt by the game; stale types would only cause errors.
    if (!dryRun) rmSync(join(dim.dir, 'poi'), { recursive: true, force: true });
  }
  // 26.1 reorganised the world folder; older versions need the old layout back.
  if (usesNewLayout(worldDir) && ctx.target.dataVersion < NEW_LAYOUT_DV) {
    if (dryRun) ctx.report.layout = ['World folder will be moved back to the pre-26.1 layout (dimensions, players, game rules, weather, clock, world-gen settings, boss bars, dragon fight).'];
    else ctx.report.layout = downgradeLayout(worldDir, ctx.target.dataVersion);
  }
  // 1.21.11 changed game rules, spawn and world border storage in level.dat.
  if (ctx.source.dataVersion >= GAME_RULES_DV && ctx.target.dataVersion < GAME_RULES_DV) {
    const note = 'Game rules (renamed in 1.21.11), spawn point and world border will be restored to the older level.dat format.';
    if (dryRun) ctx.report.layout = [...(ctx.report.layout || []), note];
    else ctx.report.layout = [...(ctx.report.layout || []), ...downgradeLevelFormat(worldDir)];
  }
  convertDatFile(join(worldDir, 'level.dat'), ctx, { dryRun });
  if (!dryRun) rmSync(join(worldDir, 'level.dat_old'), { force: true });
  const pd = [join(worldDir, 'playerdata'), join(worldDir, 'players', 'data')].find(existsSync) || join(worldDir, 'playerdata');
  if (existsSync(pd)) for (const f of readdirSync(pd).filter(f => f.endsWith('.dat'))) convertDatFile(join(pd, f), ctx, { dryRun, player: true });
}

function shouldRegenerate(root, regenerate) {
  if (!regenerate) return false;
  // Pre-1.18 chunks keep everything under a "Level" compound.
  const level = cget(root, 'Level') ?? root;
  const inhabited = Number(cget(level, 'InhabitedTime')?.value ?? 0n);
  const bes = cget(level, 'block_entities') ?? cget(level, 'TileEntities');
  const hasBlockEntities = (bes?.value?.length ?? 0) > 0;
  return inhabited <= (regenerate.maxInhabitedTicks ?? 0) && (regenerate.includeBlockEntities || !hasBlockEntities);
}

function regenerateOnly(worldDir, ctx, regenerate) {
  for (const dim of findDimensions(worldDir)) {
    const removed = new Set();
    rewriteRegions(join(dim.dir, 'region'), (root, c) => {
      ctx.report.chunks++;
      if (shouldRegenerate(root, regenerate)) { ctx.report.regenerated++; removed.add(`${c.cx},${c.cz}`); return false; }
    }, ctx, { dryRun: false });
    for (const sub of ['entities', 'poi']) {
      rewriteRegions(join(dim.dir, sub), (root, c) => !removed.has(`${c.cx},${c.cz}`), ctx, { dryRun: false });
    }
  }
}

// ----------------------------------------------------------------- public API

export function describeSource(worldDir) {
  const w = inspectWorld(worldDir);
  return { edition: w.edition, name: w.report.levelName, version: w.report.version, dataVersion: w.level.dataVersion ?? null, seed: w.report.seed };
}

// "bedrock:1.26.50" | "java:1.16.5" | "1.21.3" (Java)
function parseTarget(t) {
  const m = String(t).match(/^(java|bedrock):(.+)$/);
  return m ? { edition: m[1], version: m[2] } : { edition: 'java', version: String(t) };
}

// Conversions our own engine doesn't do go through Chunker: any Bedrock side, or Java below 1.18.
function usesChunker(source, target) {
  if (source.edition !== 'java' || target.edition !== 'java') return true;
  if (!availableRegistries().includes(target.version)) return true;
  return loadRegistry(target.version).dataVersion < FIRST_ANVIL_118_DATA_VERSION;
}

function chunkerPlan(source, target) {
  return {
    source, target, method: 'chunker', supported: chunkerAvailable(),
    reason: chunkerAvailable() ? undefined : 'Chunker is not installed.',
    summary: `Converted with Chunker (Hive Games, MIT) to ${target.edition === 'java' ? 'Java' : 'Bedrock'} ${target.version}, then loaded in the official ${target.edition === 'java' ? 'Java' : 'Bedrock'} server to check it.`,
    notes: [
      'Blocks, biomes, block entities (chests and their items, signs…), items and player data are converted by Chunker.',
      ...(chunkerInstalled() ? [] : ['Chunker (MIT, Hive Games, about 32 MB) is downloaded the first time you convert; it needs Java 21 or newer.']),
      'Not converted by Chunker (its documented limits): entities other than paintings and item frames — mobs, armor stands and animals are lost — and structure data such as village and stronghold records.',
      ...(prestep(source, target) ? ['Blocks the older version lacks are first replaced with look-alikes by Blockwright (a 1.18.2 downgrade), so Chunker does not turn them into air.'] : []),
      target.edition === 'bedrock' ? `Validation uses the official Bedrock Dedicated Server ${bedrockVersion() || ''} (needs the Bedrock tools set up).` : (serverVersions().includes(target.version) ? `Validation uses the official ${target.version} server.` : `No official ${target.version} server is downloaded, so this result is not validated.`),
    ],
  };
}

export function supportedTargets() {
  const own = availableRegistries().filter(v => loadRegistry(v).dataVersion >= FIRST_ANVIL_118_DATA_VERSION).map(v => loadRegistry(v)).sort((a, b) => a.dataVersion - b.dataVersion)
    .map(r => ({ id: r.version, edition: 'java', version: r.version, dataVersion: r.dataVersion, engine: 'blockwright', validated: serverVersions().includes(r.version) }));
  if (!chunkerAvailable()) return own;
  const java = CHUNKER_TARGETS.java.map(v => ({ id: `java:${v}`, edition: 'java', version: v, engine: 'chunker', validated: serverVersions().includes(v) }));
  const bedrock = CHUNKER_TARGETS.bedrock.map(v => ({ id: `bedrock:${v}`, edition: 'bedrock', version: v, engine: 'chunker', validated: bedrockAvailable() }));
  return [...java, ...own, ...bedrock];
}

function method(source, target) {
  if (target.dataVersion === source.dataVersion) return 'same';
  if (target.dataVersion > source.dataVersion) return serverVersions().includes(target.version) ? 'upgrade' : 'unsupported';
  if (source.dataVersion < FIRST_ANVIL_118_DATA_VERSION) return 'unsupported';
  if (target.dataVersion < FIRST_ANVIL_118_DATA_VERSION) return 'unsupported';
  return 'downgrade';
}

const UNSUPPORTED_REASON = 'Downgrades below 1.18 need a different chunk format and world height (-64..320 → 0..256); not supported yet. Upgrades need the official server for the target version.';

// Dry run: everything a real conversion would change, without writing anything.
export function planConversion(worldDir, targetSpec, { rules = {}, regenerate = null } = {}) {
  const source = describeSource(worldDir);
  const want = parseTarget(targetSpec);
  if (usesChunker(source, want)) return chunkerPlan(source, want);
  const targetVersion = want.version;
  const target = withComponents(loadRegistry(targetVersion));
  const how = method(source, target);
  const plan = { source, target: { version: target.version, dataVersion: target.dataVersion }, method: how, rules, regenerate };
  if (how === 'unsupported') return { ...plan, supported: false, reason: UNSUPPORTED_REASON };
  if (how === 'upgrade') {
    const scan = scanWorld(worldDir, { decode: false });
    return {
      ...plan, supported: true,
      summary: `Upgrade with Mojang's own upgrader (official ${target.version} server, --forceUpgrade). Blocks, items and entities are converted by the game itself.`,
      chunks: scan.totals.chunkCount,
      notes: [
        'Explored chunks keep their old terrain shape; new biomes and structures only appear in newly generated chunks.',
        regenerate ? `Chunks visited for at most ${regenerate.maxInhabitedTicks ?? 0} ticks${regenerate.includeBlockEntities ? '' : ' and without containers/blocks with data'} are deleted first so they regenerate with ${target.version} terrain.` : 'Turn on regeneration to rebuild barely-visited chunks with the new terrain.',
      ],
    };
  }
  const ctx = makeCtx(source, target, rules);
  if (how === 'downgrade') downgradeWorld(worldDir, ctx, { dryRun: true, regenerate });
  return { ...plan, supported: true, losses: ctx.report.toJSON(), notes: downgradeNotes(source, target) };
}

function makeCtx(source, target, rules) {
  return {
    source, target, map: makeMapper(target, rules), report: new Report(),
    fmt1215: source.dataVersion >= FORMAT_1_21_5_DV && target.dataVersion < FORMAT_1_21_5_DV,
  };
}

function downgradeNotes(source, target) {
  const notes = ['Points of interest (beds, workstations, bee nests) are rebuilt by the game after loading.', 'Lighting is recalculated by the game on first load.'];
  if (source.dataVersion >= ITEM_COMPONENTS_DV && target.dataVersion < ITEM_COMPONENTS_DV) {
    notes.push('Items cross the 1.20.5 format change: id, count, damage, custom names and enchantments are kept; other item data (dyes, trims, written books, potions…) is lost and counted below.');
  }
  if (source.dataVersion >= FORMAT_1_21_5_DV && target.dataVersion < FORMAT_1_21_5_DV) {
    notes.push('Crosses the 1.21.5 data-format change: enchantments, item/entity names, entity equipment and fall distance are converted back; other new item and entity fields are dropped by the older game.');
  }
  if (source.dataVersion >= PALETTE_V2_DV && target.dataVersion < PALETTE_V2_DV) notes.push('Block palettes are rewritten from the 26.3 format.');
  notes.push('Mechanics that do not exist in the older version cannot be reproduced; affected blocks are replaced with the closest existing block.');
  return notes;
}

function withComponents(reg) {
  if (reg.components && !(reg.components instanceof Set)) reg.components = new Set(reg.components);
  return reg;
}

// Converts `worldDir` into a new folder `outDir`. Never touches the source.
export async function convertWorld(worldDir, outDir, targetVersion, { rules = {}, regenerate = null, validate = true, onProgress = () => {} } = {}) {
  if (existsSync(outDir)) throw new Error(`Output folder already exists: ${outDir}`);
  const plan = await planConversion(worldDir, targetVersion, { rules, regenerate });
  if (!plan.supported) throw new Error(plan.reason);
  if (plan.method === 'chunker') return convertWithChunker(worldDir, outDir, plan, { validate, onProgress });
  const target = withComponents(loadRegistry(targetVersion));
  const started = new Date().toISOString();

  onProgress('Copying world (the original is not modified)');
  mkdirSync(dirname(outDir), { recursive: true });
  const staging = `${outDir}.partial`;
  rmSync(staging, { recursive: true, force: true });
  cpSync(worldDir, staging, { recursive: true, filter: src => basename(src) !== 'session.lock' });

  let report = null, upgradeLog = null;
  const ctx = makeCtx(plan.source, target, rules);
  if (plan.method === 'downgrade') {
    onProgress('Rewriting chunks, entities and player data');
    downgradeWorld(staging, ctx, { dryRun: false, regenerate });
    report = ctx.report.toJSON();
  } else if (plan.method === 'upgrade') {
    if (regenerate) { onProgress('Removing barely-visited chunks for regeneration'); regenerateOnly(staging, ctx, regenerate); }
    onProgress(`Upgrading with the official ${target.version} server`);
    upgradeLog = await runOfficial(staging, target.version, ['--forceUpgrade']);
    report = { ...ctx.report.toJSON(), upgradeErrors: upgradeLog.errors };
  }
  renameSync(staging, outDir);

  let validation = null;
  if (validate && serverVersions().includes(target.version)) {
    onProgress(`Validating: loading every chunk in the official ${target.version} server`);
    validation = await validateWorld(outDir, target.version);
  }
  const checkpoint = writeCheckpoint(worldDir, outDir, { started, finished: new Date().toISOString(), plan, report, validation, rules, regenerate });
  return { outDir, plan, report, validation, checkpoint };
}

// Java 1.18+ → Java below 1.18: Chunker turns blocks the target lacks into air, so first
// downgrade to 1.18.2 with Blockwright's remapping (cherry log → birch log, …).
function prestep(source, target) {
  return source.edition === 'java' && target.edition === 'java' && source.dataVersion >= FIRST_ANVIL_118_DATA_VERSION
    && availableRegistries().includes('1.18.2') && source.dataVersion > loadRegistry('1.18.2').dataVersion
    && !(availableRegistries().includes(target.version) && loadRegistry(target.version).dataVersion >= FIRST_ANVIL_118_DATA_VERSION);
}

async function convertWithChunker(worldDir, outDir, plan, { validate, onProgress }) {
  const started = new Date().toISOString();
  const { target } = plan;
  mkdirSync(dirname(outDir), { recursive: true });
  let input = worldDir, temp = null, prestepReport = null;
  if (prestep(plan.source, target)) {
    onProgress('Replacing blocks the older version lacks (Blockwright downgrade to 1.18.2 first)');
    temp = `${outDir}.step-1.18.2`;
    rmSync(temp, { recursive: true, force: true });
    const r = await convertWorld(worldDir, temp, '1.18.2', { validate: false, onProgress });
    prestepReport = r.report;
    input = temp;
  }
  await ensureChunker(onProgress);
  onProgress(`Converting with Chunker to ${target.edition} ${target.version} (the original is not modified)`);
  const staging = `${outDir}.partial`;
  rmSync(staging, { recursive: true, force: true });
  let run;
  try {
    run = await runChunker(input, staging, chunkerFormat(target.edition, target.version), { onLine: l => { if (/%|Converting|Writing/i.test(l)) onProgress(l.slice(0, 120)); } });
  } finally {
    if (temp) rmSync(temp, { recursive: true, force: true });
  }
  renameSync(staging, outDir);
  let validation = null;
  if (validate && target.edition === 'java' && serverVersions().includes(target.version)) {
    onProgress(`Validating: loading every chunk in the official ${target.version} server`);
    validation = await validateWorld(outDir, target.version);
  } else if (validate && target.edition === 'bedrock' && bedrockAvailable()) {
    onProgress('Validating: loading the world in the official Bedrock server');
    validation = await validateBedrock(outDir);
  }
  const report = { ...(prestepReport || {}), chunkerWarnings: run.errors.slice(0, 30) };
  const checkpoint = target.edition === 'java'
    ? writeCheckpoint(worldDir, outDir, { started, finished: new Date().toISOString(), plan: { ...plan, source: plan.source, target: { version: target.version, dataVersion: null } }, report, validation, rules: {}, regenerate: null })
    : null;
  return { outDir, plan, report, validation, checkpoint };
}

export async function validateBedrock(worldDir) {
  const srv = new BedrockServer({ name: `validate_${Date.now()}`, world: worldDir }).prepare();
  let ok = true;
  try { await srv.start(); } catch (e) { ok = false; srv.lines.push(e.message); }
  if (ok) await srv.stop();
  const errors = srv.errors();
  return { server: `bedrock ${bedrockVersion()}`, loaded: ok, errors: errors.slice(0, 20), ok: ok && errors.length === 0 };
}

// Loads the world in the official server with --forceUpgrade (which reads every chunk)
// and reports errors plus a scan of the result.
export async function validateWorld(worldDir, version) {
  const run = await runOfficial(worldDir, version, ['--forceUpgrade']);
  const scan = scanWorld(worldDir, { decode: false });
  const dims = Object.values(scan.dimensions);
  const dataVersions = {};
  for (const d of dims) for (const [k, n] of Object.entries(d.dataVersions)) dataVersions[k] = (dataVersions[k] || 0) + n;
  return {
    server: version,
    loaded: run.ok,
    errors: run.errors,
    chunks: scan.totals.chunkCount,
    unreadable: scan.totals.unreadable,
    dataVersions,
    ok: run.ok && run.errors.length === 0 && scan.totals.unreadable === 0,
  };
}

// Runs the official server against an existing world. The world is moved into a
// private sibling folder for the run (so server files never touch the user's own
// folders, e.g. .minecraft/logs) and always moved back afterwards.
async function runOfficial(worldDir, version, args) {
  const serverDir = `${worldDir}.bw-server`;
  rmSync(serverDir, { recursive: true, force: true });
  mkdirSync(serverDir);
  const inside = join(serverDir, 'world');
  renameSync(worldDir, inside);
  const srv = new Server({ version, dir: serverDir, levelName: 'world', seed: '' });
  srv.prepare({ fresh: false });
  let ok = true;
  try {
    await srv.start({ args, timeoutMs: 900000 });
    await srv.stop();
  } catch (e) {
    ok = false;
    srv.log.push(String(e.message));
    srv.proc?.kill('SIGKILL');
  } finally {
    renameSync(inside, worldDir);
    rmSync(serverDir, { recursive: true, force: true });
  }
  return { ok, errors: srv.errors(), log: srv.tail(60) };
}

function writeCheckpoint(sourceDir, outDir, entry) {
  const dir = join(outDir, 'blockwright');
  mkdirSync(dir, { recursive: true });
  const prevFile = join(sourceDir, 'blockwright', 'history.json');
  const history = existsSync(prevFile) ? JSON.parse(readFileSync(prevFile, 'utf8')) : [];
  const checkpoint = {
    id: history.length + 1,
    from: { path: sourceDir, version: entry.plan.source.version, dataVersion: entry.plan.source.dataVersion },
    to: { path: outDir, version: entry.plan.target.version, dataVersion: entry.plan.target.dataVersion },
    method: entry.plan.method,
    started: entry.started, finished: entry.finished,
    rules: entry.rules, regenerate: entry.regenerate,
    report: entry.report, validation: entry.validation,
    rollback: `The source folder was not modified: ${sourceDir}`,
  };
  history.push(checkpoint);
  writeFileSync(join(dir, 'history.json'), JSON.stringify(history, null, 2));
  return checkpoint;
}

export function worldHistory(worldDir) {
  const f = join(worldDir, 'blockwright', 'history.json');
  return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : [];
}
