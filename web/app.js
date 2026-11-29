const $ = s => document.querySelector(s);
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k !== null && k !== undefined && k !== false) n.append(k instanceof Node ? k : String(k));
  return n;
};

async function api(path, body) {
  const res = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

async function busy(button, out, fn) {
  button.disabled = true;
  if (out) out.replaceChildren(el('div', { class: 'loading' }, 'Working'));
  try { await fn(); } catch (e) { if (out) out.replaceChildren(el('div', { class: 'error-box' }, e.message)); else alert(e.message); } finally { button.disabled = false; }
}

const badge = (label, cls = label) => el('span', { class: `badge ${cls}` }, label);

const modelLabel = m => !m || m.provider === 'rules' ? 'built-in rules' : `${m.presets.find(p => p.id === m.preset)?.label.replace(/ \(local\)$/, '') || 'model'} · ${m.model}`;

// ---------------------------------------------------------------- state
const state = { catalog: null, design: null, results: [], selected: null, biomes: {}, map: null };

// ---------------------------------------------------------------- tabs
for (const b of document.querySelectorAll('.nav nav button')) {
  b.addEventListener('click', () => {
    document.querySelectorAll('.nav nav button').forEach(x => x.classList.toggle('active', x === b));
    document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.id === `tab-${b.dataset.tab}`));
  });
}

// ---------------------------------------------------------------- boot
async function boot() {
  const [status, catalog] = await Promise.all([api('/api/status'), api('/api/catalog')]);
  state.catalog = catalog;
  $('#status').replaceChildren(
    el('div', {}, 'Seed engine: ', el('b', {}, status.engine ? 'ready' : 'not built')),
    el('div', {}, 'Request parser: ', el('b', { id: 'status-model' }, modelLabel(status.model))),
  );
  const versions = catalog.versions.slice().reverse();
  const fill = (sel, list, value) => {
    sel.replaceChildren(...list.map(v => el('option', { value: v.id }, `Java ${v.label}`)));
    sel.value = value;
  };
  fill($('#version'), versions, '1.21.3');
  fill($('#ad-from'), versions, '1.16');
  fill($('#ad-to'), versions, '1.21.3');
  fill($('#dp-version'), versions.filter(v => ['1.19.2', '1.19', '1.20', '1.21.1', '1.21.3', '1.21 WD'].includes(v.id)), '1.21.3');
  $('#cmp-versions').replaceChildren(...['1.12', '1.16', '1.18', '1.20', '1.21.3'].map(id => {
    const v = catalog.versions.find(x => x.id === id);
    return el('label', {}, el('input', { type: 'checkbox', value: id, checked: true }), v.label);
  }));
  renderCompat();
  renderEvidence();
  renderSettings(status.model);
  const cv = await api('/api/content/versions').catch(() => []);
  $('#ct-version').replaceChildren(...cv.slice().reverse().map(v => el('option', { value: v }, `Java ${v}`)));
  if (cv.includes('1.21.3')) $('#ct-version').value = '1.21.3';
  renderDatapackSliders();
  const targets = await api('/api/convert/targets').catch(() => []);
  const label = t => `${t.edition === 'java' ? 'Java' : 'Bedrock'} ${t.version}${t.engine === 'chunker' ? ' (via Chunker)' : ''}`;
  $('#cv-target').replaceChildren(
    el('optgroup', { label: 'Java Edition' }, ...targets.filter(t => t.edition === 'java').reverse().map(t => el('option', { value: t.id }, label(t)))),
    el('optgroup', { label: 'Bedrock Edition' }, ...targets.filter(t => t.edition === 'bedrock').reverse().map(t => el('option', { value: t.id }, label(t)))));
}

// ---------------------------------------------------------------- world studio
$('#interpret').addEventListener('click', e => busy(e.target, null, async () => {
  const text = $('#prompt').value.trim() || $('#prompt').placeholder;
  const base = state.design || { target: currentTarget(), requirements: [] };
  base.target = { ...base.target, ...currentTarget() };
  const out = await api('/api/design', { text, design: base });
  setDesign(out.design, out.notes, out.issues, out.source);
  $('#prompt').value = '';
  $('#prompt').placeholder = 'Revise: “remove the mansion”, “add an ancient city within 1500 blocks”…';
  $('#interpret').textContent = 'Update';
}));
$('#prompt').addEventListener('keydown', e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) $('#interpret').click(); });

const currentTarget = () => ({ edition: $('#edition').value, version: $('#version').value, largeBiomes: $('#large').checked });
$('#edition').addEventListener('change', () => state.design && revalidate());
$('#version').addEventListener('change', () => state.design && revalidate());
$('#large').addEventListener('change', () => state.design && revalidate());

async function revalidate() {
  state.design.target = currentTarget();
  const out = await api('/api/validate', { design: state.design });
  setDesign(out.design, [], out.issues);
}

function setDesign(design, notes = [], issues = [], source) {
  state.design = design;
  $('#version').value = design.target.version;
  $('#edition').value = design.target.edition || 'java';
  $('#large').checked = design.target.largeBiomes;
  $('#design-card').hidden = false;
  if (source) $('#design-source').textContent = source === 'rules' ? 'built-in parser' : `interpreted by ${source}`;
  const ids = design.requirements.map(r => r.id);
  $('#reqs').replaceChildren(...design.requirements.map(r => reqItem(r, ids)));
  if (!design.requirements.length) $('#reqs').append(el('li', { class: 'muted' }, 'No requirements yet — describe what you want above.'));
  $('#notes').replaceChildren(...[...issues, ...notes].map(n => el('li', {}, n)));
}

function reqItem(r, ids) {
  const update = patch => { Object.assign(r, patch); revalidate(); };
  const anchors = ['spawn', 'origin', ...ids.slice(0, ids.indexOf(r.id))];
  const fields = [
    el('label', {}, r.kind === 'structure' ? 'within ' : 'radius ',
      el('input', { type: 'number', value: r.distance, min: 0, step: 50, onchange: e => update({ distance: Number(e.target.value) }) }), ' blocks of'),
    el('select', { onchange: e => update({ anchor: e.target.value }) }, ...anchors.map(a => el('option', { value: a, selected: a === r.anchor }, a))),
    el('select', { onchange: e => update({ priority: e.target.value }) }, ...['must', 'should', 'nice'].map(p => el('option', { value: p, selected: p === r.priority }, p))),
  ];
  if (r.kind === 'biome' && r.distance > 0) fields.push(el('label', {}, 'cover ', el('input', { type: 'number', value: Math.round(r.coverage * 100), min: 0, max: 100, step: 5, onchange: e => update({ coverage: Number(e.target.value) / 100 }) }), '%'));
  if (r.kind === 'landform') fields.push(el('label', {}, 'rim rises ', el('input', { type: 'number', value: r.relief, min: 5, max: 200, step: 5, onchange: e => update({ relief: Number(e.target.value) }) }), ' blocks'));
  if (r.surround) fields.push(el('span', {}, `ringed by ${state.catalog.biomeGroups.find(g => g.id === r.surround)?.name.toLowerCase()}`));
  return el('li', { class: 'req' },
    el('div', { class: 'req-top' },
      el('b', {}, r.name), el('span', { class: 'muted' }, r.kind), badge(r.compat.support),
      el('button', { class: 'x', title: 'Remove', onclick: () => { state.design.requirements = state.design.requirements.filter(x => x !== r); for (const x of state.design.requirements) if (x.anchor === r.id) x.anchor = 'spawn'; revalidate(); } }, '✕')),
    el('div', { class: 'req-fields' }, fields),
    el('div', { class: 'req-why' }, r.compat.reason, r.text ? ` — from “${r.text}”` : ''),
  );
}

$('#search').addEventListener('click', e => busy(e.target, $('#results'), async () => {
  $('#results-card').hidden = false;
  $('#search-stats').textContent = 'searching…';
  const out = await api('/api/search', { design: state.design, ms: Number($('#budget').value) });
  state.results = out.candidates;
  const s = out.summary;
  $('#search-stats').textContent = s ? `${s.scanned.toLocaleString()} seeds scanned in ${(s.ms / 1000).toFixed(1)} s · ${s.passed.toLocaleString()} met every must` : '';
  const skipped = out.skipped.map(x => el('li', {}, `Skipped ${x.id}: ${x.reason}`));
  if (!out.candidates.length) {
    $('#results').replaceChildren(el('li', { class: 'muted' }, s ? 'No seed passed the structure requirements in this time. Loosen a distance, lower a priority, or search longer.' : 'Nothing searchable in this design.'), ...skipped);
    return;
  }
  $('#results').replaceChildren(...out.candidates.map((c, i) => resultItem(c, i)), ...(skipped.length ? [el('ul', { class: 'notes' }, skipped)] : []));
  selectResult(0);
}));

function resultItem(c, i) {
  const icon = r => r.ok ? el('span', { class: 'ok' }, '✓') : r.score > 0.5 ? el('span', { class: 'part' }, '~') : el('span', { class: 'no' }, '✗');
  return el('li', { class: 'result', 'data-i': i, onclick: () => selectResult(i) },
    el('div', { class: 'result-top' },
      el('span', { class: 'seed' }, c.seed),
      el('button', { class: 'copy', onclick: e => { e.stopPropagation(); navigator.clipboard.writeText(c.seed); e.target.textContent = 'copied'; } }, 'copy'),
      c.complete ? null : el('span', { class: 'tag' }, 'near miss'),
      el('span', { class: 'score' }, `${Math.round(c.score * 100)}%`, el('span', { class: 'bar' }, el('i', { style: `width:${Math.round(c.score * 100)}%` })))),
    el('ul', { class: 'checks' }, c.results.map(r => el('li', {}, icon(r), el('span', {}, r.explanation)))),
  );
}

function selectResult(i) {
  state.selected = state.results[i];
  document.querySelectorAll('.result').forEach(n => n.classList.toggle('selected', Number(n.dataset.i) === i));
  const c = state.selected;
  $('#map-seed').value = c.seed;
  showMap(c.seed, state.design.target.version, c.spawn, c, state.design.target.edition);
}

// ---------------------------------------------------------------- map
const MARK = {
  village: '#f5d36b', stronghold: '#c86bf5', mansion: '#8a5a2b', monument: '#4fd1c5', ancient_city: '#2dd4bf',
  trial_chambers: '#f59e0b', pillager_outpost: '#ef4444', ruined_portal: '#a855f7', desert_pyramid: '#fbbf24',
  jungle_pyramid: '#65a30d', swamp_hut: '#4d7c0f', igloo: '#e0f2fe', shipwreck: '#94a3b8', trail_ruins: '#d97706',
};

$('#map-go').addEventListener('click', async () => {
  const seed = $('#map-seed').value.trim();
  if (!seed) return;
  const version = $('#version').value;
  try {
    const spawn = await api(`/api/spawn?version=${encodeURIComponent(version)}&seed=${encodeURIComponent(seed)}`);
    showMap(seed, version, spawn, null);
  } catch (e) { alert(e.message); }
});
$('#map-scale').addEventListener('change', () => state.map && drawMap());

async function biomeColors(version) {
  if (!state.biomes[version]) {
    const t = await api(`/api/biomes?version=${encodeURIComponent(version)}`);
    state.biomes[version] = Object.fromEntries(t.biomes.map(b => [b.id, b]));
  }
  return state.biomes[version];
}

async function showMap(seed, version, spawn, cand, edition = $('#edition').value) {
  state.map = { seed, version, edition, cx: spawn?.x ?? 0, cz: spawn?.z ?? 0, spawn, cand };
  $('#map-title').textContent = `Seed ${seed}${edition === 'bedrock' ? ' (Bedrock)' : ''}`;
  $('#map-empty').hidden = true;
  await drawMap();
}

let drawToken = 0;
async function drawMap() {
  const m = state.map, token = ++drawToken;
  const scale = Number($('#map-scale').value), px = 256;
  const span = px * scale;
  const x0 = Math.round(m.cx - span / 2), z0 = Math.round(m.cz - span / 2);
  const q = new URLSearchParams({ version: m.version, seed: m.seed, x: Math.floor(x0 / scale), z: Math.floor(z0 / scale), w: px, h: px, scale });
  const types = Object.keys(MARK).join(',');
  const sq = new URLSearchParams({ version: m.version, seed: m.seed, x: x0, z: z0, w: span, h: span, types, edition: m.edition || 'java' });
  const [map, colors, st] = await Promise.all([api(`/api/map?${q}`), biomeColors(m.version), api(`/api/structs?${sq}`)]);
  if (token !== drawToken) return;
  const cv = $('#map'), ctx = cv.getContext('2d');
  const img = ctx.createImageData(px, px);
  const seen = {};
  map.ids.forEach((id, i) => {
    const c = colors[id]?.color || [0, 0, 0];
    img.data.set([c[0], c[1], c[2], 255], i * 4);
    seen[id] = (seen[id] || 0) + 1;
  });
  const off = new OffscreenCanvas(px, px);
  off.getContext('2d').putImageData(img, 0, 0);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(off, 0, 0, cv.width, cv.height);
  const k = cv.width / span;
  const toPx = (x, z) => [(x - x0) * k, (z - z0) * k];
  // other structures
  for (const s of st.structures) {
    const [x, y] = toPx(s.x, s.z);
    ctx.fillStyle = MARK[s.type] || '#fff';
    ctx.strokeStyle = 'rgba(0,0,0,.7)';
    ctx.beginPath(); ctx.rect(x - 4, y - 4, 8, 8); ctx.fill(); ctx.stroke();
  }
  // requirement hits
  const marks = [];
  if (m.cand) {
    for (const r of m.cand.results) {
      if (!r.found) continue;
      const [x, y] = toPx(r.x, r.z);
      // Dark halo under a bright ring so it reads on every biome colour.
      ctx.lineWidth = 6; ctx.strokeStyle = 'rgba(0,0,0,.65)';
      ctx.beginPath(); ctx.arc(x, y, 13, 0, Math.PI * 2); ctx.stroke();
      ctx.lineWidth = 3; ctx.strokeStyle = r.ok ? '#9be86b' : '#ff7466';
      ctx.beginPath(); ctx.arc(x, y, 13, 0, Math.PI * 2); ctx.stroke();
      ctx.lineWidth = 1;
      marks.push({ x, y, label: `${r.name}: ${r.explanation}` });
    }
  }
  if (m.spawn) {
    const [x, y] = toPx(m.spawn.x, m.spawn.z);
    ctx.fillStyle = '#fff'; ctx.strokeStyle = '#000'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(x, y - 9); ctx.lineTo(x + 7, y + 6); ctx.lineTo(x - 7, y + 6); ctx.closePath(); ctx.fill(); ctx.stroke();
    ctx.lineWidth = 1;
    marks.push({ x, y, label: `Spawn ${m.spawn.x}, ${m.spawn.z}` });
  }
  state.map.view = { x0, z0, scale, k, ids: map.ids, px, colors, marks, structs: st.structures.map(s => ({ ...s, p: toPx(s.x, s.z) })) };
  const top = Object.entries(seen).sort((a, b) => b[1] - a[1]).slice(0, 8);
  $('#map-legend').replaceChildren(...top.map(([id, n]) => {
    const c = colors[id]?.color || [0, 0, 0];
    return el('span', {}, el('i', { style: `background:rgb(${c})` }), `${colors[id]?.name.replaceAll('_', ' ')} ${Math.round(n / map.ids.length * 100)}%`);
  }), el('span', {}, '△ spawn'), el('span', {}, '◯ requirement'), el('span', {}, '■ structure'));
}

// pan + hover
{
  const wrap = document.querySelector('.map-wrap');
  let drag = null;
  wrap.addEventListener('pointerdown', e => { if (!state.map) return; drag = { x: e.clientX, y: e.clientY, cx: state.map.cx, cz: state.map.cz }; wrap.classList.add('dragging'); wrap.setPointerCapture(e.pointerId); });
  wrap.addEventListener('pointerup', async () => {
    if (!drag) return;
    drag = null;
    wrap.classList.remove('dragging');
    await drawMap();
    $('#map').style.transform = '';
  });
  wrap.addEventListener('pointermove', e => {
    const v = state.map?.view;
    if (!v) return;
    const rect = $('#map').getBoundingClientRect();
    const ratio = $('#map').width / rect.width;
    if (drag) {
      state.map.cx = drag.cx - (e.clientX - drag.x) * ratio / v.k;
      state.map.cz = drag.cz - (e.clientY - drag.y) * ratio / v.k;
      $('#map').style.transform = `translate(${e.clientX - drag.x}px, ${e.clientY - drag.y}px)`;
      return;
    }
    const cx = (e.clientX - rect.left) * ratio, cy = (e.clientY - rect.top) * ratio;
    const bx = Math.round(v.x0 + cx / v.k), bz = Math.round(v.z0 + cy / v.k);
    const ix = Math.floor(cx / cv(v)), iz = Math.floor(cy / cv(v));
    const biome = v.colors[v.ids[iz * v.px + ix]]?.name.replaceAll('_', ' ') || '';
    const near = [...v.marks, ...v.structs.map(s => ({ x: s.p[0], y: s.p[1], label: `${s.type.replaceAll('_', ' ')} ${s.x}, ${s.z}` }))]
      .find(mk => Math.hypot(mk.x - cx, mk.y - cy) < 12);
    const tip = $('#map-tip');
    tip.hidden = false;
    tip.textContent = near ? near.label : `${bx}, ${bz} · ${biome}`;
    tip.style.left = `${Math.min(e.clientX - rect.left + 14, rect.width - tip.offsetWidth - 4)}px`;
    tip.style.top = `${e.clientY - rect.top + 14}px`;
  });
  wrap.addEventListener('pointerleave', () => { $('#map-tip').hidden = true; });
  const cv = v => $('#map').width / v.px;
}

// ---------------------------------------------------------------- version studio
$('#cmp-go').addEventListener('click', e => busy(e.target, $('#cmp-out'), async () => {
  const versions = [...document.querySelectorAll('#cmp-versions input:checked')].map(i => i.value)
    .sort((a, b) => state.catalog.versions.findIndex(v => v.id === a) - state.catalog.versions.findIndex(v => v.id === b));
  const seed = $('#cmp-seed').value.trim() || '12345';
  const out = await api('/api/compare', { seed, versions });
  const rows = out.comparisons.map(c => el('tr', {},
    el('td', {}, `${label(c.from)} → ${label(c.to)}`),
    el('td', {}, el('b', {}, `${c.similarity}%`), el('div', { class: 'muted' }, c.verdict)),
    el('td', {}, `${c.spawnBiome.from.replaceAll('_', ' ')} → ${c.spawnBiome.to.replaceAll('_', ' ')}`, el('div', { class: 'muted' }, `spawn moved ${c.spawnShift} blocks`)),
    el('td', {}, `${c.biomeOverlap}%`),
    el('td', {}, `${c.structures.kept.length} same · ${c.structures.moved.length} moved · ${c.structures.gone.length} gone · ${c.structures.added.length} new`),
  ));
  const maps = el('div', { class: 'mini-maps' });
  $('#cmp-out').replaceChildren(
    el('table', {}, el('thead', {}, el('tr', {}, ...['Versions', 'Similarity', 'Spawn biome', 'Biomes shared', 'Structures within 1,500 blocks'].map(h => el('th', {}, h)))), el('tbody', {}, rows)),
    maps,
    el('p', { class: 'hint' }, 'Structures are placed by the seed in every version, but biome rules decide whether they can generate — so a 1.18 terrain change can remove or add structures at the same coordinates.'),
  );
  for (const s of out.snapshots) maps.append(await miniMap(seed, s.version, s.spawn, `${label(s.version)} · ${s.spawnBiome.replaceAll('_', ' ')}`));
}));

const label = id => state.catalog.versions.find(v => v.id === id)?.label || id;

async function miniMap(seed, version, spawn, caption) {
  const px = 128, scale = 16;
  const q = new URLSearchParams({ version, seed, x: Math.floor(spawn.x / scale) - px / 2, z: Math.floor(spawn.z / scale) - px / 2, w: px, h: px, scale });
  const [map, colors] = await Promise.all([api(`/api/map?${q}`), biomeColors(version)]);
  const cv = el('canvas', { width: px, height: px });
  const ctx = cv.getContext('2d');
  const img = ctx.createImageData(px, px);
  map.ids.forEach((id, i) => img.data.set([...(colors[id]?.color || [0, 0, 0]), 255], i * 4));
  ctx.putImageData(img, 0, 0);
  ctx.fillStyle = '#fff'; ctx.fillRect(px / 2 - 2, px / 2 - 2, 4, 4);
  return el('figure', {}, cv, el('figcaption', {}, caption));
}

$('#ad-go').addEventListener('click', e => busy(e.target, $('#ad-out'), async () => {
  const seed = $('#ad-seed').value.trim() || '12345';
  const out = await api('/api/adapt', { seed, from: $('#ad-from').value, to: $('#ad-to').value });
  const src = out.source;
  state.results = out.candidates;
  $('#ad-out').replaceChildren(
    el('p', { class: 'verdict' }, `Original world in ${label(src.version)}`),
    el('dl', { class: 'kv' },
      el('dt', {}, 'Spawn'), el('dd', {}, `${src.spawn.x}, ${src.spawn.z} in ${src.spawnBiome.replaceAll('_', ' ')}`),
      el('dt', {}, 'Profile used'), el('dd', {}, out.design.requirements.map(r => r.text).join(' · '))),
    el('p', { class: 'verdict' }, `Closest matches in ${label(out.design.target.version)}`),
    out.candidates.length ? el('ol', { class: 'results' }, out.candidates.slice(0, 5).map((c, i) => {
      const li = resultItem(c, i);
      li.onclick = () => {
        document.querySelector('[data-tab=world]').click();
        state.design = out.design;
        setDesign(out.design, ['Loaded from seed adaptation.'], []);
        $('#results-card').hidden = false;
        $('#results').replaceChildren(...out.candidates.map((x, j) => resultItem(x, j)));
        selectResult(i);
      };
      return li;
    })) : el('p', { class: 'muted' }, 'No match found in the time allowed.'),
    el('p', { class: 'hint' }, 'Click a match to open it on the map in World Studio.'),
  );
}));

$('#ins-go').addEventListener('click', e => busy(e.target, $('#ins-out'), async () => {
  const w = await api('/api/inspect', { path: $('#ins-path').value.trim() });
  const r = w.report;
  const kv = [
    ['Edition', r.edition], ['Name', r.levelName], ['Version', `${r.version || 'unknown'} (confidence: ${r.versionConfidence})`],
    ['Seed', r.seed ?? 'not stored'], ['Generator', r.generator ? (r.generator.preset || r.generator.name || JSON.stringify(r.generator)) : '—'],
    ['Dimensions', (r.dimensions || []).map(d => `${d.id}${d.regionFiles !== undefined ? ` (${d.regionFiles} region files)` : ''}`).join(', ') || '—'],
  ];
  const record = r.seed && r.edition === 'java' ? await api('/api/record', { seed: r.seed, version: r.version, world: w.level }) : null;
  $('#ins-out').replaceChildren(
    el('dl', { class: 'kv' }, kv.flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v)])),
    r.warnings?.length ? el('ul', { class: 'notes' }, r.warnings.map(x => el('li', {}, x))) : '',
    r.limitations?.length ? el('ul', { class: 'notes ok' }, r.limitations.map(x => el('li', {}, x))) : '',
    r.seed && r.edition === 'java' ? el('div', { class: 'row' },
      el('button', { onclick: () => { $('#cmp-seed').value = r.seed; $('#ad-seed').value = r.seed; window.scrollTo(0, 0); } }, 'Use this seed in compare / adapt')) : '',
    record ? el('details', {}, el('summary', {}, 'Seed preservation record'), el('pre', {}, JSON.stringify(record, null, 2))) : '',
    el('details', {}, el('summary', {}, 'Raw inspection data'), el('pre', {}, JSON.stringify(w, null, 2))),
  );
}));

// ---------------------------------------------------------------- conversion
const lossTable = (title, rows, a, b) => rows?.length ? el('div', {},
  el('p', { class: 'verdict' }, title),
  el('table', {}, el('thead', {}, el('tr', {}, el('th', {}, a), el('th', {}, b), el('th', {}, 'Count'))),
    el('tbody', {}, rows.slice(0, 40).map(r => el('tr', {}, el('td', {}, Object.values(r)[0]), el('td', {}, Object.values(r)[1] ?? '—'), el('td', {}, r.count.toLocaleString())))))) : '';

function renderLosses(l) {
  if (!l) return '';
  return el('div', {},
    el('dl', { class: 'kv' }, el('dt', {}, 'Chunks'), el('dd', {}, `${l.chunks.toLocaleString()} in ${l.regions} region files`),
      el('dt', {}, 'Scheduled ticks removed'), el('dd', {}, String(l.scheduledTicksRemoved))),
    lossTable('Blocks replaced', l.blocks, 'From', 'To'),
    lossTable('Block properties dropped', l.blockProperties, 'Block', 'Property'),
    lossTable('Biomes replaced', l.biomes, 'From', 'To'),
    lossTable('Block entities', l.blockEntities, 'From', 'To'),
    lossTable('Entities', l.entities, 'From', 'To'),
    lossTable('Items', l.items, 'From', 'To'),
    lossTable('Item data', l.itemData, 'Field', 'Outcome'),
    lossTable('Item components', l.components, 'Component', 'Outcome'),
    lossTable('Structure references', l.structures, 'Structure', 'Outcome'),
    l.errors?.length ? el('ul', { class: 'notes' }, l.errors.map(e => el('li', {}, e))) : '',
  );
}

$('#cv-plan').addEventListener('click', e => busy(e.target, $('#cv-out'), async () => {
  const path = $('#cv-path').value.trim();
  const regenerate = $('#cv-regen').checked ? { maxInhabitedTicks: 0 } : null;
  const plan = await api('/api/convert/plan', { path, target: $('#cv-target').value, regenerate });
  plan.target.id = $('#cv-target').value;
  const out = el('input', { class: 'grow', value: `${path.replace(/\/+$/, '')} (${plan.target.version})` });
  const go = el('button', { class: 'primary' }, 'Convert');
  const status = el('div');
  go.onclick = () => busy(go, status, async () => {
    const { id } = await api('/api/convert/run', { path, out: out.value.trim(), target: plan.target.id, regenerate });
    for (;;) {
      await new Promise(r => setTimeout(r, 1500));
      const job = await api(`/api/convert/job?id=${id}`);
      status.replaceChildren(el('ul', { class: 'notes ok' }, job.steps.map(s => el('li', {}, s))), job.state === 'running' ? el('div', { class: 'loading' }, 'Working') : '');
      if (job.state === 'failed') throw new Error(job.error);
      if (job.state === 'done') {
        const r = job.result, v = r.validation;
        status.append(
          el('p', { class: 'verdict' }, `Converted to ${r.outDir}`),
          v ? el('p', {}, badge(v.ok ? 'verified' : 'unsupported', v.ok ? 'verified' : 'unsupported'), ` Loaded in the official ${v.server} server${v.chunks !== undefined ? `: ${v.chunks.toLocaleString()} chunks, ${v.unreadable} unreadable` : ''}, ${v.errors.length} errors.`) : el('p', { class: 'muted' }, 'Not validated: no official server for this target is set up.'),
          v?.errors?.length ? el('ul', { class: 'notes' }, v.errors.slice(0, 10).map(x => el('li', {}, x))) : '',
          el('p', { class: 'hint' }, r.checkpoint ? `Checkpoint ${r.checkpoint.id} saved in the new world's blockwright/history.json. The original folder was not modified.` : 'The original folder was not modified.'),
        );
        return;
      }
    }
  });
  $('#cv-out').replaceChildren(
    el('p', { class: 'verdict' }, plan.supported ? `${plan.source.edition === 'bedrock' ? 'Bedrock ' : ''}${plan.source.version} → ${plan.target.edition === 'bedrock' ? 'Bedrock ' : ''}${plan.target.version}: ${plan.method === 'chunker' ? 'converted with Chunker' : plan.method}` : 'Not supported'),
    !plan.supported ? el('p', { class: 'muted' }, plan.reason) : '',
    plan.summary ? el('p', { class: 'muted' }, plan.summary) : '',
    plan.notes ? el('ul', { class: 'notes ok' }, plan.notes.map(n => el('li', {}, n))) : '',
    renderLosses(plan.losses),
    plan.supported ? el('div', { class: 'row' }, el('span', { class: 'muted' }, 'Save as'), out, go) : '',
    status,
  );
}));

// ---------------------------------------------------------------- world creator
const DP = [
  { id: 'village', name: 'Villages', vanilla: 34 }, { id: 'mansion', name: 'Woodland mansions', vanilla: 80 },
  { id: 'monument', name: 'Ocean monuments', vanilla: 32 }, { id: 'ancient_city', name: 'Ancient cities', vanilla: 24 },
  { id: 'trial_chambers', name: 'Trial chambers', vanilla: 34 },
];
function renderDatapackSliders() {
  $('#dp-list').replaceChildren(...DP.map(d => {
    const val = el('span', { class: 'val' });
    const input = el('input', { type: 'range', min: 4, max: d.vanilla * 2, value: d.vanilla, 'data-id': d.id, oninput: () => paint() });
    const paint = () => { const s = Number(input.value); val.textContent = s === d.vanilla ? 'vanilla' : `every ~${s * 16} blocks`; };
    paint();
    return el('li', {}, el('span', {}, d.name), input, val);
  }));
}
$('#dp-go').addEventListener('click', e => busy(e.target, null, async () => {
  const overrides = {};
  for (const input of document.querySelectorAll('#dp-list input')) {
    const d = DP.find(x => x.id === input.dataset.id);
    if (Number(input.value) !== d.vanilla) overrides[d.id] = { spacing: Number(input.value) };
  }
  if (!Object.keys(overrides).length) throw new Error('Move at least one slider away from vanilla.');
  const res = await fetch('/api/datapack', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: $('#dp-version').value, overrides }) });
  if (!res.ok) throw new Error((await res.json()).error);
  const blob = await res.blob();
  const a = el('a', { href: URL.createObjectURL(blob), download: 'blockwright-structures.zip' });
  a.click();
  $('#dp-notes').replaceChildren(...[
    'Put the zip in your world’s datapacks folder before generating new chunks (or add it on the Create World screen).',
    'Only newly generated chunks change. Seed-search results for these structures no longer apply.',
    'Checked in the official 1.21.3 server: structures land where Blockwright predicts (see Compatibility).',
  ].map(n => el('li', {}, n)));
}));

// ---------------------------------------------------------------- modpack studio
$('#mp-go').addEventListener('click', e => busy(e.target, $('#mp-out'), async () => {
  const r = await api('/api/modpack', { path: $('#mp-path').value.trim(), minecraft: $('#mp-mc').value.trim(), loader: $('#mp-loader').value });
  const s = r.summary;
  $('#mp-out').replaceChildren(
    el('dl', { class: 'kv' },
      el('dt', {}, 'Target'), el('dd', {}, `Minecraft ${r.target.minecraft || '?'} · ${r.target.loader || 'no loader'}${r.target.inferred?.minecraft || r.target.inferred?.loader ? ' (inferred)' : ''}`),
      el('dt', {}, 'Contents'), el('dd', {}, `${s.mods} mods · ${s.datapacks} datapacks · ${s.resourcepacks} resource packs${s.unknown ? ` · ${s.unknown} unrecognised` : ''}`),
      el('dt', {}, 'Result'), el('dd', {}, `${s.errors} errors · ${s.warnings} warnings · ${s.infos} notes`)),
    el('div', {}, r.issues.map(i => el('div', { class: 'issue' }, el('span', { class: `sev ${i.severity}` }, i.severity), el('div', {}, i.message, i.files?.length ? el('div', { class: 'muted' }, i.files.join(', ')) : '')))),
    el('details', {}, el('summary', {}, 'Reproducible profile'), el('pre', {}, JSON.stringify(r.profile, null, 2))),
  );
}));

// ---------------------------------------------------------------- content studio
const describeItem = it => ({
  recipe: () => `${it.type} recipe → ${it.result?.count || 1}× ${it.result?.id}`,
  entity_drop: () => `${it.entity} drops ${it.item?.count || 1}× ${it.item?.id}${it.item?.name ? ` “${it.item.name}”` : ''} (${Math.round((it.chance || 0) * 1000) / 10}%)`,
  function: () => `function ${it.id}${it.schedule ? ` (runs on ${it.schedule})` : ''}: ${(it.commands || []).length} commands`,
  advancement: () => `advancement “${it.title}” (${it.trigger})`,
  tag: () => `${it.registry} tag ${it.id}: ${(it.values || []).length} entries`,
}[it.kind] || (() => it.kind))();

function showContent(out) {
  state.content = out.spec;
  $('#ct-card').hidden = false;
  if (out.source) $('#ct-source').textContent = out.source === 'rules' ? 'built-in rules' : `drafted by ${out.source}`;
  $('#ct-items').replaceChildren(...(out.spec.items || []).map(it => el('li', { class: 'req' }, el('div', { class: 'req-top' }, el('b', {}, describeItem(it)), el('span', { class: 'muted' }, it.kind)))));
  if (!(out.spec.items || []).length) $('#ct-items').append(el('li', { class: 'muted' }, 'Nothing understood yet.'));
  $('#ct-notes').replaceChildren(...[...(out.errors || []).map(e => `Error: ${e}`), ...(out.warnings || []), ...(out.notes || []), ...(out.unmatched || []).map(u => `Not understood: ${u}`)].map(n => el('li', {}, n)));
  $('#ct-json').value = JSON.stringify(out.spec, null, 2);
  $('#ct-export').disabled = (out.errors || []).length > 0;
}

$('#ct-draft').addEventListener('click', e => busy(e.target, null, async () => {
  const out = await api('/api/content/draft', { text: $('#ct-prompt').value.trim() || $('#ct-prompt').placeholder, version: $('#ct-version').value });
  showContent(out);
}));
$('#ct-check').addEventListener('click', e => busy(e.target, null, async () => {
  const spec = JSON.parse($('#ct-json').value);
  showContent({ ...(await api('/api/content/validate', { spec })), source: null });
}));
$('#ct-export').addEventListener('click', e => busy(e.target, null, async () => {
  const res = await fetch('/api/content/export', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ spec: state.content }) });
  if (!res.ok) { const j = await res.json(); throw new Error([j.error, ...(j.errors || [])].join(' ')); }
  const name = (res.headers.get('content-disposition') || '').match(/filename="([^"]+)"/)?.[1] || 'datapack.zip';
  el('a', { href: URL.createObjectURL(await res.blob()), download: name }).click();
}));

// ---------------------------------------------------------------- model settings
function renderSettings(s) {
  const presets = [{ id: 'rules', label: 'Built-in rules (no model)', provider: 'rules', baseUrl: '' }, ...s.presets];
  $('#llm-preset').replaceChildren(...presets.map(p => el('option', { value: p.id }, p.label)));
  $('#llm-preset').value = s.provider === 'rules' ? 'rules' : s.preset;
  $('#llm-url').value = s.baseUrl || '';
  $('#llm-model').value = s.model || '';
  $('#llm-key').placeholder = s.hasKey ? 'Saved — leave empty to keep it' : 'Not needed for local models';
  const sync = () => {
    const p = presets.find(x => x.id === $('#llm-preset').value);
    const off = p.provider === 'rules';
    for (const id of ['#llm-url', '#llm-model', '#llm-key', '#llm-list']) $(id).disabled = off;
    $('#llm-url').disabled = off || p.provider === 'anthropic';
    return p;
  };
  $('#llm-preset').onchange = () => {
    const p = sync();
    if (p.provider === 'openai' && p.id !== 'custom') $('#llm-url').value = p.baseUrl;
    if (p.model) $('#llm-model').value = p.model;
    if (p.provider !== 'rules') $('#llm-model').value = p.model || '';
  };
  sync();
  state.presets = presets;
}

function settingsBody() {
  const p = state.presets.find(x => x.id === $('#llm-preset').value);
  const key = $('#llm-key').value.trim();
  return { provider: p.provider, preset: p.id, baseUrl: $('#llm-url').value.trim(), model: $('#llm-model').value.trim(), ...(key ? { apiKey: key } : {}) };
}

async function saveModel() {
  const s = await api('/api/llm', settingsBody());
  $('#llm-key').value = '';
  renderSettings(s);
  $('#status-model').textContent = modelLabel(s);
  return s;
}

$('#llm-save').addEventListener('click', e => busy(e.target, $('#llm-out'), async () => {
  const s = await saveModel();
  $('#llm-out').replaceChildren(el('p', { class: 'hint' }, `Saved. World descriptions now go to ${modelLabel(s)}.`));
}));
$('#llm-test').addEventListener('click', e => busy(e.target, $('#llm-out'), async () => {
  const s = await saveModel();
  if (s.provider === 'rules') { $('#llm-out').replaceChildren(el('p', { class: 'hint' }, 'Built-in rules need no test.')); return; }
  const r = await api('/api/llm/test', {});
  $('#llm-out').replaceChildren(
    el('p', {}, badge(r.ok ? 'verified' : 'unsupported', r.ok ? 'verified' : 'unsupported'), ` ${r.source} answered in ${(r.ms / 1000).toFixed(1)} s.`),
    el('p', { class: 'muted' }, r.ok ? `Understood the test request: ${r.requirements.join('; ')}.` : `It answered, but not usefully: ${r.requirements.join('; ') || 'no requirements'}. A larger model may work better; the built-in parser is used as a fallback.`),
  );
}));
$('#llm-list').addEventListener('click', e => busy(e.target, null, async () => {
  const b = settingsBody();
  const { models } = await api('/api/llm/models', b);
  $('#llm-models').replaceChildren(...models.map(m => el('option', { value: m })));
  $('#llm-out').replaceChildren(el('p', { class: 'hint' }, models.length ? `Found ${models.length} models: ${models.slice(0, 12).join(', ')}${models.length > 12 ? '…' : ''}` : 'The endpoint listed no models.'));
  if (!$('#llm-model').value && models[0]) $('#llm-model').value = models[0];
}));
$('#llm-clear').addEventListener('click', e => busy(e.target, $('#llm-out'), async () => {
  const s = await api('/api/llm', { ...settingsBody(), apiKey: null });
  renderSettings(s);
  $('#llm-out').replaceChildren(el('p', { class: 'hint' }, 'Saved key removed.'));
}));

// ---------------------------------------------------------------- verification evidence
async function renderEvidence() {
  const { seeds, conversion, crosscheck, bedrock, extras, content, chunker } = await api('/api/verification');
  const box = $('#evidence');
  if (!seeds && !conversion) {
    box.replaceChildren(el('h2', {}, 'Checked against the real game'), el('p', { class: 'muted' }, 'No verification results yet. Run: node verify/run.js'));
    return;
  }
  const parts = [el('h2', {}, 'Checked against the real game'),
    el('p', { class: 'muted' }, 'Results from Mojang\'s official server for each version (run with node verify/run.js and node verify/convert-test.js).')];
  if (seeds) {
    const rows = seeds.worlds.map(w => {
      if (w.error) return el('tr', {}, el('td', {}, w.version), el('td', {}, w.seedInput), el('td', { colspan: 4, class: 'muted' }, `error: ${w.error.split('\n')[0]}`));
      const s = w.summary.structures, ok = (s.match || 0) + (s.match_search_order || 0), total = Object.values(s).reduce((a, b) => a + b, 0) - (s.both_none || 0);
      const b = w.summary.biomes, bt = Object.values(b).reduce((a, c) => a + c, 0);
      return el('tr', {}, el('td', {}, w.version), el('td', {}, w.seedInput),
        el('td', {}, `${ok}/${total}`, s.engine_false_positive ? el('div', { class: 'muted' }, `${s.engine_false_positive} predicted but not generated`) : '', s.engine_missed ? el('div', { class: 'muted' }, `${s.engine_missed} missed`) : ''),
        el('td', {}, `${b.match || 0}/${bt}`), el('td', {}, `${w.summary.spawnDistance} blocks`), el('td', {}, w.summary.seed === 'match' && w.summary.inspector === 'match' ? '✓' : '✗'));
    });
    parts.push(el('table', {}, el('thead', {}, el('tr', {}, ...['Version', 'Seed', 'Structures match', 'Biomes match', 'Spawn estimate off by', 'Seed + level.dat'].map(h => el('th', {}, h)))), el('tbody', {}, rows)));
    const fp = {};
    for (const w of seeds.worlds) for (const st of w.structures || []) if (st.result === 'engine_false_positive' || st.result === 'engine_missed') fp[st.type] = (fp[st.type] || 0) + 1;
    if (Object.keys(fp).length) parts.push(el('p', { class: 'hint' }, `Known engine errors by structure: ${Object.entries(fp).map(([k, n]) => `${k.replaceAll('_', ' ')} ${n}`).join(' · ')}. These are labelled approximate.`));
    if (seeds.datapack && !seeds.datapack.error) {
      const d = seeds.datapack;
      parts.push(el('p', {}, badge(d.enabled ? 'verified' : 'unsupported'), ` Structure datapack ${d.enabled ? 'loaded' : 'did not load'} in 1.21.3; ${(d.summary.match || 0) + (d.summary.match_search_order || 0)}/${d.structures.length} structure positions matched the engine's prediction with the same overrides.`));
    }
  }
  if (conversion) {
    parts.push(el('p', { class: 'verdict' }, 'World conversion'), el('table', {}, el('tbody', {}, conversion.cases.map(c => el('tr', {},
      el('td', {}, c.name), el('td', {}, badge(c.ok ? 'verified' : 'unsupported', c.ok ? 'verified' : 'unsupported')),
      el('td', { class: 'muted' }, c.error ? c.error.split('\n')[0] : (c.checks?.checks || []).filter(x => !x.pass).map(x => x.name).join('; ') || `${(c.checks?.checks || []).length} checks passed`))))));
  }
  if (bedrock) {
    const rows = bedrock.worlds.map(w => {
      const s = w.summary, ok = (s.match || 0) + (s.match_search_order || 0), total = Object.values(s).reduce((a, b) => a + b, 0) - (s.both_none || 0);
      return el('tr', {}, el('td', {}, `Bedrock ${bedrock.bedrockServer || ''}`), el('td', {}, w.seed), el('td', {}, `${ok}/${total} structure checks match`),
        el('td', { class: 'muted' }, Object.entries(s).filter(([k]) => !k.startsWith('match')).map(([k, n]) => `${n} ${k.replaceAll('_', ' ')}`).join(' · ')));
    });
    parts.push(el('p', { class: 'verdict' }, 'Bedrock seed search'), el('table', {}, el('tbody', {}, rows)));
  }
  if (extras) {
    parts.push(el('p', { class: 'verdict' }, 'Chest loot, ores and terrain height'), el('table', {}, el('tbody', {}, extras.versions.map(v => el('tr', {},
      el('td', {}, v.version),
      el('td', {}, `Loot: ${v.loot.itemMatches}/${v.loot.found} containers' items exact (found by loot seed; ${v.loot.structureNotGenerated ?? 0} predicted structures absent)`),
      el('td', {}, `Diamonds: ${Math.round((v.ores.recall ?? 0) * 100)}% of ${v.ores.realDiamondBlocks} real blocks predicted`),
      el('td', {}, `Height: ${Math.round(v.height.within1 / v.height.columns * 100)}% of ${v.height.columns} columns within 1 block`))))));
  }
  if (content) {
    parts.push(el('p', { class: 'verdict' }, 'Content Studio datapacks'), el('table', {}, el('tbody', {}, content.versions.map(v => el('tr', {},
      el('td', {}, v.version), el('td', {}, badge(!v.error && v.passed === v.checks && !v.loadErrors?.length ? 'verified' : 'unsupported', !v.error && v.passed === v.checks && !v.loadErrors?.length ? 'verified' : 'unsupported')),
      el('td', { class: 'muted' }, v.error || `${v.passed}/${v.checks} in-game checks, ${v.loadErrors.length} load errors`))))));
  }
  if (chunker) {
    parts.push(el('p', { class: 'verdict' }, 'Java ↔ Bedrock and older Java (Chunker)'), el('table', {}, el('tbody', {}, chunker.cases.map(c => el('tr', {},
      el('td', {}, c.name), el('td', {}, badge(c.ok ? 'verified' : 'unsupported', c.ok ? 'verified' : 'unsupported')),
      el('td', { class: 'muted' }, c.error ? c.error.split('\n')[0] : (c.checks?.checks || []).filter(x => !x.pass).map(x => x.name).join('; ') || `${(c.checks?.checks || []).length} checks passed`))))));
  }
  if (crosscheck) {
    const x = crosscheck;
    parts.push(el('p', { class: 'verdict' }, 'Cross-checked against other tools'),
      el('p', { class: 'muted' }, 'Independent cubiomes extensions (xpple/cubiomes, SeedForge) compared output by output; disagreements were settled with the official servers.'),
      el('table', {}, el('tbody', {},
        ...x.tables.map(t => el('tr', {}, el('td', {}, `Biome table ${t.version}`), el('td', {}, t.other),
          el('td', {}, t.sameShape ? (t.differingNodes ? `${t.differingNodes} of ${t.nodes[0]} nodes differ` : 'identical') : `different tree shape (${t.nodes[0]} vs ${t.nodes[1]} nodes)`))),
        ...x.biomes.map(b => el('tr', {}, el('td', {}, `Biomes ${b.version}`), el('td', {}, 'xpple/cubiomes'), el('td', {}, `${b.points.toLocaleString()} points, ${b.disagree} differ`))),
        ...['1.21.11', '26.3'].map(v => { const rows = x.structures.filter(s => s.version === v); const both = rows.reduce((n, s) => n + s.both, 0), diff = rows.reduce((n, s) => n + s.onlyMine + s.onlyOther, 0);
          return el('tr', {}, el('td', {}, `Structures ${v}`), el('td', {}, 'xpple/cubiomes'), el('td', {}, `${both.toLocaleString()} positions agree, ${diff} differ (${rows.length} types)`)); }))),
      el('ul', { class: 'notes ok' }, el('li', {}, x.arbitration.biomeDisagreements.note), el('li', {}, `Abandoned camps: ${x.arbitration.camps.adopted}; accuracy ${x.arbitration.camps.xppleFormula * 100}% vs ${x.arbitration.camps.previousChunkCentre * 100}% before.`), el('li', {}, x.arbitration.strongholds)));
  }
  box.replaceChildren(...parts);
}

// ---------------------------------------------------------------- compatibility
function renderCompat() {
  const c = state.catalog;
  const verIdx = id => c.versions.findIndex(v => v.id === id);
  const sinceLabel = id => c.versions.find(v => v.id === id)?.label || id;
  $('#compat-out').replaceChildren(
    el('div', { class: 'card' }, el('h2', {}, 'Editions'),
      el('table', {}, el('tbody', {}, Object.values(c.editions).map(e => el('tr', {}, el('td', {}, e.name), el('td', {}, badge(e.seedSearch)), el('td', { class: 'muted' }, e.note)))))),
    el('div', { class: 'card' }, el('h2', {}, 'Platforms'),
      el('table', {}, el('thead', {}, el('tr', {}, ...['Platform', 'Editions', 'Import custom worlds', 'Notes'].map(h => el('th', {}, h)))),
        el('tbody', {}, c.platforms.map(p => el('tr', {}, el('td', {}, p.name), el('td', {}, p.editions.join(', ')), el('td', {}, badge(p.worldImport)), el('td', { class: 'muted' }, p.note)))))),
    el('div', { class: 'card' }, el('h2', {}, 'Java versions in the seed engine'),
      el('table', {}, el('thead', {}, el('tr', {}, ...['Version', 'Generation era', 'Biomes & structures', 'Terrain shape'].map(h => el('th', {}, h)))),
        el('tbody', {}, c.versions.slice().reverse().map(v => el('tr', {}, el('td', {}, v.label), el('td', { class: 'muted' }, v.era), el('td', {}, badge(v.seedSearch)), el('td', {}, badge(v.terrain))))))),
    el('div', { class: 'card' }, el('h2', {}, 'Structures'),
      el('table', {}, el('thead', {}, el('tr', {}, ...['Structure', 'Dimension', 'Java since', 'Location accuracy'].map(h => el('th', {}, h)))),
        el('tbody', {}, c.structures.slice().sort((a, b) => verIdx(a.since) - verIdx(b.since)).map(s => el('tr', {}, el('td', {}, s.name), el('td', { class: 'muted' }, s.dim), el('td', {}, sinceLabel(s.since)), el('td', {}, badge(s.accuracy === 'exact' ? 'verified' : 'approximate'))))))),
    el('div', { class: 'card' }, el('h2', {}, 'Landforms'),
      el('table', {}, el('tbody', {}, c.landforms.map(l => el('tr', {}, el('td', {}, l.name), el('td', {}, badge(l.support)), el('td', { class: 'muted' }, l.note || '')))))),
  );
}

boot().catch(e => { $('#status').textContent = `Server error: ${e.message}`; });
