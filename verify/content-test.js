// Loads Content Studio datapacks into official servers and runs their verification plans.
//   node verify/content-test.js [--versions 1.20.6,1.21.3,1.21.11,26.3]
// Writes verify/results/content-latest.json.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server, serverVersions } from '../core/mcserver.js';
import { exportContent } from '../studios/content/index.js';

const ROOT = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2).join(' ');
const versions = (args.match(/--versions\s+(\S+)/)?.[1] || '1.20.6,1.21.3,1.21.11,26.2,26.3').split(',').filter(v => serverVersions().includes(v));

// One spec exercising every content kind.
const spec = version => ({
  name: 'Blockwright Verify', description: 'Content Studio verification pack', version, namespace: 'bwverify',
  items: [
    { kind: 'recipe', id: 'flesh_to_leather', type: 'shapeless', ingredients: Array(9).fill('minecraft:rotten_flesh'), result: { id: 'minecraft:leather', count: 1 } },
    { kind: 'recipe', id: 'compact_sticks', type: 'shaped', pattern: ['##', '##'], key: { '#': 'minecraft:stick' }, result: { id: 'minecraft:oak_planks', count: 1 } },
    { kind: 'recipe', id: 'smelt_flesh', type: 'smelting', ingredients: ['minecraft:rotten_flesh'], result: { id: 'minecraft:leather', count: 1 }, experience: 0.1, cookingtime: 200 },
    { kind: 'entity_drop', entity: 'minecraft:zombie', item: { id: 'minecraft:diamond_sword', count: 1, name: 'Excalibur', enchantments: [{ id: 'minecraft:sharpness', level: 5 }] }, chance: 0.05 },
    { kind: 'function', id: 'night_vision', commands: ['effect give @a minecraft:night_vision 30 0 true', 'say Night vision granted'], schedule: null },
    { kind: 'function', id: 'hello', commands: ['say Blockwright pack loaded'], schedule: 'load' },
    { kind: 'advancement', id: 'first_leather', title: 'Leather Worker', description: 'Craft leather from rotten flesh', icon: 'minecraft:leather', trigger: 'inventory_changed', criteria: null, reward_function: null },
    { kind: 'tag', registry: 'item', id: 'tradeable_scraps', values: ['minecraft:rotten_flesh', 'minecraft:bone'] },
    { kind: 'tag', registry: 'block', id: 'soft_blocks', values: ['minecraft:dirt', 'minecraft:sand'] },
    { kind: 'tag', registry: 'entity_type', id: 'undead_basic', values: ['minecraft:zombie', 'minecraft:skeleton'] },
  ],
});

const report = { versions: [] };
for (const version of versions) {
  let out;
  try {
    out = exportContent(spec(version));
  } catch (e) {
    report.versions.push({ version, error: `export failed: ${e.message} ${(e.errors || []).join('; ')}` });
    console.log(version, 'EXPORT FAILED', e.message, e.errors);
    continue;
  }
  const srv = new Server({ version, name: `content_${version}`, seed: '1', datapacks: [{ name: out.name.endsWith('.zip') ? out.name : `${out.name}.zip`, zip: out.zip }] }).prepare();
  try {
    await srv.start();
  } catch (e) {
    const why = srv.log.filter(l => /bwverify|Couldn't|Failed|Error|error/i.test(l)).slice(0, 12);
    report.versions.push({ version, pack: out.name, error: 'server refused the pack', details: why });
    console.log(version, 'SERVER REFUSED PACK\n  ' + why.join('\n  '));
    continue;
  }
  const logStart = srv.log.length;
  const checks = [];
  try {
    for (const step of out.verification) {
      if (step.needsPlayer) continue;
      if (!step.command) {
        // File-level checks: nothing about this id may appear as an error in the log.
        const bad = srv.log.slice(0).filter(l => new RegExp(step.logReject, 'i').test(l));
        checks.push({ step: step.note || step.logReject, pass: bad.length === 0, reply: bad.slice(0, 2).join(' | ') });
        continue;
      }
      const reply = await srv.command(step.command);
      // Entities in a just-forceloaded chunk are dropped until its entity storage has loaded.
      if (/^forceload add/.test(step.command)) await new Promise(r => setTimeout(r, 4000));
      const pass = (!step.expect || new RegExp(step.expect, 'i').test(reply)) && (!step.reject || !new RegExp(step.reject, 'i').test(reply));
      checks.push({ step: step.command, pass, reply: reply.slice(0, 200) });
    }
  } finally {
    await srv.stop();
  }
  const loadErrors = srv.log.filter(l => /bwverify|Couldn't (load|parse)|Failed to (load|parse)/i.test(l) && /ERROR|WARN/.test(l));
  const failed = checks.filter(c => !c.pass);
  report.versions.push({ version, pack: out.name, checks: checks.length, passed: checks.length - failed.length, failed, loadErrors: loadErrors.slice(0, 15), notes: out.notes });
  console.log(version, `${checks.length - failed.length}/${checks.length} checks`, failed.length ? JSON.stringify(failed.map(f => f.step)) : '', loadErrors.length ? `LOG: ${loadErrors.slice(0, 3).join(' | ')}` : '');
}
mkdirSync(join(ROOT, 'results'), { recursive: true });
writeFileSync(join(ROOT, 'results', 'content-latest.json'), JSON.stringify(report, null, 2));
console.log('wrote verify/results/content-latest.json');
