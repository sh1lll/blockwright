// No-model fallback: a few common phrasings → content spec. Anything it does not
// recognise is reported in `unmatched` so the UI can point to the form editor.
//
//   "a recipe that turns 9 rotten flesh into leather"   "4 sticks and 1 flint make 4 arrows"
//   "craft leather from 9 rotten flesh"                  "smelt rotten flesh into leather"
//   "blast|smoke|cook X into Y"                           "stonecut stone into 2 stone slabs"
//   "a diamond sword called Excalibur dropped by zombies 5% of the time"
//   "zombies drop 2 emeralds 10% of the time"            "skeletons have a 3% chance to drop a bone block"
//   "a function that gives night vision at sunset"       "a function that says hello when the world loads"
// Clauses can be separated by new lines, ";" or ". ".

import { DV, VANILLA_ENCHANTMENTS, prepareRegistry, slug } from './schema.js';
import { giveCommand } from './build.js';

export const EFFECTS = ['speed', 'slowness', 'haste', 'mining_fatigue', 'strength', 'instant_health', 'instant_damage', 'jump_boost', 'nausea', 'regeneration', 'resistance', 'fire_resistance', 'water_breathing', 'invisibility', 'blindness', 'night_vision', 'hunger', 'weakness', 'poison', 'wither', 'health_boost', 'absorption', 'saturation', 'glowing', 'levitation', 'luck', 'unluck', 'slow_falling', 'conduit_power', 'dolphins_grace', 'bad_omen', 'hero_of_the_village', 'darkness'];

const ALIASES = {
  iron: 'iron_ingot', gold: 'gold_ingot', copper: 'copper_ingot', netherite: 'netherite_ingot',
  wood: '#planks', planks: '#planks', plank: '#planks', logs: '#logs', log: '#logs', wool: '#wool',
  flesh: 'rotten_flesh', diamonds: 'diamond', emeralds: 'emerald', gunpowder: 'gunpowder', xp: 'experience_bottle',
};
const NUMBERS = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, sixteen: 16 };
const ROMAN = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10 };
// daytime ticks: 0 = sunrise-ish (6:00), 6000 noon, 12000 sunset, 13000 night, 18000 midnight, 23000 dawn
const TIMES = { sunrise: 23000, dawn: 23000, morning: 0, noon: 6000, midday: 6000, sunset: 12000, dusk: 12000, evening: 12000, night: 13000, nightfall: 13000, midnight: 18000 };

// "rotten flesh" / "zombies" / "a bone block" → "minecraft:<id>" (or "#minecraft:tag"), or null.
export function resolveId(phrase, list) {
  const words = String(phrase).toLowerCase().replace(/[^a-z0-9_ ]+/g, ' ').trim().split(/\s+/).filter(w => !['a', 'an', 'the', 'some', 'of'].includes(w));
  if (!words.length) return null;
  const set = list instanceof Set ? list : new Set(list);
  const sing = w => [w, w.replace(/ies$/, 'y'), w.replace(/(ch|sh|s|x|z)es$/, '$1'), w.replace(/s$/, '')];
  const joined = words.join('_');
  if (ALIASES[joined]) return ALIASES[joined].startsWith('#') ? `#minecraft:${ALIASES[joined].slice(1)}` : `minecraft:${ALIASES[joined]}`;
  const last = words[words.length - 1];
  for (const l of sing(last)) {
    const cand = [...words.slice(0, -1), l].join('_');
    if (set.has(cand)) return `minecraft:${cand}`;
    if (ALIASES[cand] && (ALIASES[cand].startsWith('#') || set.has(ALIASES[cand]))) return ALIASES[cand].startsWith('#') ? `#minecraft:${ALIASES[cand].slice(1)}` : `minecraft:${ALIASES[cand]}`;
  }
  // "stone slabs" → stone_slab handled above; "blocks of diamond" → diamond_block
  const m = /^block_of_(.+)$/.exec(joined.replace(/s_of/, '_of'));
  if (m && set.has(`${m[1]}_block`)) return `minecraft:${m[1]}_block`;
  return null;
}

// "9 rotten flesh" → { count: 9, phrase: 'rotten flesh' }
function counted(s) {
  const m = /^\s*(\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten|twelve|sixteen)\s*x?\s+(.+)$/i.exec(s);
  return m ? { count: /^\d+$/.test(m[1]) ? +m[1] : NUMBERS[m[1].toLowerCase()], phrase: m[2] } : { count: 1, phrase: s };
}

// "a diamond sword called Excalibur with sharpness 5 and fire aspect II"
function itemPhrase(s, reg) {
  let rest = s.trim();
  const enchantments = {};
  const em = /\s+(?:enchanted\s+)?with\s+(.+)$/i.exec(rest);
  if (em) {
    for (const part of em[1].split(/\s*(?:,|\band\b)\s*/)) {
      const m = /^([a-z _']+?)\s*(\d+|[ivx]+)?$/i.exec(part.trim());
      if (!m) continue;
      const id = m[1].trim().toLowerCase().replace(/'/g, '').replace(/\s+/g, '_');
      if (!VANILLA_ENCHANTMENTS.includes(id)) continue;
      const lv = m[2] ? (/^\d+$/.test(m[2]) ? +m[2] : ROMAN[m[2].toLowerCase()] || 1) : 1;
      enchantments[`minecraft:${id}`] = lv;
    }
    rest = rest.slice(0, em.index);
  }
  let name;
  const nm = /\s+(?:called|named)\s+["“']?(.+?)["”']?$/i.exec(rest);
  if (nm) { name = nm[1].trim(); rest = rest.slice(0, nm.index); }
  const { count, phrase } = counted(rest);
  const id = resolveId(phrase, reg._sets.items);
  return id && !id.startsWith('#') ? { id, count, ...(name ? { name } : {}), ...(Object.keys(enchantments).length ? { enchantments } : {}) } : null;
}

const TRIM = /^(?:please\s+)?(?:add\s+|make\s+|create\s+|i\s+want\s+)?(?:an?\s+)?(?:recipe|datapack)?\s*(?:that|which|where|to)?\s*/i;

export function rulesSpec(text, registryIn) {
  const reg = prepareRegistry(registryIn);
  const items = [];
  const unmatched = [];
  const clauses = String(text).split(/\n|;|\.\s+|\.$/).map(c => c.trim()).filter(Boolean);
  const used = new Set();
  const uid = base => { let id = slug(base) || 'item', n = 2; while (used.has(id)) id = `${slug(base)}_${n++}`; used.add(id); return id; };

  for (const clause of clauses) {
    const c = clause.replace(/\s+/g, ' ');
    const item = parseClause(c, reg, uid);
    if (item) { items.push(...[].concat(item)); continue; }
    // A compound sentence ("X, and Y"): try its parts.
    const parts = c.split(/,\s*and\s+|,\s+(?=[a-z]+\s+(?:drop|have|has|make|turn|craft|smelt|cook|blast|smoke)\b)|\s+and\s+(?=[a-z]+s?\s+(?:drop|have|has)\b)|,\s+(?=(?:a|an|the)\s+function\b)/i).map(x => x.trim()).filter(Boolean);
    if (parts.length < 2) { unmatched.push(clause); continue; }
    for (const part of parts) {
      const sub = parseClause(part, reg, uid);
      if (sub) items.push(...[].concat(sub)); else unmatched.push(part);
    }
  }
  const first = items[0];
  const name = first ? (first.kind === 'entity_drop' ? `${first.item.name || first.item.id.replace(/^.*:/, '').replace(/_/g, ' ')} drop` : first.id.replace(/^.*[:/]/, '').replace(/_/g, ' ')) : 'Custom content';
  return {
    spec: { name: name.charAt(0).toUpperCase() + name.slice(1), description: clauses.join('; ').slice(0, 200), namespace: 'blockwright', version: reg.version, items },
    unmatched,
  };
}

function parseClause(c, reg, uid) {
  let m;
  // ---- entity drops
  const drop = (itemStr, entityStr, pct) => {
    const item = itemPhrase(itemStr, reg);
    const entity = resolveId(entityStr, reg._sets.entities);
    if (!item || !entity || entity.startsWith('#')) return null;
    return { kind: 'entity_drop', id: `drops/${uid(`${entity.split(':')[1]}_${item.name || item.id.split(':')[1]}`)}`, entity, item, chance: Math.min(1, +pct / 100) };
  };
  if ((m = /^(?:an?\s+)?(.+?)\s+(?:is\s+|gets\s+)?dropped by\s+(?:an?\s+)?(.+?)\s+(\d+(?:\.\d+)?)\s*%/i.exec(c))) return drop(m[1], m[2], m[3]);
  if ((m = /^(?:make\s+)?(.+?)\s+(?:have|has)\s+an?\s+(\d+(?:\.\d+)?)\s*%\s+chance\s+(?:to|of)\s+drop(?:ping)?\s+(.+)$/i.exec(c))) return drop(m[3], m[1], m[2]);
  if ((m = /^(?:make\s+)?(.+?)\s+drops?\s+(.+?)\s+(\d+(?:\.\d+)?)\s*%/i.exec(c))) return drop(m[2], m[1], m[3]);

  // ---- functions
  if ((m = /function\s+(?:that|which|to)\s+(.+)$/i.exec(c))) return parseFunction(m[1], reg, uid);

  const body = c.replace(TRIM, '');
  // ---- cooking
  if ((m = /^(smelts?|cooks?|blasts?|smokes?|campfire[- ]cooks?)\s+(.+?)\s+(?:in)?to\s+(.+)$/i.exec(body))) {
    const verb = m[1].toLowerCase().replace(/s$/, '');
    const type = { smelt: 'smelting', cook: 'smelting', blast: 'blasting', smoke: 'smoking', 'campfire cook': 'campfire_cooking', 'campfire-cook': 'campfire_cooking' }[verb] || 'smelting';
    const input = resolveId(counted(m[2]).phrase, reg._sets.items);
    const out = counted(m[3]);
    const result = resolveId(out.phrase, reg._sets.items);
    if (!input || !result || result.startsWith('#')) return null;
    return { kind: 'recipe', id: uid(`${result.split(':')[1]}_from_${type}_${input.replace(/^#?.*:/, '')}`), type, ingredients: [input], result: { id: result, count: reg.dataVersion >= DV.V1_20_5 ? out.count : 1 }, experience: 0.1 };
  }
  if ((m = /^stonecuts?\s+(.+?)\s+into\s+(.+)$/i.exec(body))) {
    const input = resolveId(counted(m[1]).phrase, reg._sets.items);
    const out = counted(m[2]);
    const result = resolveId(out.phrase, reg._sets.items);
    if (!input || !result || result.startsWith('#') || input.startsWith('#')) return null;
    return { kind: 'recipe', id: uid(`${result.split(':')[1]}_stonecutting`), type: 'stonecutting', ingredients: [input], result: { id: result, count: out.count } };
  }
  // ---- crafting (shapeless)
  let inputs, output;
  if ((m = /^(?:craft|crafts|make)\s+(.+?)\s+(?:from|out of|using)\s+(.+)$/i.exec(body))) [output, inputs] = [m[1], m[2]];
  else if ((m = /^(?:turns?|converts?|crafts?)?\s*(.+?)\s+(?:into|makes?|gives?|->|=>|→|=)\s+(.+)$/i.exec(body))) [inputs, output] = [m[1], m[2]];
  if (!inputs) return null;
  const ingredients = [];
  for (const part of inputs.split(/\s*(?:,|\band\b|\+)\s*/).filter(Boolean)) {
    const { count, phrase } = counted(part);
    const id = resolveId(phrase, reg._sets.items);
    if (!id) return null;
    for (let i = 0; i < count; i++) ingredients.push(id);
  }
  const out = counted(output);
  const result = resolveId(out.phrase, reg._sets.items);
  if (!result || result.startsWith('#') || !ingredients.length || ingredients.length > 9) return null;
  return { kind: 'recipe', id: uid(`${result.split(':')[1]}_from_${ingredients[0].replace(/^#?.*:/, '')}`), type: 'shapeless', ingredients, result: { id: result, count: out.count } };
}

function parseFunction(s, reg, uid) {
  let m;
  const lower = s.toLowerCase();
  // when it runs
  let schedule = null, time = null;
  const tm = /\b(?:at|every|each|on|when)\s+(?:the\s+)?(sunrise|dawn|morning|noon|midday|sunset|dusk|evening|nightfall|night|midnight)\b/.exec(lower);
  if (tm) { schedule = 'tick'; time = TIMES[tm[1]]; }
  else if (/\b(?:on|at|when the (?:world|server|pack)?\s*)(?:load|loads|start|starts|reload)/.test(lower) || /when (?:the )?(?:world|server|pack) (?:loads|starts)/.test(lower)) schedule = 'load';
  else if (/every tick|constantly|always/.test(lower)) schedule = 'tick';
  const what = s.replace(/\s+(?:at|every|each|on|when)\s+.*$/i, '').trim();
  const target = /\b(?:me|player|myself)\b/i.test(what) ? '@s' : '@a';
  let cmds;
  if ((m = /^(?:says?|broadcasts?|announces?)\s+["“']?(.+?)["”']?$/i.exec(what))) cmds = [`say ${m[1]}`];
  else if ((m = /^gives?\s+(?:(?:all\s+)?(?:players?|everyone|me|myself)\s+)?(.+)$/i.exec(what))) {
    const phrase = m[1].replace(/\s+(?:effect|to\s+.*)$/i, '').trim();
    const eff = phrase.toLowerCase().replace(/\s+/g, '_').replace(/^the_/, '');
    if (EFFECTS.includes(eff)) {
      // Lasts until the next phase when scheduled at a time of day, else 60 s.
      const seconds = time != null ? 550 : 60;
      cmds = [`effect give ${target} minecraft:${eff} ${seconds} 0 true`];
    } else {
      const item = itemPhrase(phrase, reg);
      if (!item) return null;
      cmds = [giveCommand(item, reg, target)];
    }
  } else return null;

  const base = uid(slug(what).slice(0, 30) || 'function');
  if (time == null) return { kind: 'function', id: base, commands: cmds, schedule };
  // Time-of-day trigger: a load function makes a scoreboard, a tick function compares daytime.
  const obj = `bw_${base}`.slice(0, 16);
  return [
    { kind: 'function', id: `${base}_setup`, commands: [`scoreboard objectives add ${obj} dummy`], schedule: 'load' },
    {
      kind: 'function', id: `${base}_tick`, schedule: 'tick',
      commands: [
        `execute store result score #daytime ${obj} run time query daytime`,
        `execute if score #daytime ${obj} matches ${time} run function blockwright:${base}`,
      ],
    },
    { kind: 'function', id: base, commands: cmds.map(c => c.replace(' @s ', ' @a ')), schedule: null },
  ];
}
