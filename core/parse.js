// Natural language → design constraints, without an LLM.
// Handles the common shapes ("a village near spawn", "a mansion within 1,000 blocks",
// "a valley surrounded by snowy mountains", "a river through the valley") and
// conversational revisions ("remove the mansion", "make the village within 200").
// llm.js layers any configured model (local or hosted) on top; this is the fallback.

import { BIOME_GROUPS, JAVA_VERSIONS, LANDFORMS, STRUCTURES, VERSION_LABELS } from './catalog.js';
import { DEFAULT_TARGET } from './constraints.js';

const NICE_RE = /\b(ideally|if possible|bonus|would be nice|nice to have|optional(ly)?|maybe|preferably)\b/;
const MUST_RE = /\b(must|need|needs|required|has to|have to|definitely)\b/;
const SPAWN_RE = /\b(spawn|starting point|start)\b/;
const BASE_RE = /\b(my (future )?base|the base|home base|my home|my house|base)\b/;

function normalize(text) {
  return ` ${text.toLowerCase()} `
    .replace(/(\d),(\d{3})/g, '$1$2')
    .replace(/(\d+(?:\.\d+)?)\s*k\b/g, (_, n) => String(Math.round(parseFloat(n) * 1000)))
    .replace(/[“”"]/g, '')
    .replace(/\s+/g, ' ');
}

// Longest alias match wins so "snowy mountains" beats "mountains".
function matchAlias(clause, entries) {
  let best = null;
  for (const e of entries) {
    for (const a of e.aliases) {
      const re = new RegExp(`\\b${a.replace(/[-]/g, '[- ]?')}\\b`);
      const m = clause.match(re);
      if (m && (!best || a.length > best.alias.length)) best = { entry: e, alias: a, index: m.index };
    }
  }
  return best;
}

function parseTarget(text, current) {
  const t = { ...current };
  if (/\bbedrock\b|\bpocket edition\b|\bconsole\b/.test(text)) t.edition = 'bedrock';
  if (/\bjava\b/.test(text)) t.edition = 'java';
  if (/\blarge biomes?\b/.test(text)) t.largeBiomes = true;
  const m = text.match(/\b1\.(\d{1,2})(?:\.(\d{1,2}))?\b/);
  if (m) {
    const want = m[2] ? `1.${m[1]}.${m[2]}` : `1.${m[1]}`;
    // Pick the engine version whose label matches best (1.20.4 → "1.20" = 1.20.6 rules).
    const exact = JAVA_VERSIONS.find(v => v === want || VERSION_LABELS[v] === want);
    const minor = JAVA_VERSIONS.filter(v => v === `1.${m[1]}` || v.startsWith(`1.${m[1]}.`));
    if (exact) t.version = exact;
    else if (minor.length) {
      const patch = Number(m[2] || 0);
      const fit = minor.find(v => Number((VERSION_LABELS[v] || v).split('.')[2] || 0) >= patch);
      t.version = fit || minor[minor.length - 1];
    }
  }
  return t;
}

function distanceFrom(clause) {
  const m = clause.match(/\b(?:within|under|less than|no more than|at most|inside|up to)\s+(\d{2,5})\s*(?:blocks?|b|m|meters?)?\b/)
    || clause.match(/\b(\d{2,5})\s*(?:blocks?|b|m)\s+(?:from|of|away)\b/);
  if (m) return { distance: Number(m[1]), explicit: true };
  if (/\b(right (at|next to)|next to|adjacent|at spawn|by spawn)\b/.test(clause)) return { distance: 200, explicit: false };
  if (/\b(reasonably|fairly|somewhat|relatively) (close|near)\b/.test(clause)) return { distance: 1500, explicit: false };
  if (/\b(very close|really close|super close)\b/.test(clause)) return { distance: 250, explicit: false };
  if (/\b(close|near|nearby)\b/.test(clause)) return { distance: 400, explicit: false };
  return null;
}

function uniqueId(base, used) {
  let id = base, n = 2;
  while (used.has(id)) id = `${base}_${n++}`;
  used.add(id);
  return id;
}

function anchorFor(clause, reqs) {
  const landform = reqs.find(r => r.kind === 'landform');
  if (SPAWN_RE.test(clause)) return 'spawn';
  if (BASE_RE.test(clause)) return landform ? landform.id : 'spawn';
  // "near the village", "through the valley"
  for (const r of reqs) {
    const entry = [...STRUCTURES, ...LANDFORMS, ...BIOME_GROUPS].find(e => e.id === r.value);
    if (entry && entry.aliases.some(a => new RegExp(`\\b(the|that|this) ${a}\\b`).test(clause))) return r.id;
  }
  if (landform && /\b(through|in the middle|middle|center|centre|inside|within it|in it)\b/.test(clause)) return landform.id;
  return 'spawn';
}

function priorityFor(clause, fallback) {
  if (NICE_RE.test(clause)) return 'nice';
  if (MUST_RE.test(clause)) return 'must';
  return fallback;
}

function parseClause(clause, reqs, used, notes) {
  // Landforms first: "valley surrounded by snowy mountains" is one requirement, not two.
  const lf = matchAlias(clause, LANDFORMS);
  if (lf) {
    const rest = clause.slice(lf.index + lf.alias.length);
    const sur = rest.match(/\b(surrounded|ringed|enclosed|framed|bordered|hemmed in)\s+(by|with)\b(.*)/) || rest.match(/\bbetween\b(.*)/);
    const surround = sur ? matchAlias(sur[sur.length - 1], BIOME_GROUPS)?.entry.id : null;
    const big = /\b(large|huge|big|vast|wide|massive|grand)\b/.test(clause);
    const small = /\b(small|little|tiny|narrow)\b/.test(clause);
    const d = distanceFrom(sur ? clause.slice(0, lf.index + lf.alias.length) : clause);
    reqs.push({
      id: uniqueId(lf.entry.id, used), kind: 'landform', value: lf.entry.id,
      anchor: 'spawn', distance: d?.distance ?? (big ? 800 : 600),
      relief: big ? 45 : small ? 25 : 35, surround,
      priority: priorityFor(clause, 'must'), text: clause.trim(),
    });
    const style = clause.match(/\b([a-z]+)[- ]style\b/);
    if (style) notes.push(`Style "${style[1]}" is a build theme — kept for World Creator, not used in seed search.`);
    return;
  }

  const st = matchAlias(clause, STRUCTURES);
  if (st) {
    const d = distanceFrom(clause);
    const anchor = anchorFor(clause.replace(new RegExp(`\\b${st.alias}\\b`), ''), reqs);
    reqs.push({
      id: uniqueId(st.entry.id, used), kind: 'structure', value: st.entry.id, anchor,
      distance: d?.distance ?? 1000,
      priority: priorityFor(clause, d?.explicit || anchor === 'spawn' ? 'must' : 'should'),
      text: clause.trim(),
    });
    return;
  }

  const bg = matchAlias(clause, BIOME_GROUPS);
  if (bg) {
    const spawnIn = /\b(spawn|start|begin)(ing)? (in|inside|on|at)\b/.test(clause);
    const anchor = spawnIn ? 'spawn' : anchorFor(clause.replace(new RegExp(`\\b${bg.alias}\\b`), ''), reqs);
    const anchoredToLandform = reqs.some(r => r.id === anchor && r.kind === 'landform');
    const d = distanceFrom(clause);
    const lots = /\b(lots of|plenty of|mostly|large|huge|big|vast|surrounded by)\b/.test(clause);
    reqs.push({
      id: uniqueId(bg.entry.id, used), kind: 'biome', value: bg.entry.id, anchor,
      distance: spawnIn ? 0 : anchoredToLandform ? 128 : d?.distance ?? 500,
      coverage: lots ? 0.25 : 0,
      priority: priorityFor(clause, spawnIn ? 'must' : 'should'), text: clause.trim(),
    });
    return;
  }

  if (clause.trim().length > 3) notes.push(`Not understood: "${clause.trim()}"`);
}

const FILLER = /^\s*(give me|i want|i'd like|i would like|find me|find|show me|looking for|we need|i need|with|and|also|plus|then|a|an|the|some)\b\s*/;

function splitClauses(text) {
  return text
    .split(/[,;.!?]|\band (?=(a|an|the|some|also|plus)\b)|\bwith (?=(a|an|some)\b)|\bplus\b/)
    .filter(Boolean)
    .map(c => {
      let s = c, prev;
      do { prev = s; s = s.replace(FILLER, ' '); } while (s !== prev);
      return ` ${s.trim()} `;
    })
    .filter(c => c.trim().length > 1 && !/^(a|an|the|some|also)$/.test(c.trim()));
}

export function parseDesign(text, target = DEFAULT_TARGET) {
  const norm = normalize(text);
  const reqs = [];
  const notes = [];
  const used = new Set();
  // Strip version/edition words so "java 1.20" isn't read as a requirement.
  const body = norm.replace(/\b(in|on|for)?\s*(java|bedrock)( edition)?\s*(1\.\d+(\.\d+)?)?\b/g, ' ')
    .replace(/\b(in|on|for)?\s*(version\s*)?1\.\d+(\.\d+)?\b/g, ' ')
    .replace(/\blarge biomes?( world)?\b/g, ' ');
  for (const c of splitClauses(body)) parseClause(c, reqs, used, notes);
  return { design: { target: parseTarget(norm, target), requirements: reqs }, notes };
}

// Conversational revision of an existing design.
export function reviseDesign(design, text) {
  const norm = normalize(text);
  const reqs = design.requirements.map(r => ({ ...r }));
  const used = new Set(reqs.map(r => r.id));
  const notes = [];
  const target = parseTarget(norm, design.target);
  const all = [...STRUCTURES, ...LANDFORMS, ...BIOME_GROUPS];
  const targetsReq = clause => {
    const hit = matchAlias(clause, all);
    return hit ? reqs.filter(r => r.value === hit.entry.id) : [];
  };

  for (const clause of splitClauses(norm)) {
    if (/\b(remove|drop|delete|without|no longer|forget|skip|don't need|do not need|get rid of)\b/.test(clause)) {
      const gone = targetsReq(clause);
      if (!gone.length) { notes.push(`Nothing to remove for "${clause.trim()}".`); continue; }
      for (const g of gone) {
        reqs.splice(reqs.indexOf(g), 1);
        for (const r of reqs) if (r.anchor === g.id) r.anchor = 'spawn';
      }
      continue;
    }
    const existing = /\b(make|change|move|set|put|update|instead|closer|further|farther|must|optional|ideally)\b/.test(clause) ? targetsReq(clause) : [];
    if (existing.length) {
      for (const r of existing) {
        const d = distanceFrom(clause);
        if (d) r.distance = d.distance;
        if (/\bcloser\b/.test(clause) && !d) r.distance = Math.max(100, Math.round(r.distance / 2));
        if (/\b(further|farther)\b/.test(clause) && !d) r.distance = Math.round(r.distance * 2);
        r.priority = priorityFor(clause, r.priority);
        if (/\boptional\b/.test(clause)) r.priority = 'nice';
        if (SPAWN_RE.test(clause)) r.anchor = 'spawn';
      }
      continue;
    }
    const before = reqs.length;
    parseClause(clause, reqs, used, notes);
    // Adding a structure that already exists replaces it instead of duplicating.
    if (reqs.length > before) {
      const added = reqs[reqs.length - 1];
      const dup = reqs.find(r => r !== added && r.kind === added.kind && r.value === added.value);
      if (dup && /\b(instead|now|actually)\b/.test(clause)) {
        Object.assign(dup, { ...added, id: dup.id });
        reqs.pop();
      }
    }
  }
  return { design: { target, requirements: reqs }, notes };
}
