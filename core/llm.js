// Model-agnostic request interpretation. Any of:
//   rules     — no model; the built-in parser (always the fallback)
//   anthropic — Claude through the official SDK (optional dependency)
//   openai    — any OpenAI-compatible chat endpoint: local (Ollama, LM Studio,
//               llama.cpp, vLLM) or hosted (OpenAI, OpenRouter, Groq, Mistral,
//               DeepSeek, Together, Gemini's OpenAI endpoint, ...)
//
// Settings live in ~/.blockwright/config.json (owner-only permissions) and can be
// overridden with BLOCKWRIGHT_LLM_PROVIDER / _BASE_URL / _MODEL / _API_KEY.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BIOME_GROUPS, JAVA_VERSIONS, LANDFORMS, STRUCTURES, VERSION_LABELS } from './catalog.js';
import { HOME, PACKAGED } from './paths.js';

const CONFIG_DIR = HOME;
const CONFIG = join(CONFIG_DIR, 'config.json');

export const PRESETS = [
  { id: 'ollama', label: 'Ollama (local)', provider: 'openai', baseUrl: 'http://localhost:11434/v1', needsKey: false },
  { id: 'lmstudio', label: 'LM Studio (local)', provider: 'openai', baseUrl: 'http://localhost:1234/v1', needsKey: false },
  { id: 'llamacpp', label: 'llama.cpp server (local)', provider: 'openai', baseUrl: 'http://localhost:8080/v1', needsKey: false },
  { id: 'vllm', label: 'vLLM (local)', provider: 'openai', baseUrl: 'http://localhost:8000/v1', needsKey: false },
  { id: 'anthropic', label: 'Anthropic (Claude)', provider: 'anthropic', baseUrl: '', model: 'claude-opus-5-5', needsKey: true },
  { id: 'openai', label: 'OpenAI', provider: 'openai', baseUrl: 'https://api.openai.com/v1', needsKey: true },
  { id: 'openrouter', label: 'OpenRouter', provider: 'openai', baseUrl: 'https://openrouter.ai/api/v1', needsKey: true },
  { id: 'gemini', label: 'Google Gemini', provider: 'openai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', needsKey: true },
  { id: 'groq', label: 'Groq', provider: 'openai', baseUrl: 'https://api.groq.com/openai/v1', needsKey: true },
  { id: 'mistral', label: 'Mistral', provider: 'openai', baseUrl: 'https://api.mistral.ai/v1', needsKey: true },
  { id: 'deepseek', label: 'DeepSeek', provider: 'openai', baseUrl: 'https://api.deepseek.com/v1', needsKey: true },
  { id: 'together', label: 'Together', provider: 'openai', baseUrl: 'https://api.together.xyz/v1', needsKey: true },
  { id: 'custom', label: 'Other OpenAI-compatible', provider: 'openai', baseUrl: '', needsKey: false },
];

// ---------------------------------------------------------------- settings

export function loadSettings() {
  let s = { provider: 'rules', preset: 'rules', baseUrl: '', model: '', apiKey: '' };
  if (existsSync(CONFIG)) {
    try { s = { ...s, ...JSON.parse(readFileSync(CONFIG, 'utf8')).llm }; } catch { /* ignore a broken file */ }
  } else if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) {
    s = { ...s, provider: 'anthropic', preset: 'anthropic', model: 'claude-opus-5-5' };
  }
  const env = process.env;
  if (env.BLOCKWRIGHT_LLM_PROVIDER) s.provider = env.BLOCKWRIGHT_LLM_PROVIDER;
  if (env.BLOCKWRIGHT_LLM_BASE_URL) s.baseUrl = env.BLOCKWRIGHT_LLM_BASE_URL;
  if (env.BLOCKWRIGHT_LLM_MODEL) s.model = env.BLOCKWRIGHT_LLM_MODEL;
  if (env.BLOCKWRIGHT_LLM_API_KEY) s.apiKey = env.BLOCKWRIGHT_LLM_API_KEY;
  return s;
}

// What the UI may see: never the key itself.
export function publicSettings() {
  const s = loadSettings();
  // The downloadable app does not bundle the Anthropic SDK, so Claude is offered only from source.
  const presets = PACKAGED ? PRESETS.filter(p => p.provider !== 'anthropic') : PRESETS;
  return { provider: s.provider, preset: s.preset, baseUrl: s.baseUrl, model: s.model, hasKey: !!(s.apiKey || (s.provider === 'anthropic' && process.env.ANTHROPIC_API_KEY)), presets };
}

export function saveSettings(input) {
  const cur = existsSync(CONFIG) ? JSON.parse(readFileSync(CONFIG, 'utf8')) : {};
  const prev = cur.llm || {};
  const provider = ['rules', 'anthropic', 'openai'].includes(input.provider) ? input.provider : 'rules';
  const llm = {
    provider,
    preset: String(input.preset || provider),
    baseUrl: String(input.baseUrl || '').trim().replace(/\/+$/, ''),
    model: String(input.model || '').trim(),
    // An empty key field keeps the saved key; "clear" removes it.
    apiKey: input.apiKey === null ? '' : input.apiKey ? String(input.apiKey).trim() : prev.apiKey || '',
  };
  if (provider === 'openai' && !/^https?:\/\//.test(llm.baseUrl)) throw new Error('Enter the endpoint URL, e.g. http://localhost:11434/v1');
  if (provider !== 'rules' && !llm.model) throw new Error('Choose a model.');
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(CONFIG, JSON.stringify({ ...cur, llm }, null, 2), { mode: 0o600 });
  chmodSync(CONFIG, 0o600);
  anthropicClient = undefined;
  return publicSettings();
}

// ---------------------------------------------------------------- prompt + schema

const VALUES = [...STRUCTURES, ...BIOME_GROUPS, ...LANDFORMS].map(e => e.id);

export function designSchema(versions = JAVA_VERSIONS) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['target', 'requirements', 'notes'],
    properties: {
      target: {
        type: 'object', additionalProperties: false, required: ['edition', 'version', 'largeBiomes'],
        properties: { edition: { type: 'string', enum: ['java', 'bedrock'] }, version: { type: 'string', enum: versions }, largeBiomes: { type: 'boolean' } },
      },
      requirements: {
        type: 'array',
        items: {
          type: 'object', additionalProperties: false,
          required: ['id', 'kind', 'value', 'anchor', 'distance', 'coverage', 'relief', 'surround', 'priority', 'text'],
          properties: {
            id: { type: 'string' }, kind: { type: 'string', enum: ['structure', 'biome', 'landform'] },
            value: { type: 'string', enum: VALUES }, anchor: { type: 'string' }, distance: { type: 'integer' },
            coverage: { type: 'number' }, relief: { type: 'integer' }, surround: { type: 'string' },
            priority: { type: 'string', enum: ['must', 'should', 'nice'] }, text: { type: 'string' },
          },
        },
      },
      notes: { type: 'array', items: { type: 'string' } },
    },
  };
}

const catalogText = versions => [
  'Structures: ' + STRUCTURES.map(s => `${s.id} (${s.name})`).join('; '),
  'Biome groups: ' + BIOME_GROUPS.map(g => `${g.id} (${g.name})`).join('; '),
  'Landforms: ' + LANDFORMS.map(l => `${l.id} (${l.name})`).join('; '),
  'Versions (id → release): ' + versions.map(v => `${v}→${VERSION_LABELS[v] || v}`).join(', '),
].join('\n');

export function systemPrompt(versions = JAVA_VERSIONS) {
  return `You turn Minecraft world requests into search constraints for a seed-search engine.

Return the full design as JSON (not a diff). Rules:
- Each requirement has a unique snake_case id. anchor is "spawn", "origin", or the id of an EARLIER requirement (e.g. a stronghold "near my base" anchors to the valley the user will build in).
- structure: distance = max blocks from the anchor. "near spawn" ≈ 300, "close" ≈ 400-500, "reasonably close" ≈ 1500.
- biome: distance = search radius around the anchor; distance 0 means "the anchor point itself is in this biome" (e.g. "spawn in a cherry grove"). coverage = minimum share 0..1 (0 = present anywhere). A river "through" a valley anchors to the valley with distance ~128.
- landform: distance = radius to look for it; relief = how many blocks the surroundings rise (25 small, 35 normal, 45 large); surround = a biome group id the rim should be made of, or "" for none.
- Unused numbers: 0 (relief 35). Unused surround: "".
- priority: must (explicit or essential), should (default), nice (ideally/bonus).
- Keep the current target version unless the user names one; map releases to the closest version id.
- Things the catalog cannot express (build style, exact shapes) go in notes.
- "value" must be one of the catalog ids below.

Catalog:
${catalogText(versions)}`;
}

function userContent(text, current) {
  return current?.requirements?.length
    ? `Current design:\n${JSON.stringify(current)}\n\nRevision request: ${text}`
    : `Target if unspecified: ${JSON.stringify(current?.target || { edition: 'java', version: '1.21.3', largeBiomes: false })}\n\nRequest: ${text}`;
}

// Pulls a JSON object out of model output: strips reasoning blocks and code fences.
export function extractJson(text) {
  const cleaned = String(text).replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/```(?:json)?/gi, '').trim();
  try { return JSON.parse(cleaned); } catch { /* fall through */ }
  const start = cleaned.indexOf('{');
  for (let end = cleaned.lastIndexOf('}'); start >= 0 && end > start; end = cleaned.lastIndexOf('}', end - 1)) {
    try { return JSON.parse(cleaned.slice(start, end + 1)); } catch { /* try a shorter span */ }
  }
  throw new Error('The model did not return JSON.');
}

// ---------------------------------------------------------------- providers

let anthropicClient;
async function viaAnthropic(s, system, content, schema) {
  if (anthropicClient === undefined) {
    try {
      const { default: Anthropic } = await import('@anthropic-ai/sdk');
      anthropicClient = new Anthropic(s.apiKey ? { apiKey: s.apiKey } : {});
    } catch {
      throw new Error('Install the Anthropic SDK first: npm install @anthropic-ai/sdk');
    }
  }
  const res = await anthropicClient.beta.messages.create({
    model: s.model || 'claude-opus-5-5',
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'low', format: { type: 'json_schema', schema } },
    system,
    messages: [{ role: 'user', content }],
  });
  if (res.stop_reason === 'refusal') throw new Error('The request was declined by the model.');
  return res.content.find(b => b.type === 'text')?.text ?? '';
}

async function post(url, body, apiKey, timeoutMs) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw Object.assign(new Error(`${res.status} ${text.slice(0, 300)}`), { status: res.status });
  return JSON.parse(text);
}

// Tries the strictest output mode the server accepts: JSON schema → JSON object → plain.
async function viaOpenAI(s, system, content, schema, timeoutMs) {
  const url = `${s.baseUrl}/chat/completions`;
  const base = {
    model: s.model,
    temperature: 0,
    messages: [
      { role: 'system', content: `${system}\n\nRespond with only a JSON object matching this JSON Schema:\n${JSON.stringify(schema)}` },
      { role: 'user', content },
    ],
  };
  const modes = [
    { response_format: { type: 'json_schema', json_schema: { name: 'design', strict: true, schema } } },
    { response_format: { type: 'json_object' } },
    {},
  ];
  let lastErr;
  for (const mode of modes) {
    try {
      const out = await post(url, { ...base, ...mode }, s.apiKey, timeoutMs);
      return out.choices?.[0]?.message?.content ?? '';
    } catch (e) {
      lastErr = e;
      if (e.status !== 400 && e.status !== 422) throw e; // only retry when the format itself was rejected
    }
  }
  throw lastErr;
}

export async function listModels({ provider, baseUrl, apiKey } = {}) {
  const s = { ...loadSettings(), ...(provider ? { provider } : {}), ...(baseUrl ? { baseUrl } : {}), ...(apiKey ? { apiKey } : {}) };
  if (s.provider === 'anthropic') return ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-1'];
  if (s.provider !== 'openai') return [];
  const res = await fetch(`${s.baseUrl.replace(/\/+$/, '')}/models`, {
    headers: s.apiKey ? { authorization: `Bearer ${s.apiKey}` } : {},
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`Could not list models (${res.status}).`);
  const data = await res.json();
  return (data.data || data.models || []).map(m => m.id || m.name).filter(Boolean).sort();
}

export const modelConfigured = () => loadSettings().provider !== 'rules';

// Small models make structural slips; fix the common ones instead of dropping
// requirements: unique snake_case ids, anchors that point at nothing (re-anchored to
// the landform the user builds in, else spawn), numbers out of range.
function repair(reqs) {
  const notes = [];
  const seen = new Set();
  const out = [];
  for (const raw of reqs) {
    if (!raw || typeof raw !== 'object') continue;
    const r = { ...raw };
    let id = String(r.id || r.value || 'req').toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^[^a-z]+/, '').slice(0, 30) || 'req';
    for (let n = 2; seen.has(id) || ['spawn', 'origin'].includes(id); n++) id = `${id.replace(/_\d+$/, '')}_${n}`;
    r.id = id;
    // Right value, wrong kind (e.g. a river filed as a landform): use the catalog's kind.
    const kindOf = v => STRUCTURES.some(e => e.id === v) ? 'structure' : BIOME_GROUPS.some(e => e.id === v) ? 'biome' : LANDFORMS.some(e => e.id === v) ? 'landform' : null;
    const kind = kindOf(r.value);
    if (kind && kind !== r.kind) r.kind = kind;
    if (r.anchor !== 'spawn' && r.anchor !== 'origin' && !seen.has(r.anchor)) {
      const landform = out.find(x => x.kind === 'landform');
      const to = landform ? landform.id : 'spawn';
      if (r.anchor) notes.push(`"${r.anchor}" was not defined, so ${r.id} is measured from ${to === 'spawn' ? 'spawn' : `the ${to}`}.`);
      r.anchor = to;
    }
    if (!r.surround) r.surround = null;
    if (typeof r.coverage === 'number' && r.coverage > 1) r.coverage = r.coverage / 100;
    seen.add(id);
    out.push(r);
  }
  return { requirements: out, notes };
}

// Returns { design, notes, source } or null when no model is configured.
export async function interpret(text, current, { versions = JAVA_VERSIONS, timeoutMs = 120000 } = {}) {
  const s = loadSettings();
  if (s.provider === 'rules') return null;
  const schema = designSchema(versions);
  const system = systemPrompt(versions);
  const content = userContent(text, current);
  const raw = s.provider === 'anthropic' ? await viaAnthropic(s, system, content, schema) : await viaOpenAI(s, system, content, schema, timeoutMs);
  const out = extractJson(raw);
  const { requirements, notes } = repair(Array.isArray(out.requirements) ? out.requirements : []);
  const modelNotes = (Array.isArray(out.notes) ? out.notes : []).map(n => String(n).slice(0, 240)).slice(0, 3);
  return {
    design: { target: { ...(current?.target || {}), ...(out.target || {}) }, requirements },
    notes: [...notes, ...modelNotes],
    source: `${s.provider === 'anthropic' ? 'Claude' : s.preset === 'custom' ? 'model' : PRESETS.find(p => p.id === s.preset)?.label || 'model'} · ${s.model}`,
  };
}
