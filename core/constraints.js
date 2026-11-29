// Design constraints: the shared language between the design interface and every engine.
//
// Design = {
//   target: { edition: 'java'|'bedrock', version: '1.21.3', largeBiomes: false },
//   requirements: [{
//     id, kind: 'structure'|'biome'|'landform', value: <catalog id>,
//     anchor: 'spawn'|'origin'|<requirement id>,
//     distance: <blocks>      structure: max distance from anchor; biome/landform: search radius
//     coverage: 0..1          biome only: minimum share of the radius covered (0 = any)
//     relief: <blocks>        landform only: how much the rim rises above the floor
//     surround: <group id>    landform only: biome group the rim should be made of
//     priority: 'must'|'should'|'nice', text: <source phrase>
//   }]
// }

import {
  compatibility, findGroup, findLandform, findStructure, JAVA_VERSIONS, VERSION_LABELS,
} from './catalog.js';

export const PRIORITY_WEIGHT = { must: 3, should: 2, nice: 1 };
export const DEFAULT_TARGET = { edition: 'java', version: '1.21.3', largeBiomes: false };

const ID_RE = /^[a-z][a-z0-9_]{0,30}$/;

export function entryFor(req) {
  if (req.kind === 'structure') return findStructure(req.value);
  if (req.kind === 'biome') return findGroup(req.value);
  if (req.kind === 'landform') return findLandform(req.value);
  return null;
}

// Normalizes a design and attaches a compatibility label to every requirement.
// Returns { design, issues } — issues are human readable problems that block a search.
export function validateDesign(input) {
  const issues = [];
  const target = { ...DEFAULT_TARGET, ...(input?.target || {}) };
  if (!['java', 'bedrock'].includes(target.edition)) issues.push(`Unknown edition "${target.edition}".`);
  if (!JAVA_VERSIONS.includes(target.version)) issues.push(`Version "${target.version}" is not supported by the seed engine.`);
  target.largeBiomes = !!target.largeBiomes;

  const seen = new Set();
  const requirements = [];
  for (const raw of input?.requirements || []) {
    const req = {
      id: String(raw.id || ''),
      kind: raw.kind,
      value: raw.value,
      anchor: raw.anchor || 'spawn',
      distance: clampInt(raw.distance, 0, 20000, raw.kind === 'structure' ? 1000 : 400),
      coverage: clampNum(raw.coverage, 0, 1, 0),
      relief: clampInt(raw.relief, 5, 200, 35),
      surround: raw.surround || null,
      priority: PRIORITY_WEIGHT[raw.priority] ? raw.priority : 'should',
      text: raw.text ? String(raw.text).slice(0, 200) : undefined,
    };
    if (!ID_RE.test(req.id) || seen.has(req.id) || ['spawn', 'origin'].includes(req.id)) {
      issues.push(`Requirement id "${req.id}" is invalid or duplicated.`);
      continue;
    }
    const entry = entryFor(req);
    if (!entry) { issues.push(`Unknown ${req.kind} "${req.value}".`); continue; }
    if (req.anchor !== 'spawn' && req.anchor !== 'origin' && !seen.has(req.anchor)) {
      issues.push(`"${req.id}" is anchored to "${req.anchor}", which is not defined before it.`);
      continue;
    }
    if (req.surround && !findGroup(req.surround)) req.surround = null;
    req.name = entry.name;
    req.compat = compatibility(entry, req.kind, target);
    if (req.surround) {
      const sc = compatibility(findGroup(req.surround), 'biome', target);
      if (sc.support === 'unsupported') req.compat = sc;
    }
    seen.add(req.id);
    requirements.push(req);
  }
  return { design: { target, requirements }, issues };
}

export const searchable = req => ['verified', 'approximate'].includes(req.compat?.support);

// Translates a validated design into the native engine's job format.
// Unsearchable requirements are dropped (and reported) rather than failing the job;
// anything anchored to a dropped requirement is dropped too.
export function compileJob(design, { budget = 2_000_000, ms = 15000, threads = 8, top = 12, start = 'random' } = {}) {
  const lines = [`version ${design.target.version}`, `flags ${design.target.largeBiomes ? 1 : 0}`, `edition ${design.target.edition}`,
    `start ${start}`, `budget ${budget} ${ms} ${threads}`, `top ${top}`];
  const used = [];
  const skipped = [];
  const kept = new Set();
  // Structures anchored at spawn/origin are cheap hard filters, so the engine checks
  // them first; everything else keeps its order so anchors precede dependents.
  const cheap = r => r.kind === 'structure' && ['spawn', 'origin'].includes(r.anchor);
  const ordered = [...design.requirements.filter(cheap), ...design.requirements.filter(r => !cheap(r))];
  for (const req of ordered) {
    const anchorOk = ['spawn', 'origin'].includes(req.anchor) || kept.has(req.anchor);
    if (!searchable(req) || !anchorOk) {
      skipped.push({ id: req.id, reason: anchorOk ? req.compat.reason : `Anchor "${req.anchor}" cannot be searched.` });
      continue;
    }
    const w = PRIORITY_WEIGHT[req.priority];
    const must = req.priority === 'must' ? 1 : 0;
    if (req.kind === 'structure') {
      lines.push(`req ${req.id} struct ${findStructure(req.value).engine} ${req.anchor} ${req.distance} ${w} ${must}`);
    } else if (req.kind === 'biome') {
      const biomes = findGroup(req.value).biomes.join(',');
      lines.push(`req ${req.id} biome ${biomes} ${req.anchor} ${req.distance} ${req.coverage} ${w} ${must}`);
    } else {
      const ring = req.surround ? findGroup(req.surround).biomes.join(',') : '-';
      lines.push(`req ${req.id} basin ${req.anchor} ${req.distance} ${req.relief} ${ring} ${w} ${must}`);
    }
    kept.add(req.id);
    used.push(req.id);
  }
  return { job: lines.join('\n') + '\n', used, skipped };
}

// Plain-language explanation of one requirement's result on one seed.
export function explain(req, r) {
  const anchor = req.anchor === 'spawn' ? 'spawn' : req.anchor === 'origin' ? '0,0' : `the ${req.anchor}`;
  const at = r.found ? ` at ${r.x}, ${r.z}` : '';
  if (req.kind === 'structure') {
    if (!r.found) return `No ${req.name.toLowerCase()} within ${req.distance * 2} blocks of ${anchor}.`;
    const verdict = r.ok ? 'within' : 'beyond';
    return `${req.name}${at}: ${r.dist} blocks from ${anchor} (${verdict} the ${req.distance}-block limit).`;
  }
  if (req.kind === 'biome') {
    if (!r.found) return `No ${req.name.toLowerCase()} within ${req.distance} blocks of ${anchor}.`;
    if (req.distance === 0) return `${anchor[0].toUpperCase() + anchor.slice(1)} is in ${req.name.toLowerCase()}.`;
    const pct = Math.round(r.metric * 100);
    return `${req.name}${at}, ${r.dist} blocks from ${anchor}; covers ${pct}% of the ${req.distance}-block radius` +
      (req.coverage > 0 ? ` (needs ${Math.round(req.coverage * 100)}%).` : '.');
  }
  if (!r.found) return `No dry low ground found within ${req.distance} blocks of ${anchor}.`;
  const parts = [`Valley floor${at}, ${r.dist} blocks from ${anchor}; rim rises ~${Math.round(r.metric)} blocks on average (needs ${req.relief})`];
  parts.push(r.metric3 > 0 ? `fully enclosed (lowest gap +${Math.round(r.metric3)})` : `open on one side (lowest gap ${Math.round(r.metric3)})`);
  if (req.surround) parts.push(`${Math.round(r.metric2 * 100)}% of the rim is ${findGroup(req.surround).name.toLowerCase()} (needs 40%)`);
  return parts.join('; ') + '.';
}

export function describeTarget(t) {
  return `${t.edition === 'java' ? 'Java' : 'Bedrock'} ${VERSION_LABELS[t.version] || t.version}${t.largeBiomes ? ', large biomes' : ''}`;
}

function clampInt(v, lo, hi, d) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
}
function clampNum(v, lo, hi, d) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
}
