// Feature catalog: the single source of truth every studio and engine reads.
// Each entry records which editions/versions support it, whether the seed engine
// can find it in natural worlds, whether it could be generated artificially, and
// how accurately its location can be predicted.
//
// Support labels:  verified | approximate | partial | planned | unsupported

export const SUPPORT = ['verified', 'approximate', 'partial', 'planned', 'unsupported'];

// Java versions the native seed engine reproduces: cubiomes (e61f905, Nov 2024) up to
// 1.21.4, plus Blockwright's patch (vendor/patches) for 1.21.5–26.3, generated from
// the official server jars (verify/biome-tree.js) and checked by verify/run.js.
// Order matters: index comparisons are used for "since" checks.
export const JAVA_VERSIONS = [
  '1.0', '1.1', '1.2', '1.3', '1.4', '1.5', '1.6', '1.7', '1.8', '1.9', '1.10', '1.11',
  '1.12', '1.13', '1.14', '1.15', '1.16.1', '1.16', '1.17', '1.18', '1.19.2', '1.19',
  '1.20', '1.21.1', '1.21.3', '1.21 WD', '1.21.5', '1.21.9', '26.1', '26.2', '26.3',
];

const ERA = v => {
  const i = JAVA_VERSIONS.indexOf(v);
  if (i < JAVA_VERSIONS.indexOf('1.7')) return 'legacy';
  if (i < JAVA_VERSIONS.indexOf('1.18')) return 'layered';
  return 'multinoise';
};

export const VERSION_LABELS = {
  '1.2': '1.2.5', '1.3': '1.3.2', '1.4': '1.4.7', '1.5': '1.5.2', '1.6': '1.6.4', '1.7': '1.7.10', '1.8': '1.8.9',
  '1.9': '1.9.4', '1.10': '1.10.2', '1.11': '1.11.2', '1.12': '1.12.2', '1.13': '1.13.2', '1.14': '1.14.4', '1.15': '1.15.2',
  '1.16.1': '1.16.1', '1.16': '1.16.5', '1.17': '1.17.1', '1.18': '1.18.2', '1.19': '1.19.4',
  '1.20': '1.20.6', '1.21 WD': '1.21.4', '1.21.5': '1.21.5–1.21.8', '1.21.9': '1.21.9–1.21.11', '26.1': '26.1–26.1.2', '26.2': '26.2', '26.3': '26.3',
};

export function versionInfo(v) {
  return {
    id: v,
    label: VERSION_LABELS[v] || v,
    edition: 'java',
    era: ERA(v),
    seedSearch: 'verified',
    terrain: ERA(v) === 'multinoise' ? 'approximate' : 'unsupported',
  };
}

export const EDITIONS = {
  java: {
    name: 'Java Edition',
    seedSearch: 'verified',
    note: 'Seed engine reproduces Java 1.0 through 26.3. Each newer release is added by reading its official server jar (biome tree, structure placement, biome rules) and checking the result against that version\'s real server.',
  },
  bedrock: {
    name: 'Bedrock Edition',
    seedSearch: 'approximate',
    note: 'Bedrock 1.18+ shares biome generation with Java (verified against the official Bedrock Dedicated Server). Structures use Bedrock\'s own placement; fortresses and ruined portals match exactly, most others approximately. Strongholds, ancient cities, buried treasure, bastions, trail ruins, trial chambers and camps are not offered for Bedrock; "near spawn" uses the Java spawn estimate.',
  },
};

// What each platform lets users do with worlds made elsewhere.
export const PLATFORMS = [
  { id: 'windows', name: 'Windows', editions: ['java', 'bedrock'], worldImport: 'verified', note: 'Java world folders; Bedrock .mcworld files.' },
  { id: 'macos', name: 'macOS', editions: ['java'], worldImport: 'verified', note: 'Java only.' },
  { id: 'linux', name: 'Linux', editions: ['java'], worldImport: 'verified', note: 'Java only (Bedrock dedicated server also exists).' },
  { id: 'android', name: 'Android', editions: ['bedrock'], worldImport: 'verified', note: '.mcworld import.' },
  { id: 'ios', name: 'iOS / iPadOS', editions: ['bedrock'], worldImport: 'verified', note: '.mcworld import via Files.' },
  { id: 'xbox', name: 'Xbox', editions: ['bedrock'], worldImport: 'partial', note: 'No direct file import; seeds work, custom worlds need Realms or the Marketplace.' },
  { id: 'playstation', name: 'PlayStation', editions: ['bedrock'], worldImport: 'partial', note: 'No direct file import; seeds work, custom worlds need Realms.' },
  { id: 'switch', name: 'Nintendo Switch', editions: ['bedrock'], worldImport: 'partial', note: 'No direct file import; seeds work, custom worlds need Realms.' },
];

// accuracy: how precisely the engine predicts the position. Checked against the
// official server by verify/run.js; entries that produced wrong positions there are
// marked approximate.
//   exact        — position + biome viability reproduced
//   approximate  — position known, final generation can still fail (terrain checks)
export const STRUCTURES = [
  { id: 'village', name: 'Village', engine: 'village', dim: 'overworld', since: '1.0', bedrock: true, accuracy: 'exact', aliases: ['village', 'villages', 'town', 'settlement'] },
  { id: 'stronghold', name: 'Stronghold', engine: 'stronghold', dim: 'overworld', since: '1.0', bedrock: false, accuracy: 'exact', aliases: ['stronghold', 'end portal', 'portal room'] },
  { id: 'mansion', name: 'Woodland mansion', engine: 'mansion', dim: 'overworld', since: '1.11', bedrock: true, accuracy: 'approximate', aliases: ['woodland mansion', 'mansion'] },
  { id: 'monument', name: 'Ocean monument', engine: 'monument', dim: 'overworld', since: '1.8', bedrock: true, accuracy: 'exact', aliases: ['ocean monument', 'monument', 'guardian temple'] },
  { id: 'desert_pyramid', name: 'Desert temple', engine: 'desert_pyramid', dim: 'overworld', since: '1.3', bedrock: true, accuracy: 'approximate', aliases: ['desert temple', 'desert pyramid', 'pyramid'] },
  { id: 'jungle_temple', name: 'Jungle temple', engine: 'jungle_pyramid', dim: 'overworld', since: '1.3', bedrock: true, accuracy: 'approximate', aliases: ['jungle temple', 'jungle pyramid'] },
  { id: 'swamp_hut', name: 'Witch hut', engine: 'swamp_hut', dim: 'overworld', since: '1.4', bedrock: true, accuracy: 'exact', aliases: ['witch hut', 'swamp hut'] },
  { id: 'igloo', name: 'Igloo', engine: 'igloo', dim: 'overworld', since: '1.9', bedrock: true, accuracy: 'exact', aliases: ['igloo'] },
  { id: 'outpost', name: 'Pillager outpost', engine: 'pillager_outpost', dim: 'overworld', since: '1.14', bedrock: true, accuracy: 'approximate', aliases: ['pillager outpost', 'outpost'] },
  { id: 'shipwreck', name: 'Shipwreck', engine: 'shipwreck', dim: 'overworld', since: '1.13', bedrock: true, accuracy: 'exact', aliases: ['shipwreck', 'ship wreck'] },
  { id: 'ocean_ruin', name: 'Ocean ruins', engine: 'ocean_ruin', dim: 'overworld', since: '1.13', bedrock: true, accuracy: 'exact', aliases: ['ocean ruin', 'ocean ruins', 'underwater ruins'] },
  { id: 'buried_treasure', name: 'Buried treasure', engine: 'buried_treasure', dim: 'overworld', since: '1.13', bedrock: false, accuracy: 'exact', aliases: ['buried treasure', 'treasure'] },
  { id: 'ruined_portal', name: 'Ruined portal', engine: 'ruined_portal', dim: 'overworld', since: '1.16.1', bedrock: true, accuracy: 'approximate', aliases: ['ruined portal', 'portal'] },
  { id: 'ancient_city', name: 'Ancient city', engine: 'ancient_city', dim: 'overworld', since: '1.19.2', bedrock: false, accuracy: 'exact', aliases: ['ancient city', 'deep dark city', 'warden city'] },
  { id: 'trail_ruins', name: 'Trail ruins', engine: 'trail_ruins', dim: 'overworld', since: '1.20', bedrock: false, accuracy: 'approximate', aliases: ['trail ruins', 'archaeology site'] },
  { id: 'abandoned_camp', name: 'Abandoned camp', engine: 'abandoned_camp', dim: 'overworld', since: '26.3', bedrock: false, accuracy: 'approximate', aliases: ['abandoned camp', 'camp', 'campsite'] },
  { id: 'trial_chambers', name: 'Trial chambers', engine: 'trial_chambers', dim: 'overworld', since: '1.21.1', bedrock: false, accuracy: 'exact', aliases: ['trial chamber', 'trial chambers'] },
  { id: 'geode', name: 'Amethyst geode', engine: 'amethyst_geode', dim: 'overworld', since: '1.17', bedrock: false, accuracy: 'approximate', aliases: ['geode', 'amethyst geode', 'amethyst'] },
  { id: 'fortress', name: 'Nether fortress', engine: 'fortress', dim: 'nether', since: '1.0', bedrock: true, accuracy: 'exact', aliases: ['nether fortress', 'fortress'] },
  { id: 'bastion', name: 'Bastion remnant', engine: 'bastion_remnant', dim: 'nether', since: '1.16.1', bedrock: false, accuracy: 'exact', aliases: ['bastion', 'bastion remnant'] },
  { id: 'end_city', name: 'End city', engine: 'end_city', dim: 'end', since: '1.9', bedrock: true, accuracy: 'approximate', aliases: ['end city', 'end ship'] },
];

// Bedrock structure accuracy from the official Bedrock Dedicated Server (verify/bedrock-run.js:
// 2 seeds × 3 search points). Types not listed (ancient city, buried treasure, bastion and
// the unmodelled ones) are not offered for Bedrock.
export const BEDROCK_ACCURACY = {
  fortress: ['verified', '6/6 positions matched the Bedrock server'],
  ruined_portal: ['verified', '6/6 positions matched the Bedrock server'],
  monument: ['approximate', '5/6 matched the Bedrock server'],
  outpost: ['approximate', '5/6 matched the Bedrock server'],
  ocean_ruin: ['approximate', '5/6 matched the Bedrock server'],
  village: ['approximate', '4/6 matched the Bedrock server'],
  mansion: ['approximate', '4/6 matched the Bedrock server'],
  shipwreck: ['approximate', '3/6 matched the Bedrock server'],
  desert_pyramid: ['approximate', 'Positions match some Bedrock temples; Bedrock decides desert vs jungle temple by biome'],
  jungle_temple: ['approximate', 'Positions match some Bedrock temples; Bedrock decides desert vs jungle temple by biome'],
  igloo: ['approximate', 'Not checkable: Bedrock /locate does not find igloos'],
  swamp_hut: ['approximate', 'Not checkable: Bedrock /locate does not find witch huts'],
};

// Groups of biome ids that users talk about as one thing.
export const BIOME_GROUPS = [
  { id: 'snowy_mountains', name: 'Snowy mountains', biomes: ['snowy_slopes', 'frozen_peaks', 'jagged_peaks', 'grove'], since: '1.18', aliases: ['snowy mountains', 'snow mountains', 'snowy peaks', 'frozen mountains', 'snow-capped mountains', 'snowcapped mountains'] },
  { id: 'mountains', name: 'Mountains', biomes: ['snowy_slopes', 'frozen_peaks', 'jagged_peaks', 'stony_peaks', 'grove', 'meadow', 'windswept_hills'], since: '1.18', aliases: ['mountains', 'mountain', 'peaks', 'highlands'] },
  { id: 'river', name: 'River', biomes: ['river', 'frozen_river'], since: '1.0', aliases: ['river', 'stream'] },
  { id: 'ocean', name: 'Ocean', biomes: ['ocean', 'deep_ocean', 'warm_ocean', 'lukewarm_ocean', 'cold_ocean', 'deep_lukewarm_ocean', 'deep_cold_ocean', 'frozen_ocean', 'deep_frozen_ocean'], since: '1.0', aliases: ['ocean', 'sea', 'coast', 'coastline'] },
  { id: 'beach', name: 'Beach / shore', biomes: ['beach', 'snowy_beach', 'stony_shore'], since: '1.0', aliases: ['beach', 'beaches', 'shore', 'shoreline', 'sandy beach'] },
  { id: 'warm_ocean', name: 'Warm ocean (coral reefs)', biomes: ['warm_ocean', 'lukewarm_ocean', 'deep_lukewarm_ocean'], since: '1.13', aliases: ['coral reef', 'coral reefs', 'coral', 'warm ocean'] },
  { id: 'cherry_grove', name: 'Cherry grove', biomes: ['cherry_grove'], since: '1.20', aliases: ['cherry grove', 'cherry blossom', 'cherry blossoms', 'cherry'] },
  { id: 'pale_garden', name: 'Pale garden', biomes: ['pale_garden'], since: '1.21 WD', aliases: ['pale garden', 'creaking'] },
  { id: 'sulfur_caves', name: 'Sulfur caves', biomes: ['sulfur_caves'], since: '26.2', aliases: ['sulfur cave', 'sulfur caves', 'sulphur caves'] },
  { id: 'dappled_forest', name: 'Dappled forest', biomes: ['dappled_forest'], since: '26.3', aliases: ['dappled forest'] },
  { id: 'mushroom', name: 'Mushroom fields', biomes: ['mushroom_fields'], since: '1.0', aliases: ['mushroom island', 'mushroom fields', 'mooshroom'] },
  { id: 'jungle', name: 'Jungle', biomes: ['jungle', 'bamboo_jungle', 'sparse_jungle'], since: '1.2', aliases: ['jungle', 'bamboo'] },
  { id: 'badlands', name: 'Badlands', biomes: ['badlands', 'eroded_badlands', 'wooded_badlands'], since: '1.0', aliases: ['badlands', 'mesa'] },
  { id: 'desert', name: 'Desert', biomes: ['desert'], since: '1.0', aliases: ['desert'] },
  { id: 'swamp', name: 'Swamp', biomes: ['swamp', 'mangrove_swamp'], since: '1.0', aliases: ['swamp', 'mangrove', 'marsh'] },
  { id: 'forest', name: 'Forest', biomes: ['forest', 'birch_forest', 'old_growth_birch_forest', 'dark_forest', 'flower_forest', 'taiga', 'old_growth_pine_taiga', 'old_growth_spruce_taiga'], since: '1.0', aliases: ['forest', 'woods', 'woodland', 'taiga'] },
  { id: 'dark_forest', name: 'Dark forest', biomes: ['dark_forest'], since: '1.0', aliases: ['dark forest', 'roofed forest'] },
  { id: 'flower_forest', name: 'Flower forest', biomes: ['flower_forest', 'sunflower_plains', 'meadow'], since: '1.7', aliases: ['flower forest', 'flowers', 'sunflowers', 'meadow'] },
  { id: 'plains', name: 'Plains', biomes: ['plains', 'sunflower_plains'], since: '1.0', aliases: ['plains', 'grassland', 'flat land', 'flatland'] },
  { id: 'savanna', name: 'Savanna', biomes: ['savanna', 'savanna_plateau', 'windswept_savanna'], since: '1.7', aliases: ['savanna', 'acacia'] },
  { id: 'snowy_plains', name: 'Snowy plains', biomes: ['snowy_plains', 'ice_spikes', 'snowy_taiga'], since: '1.0', aliases: ['snowy plains', 'tundra', 'ice spikes', 'snowy taiga'] },
  { id: 'deep_dark', name: 'Deep dark', biomes: ['deep_dark'], since: '1.19.2', aliases: ['deep dark'] },
  { id: 'lush_caves', name: 'Lush caves', biomes: ['lush_caves'], since: '1.18', aliases: ['lush cave', 'lush caves'] },
];

// Landforms the search engine can detect, plus ones that are catalogued but not
// searchable yet (so the UI can say so instead of silently ignoring them).
export const LANDFORMS = [
  { id: 'valley', name: 'Valley / basin', engine: 'basin', since: '1.18', support: 'approximate', aliases: ['valley', 'basin', 'bowl', 'dale', 'glen', 'hollow'], note: 'Detected from approximate surface height: a dry low point whose surrounding ring rises.' },
  { id: 'cliffs', name: 'Cliffs', support: 'planned', aliases: ['cliff', 'cliffs'] },
  { id: 'plateau', name: 'Plateau', support: 'planned', aliases: ['plateau', 'mesa top', 'tableland'] },
  { id: 'island', name: 'Island', support: 'planned', aliases: ['island', 'islands'] },
  { id: 'waterfall', name: 'Waterfall', support: 'unsupported', aliases: ['waterfall', 'waterfalls'], note: 'Depends on block-level carving the engine does not reproduce.' },
  { id: 'ravine', name: 'Ravine / canyon', support: 'unsupported', aliases: ['ravine', 'canyon'], note: 'Carvers are not reproduced by the seed engine.' },
  { id: 'cave', name: 'Cave system', support: 'unsupported', aliases: ['cave', 'caves', 'underground lake'], note: 'Carvers and aquifers are not reproduced by the seed engine.' },
];

export const findStructure = id => STRUCTURES.find(s => s.id === id);
export const findGroup = id => BIOME_GROUPS.find(g => g.id === id);
export const findLandform = id => LANDFORMS.find(l => l.id === id);

export const versionIndex = v => JAVA_VERSIONS.indexOf(v);
export const versionAtLeast = (v, since) => versionIndex(v) >= versionIndex(since);

// Compatibility label for one catalog entry in one target.
export function compatibility(entry, kind, target) {
  if (target.edition === 'bedrock') {
    if (!versionAtLeast(target.version, '1.18')) return { support: 'unsupported', reason: 'Bedrock search needs the 1.18+ world generator.' };
    if (kind === 'structure' && !entry.bedrock) return { support: 'unsupported', reason: `${entry.name} placement on Bedrock is not modelled reliably (checked against the official Bedrock server).` };
    if (kind === 'landform') return compatibility(entry, kind, { ...target, edition: 'java' });
    if (entry.since && !versionAtLeast(target.version, entry.since)) return { support: 'unsupported', reason: `${entry.name} does not exist before ${VERSION_LABELS[entry.since] || entry.since}.` };
    if (kind === 'structure') {
      const [support, why] = BEDROCK_ACCURACY[entry.id] || ['approximate', 'Bedrock placement; not yet checked against the Bedrock server'];
      return { support, reason: `${why}.` };
    }
    return { support: 'verified', reason: 'Bedrock 1.18+ shares biome generation with Java (32/33 checks matched the official Bedrock server).' };
  }
  const v = target.version;
  if (entry.since && !versionAtLeast(v, entry.since)) {
    return { support: 'unsupported', reason: `${entry.name} does not exist before ${VERSION_LABELS[entry.since] || entry.since}.` };
  }
  if (kind === 'structure') {
    if (entry.dim === 'end') return { support: 'approximate', reason: 'End island terrain is not checked; position is a candidate.' };
    if (entry.accuracy === 'approximate') return { support: 'approximate', reason: 'Position and biome are checked; terrain can still prevent generation.' };
    return { support: 'verified', reason: 'Position and biome viability reproduced from the seed.' };
  }
  if (kind === 'landform') {
    if (entry.support !== 'approximate') return { support: entry.support, reason: entry.note || 'Not searchable yet.' };
    return { support: 'approximate', reason: entry.note };
  }
  return { support: 'verified', reason: 'Biomes are reproduced exactly at 1:4 resolution.' };
}

export function catalogSnapshot() {
  return {
    editions: EDITIONS,
    platforms: PLATFORMS,
    versions: JAVA_VERSIONS.map(versionInfo),
    structures: STRUCTURES,
    biomeGroups: BIOME_GROUPS,
    landforms: LANDFORMS,
  };
}

// Biomes renamed or folded into others by the 1.18 update (old name → current name),
// so groups and comparisons line up across generations.
export const LEGACY_BIOMES = {
  mountains: 'windswept_hills', extreme_hills: 'windswept_hills', mountain_edge: 'windswept_hills',
  wooded_mountains: 'windswept_forest', gravelly_mountains: 'windswept_gravelly_hills',
  modified_gravelly_mountains: 'windswept_gravelly_hills', taiga_mountains: 'taiga', taiga_hills: 'taiga',
  snowy_tundra: 'snowy_plains', ice_flats: 'snowy_plains', snowy_mountains: 'snowy_plains',
  snowy_taiga_mountains: 'snowy_taiga', snowy_taiga_hills: 'snowy_taiga',
  giant_tree_taiga: 'old_growth_pine_taiga', giant_tree_taiga_hills: 'old_growth_pine_taiga',
  giant_spruce_taiga: 'old_growth_spruce_taiga', giant_spruce_taiga_hills: 'old_growth_spruce_taiga',
  wooded_hills: 'forest', birch_forest_hills: 'birch_forest', tall_birch_forest: 'old_growth_birch_forest',
  tall_birch_hills: 'old_growth_birch_forest', dark_forest_hills: 'dark_forest', jungle_hills: 'jungle',
  jungle_edge: 'sparse_jungle', modified_jungle: 'jungle', modified_jungle_edge: 'sparse_jungle',
  bamboo_jungle_hills: 'bamboo_jungle', desert_hills: 'desert', desert_lakes: 'desert', swamp_hills: 'swamp',
  badlands_plateau: 'badlands', modified_badlands_plateau: 'badlands', wooded_badlands_plateau: 'wooded_badlands',
  modified_wooded_badlands_plateau: 'wooded_badlands', shattered_savanna: 'windswept_savanna',
  shattered_savanna_plateau: 'windswept_savanna', stone_shore: 'stony_shore', mushroom_field_shore: 'mushroom_fields',
  deep_warm_ocean: 'warm_ocean',
};
export const modernBiome = name => LEGACY_BIOMES[name] || name;
