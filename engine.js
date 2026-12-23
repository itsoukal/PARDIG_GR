// PARDIG for Greece: reads the packed data and builds NetCDF-4 / CSV files.
// Runs as a Web Worker; the page can also load it as a plain script if workers are blocked.
//
// data/<lr | nrt | maps>_<latitude block>.bin: the bytes "PARDIG1\n", the number of cells n and of streams per cell m (uint32),
// then n pairs of grid indices (int32), n x m stream lengths (uint32), and the zlib streams, cell by cell. Numbers are little-endian.
//   Cell centres: latitude = first index / 10 - 90, longitude = second index / 10. A block has 5 x 5 cells.
//   lr, nrt: a stream holds 35,064 steps (365.25 days) as int16, in 0.01 mm/h, -1 = missing, or padding after the end:
//     first all low bytes, then all high bytes. That is an HDF5 shuffle + deflate chunk, so a full-period NetCDF needs no recompression.
//   maps: the quantile maps that turn LR into the first part of the merged record, one stream per cell (see quantileMaps).
const PARDIG = (() => {
  const CH = 35064, STEP_MS = 9e5, T0 = Date.UTC(1999, 0, 1);
  const REC = {
    lr: { name: 'PARDIG-LR', long: 'long record', t0: Date.UTC(1999, 0, 1), nt: 876576, caveat: 'the changing mix of satellites can shift the long record, so take care with trends' },
    nrt: { name: 'PARDIG-NRT', long: 'near-real-time record', t0: Date.UTC(2016, 0, 1), nt: 384864, caveat: 'NRT and LR use different input data, so do not join them without adjustment' },
    mrg: { name: 'PARDIG-merged', long: 'LR adjusted to NRT, then NRT', t0: Date.UTC(1999, 0, 1), nt: 980928, caveat: 'the merged record is a derived product, not one of Google\'s' },
  };
  const DAY = 96, J0 = 596064, J1 = J0 + 31; // merged record: steps of 2016-01-01 00:00, where the NRT file starts, and 07:45, its first value
  // Times: zone 0 is UTC and zone 2 is UTC+2 all year (Athens winter time). The stored steps count from 00:00 UTC. Everywhere else a step counts from
  // 00:00 of the chosen zone, so step s is the stored step s - lag. The first 2 h of a record are missing in UTC+2, and its last 2 h fall after the last whole day.
  const lagOf = zone => 4 * (zone || 0), zoneName = zone => zone ? 'UTC+' + zone : 'UTC';
  const DUR = [1, 2, 4, 8, 12, 24, 48, 96, 192]; // in 15-min steps
  const DUR_NAME = ['15min', '30min', '1h', '2h', '3h', '6h', '12h', '24h', '48h'];
  const enc = new TextEncoder();
  let base = '';

  // ---------- streams ----------
  const through = async (u8, stream) => new Uint8Array(await new Response(new Blob([u8]).stream().pipeThrough(stream)).arrayBuffer());
  const inflate = u8 => through(u8, new DecompressionStream('deflate'));
  const deflate = u8 => through(u8, new CompressionStream('deflate'));
  const deflateRaw = u8 => through(u8, new CompressionStream('deflate-raw'));

  function shuffle(typed) {
    const s = typed.BYTES_PER_ELEMENT, b = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength), n = typed.length, o = new Uint8Array(b.length);
    for (let k = 0; k < s; k++) for (let i = 0, p = k * n; i < n; i++) o[p + i] = b[i * s + k];
    return o;
  }

  // ---------- reading ----------
  const heads = new Map(), kept = new Map();
  async function bytes(file, from, to) { // asks the server only for bytes from..to-1
    for (let turn = 1; ; turn++) {
      let r = null;
      try {
        r = await fetch(base + 'data/' + file + '.bin', { headers: { Range: `bytes=${from}-${to - 1}` } });
        if (r.ok) { const u = new Uint8Array(await r.arrayBuffer()); return r.status === 206 ? u : u.slice(from, to); } // a server without ranges sends the whole file
      } catch { r = null; }
      if (turn === 4 || r && r.status !== 429 && r.status < 500) throw new Error(r ? `Could not load data file ${file} (${r.status})` : 'Could not load the data. Check the connection and try again.');
      await new Promise(ok => setTimeout(ok, 1000 * 2 ** (turn - 1)));
    }
  }
  function head(file) { // the table of a data file: row of each cell, its stream lengths and its first byte
    let h = heads.get(file);
    if (!h) {
      h = bytes(file, 0, 32768).then(u => {
        const v = new DataView(u.buffer), n = v.getUint32(8, true), m = v.getUint32(12, true), row = new Map(), len = [], at = [16 + 8 * n + 4 * n * m];
        for (let r = 0; r < n; r++) {
          row.set(v.getInt32(16 + 8 * r, true) + '_' + v.getInt32(20 + 8 * r, true), r);
          len.push(Array.from({ length: m }, (_, k) => v.getUint32(16 + 8 * n + 4 * (r * m + k), true)));
          at.push(len[r].reduce((x, y) => x + y, at[r]));
        }
        return { row, len, at };
      });
      h.catch(() => heads.delete(file));
      heads.set(file, h);
    }
    return h;
  }
  // cell = {j, i, k, span}: grid indices, row in its 5 x 5 block, and the first and last row wanted from that block.
  // The cells of a block lie next to each other in the file, so one request fetches all that are wanted.
  const keyOf = c => Math.floor(c.j / 5) + '_' + Math.floor(c.i / 5);
  async function streams(kind, c) { // the packed streams of one cell
    const file = kind + '_' + Math.floor(c.j / 5), h = await head(file), row = h.row.get(c.j + '_' + c.i), [x, y] = c.span || [c.k, c.k], first = h.at[row - c.k + x], end = h.at[row - c.k + y + 1];
    const key = file + ':' + first + '-' + end; let part = kept.get(key);
    if (part) kept.delete(key);
    else {
      part = bytes(file, first, end).then(u => { if (u.length !== end - first) throw new Error(`Data file ${file} is incomplete`); return u; });
      part.catch(() => kept.delete(key));
    }
    kept.set(key, part); // the last ones used stay in memory
    if (kept.size > 24) kept.delete(kept.keys().next().value);
    const u = await part; let p = h.at[row] - first;
    return h.len[row].map(l => u.slice(p, p += l));
  }
  const early = (rec, c, a, b) => { // request what a cell needs from step a to b
    for (const kind of rec !== 'mrg' ? [rec] : [...(a < J1 ? ['lr', 'maps'] : []), ...(b > J1 ? ['nrt'] : [])]) streams(kind, c).catch(() => {});
  };
  async function series(rec, c, a, b, lag = 0) { // int16 values of steps a..b-1; -1 before the start of the record
    if (!lag) return stored(rec, c, a, b);
    const out = new Int16Array(b - a).fill(-1), from = Math.max(a, lag);
    if (b > from) out.set(await stored(rec, c, from - lag, b - lag), from - a);
    return out;
  }
  async function stored(rec, c, a, b) { // int16 values of the stored steps a..b-1
    if (rec === 'mrg') { // the adjustment works on whole UTC days
      const day = Math.floor(a / DAY) * DAY, out = new Int16Array(b - a), [x, y] = await Promise.all([
        a < J1 ? adjusted(c, day, Math.min(Math.ceil(b / DAY) * DAY, J0 + DAY)) : null, b > J1 ? stored('nrt', c, Math.max(a, J1) - J0, b - J0) : null]);
      if (x) out.set(x.subarray(a - day, Math.min(b, J1) - day));
      if (y) out.set(y, Math.max(a, J1) - a);
      return out;
    }
    const st = await streams(rec, c), out = new Int16Array(b - a);
    const from = Math.floor(a / CH), to = Math.floor((b - 1) / CH);
    await Promise.all(st.slice(from, to + 1).map(async (s, m) => {
      const u = await inflate(s), t = (from + m) * CH;
      for (let x = Math.max(a, t), e = Math.min(b, t + CH); x < e; x++) out[x - a] = u[x - t] | (u[x - t + CH] << 8);
    }));
    return out;
  }
  // LR to NRT, day by day: map the rates, scale the day to its mapped depth, map the rates again, scale the day back.
  // The stream of a cell holds 12 maps: rate, daily depth and second-pass rate, each for DJF, MAM, JJA, SON. First come the 12 numbers of
  // nodes (uint16) and the 12 slopes beyond the last node (float64), then the steps between nodes, x then y of each map, in 0.002 mm/h
  // (rates) or 0.01 mm (daily depth), as uint16: first all low bytes, then all high bytes.
  async function quantileMaps(c) {
    const u = await inflate((await streams('maps', c))[0]), v = new DataView(u.buffer), half = (u.length - 120) / 2;
    let p = 120;
    return Array.from({ length: 12 }, (_, m) => {
      const n = v.getUint16(2 * m, true), slope = v.getFloat64(24 + 8 * m, true);
      const unit = m >> 2 === 1 ? 0.01 : 0.002, nodes = () => { const v = new Float64Array(n); for (let k = 0, s = 0; k < n; k++, p++) v[k] = (s += u[p] | u[p + half] << 8) * unit; return v; };
      const x = nodes(), y = nodes(), e = n - 1;
      return v => {
        if (v < x[0]) return y[0];
        if (v >= x[e]) return y[e] + slope * (v - x[e]);
        let lo = 0, hi = e;
        while (hi - lo > 1) { const k = lo + hi >> 1; if (x[k] <= v) lo = k; else hi = k; }
        return y[lo] + (y[hi] - y[lo]) * (v - x[lo]) / (x[hi] - x[lo]);
      };
    });
  }
  async function adjusted(c, a, b) { // int16, whole UTC days only
    const [q, map] = await Promise.all([stored('lr', c, a, b), quantileMaps(c)]), out = new Int16Array(q.length), r = new Float64Array(DAY);
    const depth = () => { let s = 0; for (let k = 0; k < DAY; k++) s += r[k]; return s * 0.25; };
    const scaleTo = d => { const s = depth(), f = s > 0 ? d / s : 0; for (let k = 0; k < DAY; k++) r[k] = Math.min(75, r[k] * f); };
    for (let t = 0; t < q.length; t += DAY) {
      for (let k = 0; k < DAY; k++) r[k] = q[t + k] / 100;
      const raw = depth();
      if (!raw) continue;
      const s = Math.floor((new Date(REC.lr.t0 + (a + t) * STEP_MS).getUTCMonth() + 1) % 12 / 3), mapRates = f => { for (let k = 0; k < DAY; k++) if (r[k] > 0) r[k] = Math.min(75, f(r[k])); };
      mapRates(map[s]); scaleTo(map[4 + s](raw));
      const first = depth();
      mapRates(map[8 + s]); scaleTo(first);
      for (let k = 0; k < DAY; k++) out[t + k] = Math.round(r[k] * 100);
    }
    return out;
  }
  const FLAG = [, 'LR_adjusted', 'NRT', 'both'], flag = (s, f) => s + f <= J1 ? 1 : s >= J1 ? 2 : 3; // source of the f stored steps from s on
  function aggregate(q, f) { // sums of f steps, units 0.0025 mm; missing if any step is missing
    const o = new Int32Array(q.length / f);
    for (let i = 0, p = 0; i < o.length; i++) { let s = 0, gap = false; for (let k = 0; k < f; k++) { const v = q[p++]; if (v < 0) gap = true; else s += v; } o[i] = gap ? -1 : s; }
    return o;
  }

  // Annual maxima by sliding window. A window belongs to the year in which it ends. Missing steps count as zero.
  function maxima(q, a, t0) {
    const b = a + q.length, P = new Float64Array(q.length + 1), years = [];
    for (let i = 0; i < q.length; i++) P[i + 1] = P[i] + (q[i] > 0 ? q[i] : 0);
    const y0 = new Date(t0 + a * STEP_MS).getUTCFullYear();
    for (let y = y0; ; y++) {
      const s = (Date.UTC(y, 0, 1) - t0) / STEP_MS, e = (Date.UTC(y + 1, 0, 1) - t0) / STEP_MS;
      if (e > b) break;
      if (s < a) continue;
      const depth = [], end = [];
      for (const d of DUR) {
        let best = -1, at = 0;
        for (let x = Math.max(s - a + 1, d); x <= e - a; x++) { const v = P[x] - P[x - d]; if (v > best) { best = v; at = x; } }
        depth.push(best * 0.0025); end.push(a + at);
      }
      years.push({ year: y, total: (P[e - a] - P[s - a]) * 0.0025, depth, end });
    }
    return years;
  }

  // ---------- HDF5 / NetCDF-4 ----------
  const UNDEF = 0xffffffffffffffffn;
  class Buf {
    constructor() { this.a = []; }
    u8(...v) { this.a.push(...v); return this; }
    u16(v) { return this.u8(v & 255, v >> 8 & 255); }
    u32(v) { return this.u8(v & 255, v >>> 8 & 255, v >>> 16 & 255, v >>> 24 & 255); }
    u64(v) { v = BigInt(v); for (let k = 0n; k < 8n; k++) this.a.push(Number(v >> 8n * k & 255n)); return this; }
    raw(b) { for (const x of b) this.a.push(x); return this; }
    pad(n = 8) { while (this.a.length % n) this.a.push(0); return this; }
    get out() { return new Uint8Array(this.a); }
  }
  const TYPES = {
    i1: { size: 1, dt: [0x10, 8, 0, 0, 1, 0, 0, 0, 0, 0, 8, 0], arr: Int8Array },
    i2: { size: 2, dt: [0x10, 8, 0, 0, 2, 0, 0, 0, 0, 0, 16, 0], arr: Int16Array },
    i4: { size: 4, dt: [0x10, 8, 0, 0, 4, 0, 0, 0, 0, 0, 32, 0], arr: Int32Array },
    f8: { size: 8, dt: [0x11, 0x20, 0x3f, 0, 8, 0, 0, 0, 0, 0, 64, 0, 52, 11, 0, 52, 0xff, 3, 0, 0], arr: Float64Array },
  };
  const strType = n => new Buf().u8(0x13, 0, 0, 0).u32(n).out;
  const REF = [0x17, 0, 0, 0, 8, 0, 0, 0];
  const space = dims => { const b = new Buf().u8(1, dims.length, 0, 0, 0, 0, 0, 0); dims.forEach(d => b.u64(d)); return b.out; };
  function attr(name, dt, sp, data) {
    const n = enc.encode(name + '\0');
    return [0x0c, new Buf().u8(1, 0).u16(n.length).u16(dt.length).u16(sp.length).raw(n).pad().raw(dt).pad().raw(sp).pad().raw(data).out];
  }
  const aStr = (name, s) => { const d = enc.encode(s + '\0'); return attr(name, strType(d.length), space([]), d); };
  const aNum = (name, type, v, scalar) => { const x = new TYPES[type].arr([].concat(v)); return attr(name, TYPES[type].dt, space(scalar ? [] : [x.length]), new Uint8Array(x.buffer)); };

  class H5 {
    constructor() { this.parts = [null]; this.pos = 96; }
    put(u8) { // 8-byte aligned; returns the address
      const at = this.pos, pad = (8 - u8.length % 8) % 8;
      this.parts.push(u8); if (pad) this.parts.push(new Uint8Array(pad));
      this.pos += u8.length + pad; return at;
    }
    header(msgs) {
      const b = new Buf();
      for (const [type, d] of msgs) { const l = d.length + 7 & ~7; b.u16(type).u16(l).u8(0, 0, 0, 0).raw(d).pad(); }
      const body = b.out;
      return this.put(new Buf().u8(1, 0).u16(msgs.length).u32(1).u32(body.length).u32(0).raw(body).out);
    }
    contiguous(type, dims, data, attrs) {
      const at = this.put(data);
      return this.header([[1, space(dims)], [3, Uint8Array.from(TYPES[type].dt)], [5, Uint8Array.of(2, 2, 2, 1, 0, 0, 0, 0)],
        [8, new Buf().u8(3, 1).u64(at).u64(data.length).out], ...attrs]);
    }
    // chunks: [{off: [..], at, size}] sorted by offset
    btree(chunks, chunkDims, dims) {
      const K = 32, rank = dims.length, keySize = 8 + 8 * (rank + 1), nodeSize = 24 + 2 * K * 8 + (2 * K + 1) * keySize;
      const key = (b, c) => { b.u32(c.size).u32(0); c.off.forEach(o => b.u64(o)); b.u64(0); };
      const after = { size: 0, off: dims.map((d, r) => Math.ceil(d / chunkDims[r]) * chunkDims[r]) };
      let level = 0, items = chunks.map(c => ({ c, at: c.at }));
      for (;;) {
        const next = [], cnt = Math.ceil(items.length / (2 * K)), first = this.pos;
        for (let m = 0; m < cnt; m++) {
          const it = items.slice(m * 2 * K, (m + 1) * 2 * K), b = new Buf().raw(enc.encode('TREE')).u8(1, level).u16(it.length);
          b.u64(m ? first + (m - 1) * nodeSize : UNDEF).u64(m < cnt - 1 ? first + (m + 1) * nodeSize : UNDEF);
          it.forEach(x => { key(b, x.c); b.u64(x.at); });
          key(b, m < cnt - 1 ? items[(m + 1) * 2 * K].c : after);
          const n = new Uint8Array(nodeSize); n.set(b.out);
          next.push({ c: it[0].c, at: this.put(n) });
        }
        if (cnt === 1) return next[0].at;
        items = next; level++;
      }
    }
    chunked(type, dims, chunkDims, chunks, fill, attrs) {
      const s = TYPES[type].size, bt = this.btree(chunks, chunkDims, dims);
      const lay = new Buf().u8(3, 2, dims.length + 1).u64(bt); chunkDims.forEach(d => lay.u32(d)); lay.u32(s);
      const fv = new Uint8Array(new TYPES[type].arr([fill]).buffer);
      return this.header([[1, space(dims)], [3, Uint8Array.from(TYPES[type].dt)], [5, new Buf().u8(2, 3, 2, 1).u32(s).raw(fv).out],
        [11, new Buf().u8(1, 2, 0, 0, 0, 0, 0, 0).u16(2).u16(0).u16(1).u16(1).u32(s).u32(0).u16(1).u16(0).u16(1).u16(1).u32(6).u32(0).out],
        [8, lay.out], ...attrs]);
    }
    dimensionList(addrs) { // variable-length object references, stored in a global heap
      const h = new Buf().raw(enc.encode('GCOL')).u8(1, 0, 0, 0).u64(4096);
      addrs.forEach((a, m) => h.u16(m + 1).u16(1).u32(0).u64(8).u64(a));
      h.u16(0).u16(0).u32(0).u64(4096 - h.a.length + 0);
      const g = new Uint8Array(4096); g.set(h.out);
      new DataView(g.buffer).setBigUint64(16 + addrs.length * 24 + 8, BigInt(4096 - 16 - addrs.length * 24), true);
      const at = this.put(g), d = new Buf();
      addrs.forEach((_, m) => d.u32(1).u64(at).u32(m + 1));
      return attr('DIMENSION_LIST', new Buf().u8(0x19, 0, 0, 0).u32(16).raw(REF).out, space([addrs.length]), d.out);
    }
    finish(links, attrs) { // links: {name: header address}
      const names = Object.keys(links).sort(), heap = new Buf().u64(0), off = {};
      names.forEach(n => { off[n] = heap.a.length; heap.raw(enc.encode(n + '\0')).pad(); });
      const hd = this.put(heap.out), hp = this.put(new Buf().raw(enc.encode('HEAP')).u32(0).u64(heap.a.length).u64(1).u64(hd).out);
      const sn = new Uint8Array(8 + 8 * 40), sb = new Buf().raw(enc.encode('SNOD')).u8(1, 0).u16(names.length);
      names.forEach(n => sb.u64(off[n]).u64(links[n]).u32(0).u32(0).u64(0).u64(0)); sn.set(sb.out);
      const sa = this.put(sn), tn = new Uint8Array(24 + 32 * 8 + 33 * 8);
      tn.set(new Buf().raw(enc.encode('TREE')).u8(0, 0).u16(1).u64(UNDEF).u64(UNDEF).u64(0).u64(sa).u64(off[names[names.length - 1]]).out);
      const bt = this.put(tn), root = this.header([[0x11, new Buf().u64(bt).u64(hp).out], ...attrs]);
      this.parts[0] = new Buf().u8(0x89, 0x48, 0x44, 0x46, 13, 10, 26, 10, 0, 0, 0, 0, 0, 8, 8, 0).u16(4).u16(16).u32(0)
        .u64(0).u64(UNDEF).u64(this.pos).u64(UNDEF).u64(0).u64(root).u32(1).u32(0).u64(bt).u64(hp).out;
      return this.parts;
    }
  }

  const LICENCE = 'PARDIG, Google DeepMind and Google Research, CC BY 4.0. Cite Shalev et al. (2026), PARDIG: Global Precipitation Estimates Learned from Sparse Satellite Observations, arXiv:2611.13941.';
  const MERGE = 'Before 2016-01-01 07:45 UTC the merged series is LR adjusted to NRT by quantile maps fitted on 2016-2023, per cell and season, for 15-min rates and daily depths together. From then on it is NRT, unchanged. '
    + 'On years not used for fitting, 15-min annual maxima remain about 13% below NRT and 24-h maxima about 5% above. LR is relatively drier before about 2007, which this does not correct, so treat 1999-2006 as lower confidence and do not use the merged series for trends.';
  const COPY = '2026-12-23: copied from the Zarr stores in gs://pardig_1 and rounded from float32 to 0.01 mm/h.';
  const iso = (o, s) => new Date(REC[o.rec].t0 + s * STEP_MS).toISOString();
  const WGS84 = 'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563,AUTHORITY["EPSG","7030"]],AUTHORITY["EPSG","6326"]],PRIMEM["Greenwich",0,AUTHORITY["EPSG","8901"]],UNIT["degree",0.0174532925199433,AUTHORITY["EPSG","9122"]],AXIS["Latitude",NORTH],AXIS["Longitude",EAST],AUTHORITY["EPSG","4326"]]';
  const NOTE = { // UTC stands for the chosen zone, see note()
    15: 'Instantaneous rate at the time stamp, not a 15-min total. Rates are capped at 75 mm/h in the source.',
    60: 'Hourly total from the four 15-min rates at :00, :15, :30 and :45, each taken to last 15 min. The time stamp is the start of the hour, UTC.',
    1440: 'Daily total from the 96 rates of the UTC day, each taken to last 15 min. The time stamp is the start of the day, UTC.',
  };
  const note = o => NOTE[o.step].replaceAll('UTC', zoneName(o.zone));
  const firstStep = o => o.step < 1440 ? Math.max(o.a, lagOf(o.zone)) : o.a; // 15-min and hourly files start at the first stored step

  async function netcdf(o, tick) {
    const { cells, b, step, rec } = o, lag = lagOf(o.zone), a = firstStep(o), R = REC[rec], f = step / 15, n = (b - a) / f, rate = f === 1, type = rate ? 'i2' : 'i4', ct = Math.min(CH, n), nct = Math.ceil(n / ct);
    const h = new H5(), js = cells.map(c => c.j), is = cells.map(c => c.i);
    const j1 = Math.max(...js), i0 = Math.min(...is), nj = j1 - Math.min(...js) + 1, ni = Math.max(...is) - i0 + 1; // rows run from north to south, as GDAL expects with a GeoTransform
    const whole = rec !== 'mrg' && rate && a === lag && b === R.nt, ch = [];
    const pack = (arr, m, T) => { const p = new T(ct).fill(-1); p.set(arr.subarray(m * ct, (m + 1) * ct)); return deflate(shuffle(p)); };
    for (const c of cells) {
      let z;
      if (whole) z = await streams(rec, c);
      else {
        const q = await series(rec, c, a, b, lag), v = rate ? q : aggregate(q, f);
        z = await Promise.all(Array.from({ length: nct }, (_, m) => pack(v, m, rate ? Int16Array : Int32Array)));
      }
      z.forEach((s, m) => ch.push({ off: [m * ct, j1 - c.j, c.i - i0], at: h.put(s), size: s.length }));
      if (o.maxima) o.maxima(c, await series(rec, c, o.a, b, lag));
      tick();
    }
    ch.sort((x, y) => x.off[0] - y.off[0] || x.off[1] - y.off[1] || x.off[2] - y.off[2]);
    const dimAttrs = (name, id, extra) => [aStr('CLASS', 'DIMENSION_SCALE'), aStr('NAME', name), aNum('_Netcdf4Dimid', 'i4', id, true), ...extra];
    const T = Int32Array.from({ length: n }, (_, k) => (a + k * f) * 15 + (R.t0 - T0) / 6e4), tc = [];
    for (let m = 0; m < nct; m++) { const s = await pack(T, m, Int32Array); tc.push({ off: [m * ct], at: h.put(s), size: s.length }); }
    const bytes = x => new Uint8Array(x.buffer);
    const time = h.chunked('i4', [n], [ct], tc, -1, dimAttrs('time', 0, [aStr('units', 'minutes since 1999-01-01 00:00:00' + (o.zone ? ` +0${o.zone}:00` : '')), aStr('calendar', 'proleptic_gregorian'), aStr('standard_name', 'time'), aStr('axis', 'T')]));
    const lat = h.contiguous('f8', [nj], bytes(Float64Array.from({ length: nj }, (_, k) => (j1 - k - 900) / 10)), dimAttrs('lat', 1, [aStr('units', 'degrees_north'), aStr('standard_name', 'latitude'), aStr('axis', 'Y')]));
    const lon = h.contiguous('f8', [ni], bytes(Float64Array.from({ length: ni }, (_, k) => (i0 + k) / 10)), dimAttrs('lon', 2, [aStr('units', 'degrees_east'), aStr('standard_name', 'longitude'), aStr('axis', 'X')]));
    const pr = h.chunked(type, [n, nj, ni], [ct, 1, 1], ch, -1, [h.dimensionList([time, lat, lon]), aNum('_Netcdf4Coordinates', 'i4', [0, 1, 2]), aNum('_FillValue', type, -1),
      aNum('scale_factor', 'f8', rate ? 0.01 : 0.0025), aNum('add_offset', 'f8', 0), aStr('units', rate ? 'mm h-1' : 'mm'), aStr('long_name', rate ? 'Precipitation rate' : step === 60 ? 'Hourly precipitation' : 'Daily precipitation'),
      aStr('grid_mapping', 'crs'), aStr('cell_methods', rate ? 'time: point' : 'time: sum'), aStr('comment', note(o))]);
    // GeoTransform lets GDAL (terra, QGIS) place a file that has a single row or column of cells
    const crs = h.contiguous('i4', [], bytes(Int32Array.of(0)), [aStr('grid_mapping_name', 'latitude_longitude'), aNum('semi_major_axis', 'f8', 6378137, true), aNum('inverse_flattening', 'f8', 298.257223563, true),
      aStr('spatial_ref', WGS84), aStr('GeoTransform', [(i0 - 0.5) / 10, 0.1, 0, (j1 - 899.5) / 10, 0, -0.1].join(' '))]);
    const vars = { time, lat, lon, crs, precipitation: pr };
    if (rec === 'mrg') { // the source is the same for every cell, so it is stored once per time step
      const F = Int8Array.from({ length: n }, (_, k) => flag(a + k * f - lag, f)), fc = [];
      for (let m = 0; m < nct; m++) { const s = await pack(F, m, Int8Array); fc.push({ off: [m * ct], at: h.put(s), size: s.length }); }
      vars.source_flag = h.chunked('i1', [n], [ct], fc, -1, [h.dimensionList([time]), aNum('_Netcdf4Coordinates', 'i4', [0]), aNum('_FillValue', 'i1', -1), aStr('long_name', 'Record that the values of this time step come from'),
        aNum('flag_values', 'i1', [1, 2, 3]), aStr('flag_meanings', FLAG.slice(1).join(' '))]);
    }
    return h.finish(vars, [aStr('Conventions', 'CF-1.8'), aStr('title', R.name + ' precipitation, selected cells in Greece'), aStr('source', LICENCE),
      aStr('license', 'CC BY 4.0'), aStr('comment', 'Values rounded to 0.01 mm/h from the original float32. Cells that were not selected are missing.'), aStr('history', COPY + (rec === 'mrg' ? ' ' + MERGE : ''))]);
  }

  // ---------- CSV ----------
  const label = c => ((c.j - 900) / 10).toFixed(1) + 'N_' + (c.i / 10).toFixed(1) + 'E';
  async function csv(o, tick) {
    const { cells, b, step, rec } = o, lag = lagOf(o.zone), a = firstStep(o), f = step / 15, n = (b - a) / f, cols = [], tag = rec === 'mrg' ? k => ',' + FLAG[flag(a + k * f - lag, f)] : () => '';
    for (const c of cells) { const q = await series(rec, c, o.a, b, lag), v = q.subarray(a - o.a); if (o.maxima) o.maxima(c, q); cols.push(f === 1 ? v : aggregate(v, f)); tick(); }
    const txt = f === 1 ? Array.from({ length: 7501 }, (_, k) => String(k / 100)) : null;
    const num = f === 1 ? v => v < 0 ? '' : txt[v] : v => v < 0 ? '' : v ? String(+(v * 0.0025).toFixed(4)) : '0';
    const order = cells.map((c, m) => m).sort((x, y) => cells[y].j - cells[x].j || cells[x].i - cells[y].i); // north to south, west to east
    let k = -1; const ROWS = 4096;
    return new ReadableStream({
      pull(ctl) {
        if (k < 0) { ctl.enqueue(enc.encode((o.zone ? `time_utc_plus_${o.zone},` : 'time_utc,') + (rec === 'mrg' ? 'source,' : '') + order.map(m => label(cells[m])).join(',') + '\n')); k = 0; return; }
        if (k >= n) { ctl.close(); return; }
        let s = '';
        for (const e = Math.min(n, k + ROWS); k < e; k++) {
          s += iso(o, a + k * f).slice(0, 16).replace('T', ' ') + tag(k);
          for (const m of order) s += ',' + num(cols[m][k]);
          s += '\n';
        }
        ctl.enqueue(enc.encode(s));
      }
    });
  }

  // ---------- ZIP ----------
  const CRC = Array.from({ length: 8 }, () => new Uint32Array(256));
  for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? c >>> 1 ^ 0xedb88320 : c >>> 1; CRC[0][i] = c; }
  for (let i = 0; i < 256; i++) for (let k = 1; k < 8; k++) CRC[k][i] = CRC[k - 1][i] >>> 8 ^ CRC[0][CRC[k - 1][i] & 255];
  function crc(b, c) { // c starts at ~0
    const [A, B, C, D, E, F, G, H] = CRC; let i = 0; const n = b.length - 7;
    for (; i < n; i += 8) { c ^= b[i] | b[i + 1] << 8 | b[i + 2] << 16 | b[i + 3] << 24; c = H[c & 255] ^ G[c >>> 8 & 255] ^ F[c >>> 16 & 255] ^ E[c >>> 24] ^ D[b[i + 4]] ^ C[b[i + 5]] ^ B[b[i + 6]] ^ A[b[i + 7]]; }
    for (; i < b.length; i++) c = A[(c ^ b[i]) & 255] ^ c >>> 8;
    return c;
  }
  async function zip(files) { // {name, parts} is stored, {name, text} or {name, stream} is deflated
    const out = [], dir = new Buf(); let pos = 0, now = new Date();
    const dt = now.getHours() << 11 | now.getMinutes() << 5 | now.getSeconds() >> 1, dd = now.getFullYear() - 1980 << 9 | now.getMonth() + 1 << 5 | now.getDate();
    for (const f of files) {
      let c = ~0, size = 0, csize = 0, body = [];
      if (f.parts) { for (const p of f.parts) { c = crc(p, c); size += p.length; } body = f.parts; csize = size; }
      else {
        const src = f.stream || new Blob([f.text]).stream();
        const rd = src.pipeThrough(new TransformStream({ transform(p, ctl) { c = crc(p, c); size += p.length; ctl.enqueue(p); } })).pipeThrough(new CompressionStream('deflate-raw')).getReader();
        for (;;) { const { done, value } = await rd.read(); if (done) break; body.push(value); csize += value.length; }
      }
      const nm = enc.encode(f.name), core = b => b.u16(20).u16(0x800).u16(f.parts ? 0 : 8).u16(dt).u16(dd).u32(~c).u32(csize).u32(size).u16(nm.length).u16(0);
      const lh = core(new Buf().u32(0x04034b50)).raw(nm).out;
      core(dir.u32(0x02014b50).u16(20)).u16(0).u16(0).u16(0).u32(0).u32(pos).raw(nm);
      out.push(lh); for (const p of body) out.push(p); pos += lh.length + csize;
    }
    const d = dir.out;
    out.push(d, new Buf().u32(0x06054b50).u16(0).u16(0).u16(files.length).u16(files.length).u32(d.length).u32(pos).u16(0).out);
    return new Blob(out, { type: 'application/zip' });
  }

  // o: {rec: 'lr' | 'nrt' | 'mrg', cells, a, b, step: 15 | 60 | 1440, format: 'nc' | 'csv', maxima: bool, name, zone: 0 | 2}; a and b are steps on whole days of the zone
  async function build(o, progress = () => {}) {
    const R = REC[o.rec], lag = lagOf(o.zone), Z = zoneName(o.zone), start = o.rec !== 'nrt' && lag && !o.a; // start: the missing first 2 h are part of the period
    const cells = [...o.cells].sort((x, y) => keyOf(x) < keyOf(y) ? -1 : keyOf(x) > keyOf(y) ? 1 : x.k - y.k), rows = new Map(), span = new Map();
    cells.forEach(c => { const s = span.get(keyOf(c)); if (s) s[1] = c.k; else span.set(keyOf(c), [c.k, c.k]); });
    cells.forEach(c => { c.span = span.get(keyOf(c)); });
    const firsts = cells.filter((c, m) => !m || keyOf(c) !== keyOf(cells[m - 1])), keys = firsts.map(keyOf);
    let done = 0;
    const ahead = () => { const at = done < cells.length ? keys.indexOf(keyOf(cells[done])) : keys.length; firsts.slice(at, at + 5).forEach(c => early(o.rec, c, Math.max(0, o.a - lag), o.b - lag)); };
    const tick = () => { progress(++done, cells.length); ahead(); };
    ahead();
    const mrg = o.rec === 'mrg', yearFlag = y => FLAG[flag((Date.UTC(y, 0, 1) - R.t0) / STEP_MS - lag, (Date.UTC(y + 1, 0, 1) - Date.UTC(y, 0, 1)) / STEP_MS)];
    const fixed = (v, d) => { const u = 400 / 10 ** d; return (Math.floor((Math.round(v * 400) + u / 2) / u) / 10 ** d).toFixed(d); }; // depths are multiples of 0.0025 mm, so this rounds exactly
    const mx = o.maxima ? (c, q) => rows.set(c, maxima(q, o.a, R.t0).map(y => [(c.j - 900) / 10, c.i / 10, y.year, ...(mrg ? [yearFlag(y.year)] : []), fixed(y.total, 1), ...y.depth.map(v => fixed(v, 2))].join(',') + '\n').join('')) : null;
    const listed = [...cells].sort((x, y) => y.j - x.j || x.i - y.i); // north to south, west to east
    const q = { ...o, cells, maxima: mx }, files = [];
    if (o.format === 'nc') files.push({ name: o.name + '.nc', parts: await netcdf(q, tick) });
    else files.push({ name: o.name + '.csv', stream: await csv(q, tick) });
    files.push({ name: 'cells.csv', text: 'lat,lon,mean_annual_mm,max_rate_mm_h\n' + listed.map(c => [(c.j - 900) / 10, c.i / 10, c.mean, c.max / 100].join(',') + '\n').join('') });
    if (mx) files.push({ name: 'annual_maxima_mm.csv', text: 'lat,lon,year,' + (mrg ? 'source,' : '') + 'annual_total,' + DUR_NAME.join(',') + '\n' + listed.map(c => rows.get(c)).join('') });
    files.push({ name: 'README.txt', text: [
      R.name + ' (' + R.long + ') precipitation for ' + cells.length + ' cell(s) in Greece', '',
      'Period: ' + iso(o, firstStep(o)).slice(0, 16) + ' to ' + iso(o, o.b - o.step / 15).slice(0, 16) + ' ' + Z + ' (time stamps' + (lag ? ', Athens winter time all year, without summer time)' : ')'),
      'Values: ' + (o.step === 15 ? 'mm/h. ' : 'mm. ') + note(o),
      'Missing values: ' + (o.format === 'nc' ? '_FillValue' : 'empty') + '. ' + (o.rec === 'nrt' ? `NRT starts at 2016-01-01 ${lag ? '09' : '07'}:45 ${Z} and this copy ends on 2026-12-22.` : start && o.step === 1440 ? `Only the first day, because the record starts at 1999-01-01 02:00 ${Z}.` : 'There are none in this record.'),
      ...(mrg ? ['', MERGE, 'Source of each value: ' + (o.format === 'nc' ? 'variable source_flag, 1 = LR_adjusted, 2 = NRT, 3 = both' : 'column source, LR_adjusted, NRT or both') + '. "both" marks a total or a year that spans the change on 2016-01-01.', ''] : []),
      'Grid: 0.1 degree. lat and lon are the cell centres. cells.csv gives the mean annual depth over the complete years of the record' + (lag ? ', here years in UTC.' : '.'),
      'Rounding: 0.01 mm/h, applied to the original float32 rates' + (mrg ? ', and again after the adjustment.' : '.'),
      ...(mx ? ['Annual maxima: depths in mm from sliding windows over the 15-min rates, for complete calendar years (' + Z + '). A window counts in the year in which it ends. The 15-min depth is one rate times 0.25 h. Missing steps count as zero' + (start ? ', here the first 2 h of 1999.' : '.')] : []), '',
      ...(o.format === 'nc' ? ['In R:', '  library(ncdf4); d <- nc_open("' + o.name + '.nc")', '  p <- ncvar_get(d, "precipitation")  # for several cells: lon, lat, time', '  t <- as.POSIXct("1999-01-01", tz = "' + (lag ? `Etc/GMT-${o.zone}` : 'UTC') + '") + 60 * ncvar_get(d, "time")' + (lag ? `  # R writes ${Z} as Etc/GMT-${o.zone}` : ''),
        ...(lag ? ['The time units in the file carry the offset +0' + o.zone + ':00. terra and CDO show ' + Z + '; xarray and stars convert the times to UTC.'] : []),
        'terra makes a layer of every time step, so use it for daily files or short periods.', ''] : []),
      'Limits stated by Google: experimental product; rates capped at 75 mm/h, which can clip convective peaks; weaker skill over high mountains; ' + R.caveat + '.', '',
      LICENCE, 'https://developers.google.com/weathernext/guides/pardig', 'The values were rounded and repackaged' + (mrg ? ', and LR was adjusted to NRT' : '') + '; Google does not endorse this version.', ''].join('\r\n') });
    return zip(files);
  }
  async function inspect({ rec, cell, zone }) {
    const q = await series(rec, cell, 0, REC[rec].nt, lagOf(zone));
    return { years: maxima(q, 0, REC[rec].t0), q };
  }
  return { REC, JOIN: J1, STEP_MS, DUR, DUR_NAME, lagOf, zoneName, build, inspect, series, setBase: b => { base = b; } };
})();

if (typeof importScripts === 'function') {
  onmessage = async e => {
    const { id, type, arg } = e.data;
    try {
      if (type === 'build') postMessage({ id, ok: await PARDIG.build(arg, (d, n) => postMessage({ id, progress: [d, n] })) });
      else { const r = await PARDIG.inspect(arg); postMessage({ id, ok: r }, [r.q.buffer]); }
    } catch (err) { postMessage({ id, error: String(err && err.message || err) }); }
  };
}
if (typeof module !== 'undefined') module.exports = PARDIG;
