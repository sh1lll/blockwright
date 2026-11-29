// Content Studio: content spec → Java datapack (files + zip), plus an RCON
// verification plan. Output is deterministic: same spec + registry → same bytes.
//
// Version rules (by registry.dataVersion; see DV in schema.js):
//   folders       ≥ 3953 (1.21)   recipe/ loot_table/ advancement/ function/ predicate/ tags/{item,block,entity_type,function}/
//                 <  3953         recipes/ loot_tables/ advancements/ functions/ predicates/ tags/{items,blocks,entity_types,functions}/
//   item stacks   ≥ 3837 (1.20.5) recipe results {"id","count"}; cooking/stonecutting results are stacks too; advancement icon {"id"}
//                 <  3837         crafting results {"item","count"}; cooking result "id" string (count unsupported);
//                                 stonecutting result "id" + top-level "count"; advancement icon {"item"}
//   ingredients   ≥ 4080 (1.21.2) "minecraft:stick" / "#minecraft:planks" (also shaped key values, smithing slots)
//                 <  4080         {"item": ...} / {"tag": ...}
//   give syntax   <  3837         item{display:{Name:'<json>'},Enchantments:[{id:"x",lvl:5s}]}
//                 3837..4324      item[minecraft:custom_name='<json>',minecraft:enchantments={levels:{"x":5}}]
//                 ≥ 4325 (1.21.5) item[minecraft:custom_name={text:"..",italic:false},minecraft:enchantments={"x":5}]
//   loot enchant  ≥ 2724 (1.17)   set_enchantments; older: set_nbt with an Enchantments list
//   pack.mcmeta   number          {"pack_format": n}
//                 object          {"pack_format": data_major, "min_format": data_major, "max_format": data_major}
//                                 (1.21.9+ style; an integer min/max covers every minor of that major)
//
// Entity drops ("zombies drop X 5% of the time") never touch the vanilla loot table:
//   advancement <ns>:drops/<id>  trigger player_killed_entity {entity:{type}}  → reward function
//   function    <ns>:drops/<id>  revokes the advancement, then
//                                execute if predicate <ns>:drops/<id> run loot spawn ~ ~ ~ loot <ns>:drops/<id>
//   predicate   <ns>:drops/<id>  random_chance
//   loot_table  <ns>:drops/<id>  the item (count, name, enchantments), unconditional so it can be tested headless
// Vanilla drops stay intact because nothing is overridden. Limits: only player kills count, the
// item appears at the killer's position, and Looting does not raise the chance.

import { deflateRawSync, crc32 } from 'node:zlib';
import { COOKING_DEFAULT_TIME, COOKING_TYPES, DV, dropId, fullId, loadRegistry, normalizeSpec, prepareRegistry, slug, splitId } from './schema.js';

export function layout(registry) {
  const dv = registry.dataVersion;
  const singular = dv >= DV.V1_21;
  return {
    singular,
    stacks: dv >= DV.V1_20_5,
    stringIngredients: dv >= DV.V1_21_2,
    snbtText: dv >= DV.V1_21_5,
    dirs: singular
      ? { recipe: 'recipe', loot_table: 'loot_table', advancement: 'advancement', function: 'function', predicate: 'predicate', tag: { item: 'item', block: 'block', entity_type: 'entity_type', function: 'function' } }
      : { recipe: 'recipes', loot_table: 'loot_tables', advancement: 'advancements', function: 'functions', predicate: 'predicates', tag: { item: 'items', block: 'blocks', entity_type: 'entity_types', function: 'functions' } },
  };
}

export const packFileName = spec => `${slug(spec.name) || 'blockwright_content'}.zip`;

function packMeta(spec, registry) {
  const pf = registry.packFormat;
  const pack = { description: spec.description || spec.name };
  if (typeof pf === 'number') pack.pack_format = pf;
  else if (Array.isArray(pf)) Object.assign(pack, { pack_format: pf[0], min_format: pf[0], max_format: pf[0] });
  else if (pf && typeof pf === 'object') {
    const major = pf.data_major ?? pf.major;
    Object.assign(pack, { pack_format: major, min_format: major, max_format: major });
  } else throw new Error(`Registry ${registry.version} has no packFormat.`);
  return { pack };
}

const json = v => JSON.stringify(v, null, 2) + '\n';

// ---------------------------------------------------------------- recipes

// Ingredients arrive fully qualified ("minecraft:stick", "#minecraft:planks"); see normalizeSpec.
function ingr(ing, L) {
  if (L.stringIngredients) return ing;
  return ing.startsWith('#') ? { tag: ing.slice(1) } : { item: ing };
}

function stack(result, L) {
  const id = fullId(result.id);
  const count = result.count ?? 1;
  return L.stacks ? { id, ...(count !== 1 ? { count } : {}) } : { item: id, ...(count !== 1 ? { count } : {}) };
}

export function recipeJson(it, registry) {
  const L = layout(registry);
  const type = `minecraft:${it.type}`;
  if (it.type === 'shaped') {
    const key = {};
    for (const k of Object.keys(it.key).sort()) key[k] = ingr(it.key[k], L);
    return { type: 'minecraft:crafting_shaped', pattern: it.pattern, key, result: stack(it.result, L) };
  }
  if (it.type === 'shapeless') return { type: 'minecraft:crafting_shapeless', ingredients: it.ingredients.map(i => ingr(i, L)), result: stack(it.result, L) };
  if (COOKING_TYPES.includes(it.type)) {
    return {
      type, ingredient: ingr(it.ingredients[0], L),
      result: L.stacks ? stack(it.result, L) : fullId(it.result.id),
      experience: it.experience ?? 0.1,
      cookingtime: it.cookingtime ?? COOKING_DEFAULT_TIME[it.type],
    };
  }
  if (it.type === 'stonecutting') {
    return L.stacks
      ? { type, ingredient: ingr(it.ingredients[0], L), result: { id: fullId(it.result.id), count: it.result.count ?? 1 } }
      : { type, ingredient: ingr(it.ingredients[0], L), result: fullId(it.result.id), count: it.result.count ?? 1 };
  }
  if (it.type === 'smithing_transform') {
    const [template, base, addition] = it.ingredients.map(i => ingr(i, L));
    return { type, template, base, addition, result: stack(it.result, L) };
  }
  throw new Error(`Unknown recipe type ${it.type}`);
}

// ---------------------------------------------------------------- items: give / loot

const snbtString = s => JSON.stringify(String(s)); // SNBT accepts double-quoted strings with JSON escapes
const sq = s => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
const textJson = name => JSON.stringify({ text: String(name), italic: false });

// A /give command for an item with an optional custom name and enchantments, in the
// syntax of the registry's version (see the header table).
export function giveCommand(item, registry, target = '@s') {
  const dv = registry.dataVersion;
  const id = fullId(item.id);
  const count = item.count ?? 1;
  const ench = Object.entries(item.enchantments || {}).map(([k, v]) => [fullId(k), v]);
  let extra = '';
  if (dv >= DV.V1_20_5) {
    const comps = [];
    if (item.name) comps.push(dv >= DV.V1_21_5 ? `minecraft:custom_name={text:${snbtString(item.name)},italic:false}` : `minecraft:custom_name=${sq(textJson(item.name))}`);
    if (ench.length) {
      const map = `{${ench.map(([k, v]) => `"${k}":${v}`).join(',')}}`;
      comps.push(dv >= DV.V1_21_5 ? `minecraft:enchantments=${map}` : `minecraft:enchantments={levels:${map}}`);
    }
    if (comps.length) extra = `[${comps.join(',')}]`;
  } else {
    const parts = [];
    if (item.name) parts.push(`display:{Name:${sq(textJson(item.name))}}`);
    if (ench.length) parts.push(`Enchantments:[${ench.map(([k, v]) => `{id:"${k}",lvl:${v}s}`).join(',')}]`);
    if (parts.length) extra = `{${parts.join(',')}}`;
  }
  return `give ${target} ${id}${extra}${count !== 1 ? ` ${count}` : ''}`;
}

export function lootTableJson(item, registry) {
  const fns = [];
  if ((item.count ?? 1) !== 1) fns.push({ function: 'minecraft:set_count', count: item.count });
  if (item.name) fns.push({ function: 'minecraft:set_name', name: { text: String(item.name), italic: false } });
  const ench = Object.entries(item.enchantments || {}).map(([k, v]) => [fullId(k), v]);
  if (ench.length) {
    if (registry.dataVersion >= DV.V1_17) fns.push({ function: 'minecraft:set_enchantments', enchantments: Object.fromEntries(ench) });
    else fns.push({ function: 'minecraft:set_nbt', tag: `{Enchantments:[${ench.map(([k, v]) => `{id:"${k}",lvl:${v}s}`).join(',')}]}` });
  }
  if (registry.dataVersion >= DV.V26_3) {
    // 26.3: {"function": X, ...} became {"type": X, ...} under "modifier" (one object or a list).
    const mods = fns.map(({ function: type, ...rest }) => ({ type, ...rest }));
    return { pools: [{ rolls: 1, entries: [{ type: 'minecraft:item', name: fullId(item.id), ...(mods.length ? { modifier: mods.length === 1 ? mods[0] : mods } : {}) }] }] };
  }
  return { pools: [{ rolls: 1, entries: [{ type: 'minecraft:item', name: fullId(item.id), ...(fns.length ? { functions: fns } : {}) }] }] };
}

// The entity check for player_killed_entity, in each era's format.
function killedEntityCondition(entity, registry) {
  const id = fullId(entity);
  if (registry.dataVersion >= DV.V26_3) return { type: 'minecraft:entity_properties', entity: 'this', predicate: { 'minecraft:entity_type': id } };
  if (registry.dataVersion >= DV.V26_2) return [{ condition: 'minecraft:entity_properties', entity: 'this', predicate: { 'minecraft:entity_type': id } }];
  return { type: id };
}

// ---------------------------------------------------------------- build

const path = (ns, dir, id, ext) => { const [n, p] = splitId(id, ns); return `data/${n}/${dir}/${p}.${ext}`; };

export function buildDatapack(specIn, registryIn) {
  const spec = normalizeSpec(specIn);
  const registry = prepareRegistry(registryIn || loadRegistry(spec.version));
  const L = layout(registry);
  const ns = spec.namespace;
  const files = {};
  const notes = [];
  const fnTags = { load: [], tick: [] };
  const userTags = {};

  for (const it of spec.items) {
    if (it.kind === 'recipe') {
      files[path(ns, L.dirs.recipe, it.id, 'json')] = json(recipeJson(it, registry));
    } else if (it.kind === 'function') {
      files[path(ns, L.dirs.function, it.id, 'mcfunction')] = it.commands.map(c => c.trim()).join('\n').replace(/\n{3,}/g, '\n\n') + '\n';
      if (it.schedule) fnTags[it.schedule].push(fullId(it.id, ns));
    } else if (it.kind === 'entity_drop') {
      const id = fullId(dropId(it), ns);
      files[path(ns, L.dirs.advancement, id, 'json')] = json({
        criteria: { kill: { trigger: 'minecraft:player_killed_entity', conditions: { entity: killedEntityCondition(it.entity, registry) } } },
        rewards: { function: id },
      });
      files[path(ns, L.dirs.function, id, 'mcfunction')] = [
        `# ${fullId(it.entity)} drops ${fullId(it.item.id)} (${+(it.chance * 100).toFixed(4)}%) when killed by a player`,
        `advancement revoke @s only ${id}`,
        `execute if predicate ${id} run loot spawn ~ ~ ~ loot ${id}`,
      ].join('\n') + '\n';
      files[path(ns, L.dirs.predicate, id, 'json')] = json(registry.dataVersion >= DV.V26_3
        ? { type: 'minecraft:random_chance', chance: it.chance }
        : { condition: 'minecraft:random_chance', chance: it.chance });
      files[path(ns, L.dirs.loot_table, id, 'json')] = json(lootTableJson(it.item, registry));
    } else if (it.kind === 'advancement') {
      const display = {
        icon: L.stacks ? { id: fullId(it.icon) } : { item: fullId(it.icon) },
        title: { text: it.title },
        description: { text: it.description || '' },
        frame: it.frame || 'task',
        show_toast: true,
        announce_to_chat: true,
        hidden: false,
      };
      const criteria = it.criteria || { [splitId(it.trigger)[1].replace(/[^a-z0-9_]/g, '_')]: { trigger: fullId(it.trigger) } };
      files[path(ns, L.dirs.advancement, it.id, 'json')] = json({
        parent: it.parent ? fullId(it.parent, ns) : 'minecraft:story/root',
        display,
        criteria,
        ...(it.reward_function ? { rewards: { function: fullId(it.reward_function, ns) } } : {}),
      });
    } else if (it.kind === 'tag') {
      const values = it.values.map(v => (v.startsWith('#') ? `#${fullId(v.slice(1), it.registry === 'function' ? ns : 'minecraft')}` : fullId(v, it.registry === 'function' ? ns : 'minecraft')));
      (userTags[`${it.registry}|${fullId(it.id, ns)}`] = values);
    }
  }
  for (const [k, values] of Object.entries(userTags)) {
    const [reg, id] = k.split('|');
    const [n, p] = splitId(id);
    files[`data/${n}/tags/${L.dirs.tag[reg]}/${p}.json`] = json({ values });
  }
  for (const sched of ['load', 'tick']) {
    if (!fnTags[sched].length) continue;
    const p = `data/minecraft/tags/${L.dirs.tag.function}/${sched}.json`;
    const prev = files[p] ? JSON.parse(files[p]).values : [];
    files[p] = json({ values: [...prev, ...fnTags[sched]] });
  }
  files['pack.mcmeta'] = json(packMeta(spec, registry));

  notes.push(`Built for ${registry.version} (data version ${registry.dataVersion}, ${typeof registry.packFormat === 'object' ? `data format ${registry.packFormat.data_major}.${registry.packFormat.data_minor}` : `pack_format ${registry.packFormat}`}): ${L.singular ? 'singular' : 'plural'} folder names, ${L.stacks ? '{"id","count"}' : '{"item","count"}'} results, ${L.stringIngredients ? 'string' : '{"item"}/{"tag"}'} ingredients.`);
  if (typeof registry.packFormat === 'object') notes.push('Unverified: pack.mcmeta uses min_format/max_format (1.21.9+ style) plus pack_format for older readers; check the pack shows as compatible.');
  if (registry.dataVersion > DV.KNOWN_MAX) notes.push(`Unverified: ${registry.version} is newer than 1.21.11; recipe, loot and advancement JSON use the 1.21.11 shapes.`);
  if (spec.items.some(i => i.kind === 'entity_drop')) notes.push('Entity drops use a hidden advancement + function + loot table (vanilla loot tables are untouched): only player kills count, the item drops at the killer, and Looting does not change the chance.');
  if (spec.items.some(i => i.kind === 'advancement' && !i.parent)) notes.push('Advancements without a parent are placed under minecraft:story/root (the Minecraft tab).');
  if (spec.items.some(i => i.kind === 'recipe' && Object.values(i.key || {}).concat(i.ingredients || []).some(g => g.startsWith('#minecraft:')))) notes.push('Vanilla tags used in recipes are assumed to exist in this version.');

  const sorted = Object.fromEntries(Object.keys(files).sort((a, b) => (a === 'pack.mcmeta' ? -1 : b === 'pack.mcmeta' ? 1 : a < b ? -1 : a > b ? 1 : 0)).map(k => [k, files[k]]));
  return { name: packFileName(spec), files: sorted, zip: zipFiles(sorted), notes };
}

// ---------------------------------------------------------------- verification

// Steps to run over RCON after copying the zip into <world>/datapacks and /reload.
// Each: { command, expect, reject?, note?, needsPlayer?, logReject? }
//   expect/reject: case-insensitive regex sources matched against the command's reply.
//   command null: file-level check — grep the server log after /reload for logReject.
//   needsPlayer: replace <player> with an online player's name, or skip when headless.
export function verificationPlan(specIn, registryIn) {
  const spec = normalizeSpec(specIn);
  const registry = prepareRegistry(registryIn || loadRegistry(spec.version));
  const L = layout(registry);
  const ns = spec.namespace;
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const FN_OK = 'Executed|Running function|returned|function';
  const FN_BAD = 'Unknown function|Unknown or incomplete|Incorrect argument|Expected|Invalid';
  const steps = [
    { command: 'reload', expect: 'Reloading' },
    { command: 'datapack list enabled', expect: `file/${esc(packFileName(spec).replace(/\.zip$/, ''))}(\\.zip)?`, note: 'pack is loaded and enabled' },
  ];
  const logErr = id => `(Couldn't|Failed to|Parsing error|Error).*${esc(id)}(?![a-z0-9_/.-])`;
  let forceloaded = false;
  const forceload = () => {
    if (forceloaded) return;
    forceloaded = true;
    steps.push({ command: 'forceload add 0 0', expect: 'force loaded|No chunks were marked', note: 'keep the test chunk loaded' });
  };
  for (const it of spec.items) {
    if (it.kind === 'function') {
      const id = fullId(it.id, ns);
      steps.push({ command: null, logReject: logErr(id), expect: 'no load error in the server log', note: `function ${id} parses` });
      steps.push({ command: `function ${id}`, expect: FN_OK, reject: FN_BAD, note: 'runs the function once as the server (selectors like @s match nothing)' });
    } else if (it.kind === 'recipe') {
      const id = fullId(it.id, ns);
      steps.push({ command: null, logReject: logErr(id), expect: 'no load error in the server log', note: `recipe ${id} parses (recipes cannot be checked headless)` });
      steps.push({ command: `recipe give <player> ${id}`, expect: 'Unlocked 1 recipe', reject: 'Unknown recipe', needsPlayer: true });
    } else if (it.kind === 'entity_drop') {
      const id = fullId(dropId(it), ns);
      forceload();
      steps.push({ command: null, logReject: logErr(id), expect: 'no load error in the server log', note: `advancement/function/predicate/loot table ${id} parse` });
      steps.push({ command: `loot spawn 0 100 0 loot ${id}`, expect: 'Dropped [1-9]', reject: 'Unknown loot table|Unknown', note: 'the drop item (the chance lives in the predicate)' });
      steps.push({ command: 'kill @e[type=minecraft:item,x=0,y=100,z=0,distance=..4]', expect: 'Killed', note: 'cleanup' });
      steps.push({ command: `execute if predicate ${id}`, expect: 'Test passed|Test failed', reject: 'Unknown predicate', note: `predicate exists (passes ~${+(it.chance * 100).toFixed(4)}% of the time)` });
      steps.push({ command: `advancement revoke <player> only ${id}`, expect: 'Revoked|Couldn\'t revoke|does not have', reject: 'Unknown advancement', needsPlayer: true, note: 'advancement exists' });
    } else if (it.kind === 'advancement') {
      const id = fullId(it.id, ns);
      steps.push({ command: null, logReject: logErr(id), expect: 'no load error in the server log', note: `advancement ${id} parses (grant needs a player)` });
      steps.push({ command: `advancement grant <player> only ${id}`, expect: 'Granted', reject: 'Unknown advancement', needsPlayer: true });
    } else if (it.kind === 'tag') {
      const id = fullId(it.id, ns);
      const first = it.values.find(v => !v.startsWith('#'));
      const plain = first ? fullId(first, it.registry === 'function' ? ns : 'minecraft') : null;
      steps.push({ command: null, logReject: logErr(id), expect: 'no load error in the server log', note: `${it.registry} tag #${id} parses` });
      if (!plain) continue;
      if (it.registry === 'block') {
        forceload();
        steps.push({ command: `setblock 0 100 0 ${plain}`, expect: 'Changed the block|Could not set', note: 'place a member block' });
        steps.push({ command: `execute if block 0 100 0 #${id}`, expect: 'Test passed', reject: 'Unknown block tag|Test failed' });
        steps.push({ command: 'setblock 0 100 0 minecraft:air', expect: 'Changed the block|Could not set', note: 'cleanup' });
      } else if (it.registry === 'item' && L.stacks) {
        forceload();
        steps.push({ command: 'setblock 0 101 0 minecraft:chest', expect: 'Changed the block|Could not set' });
        steps.push({ command: `item replace block 0 101 0 container.0 with ${plain}`, expect: 'Replaced' });
        steps.push({ command: `execute if items block 0 101 0 container.0 #${id}`, expect: 'Test passed', reject: 'Unknown item tag|Test failed' });
        steps.push({ command: 'item replace block 0 101 0 container.0 with minecraft:air', expect: 'Replaced', note: 'cleanup' });
        steps.push({ command: 'setblock 0 101 0 minecraft:air', expect: 'Changed the block', note: 'cleanup' });
      } else if (it.registry === 'entity_type') {
        forceload();
        steps.push({ command: `summon ${plain} 0 100 0 {NoAI:1b,Silent:1b,Tags:["bw_verify"]}`, expect: 'Summoned', note: 'hostile mobs vanish on peaceful; use easy+' });
        steps.push({ command: `execute if entity @e[tag=bw_verify,type=#${id}]`, expect: 'Test passed', reject: 'Unknown entity tag|Test failed' });
        steps.push({ command: 'kill @e[tag=bw_verify]', expect: 'Killed', note: 'cleanup' });
      } else if (it.registry === 'function') {
        steps.push({ command: `function #${id}`, expect: FN_OK, reject: FN_BAD });
      }
    }
  }
  for (const sched of ['load', 'tick']) {
    if (spec.items.some(i => i.kind === 'function' && i.schedule === sched)) steps.push({ command: `function #minecraft:${sched}`, expect: FN_OK, reject: FN_BAD, note: `#minecraft:${sched} tag includes this pack's functions` });
  }
  if (forceloaded) steps.push({ command: 'forceload remove 0 0', expect: 'no longer force loaded|Unmarked|not marked', note: 'cleanup' });
  return steps;
}

// ---------------------------------------------------------------- zip

// Minimal deflate ZIP writer (no zip64). Fixed timestamps for reproducible output.
export function zipFiles(files) {
  const locals = [], centrals = [];
  let offset = 0;
  const DOS_TIME = 0, DOS_DATE = (2020 - 1980) << 9 | 1 << 5 | 1; // 2020-01-01 00:00
  for (const [p, content] of Object.entries(files)) {
    const name = Buffer.from(p, 'utf8');
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const comp = deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8); local.writeUInt16LE(DOS_TIME, 10); local.writeUInt16LE(DOS_DATE, 12); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8); central.writeUInt16LE(8, 10); central.writeUInt16LE(DOS_TIME, 12); central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(comp.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, name, comp);
    centrals.push(central, name);
    offset += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  const n = Object.keys(files).length;
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(n, 8); end.writeUInt16LE(n, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
