// Content Studio tests: node studios/content/test.js
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { openZip } from '../modpack/zip.js';
import { buildDatapack, giveCommand, verificationPlan } from './build.js';
import { draftContent, exportContent, systemPrompt } from './index.js';
import { generateJson } from './model.js';
import { rulesSpec } from './rules.js';
import { contentSchema, loadRegistry, normalizeSpec, validateSpec } from './schema.js';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.stack.split('\n').slice(0, 4).join('\n     ')}`); }
}
const J = (files, p) => JSON.parse(files[p]);

function fullSpec(version) {
  return {
    name: 'Test Pack', description: 'every kind', namespace: 'testpack', version,
    items: [
      { kind: 'recipe', id: 'sword', type: 'shaped', pattern: [' D ', ' D ', ' S '], key: { D: 'minecraft:diamond', S: '#minecraft:planks' }, result: { id: 'minecraft:diamond_sword', count: 1 } },
      { kind: 'recipe', id: 'own_tag', type: 'shaped', pattern: ['XX', 'XX'], key: { X: '#testpack:shiny' }, result: { id: 'minecraft:gold_block', count: 1 } },
      { kind: 'recipe', id: 'leather', type: 'shapeless', ingredients: Array(9).fill('minecraft:rotten_flesh'), result: { id: 'minecraft:leather', count: 2 } },
      { kind: 'recipe', id: 'cook_flesh', type: 'smelting', ingredients: ['rotten_flesh'], result: { id: 'leather', count: 1 }, experience: 0.35, cookingtime: 150 },
      { kind: 'recipe', id: 'cut', type: 'stonecutting', ingredients: ['minecraft:stone'], result: { id: 'minecraft:stone_slab', count: 2 } },
      { kind: 'recipe', id: 'smith', type: 'smithing_transform', ingredients: ['minecraft:netherite_upgrade_smithing_template', 'minecraft:diamond_hoe', 'minecraft:netherite_ingot'], result: { id: 'minecraft:netherite_hoe', count: 1 } },
      { kind: 'entity_drop', entity: 'minecraft:zombie', item: { id: 'minecraft:diamond_sword', count: 1, name: 'Excalibur', enchantments: [{ id: 'sharpness', level: 5 }] }, chance: 0.05 },
      { kind: 'function', id: 'setup', commands: ['scoreboard objectives add tp_time dummy'], schedule: 'load' },
      { kind: 'function', id: 'loop', commands: ['execute store result score #t tp_time run time query daytime', 'execute if score #t tp_time matches 12000 run function testpack:night'], schedule: 'tick' },
      { kind: 'function', id: 'night', commands: ['# give everyone night vision', 'effect give @a minecraft:night_vision 550 0 true'], schedule: null },
      { kind: 'advancement', id: 'got_sword', title: 'Sharp!', description: 'Craft the sword', icon: 'minecraft:diamond_sword', trigger: 'minecraft:inventory_changed', criteria: JSON.stringify({ has: { trigger: 'minecraft:inventory_changed', conditions: { items: [{ items: 'minecraft:diamond_sword' }] } } }), reward_function: 'night' },
      { kind: 'tag', registry: 'item', id: 'shiny', values: ['minecraft:gold_ingot', 'minecraft:diamond'] },
      { kind: 'tag', registry: 'block', id: 'soft', values: ['minecraft:dirt', '#minecraft:wool'] },
      { kind: 'tag', registry: 'entity_type', id: 'undead', values: ['minecraft:zombie', 'minecraft:skeleton'] },
    ],
  };
}

// ---------------------------------------------------------------- per-version builds

const EXPECT = {
  '1.20.6': { singular: false, stringIng: false, mcmeta: { pack_format: 41 } },
  '1.21.3': { singular: true, stringIng: true, mcmeta: { pack_format: 57 } },
  '26.3': { singular: true, stringIng: true, mcmeta: { pack_format: 121, min_format: 121, max_format: 121 } },
};

for (const [version, exp] of Object.entries(EXPECT)) {
  const reg = loadRegistry(version);
  const spec = normalizeSpec(fullSpec(version));

  await test(`${version}: full spec validates`, () => {
    const { errors } = validateSpec(spec, reg);
    assert.deepEqual(errors, []);
  });

  const out = buildDatapack(spec, reg);
  const f = out.files;
  const d = exp.singular
    ? { recipe: 'recipe', loot: 'loot_table', adv: 'advancement', fn: 'function', pred: 'predicate', ti: 'item', tb: 'block', te: 'entity_type', tf: 'function' }
    : { recipe: 'recipes', loot: 'loot_tables', adv: 'advancements', fn: 'functions', pred: 'predicates', ti: 'items', tb: 'blocks', te: 'entity_types', tf: 'functions' };

  await test(`${version}: folder names`, () => {
    for (const p of [
      `data/testpack/${d.recipe}/sword.json`, `data/testpack/${d.recipe}/leather.json`,
      `data/testpack/${d.loot}/drops/zombie_diamond_sword.json`, `data/testpack/${d.adv}/drops/zombie_diamond_sword.json`,
      `data/testpack/${d.fn}/drops/zombie_diamond_sword.mcfunction`, `data/testpack/${d.pred}/drops/zombie_diamond_sword.json`,
      `data/testpack/${d.fn}/setup.mcfunction`, `data/testpack/${d.adv}/got_sword.json`,
      `data/testpack/tags/${d.ti}/shiny.json`, `data/testpack/tags/${d.tb}/soft.json`, `data/testpack/tags/${d.te}/undead.json`,
      `data/minecraft/tags/${d.tf}/load.json`, `data/minecraft/tags/${d.tf}/tick.json`,
    ]) assert.ok(f[p], `missing ${p}; have ${Object.keys(f).join(', ')}`);
    const other = exp.singular ? /\/(recipes|functions|advancements|loot_tables|predicates)\// : /\/(recipe|function|advancement|loot_table|predicate)\//;
    assert.ok(!Object.keys(f).some(p => other.test(p)), 'mixed folder styles');
  });

  await test(`${version}: pack.mcmeta`, () => {
    const m = J(f, 'pack.mcmeta');
    assert.deepEqual({ ...m.pack, description: undefined }, { ...exp.mcmeta, description: undefined });
    assert.equal(m.pack.description, 'every kind');
    assert.equal(Object.keys(f)[0], 'pack.mcmeta');
  });

  await test(`${version}: recipe JSON shapes`, () => {
    const sword = J(f, `data/testpack/${d.recipe}/sword.json`);
    assert.equal(sword.type, 'minecraft:crafting_shaped');
    assert.deepEqual(sword.pattern, [' D ', ' D ', ' S ']);
    assert.deepEqual(sword.result, { id: 'minecraft:diamond_sword' });
    assert.deepEqual(sword.key, exp.stringIng ? { D: 'minecraft:diamond', S: '#minecraft:planks' } : { D: { item: 'minecraft:diamond' }, S: { tag: 'minecraft:planks' } });
    const own = J(f, `data/testpack/${d.recipe}/own_tag.json`);
    assert.deepEqual(own.key.X, exp.stringIng ? '#testpack:shiny' : { tag: 'testpack:shiny' });
    const leather = J(f, `data/testpack/${d.recipe}/leather.json`);
    assert.equal(leather.ingredients.length, 9);
    assert.deepEqual(leather.ingredients[0], exp.stringIng ? 'minecraft:rotten_flesh' : { item: 'minecraft:rotten_flesh' });
    assert.deepEqual(leather.result, { id: 'minecraft:leather', count: 2 });
    const cook = J(f, `data/testpack/${d.recipe}/cook_flesh.json`);
    assert.deepEqual(cook, { type: 'minecraft:smelting', ingredient: exp.stringIng ? 'minecraft:rotten_flesh' : { item: 'minecraft:rotten_flesh' }, result: { id: 'minecraft:leather' }, experience: 0.35, cookingtime: 150 });
    const cut = J(f, `data/testpack/${d.recipe}/cut.json`);
    assert.deepEqual(cut.result, { id: 'minecraft:stone_slab', count: 2 });
    const smith = J(f, `data/testpack/${d.recipe}/smith.json`);
    assert.deepEqual(smith.base, exp.stringIng ? 'minecraft:diamond_hoe' : { item: 'minecraft:diamond_hoe' });
    assert.deepEqual(smith.result, { id: 'minecraft:netherite_hoe' });
  });

  await test(`${version}: entity drop keeps vanilla tables and wires advancement → function → loot`, () => {
    assert.ok(!Object.keys(f).some(p => p.startsWith('data/minecraft/loot_table')), 'must not override vanilla loot tables');
    const adv = J(f, `data/testpack/${d.adv}/drops/zombie_diamond_sword.json`);
    assert.equal(adv.criteria.kill.trigger, 'minecraft:player_killed_entity');
    // Formats checked against vanilla data and the official servers (verify/content-test.js).
    const v26_3 = reg.dataVersion >= 5023, v26_2 = reg.dataVersion >= 4903;
    assert.deepEqual(adv.criteria.kill.conditions.entity, v26_3
      ? { type: 'minecraft:entity_properties', entity: 'this', predicate: { 'minecraft:entity_type': 'minecraft:zombie' } }
      : v26_2 ? [{ condition: 'minecraft:entity_properties', entity: 'this', predicate: { 'minecraft:entity_type': 'minecraft:zombie' } }]
        : { type: 'minecraft:zombie' });
    assert.equal(adv.rewards.function, 'testpack:drops/zombie_diamond_sword');
    assert.equal(adv.display, undefined);
    const fn = f[`data/testpack/${d.fn}/drops/zombie_diamond_sword.mcfunction`];
    assert.match(fn, /^advancement revoke @s only testpack:drops\/zombie_diamond_sword$/m);
    assert.match(fn, /^execute if predicate testpack:drops\/zombie_diamond_sword run loot spawn ~ ~ ~ loot testpack:drops\/zombie_diamond_sword$/m);
    assert.deepEqual(J(f, `data/testpack/${d.pred}/drops/zombie_diamond_sword.json`), v26_3 ? { type: 'minecraft:random_chance', chance: 0.05 } : { condition: 'minecraft:random_chance', chance: 0.05 });
    const loot = J(f, `data/testpack/${d.loot}/drops/zombie_diamond_sword.json`);
    const entry = loot.pools[0].entries[0];
    const fns = v26_3 ? [].concat(entry.modifier).map(({ type, ...r }) => ({ function: type, ...r })) : entry.functions;
    assert.deepEqual(fns.find(x => x.function === 'minecraft:set_name').name, { text: 'Excalibur', italic: false });
    assert.deepEqual(fns.find(x => x.function === 'minecraft:set_enchantments').enchantments, { 'minecraft:sharpness': 5 });
  });

  await test(`${version}: functions, tags, advancement`, () => {
    assert.equal(f[`data/testpack/${d.fn}/night.mcfunction`], '# give everyone night vision\neffect give @a minecraft:night_vision 550 0 true\n');
    assert.deepEqual(J(f, `data/minecraft/tags/${d.tf}/load.json`), { values: ['testpack:setup'] });
    assert.deepEqual(J(f, `data/minecraft/tags/${d.tf}/tick.json`), { values: ['testpack:loop'] });
    assert.deepEqual(J(f, `data/testpack/tags/${d.tb}/soft.json`), { values: ['minecraft:dirt', '#minecraft:wool'] });
    const adv = J(f, `data/testpack/${d.adv}/got_sword.json`);
    assert.deepEqual(adv.display.icon, { id: 'minecraft:diamond_sword' });
    assert.equal(adv.parent, 'minecraft:story/root');
    assert.equal(adv.criteria.has.trigger, 'minecraft:inventory_changed');
    assert.deepEqual(adv.rewards, { function: 'testpack:night' });
  });

  await test(`${version}: zip reads back and is deterministic`, () => {
    const z = openZip(out.zip);
    assert.deepEqual(z.list().map(e => e.name), Object.keys(f));
    for (const [p, t] of Object.entries(f)) assert.equal(z.readText(p), t);
    assert.ok(buildDatapack(fullSpec(version), reg).zip.equals(out.zip));
  });

  await test(`${version}: verification plan`, () => {
    const plan = verificationPlan(spec, reg);
    assert.equal(plan[0].command, 'reload');
    assert.match('There are 2 data pack(s) enabled: [vanilla (built-in)], [file/test_pack.zip (world)]', new RegExp(plan[1].expect, 'i'));
    assert.ok(plan.some(s => s.command === 'function testpack:setup'));
    assert.ok(plan.some(s => s.command === 'loot spawn 0 100 0 loot testpack:drops/zombie_diamond_sword' && s.expect === 'Dropped [1-9]'));
    assert.ok(plan.some(s => s.command === 'execute if block 0 100 0 #testpack:soft'));
    assert.ok(plan.some(s => s.command === 'execute if items block 0 101 0 container.0 #testpack:shiny'));
    assert.ok(plan.some(s => s.command === 'execute if entity @e[tag=bw_verify,type=#testpack:undead]'));
    assert.ok(plan.filter(s => s.needsPlayer).every(s => s.command.includes('<player>')));
    assert.ok(plan.some(s => s.command === null && s.logReject && new RegExp(s.logReject).test("Couldn't parse data file testpack:sword from testpack:recipe/sword.json")));
    for (const s of plan) { new RegExp(s.expect); if (s.reject) new RegExp(s.reject); }
  });
}

// ---------------------------------------------------------------- older layouts + give syntax

await test('1.18.2: pre-1.20.5 stacks and smithing_transform rejected', () => {
  const reg = loadRegistry('1.18.2');
  const spec = normalizeSpec({
    name: 'Old', namespace: 'old', version: '1.18.2', items: [
      { kind: 'recipe', id: 'a', type: 'shapeless', ingredients: ['minecraft:dirt'], result: { id: 'minecraft:stick', count: 4 } },
      { kind: 'recipe', id: 'b', type: 'smelting', ingredients: ['minecraft:dirt'], result: { id: 'minecraft:stick', count: 1 } },
      { kind: 'recipe', id: 'c', type: 'stonecutting', ingredients: ['minecraft:stone'], result: { id: 'minecraft:stone_slab', count: 2 } },
    ],
  });
  assert.deepEqual(validateSpec(spec, reg).errors, []);
  const { files } = buildDatapack(spec, reg);
  assert.deepEqual(J(files, 'data/old/recipes/a.json').result, { item: 'minecraft:stick', count: 4 });
  assert.equal(J(files, 'data/old/recipes/b.json').result, 'minecraft:stick');
  assert.deepEqual(J(files, 'data/old/recipes/c.json'), { type: 'minecraft:stonecutting', ingredient: { item: 'minecraft:stone' }, result: 'minecraft:stone_slab', count: 2 });
  assert.deepEqual(J(files, 'pack.mcmeta').pack.pack_format, 9);
  const bad = validateSpec({ ...spec, items: [{ kind: 'recipe', id: 's', type: 'smithing_transform', ingredients: ['minecraft:diamond', 'minecraft:diamond_hoe', 'minecraft:diamond'], result: { id: 'minecraft:diamond_hoe', count: 1 } }] }, reg);
  assert.ok(bad.errors.some(e => /smithing_transform needs 1\.20/.test(e)), bad.errors.join('\n'));
});

await test('give command syntax per version', () => {
  const item = { id: 'diamond_sword', name: "Excalibur's", enchantments: { 'minecraft:sharpness': 5 } };
  assert.equal(giveCommand(item, loadRegistry('1.18.2')), `give @s minecraft:diamond_sword{display:{Name:'{"text":"Excalibur\\'s","italic":false}'},Enchantments:[{id:"minecraft:sharpness",lvl:5s}]}`);
  assert.equal(giveCommand(item, loadRegistry('1.21.3')), `give @s minecraft:diamond_sword[minecraft:custom_name='{"text":"Excalibur\\'s","italic":false}',minecraft:enchantments={levels:{"minecraft:sharpness":5}}]`);
  assert.equal(giveCommand(item, loadRegistry('1.21.5')), `give @s minecraft:diamond_sword[minecraft:custom_name={text:"Excalibur's",italic:false},minecraft:enchantments={"minecraft:sharpness":5}]`);
  assert.equal(giveCommand({ id: 'minecraft:apple', count: 3 }, loadRegistry('26.3'), '@a'), 'give @a minecraft:apple 3');
});

// ---------------------------------------------------------------- validation errors

await test('validation catches unknown ids, bad patterns and bad commands', () => {
  const reg = loadRegistry('1.21.3');
  const spec = {
    name: 'Bad', namespace: 'bad', version: '1.21.3', items: [
      { kind: 'recipe', id: 'r1', type: 'shapeless', ingredients: ['minecraft:diamondd'], result: { id: 'minecraft:emerald', count: 1 } },
      { kind: 'recipe', id: 'r2', type: 'shaped', pattern: ['AB', 'A'], key: { A: 'minecraft:stick', C: 'minecraft:stone' }, result: { id: 'minecraft:stick', count: 1 } },
      { kind: 'recipe', id: 'r3', type: 'shaped', pattern: ['A', 'A', 'A', 'A'], key: { A: 'minecraft:stick' }, result: { id: 'minecraft:stick', count: 1 } },
      { kind: 'recipe', id: 'r4', type: 'shaped', pattern: ['AAAA'], key: { A: 'minecraft:stick' }, result: { id: 'minecraft:stick', count: 200 } },
      { kind: 'recipe', id: 'r5', type: 'crafting', ingredients: [], result: { id: 'minecraft:stick', count: 1 } },
      { kind: 'entity_drop', entity: 'minecraft:zombiee', item: { id: 'minecraft:stick', count: 1 }, chance: 5 },
      { kind: 'function', id: 'f1', commands: ['/say hi', 'give @a minecraft:diamond_sword{display:{Name:\'"x"\'}}', 'give @a minecraft:not_an_item'], schedule: null },
      { kind: 'function', id: 'f2', commands: ['', '# only a comment'], schedule: null },
      { kind: 'function', id: 'Bad Id!', commands: ['say hi'], schedule: null },
      { kind: 'tag', registry: 'block', id: 't', values: ['minecraft:diamond'] },
    ],
  };
  const { errors } = validateSpec(spec, reg);
  const has = re => assert.ok(errors.some(e => re.test(e)), `expected ${re} in:\n${errors.join('\n')}`);
  has(/unknown item "minecraft:diamondd".*did you mean minecraft:diamond/);
  has(/r2: all pattern rows must be the same width/);
  has(/r2: pattern symbol "B" is not defined/);
  has(/r2: key "C" is not used/);
  has(/r3: pattern needs 1-3 rows/);
  has(/r4: each pattern row needs 1-3 characters/);
  has(/r4 result: count must be 1\.\.99/);
  has(/unknown recipe type "crafting"/);
  has(/unknown entity "minecraft:zombiee"/);
  has(/chance must be between 0 and 1/);
  has(/f1 line 1: remove the leading "\/"/);
  has(/f1 line 2: item NBT \(\{\.\.\.\}\) was replaced by components/);
  has(/f1 line 3: unknown item "minecraft:not_an_item"/);
  has(/f2: the function has no commands/);
  has(/bad_id!.*not a valid id/);
  has(/unknown block "minecraft:diamond"/);
  const old = validateSpec({ ...spec, version: '1.20.6', items: [{ kind: 'function', id: 'f', commands: ['give @a minecraft:stick[minecraft:custom_name=\'"x"\']'] }] }, loadRegistry('1.18.2'));
  assert.ok(old.errors.some(e => /components \(\[\.\.\.\]\) need 1\.20\.5/.test(e)), old.errors.join('\n'));
});

await test('exportContent refuses invalid specs', () => {
  assert.throws(() => exportContent({ name: 'x', version: '1.21.3', items: [{ kind: 'recipe', id: 'r', type: 'shapeless', ingredients: ['minecraft:nope'], result: { id: 'minecraft:stick', count: 1 } }] }), e => e.errors?.length === 1);
  const ok = exportContent(fullSpec('1.21.3'));
  assert.equal(ok.name, 'test_pack.zip');
  assert.ok(ok.verification.length > 5);
});

await test('schema is strict-mode shaped', () => {
  const walk = (s, path) => {
    if (s.type === 'object' || (Array.isArray(s.type) && s.type.includes('object'))) {
      assert.equal(s.additionalProperties, false, path);
      assert.deepEqual([...s.required].sort(), Object.keys(s.properties).sort(), path);
    }
    for (const [k, v] of Object.entries(s.properties || {})) walk(v, `${path}.${k}`);
    if (s.items) walk(s.items, `${path}[]`);
    (s.anyOf || []).forEach((v, i) => walk(v, `${path}|${i}`));
  };
  walk(contentSchema(['1.21.3']), 'spec');
});

// ---------------------------------------------------------------- rules fallback

await test('rules: common phrasings', () => {
  const reg = loadRegistry('1.21.3');
  const { spec, unmatched } = rulesSpec([
    'a recipe that turns 9 rotten flesh into leather',
    'a diamond sword called Excalibur with sharpness 5 and unbreaking III dropped by zombies 5% of the time',
    'skeletons have a 2.5% chance to drop a bone block',
    'creepers drop 2 emeralds 10% of the time',
    'smelt rotten flesh into leather',
    'blast raw iron into 2 iron ingots',
    'stonecut stone into 2 stone slabs',
    'craft 4 arrows from 1 flint and 1 stick and 1 feather',
    'a function that gives night vision at sunset',
    'a function that says hello when the world loads',
    'make the moon purple',
  ].join('\n'), reg);
  assert.deepEqual(unmatched, ['make the moon purple']);
  const norm = normalizeSpec(spec);
  const { errors } = validateSpec(norm, reg);
  assert.deepEqual(errors, []);
  const by = k => norm.items.filter(i => i.kind === k);
  const [leather, smelt, blast, cut, arrows] = by('recipe');
  assert.deepEqual({ type: leather.type, n: leather.ingredients.length, r: leather.result }, { type: 'shapeless', n: 9, r: { id: 'minecraft:leather', count: 1 } });
  assert.equal(smelt.type, 'smelting');
  assert.deepEqual([blast.type, blast.ingredients[0], blast.result], ['blasting', 'minecraft:raw_iron', { id: 'minecraft:iron_ingot', count: 2 }]);
  assert.deepEqual([cut.type, cut.result], ['stonecutting', { id: 'minecraft:stone_slab', count: 2 }]);
  assert.deepEqual([arrows.ingredients.length, arrows.result], [3, { id: 'minecraft:arrow', count: 4 }]);
  const [sword, bone, emerald] = by('entity_drop');
  assert.deepEqual(sword.item, { id: 'minecraft:diamond_sword', count: 1, name: 'Excalibur', enchantments: { 'minecraft:sharpness': 5, 'minecraft:unbreaking': 3 } });
  assert.deepEqual([sword.entity, sword.chance], ['minecraft:zombie', 0.05]);
  assert.deepEqual([bone.entity, bone.item.id, bone.chance], ['minecraft:skeleton', 'minecraft:bone_block', 0.025]);
  assert.deepEqual([emerald.entity, emerald.item.count, emerald.chance], ['minecraft:creeper', 2, 0.1]);
  const fns = by('function');
  assert.ok(fns.some(f => f.schedule === 'tick' && f.commands.some(c => /matches 12000 run function blockwright:/.test(c))));
  assert.ok(fns.some(f => f.commands.includes('effect give @a minecraft:night_vision 550 0 true')));
  assert.ok(fns.some(f => f.schedule === 'load' && f.commands.includes('say hello')));
  buildDatapack(norm, reg); // builds
});

// ---------------------------------------------------------------- model (mock OpenAI-compatible server)

const modelSpec = {
  name: 'Rotten leather', description: 'leather from flesh', namespace: 'rotten', version: '1.21.3',
  items: [{ kind: 'recipe', id: 'leather', type: 'shapeless', pattern: null, key: null, ingredients: Array(9).fill('minecraft:rotten_flesh'), result: { id: 'minecraft:leather', count: 1 }, experience: null, cookingtime: null }],
  notes: [],
};
const requests = [];
let replies = [];
const server = createServer((req, res) => {
  let body = '';
  req.on('data', c => (body += c));
  req.on('end', () => {
    const j = JSON.parse(body);
    requests.push({ url: req.url, auth: req.headers.authorization, body: j });
    if (j.response_format?.type === 'json_schema') { res.writeHead(400); res.end('{"error":"response_format json_schema unsupported"}'); return; }
    const next = replies.shift();
    if (next === 500) { res.writeHead(500); res.end('boom'); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '<think>hmm</think>```json\n' + JSON.stringify(next) + '\n```' } }] }));
  });
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/v1`;
const env = { ...process.env };
Object.assign(process.env, { BLOCKWRIGHT_LLM_PROVIDER: 'openai', BLOCKWRIGHT_LLM_BASE_URL: base, BLOCKWRIGHT_LLM_MODEL: 'mock-model', BLOCKWRIGHT_LLM_API_KEY: 'test-key' });

await test('model: json_schema → json_object fallback, prompt, parse', async () => {
  requests.length = 0; replies = [modelSpec];
  const r = await draftContent('a recipe that turns 9 rotten flesh into leather', '1.21.3');
  assert.deepEqual(r.errors, []);
  assert.equal(r.source, 'model · mock-model');
  assert.equal(r.spec.items[0].id, 'rotten:leather');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].body.response_format.type, 'json_schema');
  assert.equal(requests[1].body.response_format.type, 'json_object');
  assert.equal(requests[1].url, '/v1/chat/completions');
  assert.equal(requests[1].auth, 'Bearer test-key');
  assert.match(requests[1].body.messages[0].content, /shapeless: ingredients = 1-9 entries/);
  assert.match(requests[1].body.messages[1].content, /9 rotten flesh/);
});

await test('model: validation errors are fed back for one repair round', async () => {
  requests.length = 0;
  const broken = structuredClone(modelSpec);
  broken.items[0].result.id = 'minecraft:leathr';
  replies = [broken, modelSpec];
  const r = await draftContent('leather recipe', '1.21.3');
  assert.deepEqual(r.errors, []);
  const repairMsg = requests.at(-1).body.messages[1].content;
  assert.match(repairMsg, /unknown item "minecraft:leathr"/);
});

await test('model: failure falls back to rules', async () => {
  replies = [500];
  const r = await draftContent('smelt rotten flesh into leather', '1.20.6');
  assert.equal(r.source, 'rules');
  assert.ok(r.notes.some(n => /model failed/.test(n)));
  assert.equal(r.spec.items[0].type, 'smelting');
});

await test('model: rules provider → clear error from generateJson, rules from draftContent', async () => {
  process.env.BLOCKWRIGHT_LLM_PROVIDER = 'rules';
  await assert.rejects(generateJson({ system: 's', user: 'u', schema: {} }), /Choose a model in Settings to generate content; you can still build content with the form editor/);
  const r = await draftContent('a recipe that turns 9 rotten flesh into leather', '26.3');
  assert.equal(r.source, 'rules');
  assert.deepEqual(r.errors, []);
});

await test('system prompt reflects version conventions', () => {
  assert.match(systemPrompt('1.20.6'), /minecraft:custom_name='\{"text":"Excalibur"/);
  assert.match(systemPrompt('26.3'), /custom_name=\{text:"Excalibur"/);
  assert.match(systemPrompt('1.18.2'), /\{NBT\}, NOT \[components\]/);
});

server.close();
for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k];
Object.assign(process.env, env);
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
