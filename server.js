// Local server: serves the web UI and a JSON API over every studio.
// Binds to 127.0.0.1 only — the inspect/modpack endpoints read local folders.

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { interpret, listModels, modelConfigured, publicSettings, saveSettings } from './core/llm.js';
import { JAVA_VERSIONS } from './core/catalog.js';
import { catalogSnapshot } from './core/catalog.js';
import { WEB, ROOT as APP_ROOT, PACKAGED } from './core/paths.js';
import { execFile as openUrl } from 'node:child_process';
import { describeTarget, validateDesign } from './core/constraints.js';
import { biomeMap, biomeTable, engineAvailable, evaluate, search, spawnPoint, structures } from './core/engine.js';
import { parseDesign, reviseDesign } from './core/parse.js';
import { analyze, scanFolder } from './studios/modpack/analyze.js';
import { inspectWorld } from './studios/version/inspect.js';
import { adaptSeed, compareSeed, preservationRecord } from './studios/version/seeds.js';
import { buildStructureDatapack } from './studios/world-creator/datapack.js';
import { convertWorld, planConversion, supportedTargets, worldHistory } from './studios/convert/converter.js';
import { draftContent, exportContent, listVersions as contentVersions, validateContent } from './studios/content/index.js';
import { randomUUID } from 'node:crypto';

// Conversions run for minutes; the UI polls a job instead of holding a request open.
const jobs = new Map();
function startConversion({ path, out, target, rules, regenerate }) {
  const id = randomUUID();
  const job = { id, state: 'running', steps: [], result: null, error: null };
  jobs.set(id, job);
  convertWorld(String(path), String(out), String(target), { rules: rules || {}, regenerate: regenerate || null, onProgress: s => job.steps.push(s) })
    .then(r => { job.state = 'done'; job.result = r; })
    .catch(e => { job.state = 'failed'; job.error = e.message; });
  return { id };
}

const PORT = Number(process.env.PORT) || 4177;

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

async function body(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 2e6) throw Object.assign(new Error('Request too large'), { status: 413 });
    chunks.push(c);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

async function interpretRequest({ text, design }) {
  if (!text || typeof text !== 'string') throw Object.assign(new Error('Describe the world you want.'), { status: 400 });
  const current = design?.requirements ? design : null;
  let parsed = null;
  let aiError = null;
  if (modelConfigured()) {
    try {
      parsed = await interpret(text, current || design, { versions: JAVA_VERSIONS });
      // A model that returns nothing usable shouldn't beat the built-in parser.
      if (!parsed.design.requirements.length) { aiError = 'the model returned no requirements'; parsed = null; }
    } catch (e) { aiError = e.message; }
  }
  if (!parsed) {
    parsed = current?.requirements.length ? reviseDesign(current, text) : parseDesign(text, design?.target);
    parsed.source = 'rules';
  }
  const { design: valid, issues } = validateDesign(parsed.design);
  return { design: valid, issues, notes: [...(parsed.notes || []), ...(aiError ? [`Model unavailable (${aiError.slice(0, 160)}); used the built-in parser.`] : [])], source: parsed.source, target: describeTarget(valid.target) };
}

const routes = {
  'GET /api/status': async () => ({ engine: engineAvailable(), model: publicSettings() }),
  'GET /api/llm': async () => publicSettings(),
  'POST /api/llm': async (_, b) => saveSettings(b),
  'POST /api/llm/models': async (_, b) => ({ models: await listModels(b) }),
  'POST /api/llm/test': async () => {
    const t0 = Date.now();
    const out = await interpret('a village within 300 blocks of spawn', { target: { edition: 'java', version: '1.21.3', largeBiomes: false } }, { versions: JAVA_VERSIONS, timeoutMs: 120000 });
    if (!out) throw Object.assign(new Error('No model selected.'), { status: 400 });
    const { design, issues } = validateDesign(out.design);
    const ok = design.requirements.some(r => r.value === 'village');
    return { ok, ms: Date.now() - t0, source: out.source, requirements: design.requirements.map(r => `${r.name} within ${r.distance} of ${r.anchor}`), issues };
  },
  'GET /api/catalog': async () => catalogSnapshot(),
  'GET /api/verification': async () => {
    const read = f => readFile(join(APP_ROOT, 'verify', 'results', f), 'utf8').then(JSON.parse).catch(() => null);
    return {
      seeds: await read('latest.json'), conversion: await read('convert-latest.json'), crosscheck: await read('crosscheck.json'),
      bedrock: await read('bedrock-latest.json'), extras: await read('extras-latest.json'), content: await read('content-latest.json'), chunker: await read('chunker-latest.json'),
    };
  },
  'GET /api/biomes': async q => biomeTable(q.get('version')),
  'GET /api/spawn': async q => spawnPoint(q.get('version'), q.get('seed')),
  'GET /api/map': async q => biomeMap(Object.fromEntries(q)),
  'GET /api/structs': async q => structures({ ...Object.fromEntries(q), types: (q.get('types') || '').split(',') }),
  'POST /api/design': async (_, b) => interpretRequest(b),
  'POST /api/validate': async (_, b) => validateDesign(b.design),
  'POST /api/search': async (_, b) => {
    const { design, issues } = validateDesign(b.design);
    if (issues.length) throw Object.assign(new Error(issues.join(' ')), { status: 400 });
    return { design, ...(await search(design, { ms: Math.min(60000, Math.max(2000, Number(b.ms) || 15000)), top: 12 })) };
  },
  'POST /api/eval': async (_, b) => {
    const { design, issues } = validateDesign(b.design);
    if (issues.length) throw Object.assign(new Error(issues.join(' ')), { status: 400 });
    return evaluate(design, b.seed);
  },
  'POST /api/compare': async (_, b) => compareSeed(b.seed, b.versions || []),
  'POST /api/adapt': async (_, b) => adaptSeed(b.seed, b.from, b.to, { ms: 12000 }),
  'POST /api/record': async (_, b) => preservationRecord(b),
  'POST /api/inspect': async (_, b) => inspectWorld(String(b.path || '')),
  'GET /api/convert/targets': async () => supportedTargets(),
  'POST /api/convert/plan': async (_, b) => planConversion(String(b.path || ''), String(b.target || ''), { rules: b.rules || {}, regenerate: b.regenerate || null }),
  'POST /api/convert/run': async (_, b) => startConversion(b),
  'GET /api/convert/job': async q => {
    const job = jobs.get(q.get('id'));
    if (!job) throw Object.assign(new Error('Unknown job'), { status: 404 });
    return job;
  },
  'POST /api/convert/history': async (_, b) => worldHistory(String(b.path || '')),
  'GET /api/content/versions': async () => contentVersions(),
  'POST /api/content/draft': async (_, b) => draftContent(String(b.text || ''), String(b.version || '1.21.3'), { current: b.current || null }),
  'POST /api/content/validate': async (_, b) => validateContent(b.spec),
  'POST /api/modpack': async (_, b) => analyze(await scanFolder(String(b.path || '')), { minecraft: b.minecraft || undefined, loader: b.loader || undefined }),
};

const server = createServer(async (req, res) => {
  // Reject requests from other origins (DNS rebinding / cross-site calls to local paths).
  const host = req.headers.host || '';
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) { res.writeHead(403).end(); return; }
  const url = new URL(req.url, `http://${host}`);
  try {
    if (req.method === 'POST' && url.pathname === '/api/content/export') {
      const b = await body(req);
      try {
        const out = exportContent(b.spec);
        res.writeHead(200, { 'content-type': 'application/zip', 'content-disposition': `attachment; filename="${out.name}.zip"` });
        res.end(out.zip);
      } catch (e) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: e.message, errors: e.errors || [], warnings: e.warnings || [] }));
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/datapack') {
      const b = await body(req);
      const pack = buildStructureDatapack(b);
      res.writeHead(200, {
        'content-type': 'application/zip',
        'content-disposition': `attachment; filename="${pack.name}"`,
        'x-applied': encodeURIComponent(JSON.stringify(pack.applied)),
      });
      res.end(pack.zip);
      return;
    }
    const route = routes[`${req.method} ${url.pathname}`];
    if (route) {
      const b = req.method === 'POST' ? await body(req) : null;
      const out = await route(url.searchParams, b);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
      return;
    }
    if (req.method !== 'GET') { res.writeHead(405).end(); return; }
    const file = normalize(join(WEB, url.pathname === '/' ? 'index.html' : url.pathname));
    if (!file.startsWith(WEB)) { res.writeHead(403).end(); return; }
    const data = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream' });
    res.end(data);
  } catch (e) {
    const status = e.status || (e.code === 'ENOENT' ? 404 : 500);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Blockwright running at http://localhost:${PORT}`);
  // The downloadable app opens the browser for you; Ctrl+C in this window quits.
  if (PACKAGED && !process.env.BLOCKWRIGHT_NO_BROWSER) {
    const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
    openUrl(opener, [`http://localhost:${PORT}`], () => {});
  }
  if (!engineAvailable()) console.log('Seed engine not built — run: make -C engine');
});
