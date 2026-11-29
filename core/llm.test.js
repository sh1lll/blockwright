// Tests the model-agnostic layer against a mock OpenAI-compatible server.
//   node core/llm.test.js            (add --live to also hit a local Ollama, if running)

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { validateDesign } from './constraints.js';
import { extractJson, interpret, listModels } from './llm.js';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}

const DESIGN = {
  target: { edition: 'java', version: '1.21.3', largeBiomes: false },
  requirements: [
    { id: 'valley', kind: 'landform', value: 'valley', anchor: 'spawn', distance: 600, coverage: 0, relief: 45, surround: 'snowy_mountains', priority: 'must', text: 'valley' },
    { id: 'river', kind: 'landform', value: 'river', anchor: 'valley', distance: 128, coverage: 0, relief: 35, surround: '', priority: 'should', text: 'river' },
    { id: 'stronghold', kind: 'structure', value: 'stronghold', anchor: 'future_base', distance: 1500, coverage: 0, relief: 35, surround: '', priority: 'should', text: 'stronghold' },
    { id: 'Village Near Spawn', kind: 'structure', value: 'village', anchor: 'spawn', distance: 300, coverage: 0, relief: 35, surround: '', priority: 'must', text: 'village' },
  ],
  notes: [],
};

// mode: which response_format the mock accepts; wrap: how it decorates its answer.
function mockServer({ accept = 'json_schema', wrap = s => s, models = ['tiny-model'] } = {}) {
  const seen = [];
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      if (req.url.endsWith('/models')) { res.end(JSON.stringify({ data: models.map(id => ({ id })) })); return; }
      const j = JSON.parse(body);
      seen.push({ auth: req.headers.authorization, format: j.response_format?.type ?? 'none', model: j.model });
      const fmt = j.response_format?.type ?? 'none';
      const order = ['json_schema', 'json_object', 'none'];
      if (order.indexOf(fmt) < order.indexOf(accept)) { res.writeHead(400); res.end('{"error":"response_format not supported"}'); return; }
      res.end(JSON.stringify({ choices: [{ message: { content: wrap(JSON.stringify(DESIGN)) } }] }));
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ srv, seen, url: `http://127.0.0.1:${srv.address().port}/v1` })));
}

function useEndpoint(url, model = 'tiny-model', key = '') {
  process.env.BLOCKWRIGHT_LLM_PROVIDER = 'openai';
  process.env.BLOCKWRIGHT_LLM_BASE_URL = url;
  process.env.BLOCKWRIGHT_LLM_MODEL = model;
  process.env.BLOCKWRIGHT_LLM_API_KEY = key;
}

await test('strict JSON schema endpoint, API key sent as bearer token', async () => {
  const m = await mockServer({ accept: 'json_schema' });
  useEndpoint(m.url, 'tiny-model', 'sk-test');
  const out = await interpret('anything', { target: DESIGN.target });
  assert.equal(m.seen.length, 1);
  assert.equal(m.seen[0].format, 'json_schema');
  assert.equal(m.seen[0].auth, 'Bearer sk-test');
  assert.equal(out.design.requirements.length, 4);
  m.srv.close();
});

await test('falls back to json_object, then plain text, when formats are rejected', async () => {
  const m = await mockServer({ accept: 'none' });
  useEndpoint(m.url);
  const out = await interpret('anything', { target: DESIGN.target });
  assert.deepEqual(m.seen.map(s => s.format), ['json_schema', 'json_object', 'none']);
  assert.ok(out.design.requirements.length);
  m.srv.close();
});

await test('reads JSON wrapped in <think> blocks and code fences', async () => {
  const m = await mockServer({ wrap: s => `<think>The user wants a valley…</think>\nHere you go:\n\`\`\`json\n${s}\n\`\`\`\nHope that helps!` });
  useEndpoint(m.url);
  const out = await interpret('anything', { target: DESIGN.target });
  assert.equal(out.design.requirements.length, 4);
  m.srv.close();
});

await test('repairs small-model slips so validation passes', async () => {
  const m = await mockServer();
  useEndpoint(m.url);
  const out = await interpret('anything', { target: DESIGN.target });
  const { design, issues } = validateDesign(out.design);
  assert.deepEqual(issues, []);
  const byValue = Object.fromEntries(design.requirements.map(r => [r.value, r]));
  assert.equal(byValue.river.kind, 'biome', 'river re-filed as a biome');
  assert.equal(byValue.stronghold.anchor, 'valley', 'undefined anchor moved to the valley');
  assert.match(byValue.village.id, /^[a-z][a-z0-9_]*$/, 'id made snake_case');
  assert.ok(out.notes.some(n => n.includes('future_base')), 'repair is explained');
  m.srv.close();
});

await test('lists models from the endpoint', async () => {
  const m = await mockServer({ models: ['b-model', 'a-model'] });
  useEndpoint(m.url);
  assert.deepEqual(await listModels(), ['a-model', 'b-model']);
  m.srv.close();
});

await test('unreachable endpoint raises an error (the server then uses the built-in parser)', async () => {
  useEndpoint('http://127.0.0.1:9/v1');
  await assert.rejects(() => interpret('anything', { target: DESIGN.target }, { timeoutMs: 2000 }));
});

await test('extractJson rejects text with no JSON', async () => {
  assert.throws(() => extractJson('I cannot help with that.'), /did not return JSON/);
});

if (process.argv.includes('--live')) {
  await test('live: local Ollama understands the valley request', async () => {
    useEndpoint('http://localhost:11434/v1', process.env.LIVE_MODEL || 'qwen3:4b-instruct-2507-q4_K_M');
    const out = await interpret('a large valley surrounded by snowy mountains with a river through it, a village near spawn, a mansion within 1000 blocks, and a stronghold close to my future base', { target: DESIGN.target });
    const { design, issues } = validateDesign(out.design);
    const values = design.requirements.map(r => r.value);
    console.log('     ', out.source, values.join(', '), issues.length ? `issues: ${issues.join(' ')}` : '');
    for (const v of ['valley', 'village', 'mansion', 'stronghold']) assert.ok(values.includes(v), `missing ${v}`);
  });
}

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
