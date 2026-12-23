{
const $ = id => document.getElementById(id), REC = PARDIG.REC, DAY = 864e5, SP = 96;
const css = getComputedStyle;
const RAMP = ['#1d5a86', '#2f78aa', '#4b96c8', '#76b3dc', '#a6cfea', '#d3e8f6', '#ffffff'];
const LIM = [300, 1500];
const COLS = { lr: 3, nrt: 7, mrg: 11 }; // first column of each record in cells.json: mean, wet %, max, bytes
const PLACES = [['Athens', 37.98, 23.73], ['Thessaloniki', 40.64, 22.94], ['Patras', 38.25, 21.73], ['Heraklion', 35.34, 25.13], ['Larissa', 39.64, 22.42], ['Ioannina', 39.66, 20.85], ['Xanthi', 41.13, 24.89], ['Rhodes', 36.43, 28.22], ['Kalamata', 37.04, 22.11], ['Mytilene', 39.1, 26.55]];
let cells = [], byKey = new Map(), sel = new Set(), hist = [], cur = -1, outline = null, basins = [];
let S = { rec: 'lr', d0: '1999-01-01', d1: '2023-12-31', zone: 2, step: 15, fmt: 'nc', mx: false, dur: 6, sel: ['1280_237'], cur: '1280_237' };
let info = null, evYear = -1, busy = false, ready = null;

const ymd = t => new Date(t).toISOString().slice(0, 10);
const last = r => ymd(REC[r].t0 + (REC[r].nt / SP - 1) * DAY), first = r => ymd(REC[r].t0);
const step0 = d => (Date.parse(d + 'T00:00Z') - REC[S.rec].t0) / 9e5;
const zoneText = () => S.zone ? `Athens time (${PARDIG.zoneName(S.zone)})` : 'UTC';
const name = c => (c.j / 10 - 90).toFixed(1) + '°N ' + (c.i / 10).toFixed(1) + '°E';
const val = (c, k) => c.v[S.rec][k]; // 0 mean, 1 wet %, 2 max, 3 bytes
const size = b => b < 1e6 ? Math.max(1, Math.round(b / 1e3)) + ' KB' : (b / 1e6).toFixed(b < 1e7 ? 1 : 0) + ' MB';
const esc = s => String(s).replace(/[&<>"']/g, m => '&#' + m.charCodeAt(0) + ';');

// Limits of one file, to keep the traffic of this free site low. A copy that runs on one's own computer has none.
const OWN = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname), MOST = OWN ? { cells: Infinity, mb: Infinity } : { cells: 100, mb: 10 };

// ---------- worker ----------
let W = null, seq = 0; const wait = new Map();
try {
  W = new Worker('engine.js?v=e7c26934');
  W.onmessage = e => { const m = e.data, w = wait.get(m.id); if (!w) return; if (m.progress) { w.p && w.p(...m.progress); return; } wait.delete(m.id); m.error ? w.no(new Error(m.error)) : w.ok(m.ok); };
  W.onerror = () => { const all = [...wait.values()]; wait.clear(); W = null; all.forEach(w => local(w.type, w.arg, w.p).then(w.ok, w.no)); };
} catch { W = null; }
const local = (type, arg, p) => type === 'build' ? PARDIG.build(arg, p) : PARDIG.inspect(arg);
const ask = (type, arg, p) => W ? new Promise((ok, no) => { const id = ++seq; wait.set(id, { ok, no, p, type, arg }); W.postMessage({ id, type, arg }); }) : local(type, arg, p);
const pack = c => ({ j: c.j, i: c.i, k: c.k, mean: val(c, 0), max: val(c, 2) });

// ---------- map ----------
const cv = $('cv'), g = cv.getContext('2d'), KX = Math.cos(38.3 * Math.PI / 180);
let view = { x: 24.35, y: 38.27, s: 60 }, fit = 60, mode = 'add', drag = null, hover = -1;
const px = (lon, lat) => [cv.clientWidth / 2 + (lon - view.x) * KX * view.s, cv.clientHeight / 2 - (lat - view.y) * view.s];
const ll = (x, y) => [view.x + (x - cv.clientWidth / 2) / KX / view.s, view.y - (y - cv.clientHeight / 2) / view.s];
const mix = (a, b, t) => 'rgb(' + [1, 3, 5].map(k => Math.round(parseInt(a.slice(k, k + 2), 16) * (1 - t) + parseInt(b.slice(k, k + 2), 16) * t)).join() + ')';
const shade = v => { const t = Math.min(1, Math.max(0, (v - LIM[0]) / (LIM[1] - LIM[0]))) * (RAMP.length - 1), k = Math.min(RAMP.length - 2, Math.floor(t)); return mix(RAMP[k], RAMP[k + 1], t - k); };
function refit() { fit = Math.min(cv.clientWidth / (10.9 * KX), cv.clientHeight / 7.6); }
let queued = false; const draw = () => { if (!queued) { queued = true; requestAnimationFrame(paint); } };
function poly(rings) { g.beginPath(); for (const r of rings) { r.forEach((p, k) => { const q = px(p[0], p[1]); k ? g.lineTo(q[0], q[1]) : g.moveTo(q[0], q[1]); }); g.closePath(); } }
function paint() {
  queued = false; const w = cv.clientWidth, h = cv.clientHeight, d = devicePixelRatio || 1;
  if (cv.width !== Math.round(w * d) || cv.height !== Math.round(h * d)) { cv.width = Math.round(w * d); cv.height = Math.round(h * d); }
  g.setTransform(d, 0, 0, d, 0, 0); g.fillStyle = '#0a2f4a'; g.fillRect(0, 0, w, h);
  if (outline) { poly(outline.neighbours); g.fillStyle = '#17405c'; g.fill(); }
  const cw = .1 * KX * view.s, ch = .1 * view.s, gap = view.s > 90 ? 1 : .5;
  cells.forEach((c, m) => {
    const [x, y] = px(c.lon, c.lat); if (x < -cw || y < -ch || x > w + cw || y > h + ch) return;
    g.fillStyle = sel.has(m) ? '#ff8347' : c.col; g.fillRect(x - cw / 2 + gap / 2, y - ch / 2 + gap / 2, cw - gap, ch - gap);
  });
  if (outline) { poly(outline.greece); g.strokeStyle = '#062033'; g.lineWidth = view.s > 90 ? 1.4 : .8; g.stroke(); }
  for (const b of basins) { poly(b); g.strokeStyle = '#fff'; g.lineWidth = 2; g.stroke(); }
  for (const [m, col] of [[hover, '#fff'], [cur, '#ffd9c4']]) if (m >= 0) { const c = cells[m], [x, y] = px(c.lon, c.lat); g.strokeStyle = '#062033'; g.lineWidth = 4; g.strokeRect(x - cw / 2, y - ch / 2, cw, ch); g.strokeStyle = col; g.lineWidth = 2; g.strokeRect(x - cw / 2, y - ch / 2, cw, ch); }
  g.font = '600 14px Commissioner,sans-serif'; g.textBaseline = 'middle'; g.lineJoin = 'round';
  for (const [n, la, lo] of view.s < 50 ? PLACES.slice(0, 4) : PLACES) { const [x, y] = px(lo, la); g.strokeStyle = '#062033'; g.lineWidth = 4; g.strokeText(n, x + 7, y); g.fillStyle = '#fff'; g.fillText(n, x + 7, y); g.beginPath(); g.arc(x, y, 3, 0, 7); g.lineWidth = 2; g.stroke(); g.fill(); }
  if (drag && drag.box) { const { x0, y0, x1, y1 } = drag; g.fillStyle = mode === 'del' ? '#ffffff33' : '#ff834755'; g.strokeStyle = '#fff'; g.lineWidth = 1.5; g.fillRect(x0, y0, x1 - x0, y1 - y0); g.strokeRect(x0, y0, x1 - x0, y1 - y0); }
}
const at = (x, y) => { const [lo, la] = ll(x, y), m = byKey.get(Math.round((la + 90) * 10) + '_' + Math.round(lo * 10)); return m === undefined ? -1 : m; };
function zoom(f, x = cv.clientWidth / 2, y = cv.clientHeight / 2) {
  const p = ll(x, y); view.s = Math.min(fit * 14, Math.max(fit * .8, view.s * f)); const q = ll(x, y);
  view.x += p[0] - q[0]; view.y += p[1] - q[1]; clampView(); draw();
}
const clampView = () => { view.x = Math.min(30, Math.max(19, view.x)); view.y = Math.min(42, Math.max(34.6, view.y)); };
const touch = new Map(); let pinch = null;
cv.onpointerdown = e => {
  cv.setPointerCapture(e.pointerId); touch.set(e.pointerId, [e.offsetX, e.offsetY]);
  if (touch.size === 2) { drag = null; pinch = null; draw(); return; }
  drag = { x0: e.offsetX, y0: e.offsetY, x1: e.offsetX, y1: e.offsetY, vx: view.x, vy: view.y, box: false, pan: mode === 'pan' || e.button === 1 || e.button === 2 };
};
cv.oncontextmenu = e => e.preventDefault();
cv.onpointermove = e => {
  const x = e.offsetX, y = e.offsetY; if (touch.has(e.pointerId)) touch.set(e.pointerId, [x, y]);
  if (touch.size === 2) {
    const [a, b] = [...touch.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]), mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
    if (pinch) { view.x -= (mx - pinch.x) / KX / view.s; view.y += (my - pinch.y) / view.s; zoom(d / pinch.d, mx, my); } pinch = { d, x: mx, y: my }; return;
  }
  if (drag) {
    drag.x1 = x; drag.y1 = y; const far = Math.hypot(x - drag.x0, y - drag.y0) > 5; if (far) drag.moved = true;
    if (drag.pan) { view.x = drag.vx - (x - drag.x0) / KX / view.s; view.y = drag.vy + (y - drag.y0) / view.s; clampView(); } else if (drag.moved) drag.box = true;
    draw(); return;
  }
  const m = at(x, y); if (m !== hover) { hover = m; tip(); draw(); }
};
const up = e => {
  touch.delete(e.pointerId); if (touch.size < 2) pinch = null; const d = drag; drag = null; if (!d || e.type === 'pointercancel') { draw(); return; }
  if (d.pan && d.moved) { draw(); return; }
  if (d.box) {
    const [a, b] = ll(Math.min(d.x0, d.x1), Math.max(d.y0, d.y1)), [c, t] = ll(Math.max(d.x0, d.x1), Math.min(d.y0, d.y1));
    change(cells.map((q, m) => m).filter(m => { const q = cells[m]; return q.lon > a - .05 && q.lon < c + .05 && q.lat > b - .05 && q.lat < t + .05; }), mode === 'del'); return;
  }
  const m = at(d.x0, d.y0); if (m < 0) return;
  if (mode !== 'pan') change([m], mode === 'del' || sel.has(m)); look(m);
};
cv.onpointerup = up; cv.onpointercancel = up; cv.onpointerleave = () => { hover = -1; tip(); draw(); };
cv.addEventListener('wheel', e => { e.preventDefault(); zoom(Math.exp(-e.deltaY * .0015), e.offsetX, e.offsetY); }, { passive: false });
$('zin').onclick = () => zoom(1.6); $('zout').onclick = () => zoom(1 / 1.6); $('zfit').onclick = () => { view = { x: 24.35, y: 38.27, s: fit }; draw(); };
const narrow = matchMedia('(max-width:600px)');
$('modes').onclick = e => { const m = e.target.dataset.m; if (!m) return; mode = m; for (const b of $('modes').children) b.setAttribute('aria-pressed', b.dataset.m === m); cv.classList.toggle('pan', m === 'pan'); tip(); };
function tip() {
  $('tip').hidden = narrow.matches; // no hover on a phone, and the space is needed for the key
  $('tip').textContent = hover >= 0 ? name(cells[hover]) + ', ' + Math.round(val(cells[hover], 0)) + ' mm/yr' : { add: 'Click a cell, or drag a box', del: 'Click or drag to remove cells', pan: 'Drag to move, scroll to zoom' }[mode];
}

// ---------- selection ----------
const remember = () => { hist.push({ sel: [...sel], basins }); if (hist.length > 50) hist.shift(); };
function change(list, remove) {
  if (!list.length) return; remember();
  list.forEach(m => remove ? sel.delete(m) : sel.add(m)); refresh();
}
$('undo').onclick = () => { const h = hist.pop(); if (h) { sel = new Set(h.sel); basins = h.basins; refresh(); } };
$('clear').onclick = () => { remember(); sel = new Set(); basins = []; refresh(); };
const cellAt = (la, lo) => byKey.get(Math.round((la + 90) * 10) + '_' + Math.round(lo * 10)) ?? -1;
function pairs(s) { // "lat, lon" pairs; the order lon, lat is recognised because Greece lies at 34-42 N, 19-30 E
  const n = (s.match(/-?\d+(?:\.\d+)?/g) || []).map(Number), out = []; if (!n.length || n.length % 2) return [{ m: -1, t: s.trim() }];
  for (let k = 0; k < n.length; k += 2) { const [a, b] = n.slice(k, k + 2), m = a < 31 && b > 33 ? cellAt(b, a) : cellAt(a, b); out.push({ m, t: a + ', ' + b }); }
  return out;
}
function addPoints() {
  const t = $('pts').value.trim(); if (!t) return; const all = [];
  for (const s of t.split(/[;\n]+/)) {
    if (!s.trim()) continue; let p = pairs(s);
    if (p.some(x => x.m < 0)) { const q = pairs(s.replace(/(\d),(\d)/g, '$1.$2')); if (q.every(x => x.m >= 0)) p = q; else if (p.every(x => x.m < 0)) p = [{ m: -1, t: s.trim() }]; } // decimal commas
    all.push(...p);
  }
  const ok = all.filter(x => x.m >= 0).map(x => x.m), bad = all.filter(x => x.m < 0).map(x => x.t);
  if (ok.length) { change(ok); look(ok[ok.length - 1]); $('pts').value = bad.join('; '); }
  $('selmsg').textContent = (ok.length ? 'Added ' + ok.length + (ok.length > 1 ? ' points. ' : ' point. ') : '') + (bad.length ? 'No Greek land cell at ' + bad.join('; ') + '. Use decimal degrees, such as 37.97, 23.72.' : '');
}
$('addp').onclick = addPoints; $('pts').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); addPoints(); } };

// ---------- basin files ----------
$('basin').onclick = () => $('file').click();
$('file').onchange = async e => { const f = e.target.files[0]; e.target.value = ''; if (f) await basinFile(f); };
addEventListener('dragover', e => e.preventDefault()); // a file may be dropped anywhere on the page
addEventListener('drop', e => { e.preventDefault(); const f = e.dataTransfer && e.dataTransfer.files[0]; if (f) basinFile(f); });
async function basinFile(f) {
  try {
    const n = f.name.toLowerCase(); if (!/\.(zip|shp|kml|kmz|geojson|json)$/.test(n)) throw new Error('Use a shapefile (.zip or .shp), GeoJSON or KML.');
    const { polys, crs } = await readOutline(n, new Uint8Array(await f.arrayBuffer())), hit = touched(polys);
    if (!hit.length) throw new Error('The outline does not touch any Greek land cell. Check its coordinate system.');
    change(hit); const rings = polys.flat(); basins = [...basins, rings]; let a = 99, b = -99, c = 99, d = -99; for (const r of rings) for (const [x, y] of r) { a = Math.min(a, x); b = Math.max(b, x); c = Math.min(c, y); d = Math.max(d, y); }
    view = { x: (a + b) / 2, y: (c + d) / 2, s: Math.min(fit * 6, .7 * Math.min(cv.clientWidth / ((b - a) * KX + .01), cv.clientHeight / (d - c + .01))) }; clampView(); draw();
    $('selmsg').textContent = f.name + ' touches ' + hit.length + ' Greek land cells. ' + (crs ? 'Read as ' + crs + '. ' : '') + 'Parts of the basin outside Greece are not included.';
  } catch (err) { $('selmsg').textContent = err instanceof RangeError || err instanceof SyntaxError || err instanceof TypeError ? 'This file cannot be read. It may be damaged or of another type.' : err.message; }
}
async function unzip(u) {
  const v = new DataView(u.buffer, u.byteOffset, u.length), out = {}; let e = u.length - 22; while (e >= 0 && v.getUint32(e, true) !== 0x06054b50) e--; if (e < 0) throw new Error('This zip file cannot be read.');
  let p = v.getUint32(e + 16, true);
  for (let k = v.getUint16(e + 10, true); k--;) {
    const m = v.getUint16(p + 10, true), cs = v.getUint32(p + 20, true), nl = v.getUint16(p + 28, true), o = v.getUint32(p + 42, true), n = new TextDecoder().decode(u.subarray(p + 46, p + 46 + nl)).toLowerCase(), s = o + 30 + v.getUint16(o + 26, true) + v.getUint16(o + 28, true), b = u.subarray(s, s + cs);
    if (/\.(shp|prj|geojson|json|kml)$/.test(n) && !n.includes('__macosx')) out[n] = m ? new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer()) : b.slice();
    p += 46 + nl + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
  }
  return out;
}
async function readOutline(n, u, prj) { // {polys: [polygon: [ring: [[lon, lat], ...]]], crs: how projected coordinates were read}
  const text = () => new TextDecoder().decode(u);
  if (/\.(zip|kmz)$/.test(n)) { // the first layer that holds polygons
    const z = await unzip(u), names = Object.keys(z).filter(x => /\.(shp|kml|geojson|json)$/.test(x)); if (!names.length) throw new Error('The zip holds no .shp, .kml or .geojson file.');
    let fail; for (const k of names) { const q = z[k.replace(/shp$/, 'prj')]; try { return await readOutline(k, z[k], q && new TextDecoder().decode(q)); } catch (err) { fail = fail || err; } } throw fail;
  }
  let polys = [];
  if (n.endsWith('.shp')) {
    const v = new DataView(u.buffer, u.byteOffset, u.length); let p = 100; if (u.length < 100 || v.getInt32(0) !== 9994) throw new Error('This is not a shapefile.');
    while (p + 12 < u.length) {
      const len = v.getInt32(p + 4) * 2, s = p + 8, t = v.getInt32(s, true) % 10;
      if (t === 5) { const np = v.getInt32(s + 36, true), nt = v.getInt32(s + 40, true), P = Array.from({ length: np }, (_, k) => v.getInt32(s + 44 + 4 * k, true)).concat(nt), b = s + 44 + 4 * np, rings = []; for (let k = 0; k < np; k++) { const r = []; for (let m = P[k]; m < P[k + 1]; m++) r.push([v.getFloat64(b + 16 * m, true), v.getFloat64(b + 16 * m + 8, true)]); rings.push(r); } polys.push(rings); }
      p = s + len;
    }
  } else if (n.endsWith('.kml')) {
    const x = new DOMParser().parseFromString(text(), 'text/xml');
    for (const q of x.getElementsByTagNameNS('*', 'Polygon')) polys.push(Array.from(q.getElementsByTagNameNS('*', 'LinearRing'), c => { const e = c.getElementsByTagNameNS('*', 'coordinates')[0]; return (e ? e.textContent : '').trim().replace(/\s*,\s*/g, ',').split(/\s+/).map(s => s.split(',').map(Number).slice(0, 2)); }));
  } else {
    let o; try { o = JSON.parse(text()); } catch { throw new Error('This file is not valid GeoJSON.'); }
    prj = prj || (o.crs && JSON.stringify(o.crs)); const walk = q => { if (!q) return; if (q.features) q.features.forEach(walk); else if (q.geometry) walk(q.geometry); else if (q.geometries) q.geometries.forEach(walk); else if (q.type === 'Polygon') polys.push(q.coordinates); else if (q.type === 'MultiPolygon') polys.push(...q.coordinates); }; walk(o);
  }
  polys = polys.map(r => r.filter(q => q.length > 2)).filter(r => r.length); if (!polys.length) throw new Error('No polygon was found in this file.');
  const p = polys.flat(2); if (p.every(([x, y]) => Math.abs(x) <= 180 && Math.abs(y) <= 90)) return { polys, crs: '' };
  const utm = /UTM[_ ]zone[_ ](34|35)|EPSG[:"]*:?(?:326|258)(34|35)/i.exec(prj || ''), zone = utm && +(utm[1] || utm[2]), greek = /greek|ggrs|egsa|EPSG[:"]*:?2100\b/i.test(prj || '');
  if (prj && !zone && !greek || !zone && !p.every(([x, y]) => x > 0 && x < 1.2e6 && y > 3.7e6 && y < 4.75e6)) throw new Error('This coordinate system is not supported. Use degrees, EGSA87 or UTM 34/35N.');
  return { crs: zone ? 'UTM zone ' + zone + 'N' : 'EGSA87' + (prj ? '' : ', because the file does not name its coordinate system'), polys: polys.map(q => q.map(r => r.map(([x, y]) => zone ? tm(x, y, zone === 34 ? 21 : 27) : tm(x, y, 24, [-199.87, 74.79, 246.62])))) };
}
function tm(E, N, lon0, sh) { // inverse transverse Mercator on GRS80, then the EGSA87 shift to WGS84
  const a = 6378137, e2 = .00669438002290, ep = e2 / (1 - e2), k0 = .9996, D = Math.PI / 180, M = N / k0, mu = M / (a * (1 - e2 / 4 - 3 * e2 ** 2 / 64 - 5 * e2 ** 3 / 256)), e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
  const f = mu + (1.5 * e1 - 27 * e1 ** 3 / 32) * Math.sin(2 * mu) + (21 * e1 ** 2 / 16) * Math.sin(4 * mu) + 151 * e1 ** 3 / 96 * Math.sin(6 * mu), s = Math.sin(f), c = Math.cos(f), t = Math.tan(f), C = ep * c * c, T = t * t, n = a / Math.sqrt(1 - e2 * s * s), R = a * (1 - e2) / (1 - e2 * s * s) ** 1.5, d = (E - 5e5) / (n * k0);
  let la = f - n * t / R * (d * d / 2 - (5 + 3 * T + 10 * C - 4 * C * C - 9 * ep) * d ** 4 / 24), lo = lon0 * D + (d - (1 + 2 * T + C) * d ** 3 / 6 + (5 - 2 * C + 28 * T) * d ** 5 / 120) / c;
  if (sh) { const nn = a / Math.sqrt(1 - e2 * Math.sin(la) ** 2), x = nn * Math.cos(la) * Math.cos(lo) + sh[0], y = nn * Math.cos(la) * Math.sin(lo) + sh[1], z = nn * (1 - e2) * Math.sin(la) + sh[2], p = Math.hypot(x, y); lo = Math.atan2(y, x); la = Math.atan2(z, p * (1 - e2)); for (let k = 0; k < 4; k++) { const q = a / Math.sqrt(1 - e2 * Math.sin(la) ** 2); la = Math.atan2(z + e2 * q * Math.sin(la), p); } }
  return [lo / D, la / D];
}
function touched(polys) { // every cell that a polygon covers or that its boundary crosses; each polygon on its own, because basins can be nested
  const hit = new Set();
  for (const rings of polys) {
    let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
    for (const r of rings) r.forEach((p, k) => { // walk the edge from cell border to cell border
      const q = r[(k + 1) % r.length], a = p[0] * 10 + .5, b = (p[1] + 90) * 10 + .5, dx = q[0] * 10 + .5 - a, dy = (q[1] + 90) * 10 + .5 - b, t = [0, 1];
      x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]);
      for (const [o, d] of [[a, dx], [b, dy]]) if (d) for (let m = Math.ceil(Math.min(o, o + d)); m < Math.max(o, o + d); m++) t.push((m - o) / d);
      t.sort((u, v) => u - v);
      for (let m = 1; m < t.length; m++) { const f = (t[m] + t[m - 1]) / 2, c = byKey.get(Math.floor(b + f * dy) + '_' + Math.floor(a + f * dx)); if (c !== undefined) hit.add(c); }
    });
    cells.forEach((c, m) => {
      if (hit.has(m) || c.lon < x0 || c.lon > x1 || c.lat < y0 || c.lat > y1) return; let odd = false;
      for (const r of rings) for (let k = 0, l = r.length - 1; k < r.length; l = k++) { const [xa, ya] = r[k], [xb, yb] = r[l]; if (ya > c.lat !== yb > c.lat && c.lon < (xb - xa) * (c.lat - ya) / (yb - ya) + xa) odd = !odd; }
      if (odd) hit.add(m);
    });
  }
  return [...hit];
}

// ---------- form ----------
$('recs').innerHTML = Object.keys(REC).map(r => `<label><input type="radio" name="rec" value="${r}"><span>${esc(REC[r].name.replace('PARDIG-', '').replace('merged', 'Merged'))}<br><span style="font-size:13px">${first(r).slice(0, 4)}–${last(r).slice(0, 4)}</span></span></label>`).join('');
$('dur').innerHTML = PARDIG.DUR_NAME.map((n, k) => `<option value="${k}">${n.replace('min', ' min').replace('h', ' h')}</option>`).join('');
$('ramp').style.background = 'linear-gradient(90deg,' + RAMP.join() + ')'; $('k0').textContent = LIM[0] + ' mm'; $('k1').textContent = LIM[1] + ' mm or more';
const NOTES = { lr: 'Long record, a fixed archive made from ERA5 and older satellites. Best for statistics that need many years.', nrt: 'Near-real-time record from ECMWF HRES and geostationary satellites. Google updates it every 6 hours; this copy is fixed.',
  mrg: 'Experimental. One series: LR adjusted to NRT up to 1 January 2016, then NRT unchanged. Each time step carries its source. Not for trends, and less certain before 2007.' };
const joined = () => PARDIG.JOIN + PARDIG.lagOf(S.zone); // merged record: first step taken from NRT
function showForm() {
  for (const [n, v] of [['rec', S.rec], ['zone', S.zone], ['step', S.step], ['fmt', S.fmt]]) document.querySelector(`[name=${n}][value="${v}"]`).checked = true;
  for (const d of ['d0', 'd1']) { $(d).min = first(S.rec); $(d).max = last(S.rec); $(d).value = S[d]; } $('mx').checked = S.mx; $('dur').value = S.dur; $('recnote').textContent = NOTES[S.rec];
}
function setRec(r) {
  const whole = S.d0 === first(S.rec) && S.d1 === last(S.rec); S.rec = r;
  if (whole || S.d1 < first(r) || S.d0 > last(r)) { S.d0 = first(r); S.d1 = last(r); } else { if (S.d0 < first(r)) S.d0 = first(r); if (S.d1 > last(r)) S.d1 = last(r); }
  colour(); showForm(); if (cur >= 0) look(cur);
}
$('f').onchange = e => { const t = e.target; if (t.name === 'rec') setRec(t.value); else if (t.name === 'zone') { S.zone = +t.value; if (cur >= 0) look(cur); } else if (t.name === 'step') S.step = +t.value; else if (t.name === 'fmt') S.fmt = t.value; else if (t.id === 'mx') S.mx = t.checked; else if (t.id === 'd0' || t.id === 'd1') S[t.id] = t.value; else return; refresh(); };
$('full').onclick = () => { S.d0 = first(S.rec); S.d1 = last(S.rec); showForm(); refresh(); };
function colour() { cells.forEach(c => { c.col = shade(val(c, 0)); }); $('kper').textContent = first(S.rec).slice(0, 4) + '–' + (S.rec === 'lr' ? '2023' : '2025'); tip(); draw(); }
const FULL = { lr: 1.25, nrt: 1.25, mrg: 1 }; // the browser packs a part of LR or NRT less tightly than the stored blocks
function plan() {
  const n = sel.size; if (!n) return { why: 'Select at least one cell.' };
  if (n > MOST.cells) return { why: `A file from this page holds up to ${MOST.cells} cells, and ${n.toLocaleString('en')} are selected. Remove some, or use the app for larger areas.` };
  if (!(S.d0 >= first(S.rec) && S.d1 <= last(S.rec) && S.d0 <= S.d1)) return { why: `Choose dates between ${first(S.rec)} and ${last(S.rec)}, in order.` };
  const a = step0(S.d0), b = step0(S.d1) + SP, rows = (b - a) / (S.step / 15); let src = 0, wet = 0; sel.forEach(m => { src += val(cells[m], 3); wet += val(cells[m], 1) / 100; }); src *= (b - a) / REC[S.rec].nt;
  if (S.fmt === 'csv' && rows * n > 1e8) return { why: 'This is too much for one CSV. Use NetCDF, a longer time step, fewer cells or a shorter period.' };
  const nc = S.fmt === 'nc', whole = a === 0 && b === REC[S.rec].nt;
  const est = nc ? 14e3 + rows * .08 + src * ({ 15: whole ? 1 : FULL[S.rec], 60: .55, 1440: .11 }[S.step])
    : 2e3 + rows * (S.step === 1440 ? 2 : 2.4) + src * ({ 15: 2.05, 60: .72, 1440: .11 }[S.step]); // zipped
  if (est > MOST.mb * 1e6) return { why: `This file would be about ${Math.ceil(est / 1e5) / 10} MB, and files from this page stop at ${MOST.mb} MB. Choose ${nc ? '' : 'NetCDF, '}a longer time step, a shorter period or fewer cells, or use the app for larger areas.` };
  const y0 = +S.d0.slice(0, 4) + (S.d0.endsWith('-01-01') ? 0 : 1), y1 = +S.d1.slice(0, 4) - (S.d1.endsWith('-12-31') ? 0 : 1);
  return { a, b, est, note: S.mx && y1 < y0 ? 'The period holds no complete calendar year, so the table of annual maxima will be empty.' : '' };
}
const request = () => JSON.stringify([S.rec, S.d0, S.d1, S.zone, S.step, S.fmt, S.mx, S.sel]); // what the file depends on
function refresh() {
  const n = sel.size, p = plan();
  S.sel = n === cells.length ? 'all' : [...sel].map(m => cells[m].j + '_' + cells[m].i); S.cur = cur >= 0 ? cells[cur].j + '_' + cells[cur].i : null;
  if (ready && ready.key !== request()) ready = null; // a finished file stays valid while only the cell on view changes
  $('count').textContent = n ? n.toLocaleString('en') + (n > 1 ? ' cells selected' : ' cell selected') + (n > MOST.cells ? `, ${MOST.cells} at most` : '') : 'No cells selected'; $('undo').disabled = !hist.length; $('clear').disabled = !n;
  if (!busy && !ready) { $('save').disabled = !!p.why; $('save').textContent = p.why ? 'Save' : `Save about ${size(p.est)}`; if (saidFor !== request()) { saidFor = request(); $('msg').textContent = p.why || p.note || ''; } }
  try { localStorage.setItem('pardig-greece', JSON.stringify(S)); } catch {} draw();
}
let saidFor = ''; // the request that the message below the button belongs to
$('f').onsubmit = async e => {
  e.preventDefault(); if (busy) return; if (ready) return give(); const p = plan(); if (p.why) return;
  busy = true; $('save').disabled = true; $('bar').hidden = false; $('bar').firstChild.style.width = 0; $('msg').textContent = 'Preparing the file…';
  const one = cells[[...sel][0]], fn = `pardig_${S.rec}_${sel.size > 1 ? sel.size + 'cells' : one.lat.toFixed(1) + 'N_' + one.lon.toFixed(1) + 'E'}_${S.d0.replace(/-/g, '')}_${S.d1.replace(/-/g, '')}_${{ 15: '15min', 60: '1h', 1440: '1d' }[S.step]}_${S.zone ? 'athens' : 'utc'}`;
  const key = request();
  try {
    const blob = await ask('build', { rec: S.rec, cells: [...sel].map(m => pack(cells[m])), a: p.a, b: p.b, step: S.step, format: S.fmt, maxima: S.mx, name: fn, zone: S.zone }, (d, n) => { $('bar').firstChild.style.width = 100 * d / n + '%'; $('msg').textContent = `Preparing cell ${d} of ${n}…`; });
    busy = false; $('bar').hidden = true;
    if (key !== request()) { refresh(); $('msg').textContent = 'The selection changed while the file was being made. Press Save again.'; return; }
    ready = { blob, fn: fn + '.zip', key }; give();
  } catch (err) { busy = false; $('bar').hidden = true; refresh(); $('msg').textContent = 'The file could not be made: ' + err.message; }
};
function give() {
  const { blob, fn } = ready, a = document.createElement('a'); $('save').disabled = false; $('save').textContent = 'Save ' + size(blob.size);
  a.href = URL.createObjectURL(blob); a.download = fn; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 6e5);
  $('msg').textContent = `Your browser is saving ${fn} (${size(blob.size)}). Unzip it to get the data and a README.`;
}

// ---------- one cell ----------
let lookNo = 0;
async function look(m) {
  cur = m; const c = cells[m], me = ++lookNo; refresh(); $('ct').textContent = 'Cell ' + name(c); $('cs').textContent = 'Reading its ' + REC[S.rec].name + ' series…';
  try { const r = await ask('inspect', { rec: S.rec, cell: pack(c), zone: S.zone }); if (me !== lookNo) return; info = r; evYear = -1; showCell(); }
  catch (err) { if (me === lookNo) $('cs').textContent = err.message; }
}
function showCell() {
  const c = cells[cur], y = info.years;
  $('cs').textContent = `${REC[S.rec].name}, complete years ${y[0].year} to ${y[y.length - 1].year}, ${zoneText()}. ${S.rec === 'mrg' ? 'Years left of the line are adjusted LR, the others NRT. ' : ''}The orange bar is the storm shown beside it; click another year to see its storm.`;
  $('figs').innerHTML = [[Math.round(val(c, 0)) + ' mm', 'mean annual depth'], [val(c, 1).toFixed(1) + '%', 'of time steps are wet'], [(val(c, 2) / 100).toFixed(1) + ' mm/h', val(c, 2) >= 7490 ? 'highest rate, at the 75 mm/h cap' : 'highest rate']].map(([a, b]) => `<div><b>${a}</b><span class="small">${b}</span></div>`).join('');
  $('tb').innerHTML = '<tr><th>Year</th><th>Total</th>' + PARDIG.DUR_NAME.map(n => `<th>${n.replace('min', ' min').replace('h', ' h')}</th>`).join('') + '</tr>' + y.map(r => `<tr><td>${r.year}</td><td>${r.total.toFixed(0)}</td>${r.depth.map(v => `<td>${v.toFixed(1)}</td>`).join('')}</tr>`).join('');
  charts();
}
const nice = m => { const p = 10 ** Math.floor(Math.log10(m || 1)); return [1, 2, 2.5, 5, 10].map(k => k * p).find(k => m / k <= 4.2) || 10 * p; };
function frame(svg, max, unit, T = 22) {
  const w = svg.clientWidth, h = 230, L = 40, B = 24, st = nice(max), top = Math.max(st, Math.ceil(max / st) * st), Y = v => h - B - (h - B - T) * v / top; let o = '';
  for (let v = 0; v <= top + 1e-9; v += st) o += `<line class="g" x1="${L}" x2="${w}" y1="${Y(v)}" y2="${Y(v)}"/><text x="${L - 6}" y="${Y(v) + 4}" text-anchor="end">${+v.toFixed(2)}</text>`;
  return { w, h, L, B, T, Y, o: o + `<text x="0" y="11">${unit}</text>` };
}
function charts() {
  if (!info || !$('s1').clientWidth) return; const k = +$('dur').value, y = info.years, d = PARDIG.DUR[k], dn = PARDIG.DUR_NAME[k].replace('min', ' min').replace('h', ' h');
  let e = y.findIndex(r => r.year === evYear); if (e < 0) { e = 0; y.forEach((r, m) => { if (r.depth[k] > y[e].depth[k]) e = m; }); }
  const f = frame($('s1'), Math.max(...y.map(r => r.depth[k])), 'mm', S.rec === 'mrg' ? 34 : 22), bw = (f.w - f.L) / y.length, every = Math.ceil(44 / bw);
  $('c1s').textContent = k ? `Largest ${dn} depth in each year, from a window sliding in 15-min steps` : 'Largest 15-min depth in each year: the highest rate times 0.25 h';
  $('s1').innerHTML = f.o + y.map((r, m) => { const x = f.L + m * bw, t = f.Y(r.depth[k]); return `<rect class="b${m === e ? ' on' : ''}" x="${x + 1}" width="${Math.max(1, bw - 2)}" y="${t}" height="${f.h - f.B - t}" rx="${Math.min(3, bw / 4)}"/>${m % every ? '' : `<text x="${x + bw / 2}" y="${f.h - 6}" text-anchor="middle">${r.year}</text>`}${m === e ? `<text x="${Math.min(f.w - 24, Math.max(f.L + 20, x + bw / 2))}" y="${t - 5}" text-anchor="middle" style="fill:var(--ink);font-weight:600">${r.depth[k].toFixed(1)}</text>` : ''}<rect class="hit" data-y="${r.year}" x="${x}" width="${bw}" y="${f.T}" height="${f.h - f.B - f.T}"><title>${r.year}: ${r.depth[k].toFixed(1)} mm in ${dn}</title></rect>`; }).join('');
  if (S.rec === 'mrg') { const m = y.findIndex(r => r.year === 2016), x = f.L + m * bw; if (m > 0) $('s1').innerHTML += `<line class="cut" x1="${x}" x2="${x}" y1="4" y2="${f.h - f.B}"/><text x="${x - 6}" y="11" text-anchor="end">adjusted LR</text><text x="${x + 6}" y="11">NRT</text>`; }
  const R = y[e], pad = Math.max(12, Math.round(d * .25)), a = Math.max(0, R.end[k] - d - pad), b = Math.min(info.q.length, R.end[k] + pad), q = Array.from(info.q.subarray(a, b), v => Math.max(0, v) / 100), f2 = frame($('s2'), Math.max(...q, .1), 'mm/h'), w = (f2.w - f2.L) / q.length, T = s => new Date(REC[S.rec].t0 + s * 9e5), hm = s => T(s).toISOString().slice(11, 16), dm = s => T(s).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  let peak = R.end[k] - d; for (let s = peak; s < R.end[k]; s++) if (info.q[s] > info.q[peak]) peak = s;
  $('evt').textContent = 'Storm of ' + T(peak).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) + (S.rec === 'mrg' ? peak < joined() ? ', adjusted LR' : ', NRT' : ''); $('evs').textContent = `Rate every 15 min, ${zoneText()}. Orange marks the ${dn} with the most rain, ${R.depth[k].toFixed(1)} mm.`;
  const tk = [1, 2, 4, 8, 12, 24, 48, 96].find(s => s * w >= 76) || 96; let ax = ''; for (let s = Math.ceil(a / tk) * tk; s < b; s += tk) { const x = f2.L + (s - a) * w; if (x > f2.L + 14 && x < f2.w - 22) ax += `<text x="${x}" y="${f2.h - 6}" text-anchor="middle">${s % 96 ? hm(s) : dm(s)}</text>`; }
  const g2 = w > 5 ? 1.5 : 0.3;
  $('s2').innerHTML = f2.o + ax + q.map((v, m) => { const x = f2.L + m * w, t = f2.Y(v), on = a + m >= R.end[k] - d && a + m < R.end[k]; return (v ? `<rect class="b${on ? ' on' : ''}" x="${x}" width="${Math.max(.8, w - g2)}" y="${t}" height="${f2.h - f2.B - t}"/>` : '') + `<rect class="hit" style="cursor:default" x="${x}" width="${w}" y="${f2.T}" height="${f2.h - f2.B - f2.T}"><title>${dm(a + m)} ${hm(a + m)}: ${v.toFixed(2)} mm/h</title></rect>`; }).join('');
}
$('s1').onclick = e => { const y = e.target.dataset.y; if (y) { evYear = +y; charts(); } };
$('dur').onchange = () => { S.dur = +$('dur').value; refresh(); charts(); };

// ---------- start ----------
async function start() {
  try { Object.assign(S, JSON.parse(localStorage.getItem('pardig-greece') || '{}')); } catch {}
  if (!REC[S.rec]) S.rec = 'lr'; if (S.zone !== 0) S.zone = 2;
  if (!(S.d0 >= first(S.rec) && S.d1 <= last(S.rec))) { S.d0 = first(S.rec); S.d1 = last(S.rec); }
  showForm(); $('most').hidden = OWN;
  try {
    const get = u => fetch(u).then(r => { if (!r.ok) throw new Error('Could not load ' + u); return r.json(); }), [raw, o] = await Promise.all([get('cells.json'), get('outline.json')]); outline = o;
    cells = raw.map(r => ({ j: r[0], i: r[1], k: r[2], lat: r[0] / 10 - 90, lon: r[1] / 10, v: Object.fromEntries(Object.keys(REC).map(x => [x, r.slice(COLS[x], COLS[x] + 4)])) }));
    cells.forEach((c, m) => byKey.set(c.j + '_' + c.i, m));
  } catch (err) { $('tip').textContent = err.message + '. Reload the page.'; return; }
  sel = new Set(S.sel === 'all' ? cells.map((c, m) => m) : S.sel.map(k => byKey.get(k)).filter(m => m !== undefined));
  refit(); view.s = fit; const big = new ResizeObserver(() => { const z = view.s / fit; refit(); view.s = fit * z; draw(); }); big.observe(cv); let lw = 0; const rc = new ResizeObserver(() => { const w = $('s1').clientWidth; if (w !== lw) { lw = w; charts(); } }); rc.observe($('s1'));
  colour(); const m = byKey.get(S.cur); if (m !== undefined) look(m); else refresh(); if (document.fonts) document.fonts.ready.then(draw);
}
start();
}
