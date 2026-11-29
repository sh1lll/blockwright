// Content Studio entry points.
//   draftContent(text, version, opts?) → { spec, errors, warnings, notes, source, unmatched? }
//   exportContent(spec)                → { name, zip, files, notes, warnings, verification }
//   validateContent(spec)              → { spec, errors, warnings }
// Plain-language request → model (or rules.js without one) → normalized spec → validation.
// Nothing is exported unless validation has no errors.

import { buildDatapack, giveCommand, layout, verificationPlan } from './build.js';
import { generateJson, modelConfigured, NoModelError } from './model.js';
import { rulesSpec } from './rules.js';
import { contentSchema, DV, listVersions, loadRegistry, normalizeSpec, validateSpec } from './schema.js';

export { buildDatapack, verificationPlan, giveCommand } from './build.js';
export { contentSchema, listVersions, loadRegistry, normalizeSpec, validateSpec } from './schema.js';
export { rulesSpec } from './rules.js';

export const DEFAULT_VERSION = '1.21.3';

export function systemPrompt(version) {
  const reg = loadRegistry(version);
  const L = layout(reg);
  const dv = reg.dataVersion;
  const exampleGive = giveCommand({ id: 'minecraft:diamond_sword', name: 'Excalibur', enchantments: { 'minecraft:sharpness': 5 } }, reg);
  return `You design Minecraft Java Edition datapack content. Turn the user's request into a content spec (JSON) for version ${reg.version} (data version ${dv}). The studio writes every file itself, so describe content, not files.

Spec:
- name: short title. description: one sentence. namespace: lowercase [a-z0-9_], e.g. derived from the name. version: "${reg.version}" unless the user names another supported version.
- items: a list; each item is exactly one of these kinds (fill every field; use null when a field does not apply):
  * recipe: id (path like "leather_from_rotten_flesh"), type one of shaped|shapeless|smelting|blasting|smoking|campfire_cooking|stonecutting|smithing_transform, result {id, count}.
    - shaped: pattern = 1-3 strings of equal length (1-3 chars; space = empty slot) and key = [{symbol, ingredient}] defining every non-space symbol exactly once (no unused symbols).
    - shapeless: ingredients = 1-9 entries; repeat an entry for multiples (9 rotten flesh = the id 9 times).
    - smelting/blasting/smoking/campfire_cooking/stonecutting: ingredients = [one entry]. Cooking: experience (e.g. 0.1-1.0) and cookingtime in ticks (smelting 200, blasting/smoking 100, campfire 600).
    - smithing_transform${dv < DV.V1_20 ? ' (NOT available in this version)' : ''}: ingredients = [template, base, addition], e.g. ["minecraft:netherite_upgrade_smithing_template","minecraft:diamond_sword","minecraft:netherite_ingot"].
    - ingredient entries are item ids ("minecraft:stick") or item tags ("#minecraft:planks").
  * entity_drop: an extra drop when a player kills an entity; vanilla drops are kept. entity (e.g. "minecraft:zombie"), item {id, count, name (custom display name or null), enchantments [{id, level}] or null}, chance as a probability 0-1 (5% = 0.05), id null.
  * function: id (path), commands = list of commands, one per entry, WITHOUT a leading "/". schedule "load" (runs on /reload and world load), "tick" (runs 20 times a second — use sparingly, guard with conditions) or null (run manually or from other functions/advancements). Reference your own functions as "<namespace>:<path>".
  * advancement: id, title, description, icon (item id), trigger (e.g. "minecraft:inventory_changed", "minecraft:player_killed_entity", "minecraft:tick"), criteria = null or the JSON TEXT of a complete "criteria" object when conditions are needed, parent = null (goes under the Minecraft tab) or an advancement id, frame task|goal|challenge, reward_function = a function id or null.
  * tag: registry item|block|entity_type|function, id, values (ids or "#tags").
- notes: things the spec cannot express, assumptions you made.

Rules:
- Use only vanilla ids that exist in ${reg.version}; always write "minecraft:" ids. Unknown ids are rejected.
- Command syntax must match ${reg.version}. Items with data in commands: ${dv >= DV.V1_20_5 ? `components in [...], NOT {NBT}` : `{NBT}, NOT [components]`}; e.g. ${exampleGive}
- ${dv >= DV.V1_21_5 ? 'Text components inside commands are SNBT, e.g. custom_name={text:"Name",italic:false}.' : dv >= DV.V1_20_5 ? `Text components inside commands are JSON strings, e.g. custom_name='{"text":"Name","italic":false}'.` : `Item names in NBT are JSON strings: display:{Name:'{"text":"Name","italic":false}'}.`}
- Time of day: "execute store result score <holder> <objective> run time query daytime" (0 = sunrise, 6000 = noon, 12000 = sunset, 13000 = night, 18000 = midnight); create objectives in a load function.
- Functions run as the server unless called from an advancement reward (then @s is the player). Use @a / execute as @a for "players".
- Prefer the simplest content that does what was asked. One request can need several items (e.g. a load function + tick function).
${L.singular ? '' : '- (This version uses the older datapack layout; the studio handles folder names and JSON shapes.)\n'}`;
}

function userPrompt(text, current) {
  return current?.items?.length
    ? `Current spec:\n${JSON.stringify(current)}\n\nRevise it: ${text}\nReturn the complete revised spec.`
    : `Request: ${text}`;
}

// opts: { current?: spec to revise, timeoutMs?, retries? (validation-repair rounds, default 1) }
export async function draftContent(text, version = DEFAULT_VERSION, opts = {}) {
  const reg = loadRegistry(version);
  const versions = listVersions();
  if (!modelConfigured()) return draftWithRules(text, reg, ['No model is configured; used the built-in phrase rules.']);

  const system = systemPrompt(version);
  const schema = contentSchema(versions);
  let user = userPrompt(text, opts.current);
  let result;
  try {
    for (let round = 0; round <= (opts.retries ?? 1); round++) {
      const { json, source } = await generateJson({ system, user, schema, timeoutMs: opts.timeoutMs });
      const spec = normalizeSpec(json, version);
      const target = versions.includes(spec.version) ? loadRegistry(spec.version) : reg;
      if (spec.version !== target.version) spec.version = target.version;
      const { errors, warnings } = validateSpec(spec, target);
      result = { spec, errors, warnings, notes: spec.notes || [], source };
      if (!errors.length) break;
      user = `${userPrompt(text, opts.current)}\n\nYour previous spec:\n${JSON.stringify(json)}\n\nIt has these errors — fix them and return the complete spec:\n- ${errors.join('\n- ')}`;
    }
  } catch (e) {
    if (e instanceof NoModelError) return draftWithRules(text, reg, []);
    const fallback = draftWithRules(text, reg, [`The model failed (${e.message}); used the built-in phrase rules instead.`]);
    if (fallback.spec.items.length) return fallback;
    throw e;
  }
  return result;
}

function draftWithRules(text, reg, notes) {
  const { spec: raw, unmatched } = rulesSpec(text, reg);
  const spec = normalizeSpec(raw, reg.version);
  const { errors, warnings } = validateSpec(spec, reg);
  if (unmatched.length) notes.push(`Not understood without a model: ${unmatched.map(u => `"${u}"`).join(', ')}. Choose a model in Settings, or add it with the form editor.`);
  return { spec, errors, warnings, notes, source: 'rules', unmatched };
}

export function validateContent(input) {
  const spec = normalizeSpec(input, input?.version || DEFAULT_VERSION);
  const { errors, warnings } = validateSpec(spec, loadRegistry(spec.version));
  return { spec, errors, warnings };
}

// Throws (err.errors lists them) when the spec does not validate.
export function exportContent(input) {
  const { spec, errors, warnings } = validateContent(input);
  if (errors.length) throw Object.assign(new Error(`The content has ${errors.length} problem(s): ${errors[0]}`), { errors, warnings });
  const reg = loadRegistry(spec.version);
  const { name, zip, files, notes } = buildDatapack(spec, reg);
  return { name, zip, files, notes, warnings, verification: verificationPlan(spec, reg), spec };
}
