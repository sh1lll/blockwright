// Content Studio: the normalized "content spec" a model (or the form editor, or
// rules.js) fills in, its JSON schema for structured output, normalization of
// loose model output, and validation against a version's registry.
//
// Spec:
//   { name, description, namespace, version, items: [Item...], notes? }
// Items (ids may be "path" — namespace is added — or "ns:path"):
//   recipe       { kind:'recipe', id, type, pattern?, key?, ingredients?, result:{id,count}, experience?, cookingtime? }
//                  shaped: pattern (≤3 rows of ≤3 chars, equal width) + key {char: item|#tag}
//                  shapeless: ingredients[1..9]; smelting/blasting/smoking/campfire_cooking/stonecutting:
//                  ingredients[0]; smithing_transform: ingredients = [template, base, addition]
//   entity_drop  { kind:'entity_drop', id?, entity, item:{id,count,name?,enchantments?}, chance (0..1] }
//   function     { kind:'function', id, commands:[...], schedule?: 'load'|'tick'|null }
//   advancement  { kind:'advancement', id, title, description, icon, trigger, criteria?, parent?, frame?, reward_function? }
//   tag          { kind:'tag', registry:'item'|'block'|'entity_type'|'function', id, values:[...] }

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT as PROJECT_ROOT } from '../../core/paths.js';

export const RECIPE_TYPES = ['shaped', 'shapeless', 'smelting', 'blasting', 'smoking', 'campfire_cooking', 'stonecutting', 'smithing_transform'];
export const COOKING_TYPES = ['smelting', 'blasting', 'smoking', 'campfire_cooking'];
export const COOKING_DEFAULT_TIME = { smelting: 200, blasting: 100, smoking: 100, campfire_cooking: 600 };
export const TAG_REGISTRIES = ['item', 'block', 'entity_type', 'function'];
export const KINDS = ['recipe', 'entity_drop', 'function', 'advancement', 'tag'];

// Data versions where the datapack format changes (see build.js for what each one does).
export const DV = {
  V1_17: 2724,      // loot function set_enchantments exists
  V1_20: 3463,      // smithing_transform recipes exist
  V1_20_5: 3837,    // item stacks {id,count}; item components instead of NBT
  V1_21: 3953,      // singular datapack folder names
  V1_21_2: 4080,    // ingredients as plain strings / "#tag"
  V1_21_5: 4325,    // SNBT text components in commands; enchantments component is a plain map
  V26_2: 4903,      // entity predicates use components: {"minecraft:entity_type": id}
  V26_3: 5023,      // conditions keyed by "type"; loot "functions" → "modifier" (learned from vanilla 26.3 data)
  KNOWN_MAX: 5023,  // 26.3: newest layout this module was checked against (verify/content-test.js)
};

export const VANILLA_ENCHANTMENTS = ['aqua_affinity', 'bane_of_arthropods', 'binding_curse', 'blast_protection', 'breach', 'channeling', 'density', 'depth_strider', 'efficiency', 'feather_falling', 'fire_aspect', 'fire_protection', 'flame', 'fortune', 'frost_walker', 'impaling', 'infinity', 'knockback', 'looting', 'loyalty', 'luck_of_the_sea', 'lunge', 'lure', 'mending', 'multishot', 'piercing', 'power', 'projectile_protection', 'protection', 'punch', 'quick_charge', 'respiration', 'riptide', 'sharpness', 'silk_touch', 'smite', 'soul_speed', 'sweeping', 'sweeping_edge', 'swift_sneak', 'thorns', 'unbreaking', 'vanishing_curse', 'wind_burst'];

export const ADVANCEMENT_TRIGGERS = ['allay_drop_item_on_block', 'any_block_use', 'avoid_vibration', 'bee_nest_destroyed', 'bred_animals', 'brewed_potion', 'changed_dimension', 'channeled_lightning', 'construct_beacon', 'consume_item', 'crafter_recipe_crafted', 'cured_zombie_villager', 'default_block_use', 'effects_changed', 'enchanted_item', 'enter_block', 'entity_hurt_player', 'entity_killed_player', 'fall_after_explosion', 'fall_from_height', 'filled_bucket', 'fishing_rod_hooked', 'hero_of_the_village', 'impossible', 'inventory_changed', 'item_durability_changed', 'item_used_on_block', 'kill_mob_near_sculk_catalyst', 'killed_by_arrow', 'killed_by_crossbow', 'levitation', 'lightning_strike', 'location', 'nether_travel', 'placed_block', 'player_generates_container_loot', 'player_hurt_entity', 'player_interacted_with_entity', 'player_killed_entity', 'player_shears_equipment', 'recipe_crafted', 'recipe_unlocked', 'ride_entity_in_lava', 'shot_crossbow', 'slept_in_bed', 'slide_down_block', 'started_riding', 'summoned_entity', 'tame_animal', 'target_hit', 'thrown_item_picked_up_by_entity', 'thrown_item_picked_up_by_player', 'tick', 'used_ender_eye', 'used_totem', 'using_item', 'villager_trade', 'voluntary_exile'];

export const COMMANDS = ['advancement', 'attribute', 'ban', 'ban-ip', 'banlist', 'bossbar', 'clear', 'clone', 'damage', 'data', 'datapack', 'debug', 'defaultgamemode', 'deop', 'dialog', 'difficulty', 'effect', 'enchant', 'execute', 'experience', 'fill', 'fillbiome', 'forceload', 'function', 'gamemode', 'gamerule', 'give', 'help', 'item', 'jfr', 'kick', 'kill', 'list', 'locate', 'loot', 'me', 'msg', 'op', 'pardon', 'pardon-ip', 'particle', 'perf', 'place', 'playsound', 'random', 'recipe', 'reload', 'return', 'ride', 'rotate', 'save-all', 'save-off', 'save-on', 'say', 'schedule', 'scoreboard', 'seed', 'setblock', 'setidletimeout', 'setworldspawn', 'spawnpoint', 'spectate', 'spreadplayers', 'stop', 'stopsound', 'summon', 'tag', 'team', 'teammsg', 'teleport', 'tell', 'tellraw', 'test', 'tick', 'time', 'title', 'tm', 'tp', 'transfer', 'trigger', 'version', 'w', 'waypoint', 'weather', 'whitelist', 'worldborder', 'xp'];

// ---------------------------------------------------------------- registries

const ROOT = PROJECT_ROOT;
const REG_DIR = join(ROOT, 'data', 'registries');
const regCache = new Map();

export function listVersions() {
  return readdirSync(REG_DIR).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5))
    .sort((a, b) => loadRegistry(a).dataVersion - loadRegistry(b).dataVersion);
}

// Registry with Set lookups added (items/blocks/entities/components/disabled*).
export function loadRegistry(version) {
  if (regCache.has(version)) return regCache.get(version);
  if (!/^[0-9][0-9a-z.\-]*$/i.test(String(version))) throw new Error(`Unknown version "${version}".`);
  let raw;
  try { raw = JSON.parse(readFileSync(join(REG_DIR, `${version}.json`), 'utf8')); } catch {
    throw new Error(`No registry data for version "${version}".`);
  }
  const reg = prepareRegistry(raw);
  regCache.set(version, reg);
  return reg;
}

export function prepareRegistry(raw) {
  if (raw._sets) return raw;
  const set = v => new Set(Array.isArray(v) ? v : Object.keys(v || {}));
  return {
    ...raw,
    _sets: {
      items: set(raw.items), blocks: set(raw.blocks), entities: set(raw.entities), components: set(raw.components),
      disabledItems: set(raw.disabled?.items), disabledBlocks: set(raw.disabled?.blocks), disabledEntities: set(raw.disabled?.entities),
    },
  };
}

// ---------------------------------------------------------------- ids

export const slug = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
const NS_RE = /^[a-z0-9_.-]+$/;
const PATH_RE = /^[a-z0-9_.\-/]+$/;

export function splitId(id, defaultNs = 'minecraft') {
  const s = String(id ?? '').trim();
  const i = s.indexOf(':');
  return i < 0 ? [defaultNs, s] : [s.slice(0, i), s.slice(i + 1)];
}
export const fullId = (id, ns = 'minecraft') => splitId(id, ns).join(':');
export const isValidId = id => { const [n, p] = splitId(id); return NS_RE.test(n) && PATH_RE.test(p) && !p.startsWith('/') && !p.endsWith('/') && !p.includes('//'); };

// ---------------------------------------------------------------- JSON schema (strict-mode compatible)

const str = { type: 'string' };
const nstr = { type: ['string', 'null'] };
const strArr = { type: 'array', items: str };
const obj = (properties) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });

export function contentSchema(versions = listVersions()) {
  return obj({
    name: str,
    description: str,
    namespace: { type: 'string', description: 'lowercase [a-z0-9_]; used for every id without a namespace' },
    version: { type: 'string', enum: versions },
    items: {
      type: 'array',
      items: {
        anyOf: [
          obj({
            kind: { type: 'string', enum: ['recipe'] },
            id: str,
            type: { type: 'string', enum: RECIPE_TYPES },
            pattern: { type: ['array', 'null'], items: str },
            key: { type: ['array', 'null'], items: obj({ symbol: str, ingredient: str }) },
            ingredients: { type: ['array', 'null'], items: str },
            result: obj({ id: str, count: { type: 'integer' } }),
            experience: { type: ['number', 'null'] },
            cookingtime: { type: ['integer', 'null'] },
          }),
          obj({
            kind: { type: 'string', enum: ['entity_drop'] },
            id: nstr,
            entity: str,
            item: obj({
              id: str, count: { type: 'integer' }, name: nstr,
              enchantments: { type: ['array', 'null'], items: obj({ id: str, level: { type: 'integer' } }) },
            }),
            chance: { type: 'number', description: 'probability 0..1 (5% = 0.05)' },
          }),
          obj({
            kind: { type: 'string', enum: ['function'] },
            id: str,
            commands: strArr,
            schedule: { type: ['string', 'null'], enum: ['load', 'tick', null] },
          }),
          obj({
            kind: { type: 'string', enum: ['advancement'] },
            id: str, title: str, description: str, icon: str,
            trigger: str,
            criteria: { type: ['string', 'null'], description: 'optional JSON text of the full "criteria" object' },
            parent: nstr,
            frame: { type: ['string', 'null'], enum: ['task', 'goal', 'challenge', null] },
            reward_function: nstr,
          }),
          obj({
            kind: { type: 'string', enum: ['tag'] },
            registry: { type: 'string', enum: TAG_REGISTRIES },
            id: str,
            values: strArr,
          }),
        ],
      },
    },
    notes: strArr,
  });
}

// ---------------------------------------------------------------- normalization

const clean = v => (v === null || v === undefined || v === '' ? undefined : v);
const lowerId = v => (typeof v === 'string' ? v.trim().replace(/^#\s*/, '#').toLowerCase().replace(/\s+/g, '_') : v);

// Turns loose input (model output, form data) into the canonical spec shape.
// Never throws on bad content; validateSpec reports it.
export function normalizeSpec(input, fallbackVersion) {
  const s = input && typeof input === 'object' ? input : {};
  const name = String(s.name || 'Custom content').slice(0, 80);
  const namespace = (slug(s.namespace || '') || slug(name) || 'blockwright').replace(/[^a-z0-9_.-]/g, '_');
  const items = (Array.isArray(s.items) ? s.items : []).filter(x => x && typeof x === 'object').map(normalizeItem);
  qualify(items, namespace);
  return {
    name, description: String(s.description || name).slice(0, 300), namespace,
    version: String(s.version || fallbackVersion || ''),
    items,
    ...(Array.isArray(s.notes) && s.notes.length ? { notes: s.notes.map(String).slice(0, 10) } : {}),
  };
}

// Fully qualifies ids in place: the pack's own ids (recipes, functions, advancements,
// tags, drops, reward functions) default to the pack namespace; game content (items,
// blocks, entities, icons) to minecraft. An unqualified "#tag" means the pack's tag when
// the spec defines one with that id, else the vanilla tag.
function qualify(items, ns) {
  const own = { item: new Set(), block: new Set(), entity_type: new Set(), function: new Set() };
  for (const it of items) if (it.kind === 'tag' && typeof it.id === 'string' && !it.id.includes(':')) own[it.registry]?.add(it.id);
  const q = (v, def = 'minecraft') => (typeof v === 'string' && v ? fullId(v, def) : v);
  const tagOr = (v, reg, def = 'minecraft') => {
    if (typeof v !== 'string' || !v) return v;
    if (!v.startsWith('#')) return q(v, def);
    const t = v.slice(1);
    return '#' + (t.includes(':') ? t : `${own[reg]?.has(t) ? ns : 'minecraft'}:${t}`);
  };
  for (const it of items) {
    if (['recipe', 'function', 'advancement', 'tag'].includes(it.kind)) it.id = q(it.id, ns);
    if (it.kind === 'recipe') {
      if (it.key) for (const k of Object.keys(it.key)) it.key[k] = tagOr(it.key[k], 'item');
      if (it.ingredients) it.ingredients = it.ingredients.map(g => tagOr(g, 'item'));
      if (it.result) it.result.id = q(it.result.id);
    } else if (it.kind === 'entity_drop') {
      if (it.id) it.id = q(it.id, ns);
      it.entity = q(it.entity);
      if (it.item) it.item.id = q(it.item.id);
    } else if (it.kind === 'advancement') {
      it.icon = q(it.icon); it.trigger = q(it.trigger);
      if (it.parent) it.parent = q(it.parent, ns);
      if (it.reward_function) it.reward_function = q(it.reward_function, ns);
    } else if (it.kind === 'tag' && Array.isArray(it.values)) {
      it.values = it.values.map(v => tagOr(v, it.registry, it.registry === 'function' ? ns : 'minecraft'));
    }
  }
}

function normalizeItem(it) {
  const kind = it.kind === 'loot_modifier' ? 'entity_drop' : it.kind;
  switch (kind) {
    case 'recipe': {
      let key = it.key;
      if (Array.isArray(key)) key = Object.fromEntries(key.filter(k => k && k.symbol != null).map(k => [String(k.symbol), lowerId(k.ingredient)]));
      else if (key && typeof key === 'object') key = Object.fromEntries(Object.entries(key).map(([k, v]) => [k, lowerId(typeof v === 'object' && v ? (v.item || v.id || (v.tag ? `#${v.tag}` : '')) : v)]));
      let ingredients = it.ingredients ?? (it.ingredient ? [it.ingredient] : undefined);
      if (it.type === 'smithing_transform' && !ingredients && it.base) ingredients = [it.template, it.base, it.addition];
      const result = typeof it.result === 'string' ? { id: it.result, count: 1 } : { id: it.result?.id ?? it.result?.item, count: it.result?.count ?? 1 };
      return {
        kind, id: lowerId(it.id), type: String(it.type || '').replace(/^minecraft:/, ''),
        ...(clean(it.pattern) ? { pattern: it.pattern.map(String) } : {}),
        ...(key && Object.keys(key).length ? { key } : {}),
        ...(Array.isArray(ingredients) ? { ingredients: ingredients.map(lowerId) } : {}),
        result: { id: lowerId(result.id), count: Number.isFinite(+result.count) ? Math.round(+result.count) : 1 },
        ...(clean(it.experience) != null ? { experience: +it.experience } : {}),
        ...(clean(it.cookingtime) != null ? { cookingtime: Math.round(+it.cookingtime) } : {}),
      };
    }
    case 'entity_drop': {
      const item = typeof it.item === 'string' ? { id: it.item } : it.item || {};
      let ench = item.enchantments;
      if (Array.isArray(ench)) ench = Object.fromEntries(ench.filter(e => e && e.id).map(e => [fullId(lowerId(e.id)), Math.round(+e.level || 1)]));
      else if (ench && typeof ench === 'object') ench = Object.fromEntries(Object.entries(ench).map(([k, v]) => [fullId(lowerId(k)), Math.round(+v || 1)]));
      let chance = +it.chance;
      if (typeof it.chance === 'string' && it.chance.trim().endsWith('%')) chance = parseFloat(it.chance) / 100;
      return {
        kind, ...(clean(it.id) ? { id: lowerId(it.id) } : {}),
        entity: lowerId(it.entity),
        item: {
          id: lowerId(item.id), count: Math.round(+item.count || 1),
          ...(clean(item.name) ? { name: String(item.name).slice(0, 100) } : {}),
          ...(ench && Object.keys(ench).length ? { enchantments: ench } : {}),
        },
        chance,
      };
    }
    case 'function':
      return {
        kind, id: lowerId(it.id),
        commands: (Array.isArray(it.commands) ? it.commands : String(it.commands || '').split('\n')).map(c => String(c).replace(/\r/g, '')),
        schedule: ['load', 'tick'].includes(it.schedule) ? it.schedule : null,
      };
    case 'advancement': {
      let criteria = it.criteria;
      if (typeof criteria === 'string') { try { criteria = JSON.parse(criteria); } catch { criteria = { __invalid: criteria }; } }
      return {
        kind, id: lowerId(it.id), title: String(it.title || it.id || ''), description: String(it.description || ''),
        icon: lowerId(it.icon || 'minecraft:book'),
        trigger: lowerId(it.trigger || 'minecraft:impossible'),
        ...(criteria && typeof criteria === 'object' && Object.keys(criteria).length ? { criteria } : {}),
        ...(clean(it.parent) ? { parent: lowerId(it.parent) } : {}),
        ...(clean(it.frame) ? { frame: it.frame } : {}),
        ...(clean(it.reward_function) ? { reward_function: lowerId(it.reward_function) } : {}),
      };
    }
    case 'tag':
      return {
        kind, registry: String(it.registry || 'item').replace(/^minecraft:/, '').replace(/s$/, '').replace(/^entity_types?$/, 'entity_type'),
        id: lowerId(it.id), values: (Array.isArray(it.values) ? it.values : []).map(lowerId),
      };
    default:
      return { ...it, kind: String(kind) };
  }
}

// Default id for an entity_drop (it shares the id across advancement/function/predicate/loot table).
export const dropId = d => d.id || `drops/${slug(String(d.entity).replace(/^.*:/, ''))}_${slug(String(d.item?.id).replace(/^.*:/, ''))}`;

// ---------------------------------------------------------------- validation

function closest(word, set, n = 3) {
  const w = String(word).replace(/^.*:/, '');
  const scored = [];
  for (const c of set) {
    if (c.includes(w) || w.includes(c)) { scored.push([0, c]); continue; }
    const d = lev(w, c);
    if (d <= Math.max(2, w.length / 3)) scored.push([d, c]);
  }
  return scored.sort((a, b) => a[0] - b[0] || a[1].length - b[1].length).slice(0, n).map(x => `minecraft:${x[1]}`);
}
function lev(a, b) {
  if (Math.abs(a.length - b.length) > 6) return 99;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

// Returns { errors: string[], warnings: string[] }. `registry` is a raw or prepared registry.
export function validateSpec(specIn, registry) {
  const spec = normalizeSpec(specIn);
  const errors = [], warnings = [];
  const reg = prepareRegistry(registry);
  const S = reg._sets;
  const dv = reg.dataVersion;
  const ns = spec.namespace;
  if (!NS_RE.test(ns || '')) errors.push(`Namespace "${ns}" must be lowercase letters, digits, _ . -`);
  if (ns === 'minecraft') warnings.push('Namespace "minecraft" overrides vanilla files with the same id.');
  if (spec.version && reg.version && spec.version !== reg.version) warnings.push(`Spec says ${spec.version} but validating against ${reg.version}.`);
  if (!spec.items?.length) errors.push('The spec has no items.');

  const definedTags = { item: new Set(), block: new Set(), entity_type: new Set(), function: new Set() };
  const functions = new Set();
  const seen = new Set();
  for (const it of spec.items || []) {
    if (it.kind === 'tag') definedTags[it.registry]?.add(fullId(it.id, ns));
    if (it.kind === 'function') functions.add(fullId(it.id, ns));
  }

  const checkId = (where, id) => {
    if (typeof id !== 'string' || !id) { errors.push(`${where}: missing id.`); return false; }
    if (!isValidId(id)) { errors.push(`${where}: "${id}" is not a valid id (lowercase a-z 0-9 _ . - /, optional "namespace:").`); return false; }
    return true;
  };
  const regCheck = (where, id, set, disabled, what) => {
    if (!checkId(where, id)) return;
    const [n, p] = splitId(id);
    if (n !== 'minecraft') { warnings.push(`${where}: ${what} "${id}" is not vanilla; it cannot be checked.`); return; }
    if (!set.has(p)) {
      const sug = closest(p, set);
      errors.push(`${where}: unknown ${what} "minecraft:${p}" in ${reg.version}${sug.length ? ` (did you mean ${sug.join(', ')}?)` : ''}.`);
    } else if (disabled.has(p)) warnings.push(`${where}: "minecraft:${p}" needs an experimental feature flag in ${reg.version}.`);
  };
  const itemCheck = (where, id) => regCheck(where, id, S.items, S.disabledItems, 'item');
  const ingredientCheck = (where, ing) => {
    if (typeof ing !== 'string' || !ing) { errors.push(`${where}: empty ingredient.`); return; }
    if (ing.startsWith('#')) {
      const t = ing.slice(1);
      if (!checkId(where, t)) return;
      const [n] = splitId(t);
      if (n !== 'minecraft' && !definedTags.item.has(fullId(t, ns))) warnings.push(`${where}: item tag "#${fullId(t, ns)}" is not defined in this pack.`);
      else if (n === 'minecraft') warnings.push(`${where}: vanilla tag "#${fullId(t)}" is assumed to exist in ${reg.version} (tags are not in the registry data).`);
      return;
    }
    if (ing === 'air' || ing === 'minecraft:air') { errors.push(`${where}: air cannot be an ingredient.`); return; }
    itemCheck(where, ing);
  };
  const countCheck = (where, c, max = 99) => { if (!Number.isInteger(c) || c < 1 || c > max) errors.push(`${where}: count must be 1..${max} (got ${c}).`); };

  (spec.items || []).forEach((it, i) => {
    const where = `${it.kind || 'item'} ${it.id || (it.kind === 'entity_drop' ? dropId(it) : '#' + (i + 1))}`;
    if (!KINDS.includes(it.kind)) { errors.push(`Item ${i + 1}: unknown kind "${it.kind}" (use ${KINDS.join(', ')}).`); return; }
    const own = it.kind === 'entity_drop' ? dropId(it) : it.id;
    if (!checkId(where, own)) return;
    const key = `${it.kind === 'tag' ? 'tag/' + it.registry : it.kind}:${fullId(own, ns)}`;
    if (seen.has(key)) errors.push(`${where}: duplicate id.`);
    seen.add(key);

    if (it.kind === 'recipe') {
      if (!RECIPE_TYPES.includes(it.type)) { errors.push(`${where}: unknown recipe type "${it.type}" (use ${RECIPE_TYPES.join(', ')}).`); return; }
      if (it.type === 'smithing_transform' && dv < DV.V1_20) errors.push(`${where}: smithing_transform needs 1.20 or later.`);
      itemCheck(`${where} result`, it.result?.id);
      if (it.result?.id === 'minecraft:air' || it.result?.id === 'air') errors.push(`${where}: the result cannot be air.`);
      countCheck(`${where} result`, it.result?.count, dv >= DV.V1_20_5 ? 99 : 64);
      if (it.type === 'shaped') {
        const p = it.pattern;
        if (!Array.isArray(p) || !p.length || p.length > 3) errors.push(`${where}: pattern needs 1-3 rows.`);
        else {
          if (p.some(r => typeof r !== 'string' || !r.length || r.length > 3)) errors.push(`${where}: each pattern row needs 1-3 characters.`);
          if (new Set(p.map(r => r.length)).size > 1) errors.push(`${where}: all pattern rows must be the same width (pad with spaces).`);
          const used = new Set(p.join('').replace(/ /g, ''));
          const key = it.key || {};
          if (' ' in key) errors.push(`${where}: space is reserved for empty slots and cannot be a key.`);
          for (const k of Object.keys(key)) if (k.length !== 1) errors.push(`${where}: key "${k}" must be a single character.`);
          for (const c of used) if (!(c in key)) errors.push(`${where}: pattern symbol "${c}" is not defined in key.`);
          for (const k of Object.keys(key)) if (k !== ' ' && !used.has(k)) errors.push(`${where}: key "${k}" is not used in the pattern.`);
          if (!used.size) errors.push(`${where}: the pattern is empty.`);
          for (const [k, v] of Object.entries(key)) ingredientCheck(`${where} key "${k}"`, v);
        }
        if (it.ingredients?.length) warnings.push(`${where}: ingredients are ignored for shaped recipes.`);
      } else {
        const ing = it.ingredients || [];
        const want = it.type === 'shapeless' ? [1, 9] : it.type === 'smithing_transform' ? [3, 3] : [1, 1];
        if (ing.length < want[0] || ing.length > want[1]) {
          errors.push(`${where}: ${it.type} needs ${want[0] === want[1] ? want[0] : `${want[0]}-${want[1]}`} ingredient(s)${it.type === 'smithing_transform' ? ' [template, base, addition]' : ''} (got ${ing.length}).`);
        }
        ing.forEach((g, j) => ingredientCheck(`${where} ingredient ${j + 1}`, g));
        if (it.pattern || it.key) warnings.push(`${where}: pattern/key are ignored for ${it.type} recipes.`);
      }
      if (COOKING_TYPES.includes(it.type)) {
        if (it.cookingtime != null && (!Number.isInteger(it.cookingtime) || it.cookingtime < 1)) errors.push(`${where}: cookingtime must be a positive number of ticks.`);
        if (it.experience != null && !(it.experience >= 0)) errors.push(`${where}: experience must be ≥ 0.`);
        if (dv < DV.V1_20_5 && it.result?.count > 1) warnings.push(`${where}: cooking recipes cannot set a result count before 1.20.5; it will be 1.`);
      }
    } else if (it.kind === 'entity_drop') {
      regCheck(`${where} entity`, it.entity, S.entities, S.disabledEntities, 'entity');
      if (['player', 'minecraft:player'].includes(it.entity)) errors.push(`${where}: player kills are not supported (players are not "killed entities" for this trigger in a useful way).`);
      itemCheck(`${where} item`, it.item?.id);
      countCheck(`${where} item`, it.item?.count, 64);
      if (!(it.chance > 0 && it.chance <= 1)) errors.push(`${where}: chance must be between 0 and 1 (5% = 0.05; got ${it.chance}).`);
      for (const [e, lvl] of Object.entries(it.item?.enchantments || {})) {
        if (!isValidId(e)) { errors.push(`${where}: bad enchantment id "${e}".`); continue; }
        const [n, p] = splitId(e);
        if (n === 'minecraft' && !VANILLA_ENCHANTMENTS.includes(p)) errors.push(`${where}: unknown enchantment "${e}".`);
        if (!(lvl >= 1 && lvl <= 255)) errors.push(`${where}: enchantment level must be 1..255.`);
      }
    } else if (it.kind === 'function') {
      const cmds = (it.commands || []).map(c => c.trim()).filter(c => c && !c.startsWith('#'));
      if (!cmds.length) errors.push(`${where}: the function has no commands.`);
      it.commands.forEach((c, j) => checkCommand(`${where} line ${j + 1}`, c, { errors, warnings, reg, ns, functions, definedTags, itemCheck, regCheck }));
      if (it.schedule === 'tick') warnings.push(`${where}: runs every tick (20×/s) — keep it cheap.`);
    } else if (it.kind === 'advancement') {
      itemCheck(`${where} icon`, it.icon);
      if (!it.title) errors.push(`${where}: missing title.`);
      const trig = splitId(it.trigger);
      if (!it.criteria && (trig[0] !== 'minecraft' || !ADVANCEMENT_TRIGGERS.includes(trig[1]))) warnings.push(`${where}: trigger "${it.trigger}" is not a known vanilla trigger.`);
      if (it.criteria?.__invalid) errors.push(`${where}: criteria is not valid JSON.`);
      else if (it.criteria) {
        for (const [k, c] of Object.entries(it.criteria)) {
          if (!c || typeof c.trigger !== 'string') errors.push(`${where}: criterion "${k}" needs a "trigger".`);
          else if (!ADVANCEMENT_TRIGGERS.includes(splitId(c.trigger)[1])) warnings.push(`${where}: criterion "${k}" uses unknown trigger "${c.trigger}".`);
        }
        warnings.push(`${where}: criteria conditions are passed through as written and only checked by the game.`);
      }
      if (it.reward_function) {
        if (checkId(`${where} reward_function`, it.reward_function) && !functions.has(fullId(it.reward_function, ns))) warnings.push(`${where}: reward function "${fullId(it.reward_function, ns)}" is not defined in this pack.`);
      }
      if (it.parent && !isValidId(it.parent)) errors.push(`${where}: bad parent id.`);
    } else if (it.kind === 'tag') {
      if (!TAG_REGISTRIES.includes(it.registry)) { errors.push(`${where}: registry must be one of ${TAG_REGISTRIES.join(', ')}.`); return; }
      if (!it.values?.length) errors.push(`${where}: the tag has no values.`);
      for (const v of it.values || []) {
        if (typeof v === 'string' && v.startsWith('#')) {
          if (checkId(where, v.slice(1)) && splitId(v.slice(1))[0] !== 'minecraft' && !definedTags[it.registry].has(fullId(v.slice(1), ns))) warnings.push(`${where}: nested tag "${v}" is not defined in this pack.`);
          continue;
        }
        if (it.registry === 'item') itemCheck(where, v);
        else if (it.registry === 'block') regCheck(where, v, S.blocks, S.disabledBlocks, 'block');
        else if (it.registry === 'entity_type') regCheck(where, v, S.entities, S.disabledEntities, 'entity');
        else if (checkId(where, v) && !functions.has(fullId(v, ns))) warnings.push(`${where}: function "${v}" is not defined in this pack.`);
      }
    }
  });
  if (dv > DV.KNOWN_MAX) warnings.push(`${reg.version} is newer than the newest layout this studio was written against (1.21.11); files use the 1.21.11 format — verify on a real server.`);
  return { errors, warnings };
}

// Basic command checks: no leading '/', a known root command, give/summon/setblock ids,
// item syntax matching the version (NBT before 1.20.5, components from 1.20.5).
function checkCommand(where, raw, ctx) {
  const { errors, warnings, reg, ns, functions, itemCheck, regCheck } = ctx;
  const line = raw.trim();
  if (!line || line.startsWith('#')) return;
  if (line.startsWith('/')) { errors.push(`${where}: remove the leading "/" (functions don't use it).`); return; }
  if (/\n/.test(raw)) { errors.push(`${where}: one command per line.`); return; }
  if (line.startsWith('$')) {
    if (reg.dataVersion < 3578) errors.push(`${where}: macro lines ("$") need 1.20.2 or later.`);
    return; // macro lines have placeholders; skip deeper checks
  }
  // execute ... run <cmd>: check each segment.
  const segments = line.startsWith('execute ') ? line.split(/\s+run\s+/) : [line];
  segments.forEach((seg, k) => {
    const words = seg.trim().split(/\s+/);
    const root = words[0];
    if (!COMMANDS.includes(root)) {
      warnings.push(`${where}: "${root}" is not a known command.`);
      return;
    }
    if (root === 'give' && words.length >= 3) {
      const rest = seg.trim().slice(5);
      const target = takeArg(rest);
      const after = rest.slice(target.length).trim();
      const m = /^([a-z0-9_.\-:/]+)(.?)/.exec(after);
      if (!m) { errors.push(`${where}: give needs an item id.`); return; }
      itemCheck(where, m[1]);
      if (m[2] === '[' && reg.dataVersion < DV.V1_20_5) errors.push(`${where}: item components ([...]) need 1.20.5+; use {NBT} in ${reg.version}.`);
      if (m[2] === '{' && reg.dataVersion >= DV.V1_20_5) errors.push(`${where}: item NBT ({...}) was replaced by components ([...]) in 1.20.5.`);
    } else if (root === 'summon' && words[1]) {
      regCheck(where, words[1], reg._sets.entities, reg._sets.disabledEntities, 'entity');
    } else if (root === 'setblock' && words[4]) {
      regCheck(where, words[4].replace(/[[{].*$/, ''), reg._sets.blocks, reg._sets.disabledBlocks, 'block');
    } else if (root === 'function' && words[1] && !words[1].startsWith('#')) {
      const f = fullId(words[1], 'minecraft');
      if (splitId(f)[0] === ns && !functions.has(f)) warnings.push(`${where}: function "${f}" is not defined in this pack.`);
    }
  });
}

// One argument, keeping [...] / {...} / quotes together.
function takeArg(s) {
  let depth = 0, q = null, i = 0;
  for (; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '\\') i++; else if (c === q) q = null; continue; }
    if (c === '"' || c === "'") q = c;
    else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') depth--;
    else if (c === ' ' && depth <= 0) break;
  }
  return s.slice(0, i);
}
