// Generic "give me JSON matching this schema" call over the configured model
// (core/llm.js settings). Mirrors llm.js's providers without modifying it.

import { extractJson, loadSettings } from '../../core/llm.js';

export class NoModelError extends Error {
  constructor() {
    super('Choose a model in Settings to generate content; you can still build content with the form editor.');
    this.name = 'NoModelError';
    this.code = 'NO_MODEL';
  }
}

export const modelConfigured = () => loadSettings().provider !== 'rules';

// Returns { json, source }.
export async function generateJson({ system, user, schema, timeoutMs = 120000 }) {
  const s = loadSettings();
  if (s.provider === 'rules' || !s.provider) throw new NoModelError();
  let raw;
  if (s.provider === 'anthropic') raw = await viaAnthropic(s, system, user, schema, timeoutMs);
  else if (s.provider === 'openai') raw = await viaOpenAI(s, system, user, schema, timeoutMs);
  else throw new Error(`Unknown model provider "${s.provider}".`);
  return { json: extractJson(raw), source: `${s.provider === 'anthropic' ? 'Claude' : 'model'} · ${s.model || 'default'}` };
}

let anthropicClient, anthropicKey;
async function viaAnthropic(s, system, content, schema, timeoutMs) {
  if (anthropicClient === undefined || anthropicKey !== s.apiKey) {
    let Anthropic;
    try { ({ default: Anthropic } = await import('@anthropic-ai/sdk')); } catch {
      throw new Error('Install the Anthropic SDK first: npm install @anthropic-ai/sdk');
    }
    anthropicClient = new Anthropic(s.apiKey ? { apiKey: s.apiKey } : {});
    anthropicKey = s.apiKey;
  }
  const res = await anthropicClient.beta.messages.create({
    model: s.model || 'claude-opus-5-5',
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'low', format: { type: 'json_schema', schema } },
    system,
    messages: [{ role: 'user', content }],
  }, { timeout: timeoutMs });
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

// Strictest output mode the server accepts: JSON schema → JSON object → plain.
async function viaOpenAI(s, system, content, schema, timeoutMs) {
  if (!/^https?:\/\//.test(s.baseUrl || '')) throw new Error('Set the model endpoint URL in Settings.');
  const url = `${s.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const base = {
    model: s.model,
    temperature: 0,
    messages: [
      { role: 'system', content: `${system}\n\nRespond with only a JSON object matching this JSON Schema:\n${JSON.stringify(schema)}` },
      { role: 'user', content },
    ],
  };
  const modes = [
    { response_format: { type: 'json_schema', json_schema: { name: 'content', strict: true, schema } } },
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
      if (e.status !== 400 && e.status !== 422) throw e;
    }
  }
  throw lastErr;
}
