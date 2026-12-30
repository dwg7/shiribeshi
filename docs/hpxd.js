// hpxd.js — plain JS port of the CC0 hpxd decoder vendored in dwg7/yotei
// (vendor/plugin/dem.ts, copied from yuiseki/maplibre-gl-equaltiles, CC0-1.0).
// v3/v4 support (ancestor prediction with gap, range-coded residuals) is
// written from the equaltiles HPXD.md specification (CC BY 4.0), not copied
// from any implementation. Provisional home: the driver module belongs in
// ecu once its hatch lands; shiribeshi is data and site.
// Arithmetic and rounding are kept exact: the encoder is closed-loop, so a
// small change in a parent spreads to every child.
//
// Inflated tile bytes: "HD", version, flags (bit0: mask follows), tol (u8),
// width (u16 LE), [v2: div (u8)], [v3/v4: e (i8, height step 2^e m),
// gap (u8, orders up to the prediction ancestor)],
// [mask width^2/8 bytes, low bit first, 1=valid], then residuals:
// zigzag varints (v1-v3) or range-coded symbols (v4).

export async function inflateRaw(bytes) {
  const stream = new Blob([bytes]).stream()
    .pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export function parseHpxd(b) {
  if (!b || b.length < 7) throw new Error("hpxd: truncated header");
  if (b[0] !== 0x48 || b[1] !== 0x44) throw new Error("hpxd: bad magic");
  const version = b[2], flags = b[3], tol = b[4], width = b[5] | (b[6] << 8);
  if (version < 1 || version > 4)
    throw new Error(`hpxd: unknown version ${version}`);
  if (flags & ~1) throw new Error(`hpxd: unknown flags ${flags}`);
  if (width < 2 || (width & (width - 1)) !== 0)
    throw new Error(`hpxd: width ${width} not a power of two >= 2`);
  let p = 7, div = 1, unit = null, gap = 1;
  if (version === 2) {
    if (p >= b.length) throw new Error("hpxd: truncated div");
    div = b[p++];
    if (div === 0) throw new Error("hpxd: zero div");
  } else if (version >= 3) {
    if (p + 2 > b.length) throw new Error("hpxd: truncated e/gap");
    const e = (b[p] << 24) >> 24; gap = b[p + 1]; p += 2;
    if (e < -4 || e > 6) throw new Error(`hpxd: exponent ${e} out of range`);
    if (gap < 1 || gap > 4) throw new Error(`hpxd: gap ${gap} out of range`);
    unit = 2 ** e;
  }
  const n = width * width;
  let valid = null, count = n;
  if (flags & 1) {
    if (n % 8 !== 0) throw new Error("hpxd: masked width not multiple of 8 in area");
    const bytes = n >> 3;
    if (p + bytes > b.length) throw new Error("hpxd: truncated mask");
    valid = new Uint8Array(n); count = 0;
    for (let j = 0; j < bytes; j++) {
      const m = b[p + j];
      if (m === 0) continue;
      const base = j << 3;
      if (m === 0xff) {
        valid.fill(1, base, base + 8); count += 8; continue;
      }
      for (let bit = 0; bit < 8; bit++)
        if (m & (1 << bit)) { valid[base + bit] = 1; count++; }
    }
    p += bytes;
  }
  if (version === 4)
    return { version, tol, width, div, unit, gap, valid, q: null,
             rest: b.subarray(p) };
  const q = new Int32Array(count), len = b.length;
  for (let k = 0; k < count; k++) {
    if (p >= len) throw new Error("hpxd: truncated");
    let byte = b[p++];
    if (byte < 0x80) { q[k] = (byte >>> 1) ^ -(byte & 1); continue; }
    if (p >= len) throw new Error("hpxd: truncated");
    let byte2 = b[p++];
    if (byte2 < 0x80) {
      const v = (byte & 0x7f) | (byte2 << 7);
      q[k] = (v >>> 1) ^ -(v & 1); continue;
    }
    let v = (byte & 0x7f) | ((byte2 & 0x7f) << 7), shift = 14;
    do {
      if (p >= len) throw new Error("hpxd: truncated");
      byte = b[p++];
      v += (byte & 0x7f) * 2 ** shift;
      shift += 7;
      if (shift > 56) throw new Error("hpxd: varint too long");
    } while (byte & 0x80);
    if (v > 0xffffffff) throw new Error("hpxd: varint out of range");
    q[k] = v < 0x80000000 ? (v >>> 1) ^ -(v & 1)
      : v % 2 === 1 ? -(v + 1) / 2 : v / 2;
  }
  if (p !== b.length) throw new Error(`hpxd: ${b.length - p} bytes left over`);
  return { version, tol, width, div, unit, gap, valid, q };
}

// Prediction for child (col child&1, row child>>1): quadrant stretched 2x
// bilinearly (pixel centres aligned), rounded to step (0 = unrounded).
// Invalid/NaN parent sample makes the prediction 0.
export function predictChild(parent, W, child, step = 1, valid = null) {
  if (!Number.isInteger(child) || child < 0 || child > 3)
    throw new Error(`hpxd: child ${child} out of range`);
  if (!(step >= 0) || !Number.isFinite(step))
    throw new Error(`hpxd: step ${step} invalid`);
  if (!parent || parent.length !== W * W)
    throw new Error("hpxd: parent length mismatch");
  const out = new Float32Array(W * W);
  const ox = (child & 1) * (W >> 1), oy = (child >> 1) * (W >> 1);
  const W1 = W - 1;
  const C0 = new Int32Array(W), C1 = new Int32Array(W), FX = new Float64Array(W);
  for (let c = 0; c < W; c++) {
    let u = ox + c * 0.5 - 0.25;
    if (u < 0) u = 0; else if (u > W1) u = W1;
    const c0 = Math.floor(u);
    C0[c] = c0; C1[c] = c0 < W1 ? c0 + 1 : W1; FX[c] = u - c0;
  }
  const invStep = step > 0 ? 1 / step : 0;
  for (let r = 0; r < W; r++) {
    let v = oy + r * 0.5 - 0.25;
    if (v < 0) v = 0; else if (v > W1) v = W1;
    const r0 = Math.floor(v), r1 = r0 < W1 ? r0 + 1 : W1;
    const fy = v - r0, fy0 = 1 - fy;
    const row0 = r0 * W, row1 = r1 * W, outRow = r * W;
    for (let c = 0; c < W; c++) {
      const c0 = C0[c], c1 = C1[c];
      const i00 = row0 + c0, i01 = row0 + c1, i10 = row1 + c0, i11 = row1 + c1;
      if (valid && !(valid[i00] && valid[i01] && valid[i10] && valid[i11])) {
        out[outRow + c] = 0; continue;
      }
      const fx = FX[c], fx0 = 1 - fx;
      const h = (parent[i00] * fx0 + parent[i01] * fx) * fy0
              + (parent[i10] * fx0 + parent[i11] * fx) * fy;
      out[outRow + c] = h === h
        ? (step === 0 ? h : step === 1 ? Math.round(h)
           : Math.round(h * invStep) * step)
        : 0;
    }
  }
  return out;
}

// Fused child decode, reference semantics:
//  valid child:   round(prediction to 1/div; 0 if any parent sample
//                 invalid) + q * (2*tol+1)/div
//  invalid child: smooth unrounded parent value (fill), no q consumed
export function decodeChildHeights(t, parent, parentValid, child) {
  if (!Number.isInteger(child) || child < 0 || child > 3)
    throw new Error(`hpxd: child ${child} out of range`);
  if (!(t.div > 0)) throw new Error("hpxd: div invalid");
  const needQ = t.valid ? t.valid.reduce((a, b) => a + b, 0) : t.width * t.width;
  if (!t.q || t.q.length !== needQ)
    throw new Error(`hpxd: q length ${t.q?.length} != ${needQ}`);
  if (!parent || parent.length !== t.width * t.width)
    throw new Error("hpxd: parent length mismatch");
  const W = t.width, W1 = W - 1, halfW = W >> 1;
  const out = new Float32Array(W * W);
  const ox = (child & 1) * halfW, oy = (child >> 1) * halfW;
  const div = t.div, invDiv = 1 / div;
  const qStep = (2 * t.tol + 1) / div;
  const q = t.q, childValid = t.valid;
  let k = 0;
  const C0 = new Int32Array(W), C1 = new Int32Array(W), FX = new Float64Array(W);
  for (let c = 0; c < W; c++) {
    let u = ox + c * 0.5 - 0.25;
    if (u < 0) u = 0; else if (u > W1) u = W1;
    const c0 = u | 0;
    C0[c] = c0; C1[c] = c0 < W1 ? c0 + 1 : W1; FX[c] = u - c0;
  }
  for (let r = 0; r < W; r++) {
    let v = oy + r * 0.5 - 0.25;
    if (v < 0) v = 0; else if (v > W1) v = W1;
    const r0 = v | 0, r1 = r0 < W1 ? r0 + 1 : W1;
    const fy = v - r0, fy0 = 1 - fy;
    const row0 = r0 * W, row1 = r1 * W, outRow = r * W;
    for (let c = 0; c < W; c++) {
      const idx = outRow + c, c0 = C0[c], c1 = C1[c];
      const i00 = row0 + c0, i01 = row0 + c1, i10 = row1 + c0, i11 = row1 + c1;
      const fx = FX[c], fx0 = 1 - fx;
      const h = (parent[i00] * fx0 + parent[i01] * fx) * fy0
              + (parent[i10] * fx0 + parent[i11] * fx) * fy;
      if (childValid && !childValid[idx]) { out[idx] = h; continue; }
      const parentBad = parentValid &&
        !(parentValid[i00] && parentValid[i01] &&
          parentValid[i10] && parentValid[i11]);
      out[idx] = (parentBad ? 0
        : div === 1 ? Math.round(h) : Math.round(h * div) * invDiv)
        + q[k++] * qStep;
    }
  }
  return out;
}

export function heightsOf(t, prediction) {
  const n = t.width * t.width, out = new Float32Array(n);
  if (t.version === 4) {
    const rr = decodeV4Residuals(t);
    for (let i = 0; i < n; i++)
      out[i] = t.valid && !t.valid[i] ? NaN
        : (prediction ? prediction[i] : 0) + rr[i] * t.unit;
    return out;
  }
  const needQ = t.valid ? t.valid.reduce((a, b) => a + b, 0) : n;
  if (!t.q || t.q.length !== needQ)
    throw new Error(`hpxd: q length ${t.q?.length} != ${needQ}`);
  const step = t.version === 3 ? (2 * t.tol + 1) * t.unit
                               : (2 * t.tol + 1) / t.div;
  let k = 0;
  for (let i = 0; i < n; i++) {
    if (t.valid && !t.valid[i]) { out[i] = NaN; continue; }
    out[i] = (prediction ? prediction[i] : 0) + t.q[k++] * step;
  }
  return out;
}


// ---- hpxd v3/v4 (HPXD.md sections 5-7, implemented from the spec) ----
// Prediction from an ancestor gap orders up: sub-square sub (base-4
// digits, coarse first), stretched 2^gap bilinearly, weighted mean over
// valid samples when some are invalid; base rounded to unit.
export function predictAncestor(ancestor, ancestorValid, W, sub, gap, unit) {
  let ox = 0, oy = 0;
  for (let j = 0; j < gap; j++) {
    const q = (sub >> (2 * (gap - 1 - j))) & 3, w = W >> (j + 1);
    ox += (q & 1) * w; oy += (q >> 1) * w;
  }
  const S = 2 ** gap, W1 = W - 1;
  const base = new Float64Array(W * W), fill = new Float32Array(W * W);
  const validOut = new Uint8Array(W * W);
  const C0 = new Int32Array(W), C1 = new Int32Array(W), FX = new Float64Array(W);
  for (let c = 0; c < W; c++) {
    let u = ox + (c + 0.5) / S - 0.5;
    u = u < 0 ? 0 : u > W1 ? W1 : u;
    const c0 = Math.floor(u);
    C0[c] = c0; C1[c] = c0 < W1 ? c0 + 1 : W1; FX[c] = u - c0;
  }
  for (let r = 0; r < W; r++) {
    let v = oy + (r + 0.5) / S - 0.5;
    v = v < 0 ? 0 : v > W1 ? W1 : v;
    const r0 = Math.floor(v), r1 = r0 < W1 ? r0 + 1 : W1, fy = v - r0;
    for (let c = 0; c < W; c++) {
      const c0 = C0[c], c1 = C1[c], fx = FX[c];
      const idx = [r0 * W + c0, r0 * W + c1, r1 * W + c0, r1 * W + c1];
      const wts = [(1 - fx) * (1 - fy), fx * (1 - fy),
                   (1 - fx) * fy, fx * fy];
      let sum = 0, wsum = 0, all = true;
      for (let m = 0; m < 4; m++) {
        const ok = (!ancestorValid || ancestorValid[idx[m]]) &&
                   ancestor[idx[m]] === ancestor[idx[m]];
        if (ok) { sum += ancestor[idx[m]] * wts[m]; wsum += wts[m]; }
        else all = false;
      }
      const i = r * W + c;
      if (all) {
        const a = ancestor[idx[0]], b = ancestor[idx[1]];
        const cc = ancestor[idx[2]], d = ancestor[idx[3]];
        const t = a + (b - a) * fx, u2 = cc + (d - cc) * fx;
        const val = t + (u2 - t) * fy;
        fill[i] = val; base[i] = Math.round(val / unit); validOut[i] = 1;
      } else if (wsum > 1e-9) {
        const val = sum / wsum;
        fill[i] = val; base[i] = Math.round(val / unit); validOut[i] = 1;
      } else { fill[i] = 0; base[i] = 0; }
    }
  }
  return { base, fill, valid: validOut };
}

const V4T = [4, 10, 18, 30, 47, 70, 103, 150, 216, 310];
function v4Neighbours(rr, x, y, W) {
  const at = (dx, dy) => {
    const c = x + dx;
    return y < dy || c < 0 || c >= W ? NaN : rr[(y - dy) * W + c];
  };
  const or = (v, o) => v === v ? v : o;
  const up = at(0, 1);
  const A = or(or(at(-1, 0), up), 0), B = or(up, A);
  const C = or(at(-1, 1), A), D = or(at(1, 1), B);
  const AA = or(at(-2, 0), A), BB = or(at(0, 2), B), BD = or(at(1, 2), D);
  const dh = Math.abs(A - AA) + Math.abs(B - C) + Math.abs(B - D);
  const dv = Math.abs(A - C) + Math.abs(B - BB) + Math.abs(D - BD);
  let p;
  if (dv - dh > 80) p = A;
  else if (dh - dv > 80) p = B;
  else {
    p = (A + B) / 2 + (D - C) / 4;
    if (dv - dh > 32) p = (p + A) / 2;
    else if (dv - dh > 8) p = (3 * p + A) / 4;
    else if (dh - dv > 32) p = (p + B) / 2;
    else if (dh - dv > 8) p = (3 * p + B) / 4;
    p = Math.round(p);
  }
  const g = Math.abs(D - B) + Math.abs(B - C) + Math.abs(C - A);
  return [p, g];
}

// Version 4 residuals rr (height steps, NaN = invalid): context-modelled
// range coder, HPXD.md section 7.2/7.3.
export function decodeV4Residuals(t) {
  const W = t.width, n = W * W, step = 2 * t.tol + 1;
  const bytes = t.rest;
  if (!bytes || bytes.length < 4) throw new Error("hpxd: v4 truncated");
  const rr = new Float64Array(n).fill(NaN);
  const freq = Array.from({ length: 12 }, () => new Uint32Array(32).fill(1));
  const total = new Uint32Array(12).fill(32);
  let low = 0, range = 0xffffffff, pos = 4;
  let code = ((bytes[0] << 24) | (bytes[1] << 16) |
              (bytes[2] << 8) | bytes[3]) >>> 0;
  const TOP = 1 << 24, BOT = 1 << 16;
  function normalise() {
    for (;;) {
      if (((low ^ ((low + range) >>> 0)) >>> 0) >= TOP) {
        if (range >= BOT) break;
        range = (-low) & (BOT - 1);
      }
      low = (low << 8) >>> 0; range = (range << 8) >>> 0;
      code = ((code << 8) | (pos < bytes.length ? bytes[pos++] : 0)) >>> 0;
    }
  }
  function decodeSym(c) {
    range = Math.floor(range / total[c]);
    const f = Math.min(total[c] - 1,
                       Math.floor(((code - low) >>> 0) / range));
    let s = 0, cum = 0;
    while (cum + freq[c][s] <= f) { cum += freq[c][s]; s++; }
    low = (low + cum * range) >>> 0;
    range = (range * freq[c][s]) >>> 0;
    normalise();
    freq[c][s] += 24; total[c] += 24;
    if (total[c] > 65536) {
      let tot = 0;
      for (let i = 0; i < 32; i++) {
        freq[c][i] = Math.floor((freq[c][i] + 1) / 2); tot += freq[c][i];
      }
      total[c] = tot;
    }
    return s;
  }
  function decodeBit() {
    range = Math.floor(range / 2);
    const bit = Math.min(1, Math.floor(((code - low) >>> 0) / range));
    low = (low + bit * range) >>> 0;
    normalise();
    return bit;
  }
  for (let i = 0; i < n; i++) {
    if (t.valid && !t.valid[i]) continue;
    const [p, g] = v4Neighbours(rr, i % W, (i / W) | 0, W);
    let ctx = 0;
    if (g !== 0) {
      ctx = 1;
      for (const T of V4T) if (10 * g >= step * T) ctx++;
    }
    const s = decodeSym(ctx);
    let z = s;
    if (s === 31) {
      let zeros = 0;
      while (decodeBit() === 0) zeros++;
      let v = 1;
      for (let k = 0; k < zeros; k++) v = v * 2 + decodeBit();
      z = 30 + v;
    }
    const q = z % 2 === 0 ? z / 2 : -(z + 1) / 2;
    rr[i] = p + q * step;
  }
  return rr;
}

export function decodeAncestorHeights(t, ancestor, ancestorValid, sub) {
  const { base, fill } = predictAncestor(
    ancestor, ancestorValid, t.width, sub, t.gap, t.unit);
  const n = t.width * t.width, out = new Float32Array(n);
  const step = 2 * t.tol + 1;
  if (t.version === 4) {
    const rr = decodeV4Residuals(t);
    for (let i = 0; i < n; i++)
      out[i] = t.valid && !t.valid[i] ? fill[i]
                                       : (base[i] + rr[i]) * t.unit;
    return out;
  }
  let k = 0;
  for (let i = 0; i < n; i++)
    out[i] = t.valid && !t.valid[i] ? fill[i]
                                     : (base[i] + t.q[k++] * step) * t.unit;
  return out;
}

// Decoder with parent-first recursion.
// read(face, order, ix, iy) -> Promise<Uint8Array|null> of the compressed
// (deflate-raw) tile, or null when the bundle has nothing there.
// heights(order, ix, iy, face=1) -> Promise<{data, valid, width, order}|null>
// data is the fill grid (invalid pixels carry smooth parent values; root
// invalid pixels are 0), valid is Uint8Array|null (null = all valid).
// One promise per tile, shared by its four children. Ancestors are kept in
// a larger cache than leaves.
export function createDecoder({ read, rootOrder = 0, minOrder = null,
                                orderStep = 1, cacheTiles = 64,
                                ancestorCacheTiles = 256 } = {}) {
  if (minOrder === null) minOrder = rootOrder;
  if (typeof read !== "function") throw new Error("hpxd: read function required");
  if (!Number.isInteger(rootOrder) || rootOrder < 0 || rootOrder > 30)
    throw new Error(`hpxd: rootOrder ${rootOrder} out of range`);
  if (!Number.isInteger(cacheTiles) || cacheTiles < 1 ||
      !Number.isInteger(ancestorCacheTiles) || ancestorCacheTiles < 1)
    throw new Error("hpxd: cache limits must be positive integers");
  const cache = new Map();       // leaves + recent
  const ancestors = new Map();   // tiles that have been used as parents

  function touch(map, key, limit) {
    const v = map.get(key);
    if (v !== undefined) { map.delete(key); map.set(key, v); }
    while (map.size > limit) map.delete(map.keys().next().value);
    return v;
  }

  function heights(order, ix, iy, face = 1) {
    if (!Number.isInteger(face) || face < 0 || face > 11)
      throw new Error(`hpxd: face ${face} out of range`);
    if (!Number.isInteger(order) || order < minOrder || order > 30)
      throw new Error(`hpxd: order ${order} out of range`);
    const across = 2 ** order;
    if (!Number.isInteger(ix) || ix < 0 || ix >= across)
      throw new Error(`hpxd: ix ${ix} out of range for order ${order}`);
    if (!Number.isInteger(iy) || iy < 0 || iy >= across)
      throw new Error(`hpxd: iy ${iy} out of range for order ${order}`);
    const key = `${face}/${order}/${ix}/${iy}`;
    let hit = touch(ancestors, key, ancestorCacheTiles)
           ?? touch(cache, key, cacheTiles);
    if (hit) return hit;
    const p = (async () => {
      // Orders not held (orderStep > 1): stretch nearest held coarser.
      const held = order <= rootOrder ? order
        : rootOrder + Math.floor((order - rootOrder) / orderStep) * orderStep;
      if (held !== order) {
        const gap = order - held;
        const anc = await heights(held, ix >> gap, iy >> gap, face);
        if (!anc) return null;
        let sub = 0;
        for (let j = gap - 1; j >= 0; j--)
          sub = sub * 4 + ((ix >> j) & 1) + 2 * ((iy >> j) & 1);
        const pr = predictAncestor(anc.data, anc.valid, anc.width,
                                   sub, gap, 1);
        return { data: pr.fill, valid: pr.valid, width: anc.width,
                 order, stretched: true };
      }
      const raw = await read(face, order, ix, iy);
      if (!raw) {
        if (order <= rootOrder) return null;
        // Missing held tile: ancestor stretched is good enough (HPXD 4).
        const gap = orderStep;
        const anc = await heights(order - gap, ix >> gap, iy >> gap, face);
        if (!anc) return null;
        let sub = 0;
        for (let j = gap - 1; j >= 0; j--)
          sub = sub * 4 + ((ix >> j) & 1) + 2 * ((iy >> j) & 1);
        const pr = predictAncestor(anc.data, anc.valid, anc.width,
                                   sub, gap, 1);
        return { data: pr.fill, valid: pr.valid, width: anc.width,
                 order, stretched: true };
      }
      const t = parseHpxd(raw[0] === 0x48 && raw[1] === 0x44
        ? raw : await inflateRaw(raw));
      if (order <= rootOrder) {
        const h = heightsOf(t, null);
        for (let i = 0; i < h.length; i++) if (Number.isNaN(h[i])) h[i] = 0;
        return { data: h, valid: t.valid, width: t.width, order };
      }
      const gap = t.version >= 3 ? t.gap : 1;
      const parent = await heights(order - gap, ix >> gap, iy >> gap, face);
      if (!parent) return null;
      if (parent.width !== t.width)
        throw new Error(`hpxd: width change ${parent.width} -> ${t.width}`);
      let data;
      if (t.version >= 3) {
        let sub = 0;
        for (let j = gap - 1; j >= 0; j--)
          sub = sub * 4 + ((ix >> j) & 1) + 2 * ((iy >> j) & 1);
        data = decodeAncestorHeights(t, parent.data, parent.valid, sub);
      } else {
        const child = (ix & 1) | ((iy & 1) << 1);
        data = decodeChildHeights(t, parent.data, parent.valid, child);
      }
      // Parent proved to be an ancestor: keep it longer.
      const pkey = `${face}/${order - gap}/${ix >> gap}/${iy >> gap}`;
      const pp = cache.get(pkey) ?? ancestors.get(pkey);
      if (pp) { cache.delete(pkey); ancestors.set(pkey, pp);
                touch(ancestors, pkey, ancestorCacheTiles); }
      return { data, valid: t.valid, width: t.width, order };
    })();
    cache.set(key, p);
    // Do not cache failures or misses: a later call may retry. Only
    // delete if the entry is still this promise (eviction race).
    const evict = () => {
      if (cache.get(key) === p) cache.delete(key);
      if (ancestors.get(key) === p) ancestors.delete(key);
    };
    p.then((v) => { if (v === null) evict(); }, evict);
    while (cache.size > cacheTiles) cache.delete(cache.keys().next().value);
    return p;
  }

  return { heights,
           cacheSizes: () => ({ cache: cache.size, ancestors: ancestors.size }) };
}
