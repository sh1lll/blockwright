// Replacement rules for content a target version does not have.
// Order of precedence: user rules → curated table → same shape in another material
// → shape category → stone/plains. Every replacement lands in the loss report.

const strip = id => id.replace(/^minecraft:/, '');

// Curated replacements (only used when the replacement exists in the target).
const BLOCKS = {
  crafter: 'dropper', trial_spawner: 'spawner', vault: 'chest', heavy_core: 'iron_block',
  copper_bulb: 'redstone_lamp', exposed_copper_bulb: 'redstone_lamp', weathered_copper_bulb: 'redstone_lamp', oxidized_copper_bulb: 'redstone_lamp',
  waxed_copper_bulb: 'redstone_lamp', waxed_exposed_copper_bulb: 'redstone_lamp', waxed_weathered_copper_bulb: 'redstone_lamp', waxed_oxidized_copper_bulb: 'redstone_lamp',
  copper_grate: 'iron_bars', copper_door: 'iron_door', copper_trapdoor: 'iron_trapdoor', chiseled_copper: 'cut_copper',
  tuff_bricks: 'stone_bricks', chiseled_tuff_bricks: 'chiseled_stone_bricks', polished_tuff: 'polished_andesite', chiseled_tuff: 'chiseled_stone_bricks',
  creaking_heart: 'dark_oak_log', pale_moss_block: 'moss_block', pale_moss_carpet: 'moss_carpet', pale_hanging_moss: 'air',
  cherry_leaves: 'birch_leaves', pink_petals: 'air', mangrove_roots: 'oak_fence', muddy_mangrove_roots: 'dirt', mangrove_propagule: 'oak_sapling',
  mud: 'dirt', packed_mud: 'dirt', mud_bricks: 'bricks', reinforced_deepslate: 'obsidian', sculk: 'black_wool', sculk_vein: 'air',
  sculk_catalyst: 'obsidian', sculk_shrieker: 'obsidian', sculk_sensor: 'observer', calibrated_sculk_sensor: 'observer',
  decorated_pot: 'flower_pot', suspicious_sand: 'sand', suspicious_gravel: 'gravel', chiseled_bookshelf: 'bookshelf',
  torchflower: 'poppy', torchflower_crop: 'wheat', pitcher_plant: 'peony', pitcher_crop: 'wheat', sniffer_egg: 'turtle_egg',
  frogspawn: 'air', ochre_froglight: 'glowstone', verdant_froglight: 'glowstone', pearlescent_froglight: 'glowstone',
  dirt_path: 'grass_path', short_grass: 'grass', grass: 'short_grass',
  // 1.21.5 – 26.3
  leaf_litter: 'air', wildflowers: 'pink_petals', bush: 'fern', firefly_bush: 'fern', short_dry_grass: 'dead_bush',
  tall_dry_grass: 'dead_bush', cactus_flower: 'air', closed_eyeblossom: 'poppy', open_eyeblossom: 'poppy',
  golden_dandelion: 'dandelion', red_shrub: 'dead_bush', shelf_mushroom: 'air', resin_clump: 'air', resin_block: 'honeycomb_block',
  dried_ghast: 'air', test_block: 'air', test_instance_block: 'air', straw_bed: 'white_bed',
  copper_torch: 'torch', copper_wall_torch: 'wall_torch',
  cinnabar: 'granite', polished_cinnabar: 'polished_granite', chiseled_cinnabar: 'polished_granite',
  sulfur: 'sandstone', polished_sulfur: 'smooth_sandstone', chiseled_sulfur: 'chiseled_sandstone', potent_sulfur: 'sandstone',
  sulfur_spike: 'pointed_dripstone', chiseled_resin_bricks: 'chiseled_stone_bricks',
  cinnabar_bricks: 'red_nether_bricks', sulfur_bricks: 'cut_sandstone', resin_bricks: 'bricks',
  potted_golden_dandelion: 'potted_dandelion', potted_open_eyeblossom: 'potted_poppy', potted_closed_eyeblossom: 'potted_poppy',
  potted_poplar_sapling: 'potted_birch_sapling', potted_pale_oak_sapling: 'potted_birch_sapling',
};
const BIOMES = {
  pale_garden: 'dark_forest', cherry_grove: 'meadow', mangrove_swamp: 'swamp', deep_dark: 'dripstone_caves',
  meadow: 'plains', grove: 'snowy_taiga', snowy_slopes: 'snowy_plains', jagged_peaks: 'snowy_plains', frozen_peaks: 'snowy_plains',
  stony_peaks: 'windswept_hills', dripstone_caves: 'plains', lush_caves: 'plains',
};
const ITEMS = {
  mace: 'iron_sword', wind_charge: 'snowball', breeze_rod: 'blaze_rod', heavy_core: 'iron_block', trial_key: 'tripwire_hook',
  ominous_trial_key: 'tripwire_hook', ominous_bottle: 'glass_bottle', crafter: 'dropper', copper_bulb: 'redstone_lamp',
  brush: 'stick', recovery_compass: 'compass', echo_shard: 'amethyst_shard', disc_fragment_5: 'stick', goat_horn: 'bone',
  pale_oak_boat: 'dark_oak_boat', pale_oak_chest_boat: 'dark_oak_boat', resin_clump: 'slime_ball', bundle: 'leather',
};
const ENTITIES = {}; // unknown entities are removed rather than replaced

const MATERIALS = ['oak', 'birch', 'spruce', 'dark_oak', 'jungle', 'stone', 'cobblestone', 'stone_brick', 'andesite', 'polished_andesite', 'cut_copper', 'smooth_stone', 'brick'];
const WOOD_SWAP = {
  cherry: 'birch', bamboo: 'oak', bamboo_mosaic: 'oak', pale_oak: 'birch', mangrove: 'jungle', poplar: 'birch',
  tuff: 'stone', tuff_brick: 'stone_brick', polished_tuff: 'polished_andesite', mud_brick: 'brick',
  cinnabar: 'granite', polished_cinnabar: 'polished_granite', cinnabar_brick: 'red_nether_brick',
  sulfur: 'sandstone', polished_sulfur: 'smooth_sandstone', sulfur_brick: 'sandstone', resin_brick: 'brick',
};
// Copper variants (exposed/weathered/oxidized, waxed or not) of new copper blocks.
const COPPER = /^(waxed_)?((exposed|weathered|oxidized)_)?(copper_chest|copper_golem_statue|lightning_rod)$/;
const COPPER_TO = { copper_chest: 'chest', copper_golem_statue: 'air', lightning_rod: 'lightning_rod' };
const CATEGORY = [
  [/_slab$/, 'stone_slab'], [/_stairs$/, 'stone_stairs'], [/_wall$/, 'cobblestone_wall'], [/_trapdoor$/, 'oak_trapdoor'],
  [/_door$/, 'oak_door'], [/_fence_gate$/, 'oak_fence_gate'], [/_fence$/, 'oak_fence'], [/_leaves$/, 'oak_leaves'],
  [/_log$|_stem$/, 'oak_log'], [/_wood$|_hyphae$/, 'oak_wood'], [/_planks$/, 'oak_planks'], [/_sapling$|_propagule$/, 'oak_sapling'],
  [/_button$/, 'stone_button'], [/_pressure_plate$/, 'stone_pressure_plate'], [/_hanging_sign$/, 'oak_wall_sign'], [/_wall_sign$/, 'oak_wall_sign'],
  [/_sign$/, 'oak_sign'], [/_carpet$/, 'white_carpet'], [/_candle$/, 'candle'], [/_glass_pane$/, 'glass_pane'], [/_glass$/, 'glass'],
  [/_bars$|_grate$/, 'iron_bars'], [/_lantern$/, 'lantern'], [/_chain$/, 'chain'], [/_shelf$/, 'bookshelf'],
];

function swapMaterial(id, has) {
  for (const [from, to] of Object.entries(WOOD_SWAP).sort((a, b) => b[0].length - a[0].length)) {
    if (id.startsWith(`${from}_`) || id.startsWith(`stripped_${from}_`)) {
      const cand = id.replace(`${from}_`, `${to}_`);
      if (has(cand)) return cand;
    }
  }
  const tokens = id.split('_');
  for (let i = 1; i < tokens.length; i++) {
    const suffix = tokens.slice(i).join('_');
    for (const m of MATERIALS) if (has(`${m}_${suffix}`)) return `${m}_${suffix}`;
  }
  return null;
}

export function makeMapper(target, rules = {}) {
  const hasBlock = id => target.blockSet.has(id);
  const hasItem = id => target.itemSet.has(id);
  const blockCache = new Map(), itemCache = new Map(), biomeCache = new Map();

  const block = id => {
    id = strip(id);
    if (hasBlock(id)) return { id, changed: false };
    if (blockCache.has(id)) return blockCache.get(id);
    let to = rules.blocks?.[id] && hasBlock(strip(rules.blocks[id])) ? strip(rules.blocks[id]) : null;
    let why = to ? 'your rule' : null;
    if (!to && BLOCKS[id] && hasBlock(BLOCKS[id])) { to = BLOCKS[id]; why = 'curated'; }
    if (!to) {
      const c = id.match(COPPER);
      if (c && hasBlock(COPPER_TO[c[4]])) { to = COPPER_TO[c[4]]; why = 'curated'; }
    }
    if (!to) {
      // Colored slabs/stairs keep their color as a full block.
      const c = id.match(/^(.+)_(wool|concrete)_(slab|stairs)$/);
      if (c && hasBlock(`${c[1]}_${c[2]}`)) { to = `${c[1]}_${c[2]}`; why = 'same color, full block'; }
    }
    if (!to && id.startsWith('potted_') && hasBlock('flower_pot')) { to = 'flower_pot'; why = 'same category'; }
    if (!to) { to = swapMaterial(id, hasBlock); if (to) why = 'same shape, other material'; }
    if (!to) for (const [re, c] of CATEGORY) if (re.test(id) && hasBlock(c)) { to = c; why = 'same category'; break; }
    if (!to) { to = 'stone'; why = 'fallback'; }
    const r = { id: to, changed: true, why };
    blockCache.set(id, r);
    return r;
  };

  const item = id => {
    id = strip(id);
    if (hasItem(id)) return { id, changed: false };
    if (itemCache.has(id)) return itemCache.get(id);
    let to = rules.items?.[id] && hasItem(strip(rules.items[id])) ? strip(rules.items[id]) : null;
    if (!to && ITEMS[id] && hasItem(ITEMS[id])) to = ITEMS[id];
    if (!to) { const b = hasBlock(id) || BLOCKS[id] ? block(id).id : null; if (b && hasItem(b)) to = b; }
    if (!to) to = swapMaterial(id, hasItem);
    const r = to ? { id: to, changed: true } : { id: null, changed: true }; // null = remove the stack
    itemCache.set(id, r);
    return r;
  };

  const biome = id => {
    id = strip(id);
    if (target.biomeSet.has(id)) return { id, changed: false };
    if (biomeCache.has(id)) return biomeCache.get(id);
    let to = rules.biomes?.[id] && target.biomeSet.has(strip(rules.biomes[id])) ? strip(rules.biomes[id]) : null;
    // Follow the curated chain (e.g. cherry_grove → meadow → plains) until something exists.
    let cur = id, hops = 0;
    while (!to && BIOMES[cur] && hops++ < 5) { cur = BIOMES[cur]; if (target.biomeSet.has(cur)) to = cur; }
    const r = { id: to || 'plains', changed: true };
    biomeCache.set(id, r);
    return r;
  };

  const entity = id => {
    id = strip(id);
    if (target.entitySet.has(id)) return { id, changed: false };
    const to = rules.entities?.[id] || ENTITIES[id];
    return to && target.entitySet.has(strip(to)) ? { id: strip(to), changed: true } : { id: null, changed: true };
  };

  // Block properties the target block does not know are dropped; unknown values fall back to the default.
  const props = (id, properties) => {
    const spec = target.blocks[id];
    if (!properties || !spec) return { properties: properties || null, dropped: [] };
    const out = {}, dropped = [];
    for (const [k, v] of Object.entries(properties)) {
      if (!spec.props[k]) { dropped.push(k); continue; }
      out[k] = spec.props[k].includes(v) ? v : spec.default[k];
      if (out[k] !== v) dropped.push(`${k}=${v}`);
    }
    return { properties: Object.keys(out).length ? out : null, dropped };
  };

  return { block, item, biome, entity, props };
}
