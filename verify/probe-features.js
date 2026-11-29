// Finds registry entries a version only enables behind an experiment (feature flag),
// e.g. 1.21 content in 1.20.6. The data generator lists them like everything else,
// but a normal world silently drops them. We ask a real, experiment-free server
// whether it accepts each block, item and entity, and record the rejected ones in
// data/registries/<version>.json as `disabled`.
//
//   node verify/probe-features.js [1.20.6 ...]

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server, serverVersions } from '../core/mcserver.js';

const REG = join(dirname(fileURLToPath(import.meta.url)), '..', 'data', 'registries');
const UNKNOWN = /Unknown (block|item|entity)|Can't find element|unknown_|Unknown or incomplete|Invalid|not found|disabled/i;

async function probe(version) {
  const file = join(REG, `${version}.json`);
  const reg = JSON.parse(readFileSync(file, 'utf8'));
  const srv = new Server({ version, name: `probe_${version}`, seed: '1', properties: { 'generate-structures': 'false' } }).prepare();
  await srv.start();
  const disabled = { blocks: [], items: [], entities: [] };
  const samples = {};
  try {
    await srv.command('forceload add 0 0');
    await srv.command('setblock 1 200 0 minecraft:chest');
    for (const id of Object.keys(reg.blocks)) {
      const r = await srv.command(`setblock 0 200 0 minecraft:${id}`);
      if (UNKNOWN.test(r)) { disabled.blocks.push(id); samples.block ??= r; }
    }
    await srv.command('setblock 0 200 0 minecraft:air');
    const hasItemReplace = !/Unknown|Incorrect/.test(await srv.command('item replace block 1 200 0 container.0 with minecraft:stone'));
    for (const id of reg.items) {
      if (id === 'air') continue;
      const r = hasItemReplace
        ? await srv.command(`item replace block 1 200 0 container.0 with minecraft:${id}`)
        : await srv.command(`replaceitem block 1 200 0 container.0 minecraft:${id}`);
      if (UNKNOWN.test(r)) { disabled.items.push(id); samples.item ??= r; }
    }
    for (const id of reg.entities) {
      if (['player', 'fishing_bobber'].includes(id)) continue;
      const r = await srv.command(`summon minecraft:${id} 0 250 0 {NoAI:1b,Silent:1b}`);
      if (UNKNOWN.test(r)) { disabled.entities.push(id); samples.entity ??= r; }
      await srv.command('kill @e[type=!minecraft:player]');
    }
  } finally {
    await srv.stop();
  }
  reg.disabled = disabled;
  writeFileSync(file, JSON.stringify(reg));
  return { disabled, samples };
}

const wanted = process.argv.slice(2).length ? process.argv.slice(2) : serverVersions();
for (const v of wanted) {
  const { disabled, samples } = await probe(v);
  console.log(`${v}: ${disabled.blocks.length} blocks, ${disabled.items.length} items, ${disabled.entities.length} entities need an experiment`);
  if (disabled.blocks.length + disabled.items.length + disabled.entities.length) {
    console.log(`  e.g. ${[...disabled.blocks.slice(0, 6), ...disabled.items.slice(0, 4), ...disabled.entities.slice(0, 4)].join(', ')}`);
    console.log(`  replies: ${JSON.stringify(samples)}`);
  }
}
