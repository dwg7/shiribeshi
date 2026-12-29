// hpxd.js — plain JS port of the CC0 hpxd decoder vendored in dwg7/yotei
// (vendor/plugin/dem.ts, copied from yuiseki/maplibre-gl-equaltiles, CC0-1.0).
// Arithmetic and rounding are kept exact: the encoder is closed-loop, so a
// small change in a parent spreads to every child.
//
// Inflated tile bytes: "HD", version, flags (bit0: mask follows), tol (u8),
// width (u16 LE), [v2: div (u8)], [mask width^2/8 bytes, low bit first,
// 1=valid], then one zigzag varint per valid pixel.

export async function inflateRaw(bytes) {
  const stream = new Blob([bytes]).stream()
    .pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export function parseHpxd(b) {
  if (!b || b.length < 7) throw new Error("hpxd: truncated header");
  if (b[0] !== 0x48 || b[1] !== 0x44) throw new Error("hpxd: bad magic");
  const version = b[2], flags = b[3], tol = b[4], width = b[5] | (b[6] << 8);
  if (version !== 1 && version !== 2)
    throw new Error(`hpxd: unknown version ${version}`);
  if (flags & ~1) throw new Error(`hpxd: unknown flags ${flags}`);
  if (width < 2 || (width & (width - 1)) !== 0)
    throw new Error(`hpxd: width ${width} not a power of two >= 2`);
  let p = 7, div = 1;
  if (version === 2) {
    if (p >= b.length) throw new Error("hpxd: truncated div");
    div = b[p++];
    if (div === 0) throw new Error("hpxd: zero div");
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
  return { version, tol, width, div, valid, q };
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
  const needQ = t.valid ? t.valid.reduce((a, b) => a + b, 0) : t.width * t.width;
  if (!t.q || t.q.length !== needQ)
    throw new Error(`hpxd: q length ${t.q?.length} != ${needQ}`);
  const n = t.width * t.width, out = new Float32Array(n);
  const step = (2 * t.tol + 1) / t.div;
  let k = 0;
  for (let i = 0; i < n; i++) {
    if (t.valid && !t.valid[i]) { out[i] = NaN; continue; }
    out[i] = (prediction ? prediction[i] : 0) + t.q[k++] * step;
  }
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
export function createDecoder({ read, rootOrder = 0, cacheTiles = 64,
                                ancestorCacheTiles = 256 } = {}) {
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
    if (!Number.isInteger(order) || order < rootOrder || order > 30)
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
      const rawP = read(face, order, ix, iy);
      const parentP = order > rootOrder
        ? heights(order - 1, ix >> 1, iy >> 1, face)
        : Promise.resolve(null);
      const [raw, parent] = await Promise.all([rawP, parentP]);
      if (!raw || (order > rootOrder && !parent)) return null;
      const t = parseHpxd(await inflateRaw(raw));
      if (order <= rootOrder) {
        const h = heightsOf(t, null);
        for (let i = 0; i < h.length; i++) if (Number.isNaN(h[i])) h[i] = 0;
        return { data: h, valid: t.valid, width: t.width, order };
      }
      if (parent.width !== t.width)
        throw new Error(`hpxd: width change ${parent.width} -> ${t.width}`);
      const child = (ix & 1) | ((iy & 1) << 1);
      const data = decodeChildHeights(t, parent.data, parent.valid, child);
      // Parent proved to be an ancestor: keep it longer.
      const pkey = `${face}/${order - 1}/${ix >> 1}/${iy >> 1}`;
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
