// Relief tile scheduling + byte-bounded LRU caches (slice12, local copy).
// Slice12: two hatch modes share the GPU-free halo grid cache -- 'rrim'
// (redequal texture) and 'tint' (yotei hypsometric tint texture, CC0).
// Texture cache keys carry the mode; toggling keeps the old mode's
// textures shown (stale) until the new mode's are ready, so no blank.
// Contract unchanged: elevation module knows no GPU and returns a halo
// grid; ecu rendering side owns texture/FBO; redequal once per tile,
// never per frame. Cache key: order,face,ix,iy,bucket,neighbourMask.
// Old bucket texture stays on screen until the new bucket is ready.
// Provenance: hpxd CC0 (yotei vendor/plugin/dem.ts); no GPL code copied.
import { elevationGrid } from './elevation-grid.js';
import { reliefTexture } from './relief-texture.js';
import { tintTexture } from './tint-texture.js';
import { radiusForScale } from './relief-grid.js';

export class ByteLRU {
  constructor(limitBytes, onEvict = () => {}) {
    this.limit = limitBytes; this.onEvict = onEvict;
    this.map = new Map(); this.bytes = 0;
    this.hits = 0; this.misses = 0; this.evictions = 0; this.peakBytes = 0;
  }
  get(key) {
    const e = this.map.get(key);
    if (!e) { this.misses++; return null; }
    this.hits++; this.map.delete(key); this.map.set(key, e); return e.value;
  }
  peek(key) { return this.map.get(key)?.value ?? null; }
  set(key, value, bytes) {
    const old = this.map.get(key);
    if (old) { this.bytes -= old.bytes; this.map.delete(key); }
    this.map.set(key, { value, bytes }); this.bytes += bytes;
    while (this.bytes > this.limit && this.map.size > 1) {
      const [k, e] = this.map.entries().next().value;
      if (k === key) break;
      this.map.delete(k); this.bytes -= e.bytes; this.evictions++;
      this.onEvict(k, e.value);
    }
    this.peakBytes = Math.max(this.peakBytes, this.bytes);
  }
  delete(key) { const e = this.map.get(key); if (e) { this.map.delete(key); this.bytes -= e.bytes; } }
  clear(dispose = false) {
    if (dispose) for (const [k, e] of this.map) this.onEvict(k, e.value);
    this.map.clear(); this.bytes = 0;
  }
  stats() { return { entries: this.map.size, bytes: this.bytes, peakBytes: this.peakBytes,
    limitBytes: this.limit, overLimit: this.bytes > this.limit,
    hits: this.hits, misses: this.misses, evictions: this.evictions }; }
}

export const reliefKey = (t, bucket, neighbourMask = '*') =>
  `${t.order}/${t.face ?? 1}/${t.ix}/${t.iy}/b${bucket}/n${neighbourMask}`;
const tileId = t => `${t.order}/${t.face ?? 1}/${t.ix}/${t.iy}`;

export function createReliefScheduler({ gl, driver, budgetMs = 8, mode = 'rrim',
    gridByteLimit = 32 * 1024 * 1024, textureByteLimit = 64 * 1024 * 1024,
    attribution = 'Elevation: GSI / Copernicus DEM via dwg7/yotei (hpxd); ' +
      'Red Relief Image Map method by Tatsuro Chiba, Asia Air Survey (own implementation); ' +
      'hypsometric tint scheme from dwg7/yotei (CC0); Survey Act approval pending' } = {}) {
  if (!['rrim', 'tint'].includes(mode)) throw new Error(`relief: mode ${mode} unknown`);
  const grids = new ByteLRU(gridByteLimit);
  // Slice13 fix (found fullscreen): evicting a texture that is still
  // shown deleted a GL object the hatch then bound every frame
  // (INVALID_OPERATION bindTexture). Defer deletion until the entry
  // leaves `shown`; flushDeferred runs at the end of pump().
  const deferredDelete = [];
  const textures = new ByteLRU(textureByteLimit, (k, v) => {
    if (!v.texture) return;
    if ([...shown.values()].includes(v)) deferredDelete.push(v);
    else gl.deleteTexture(v.texture);
  });
  function flushDeferred() {
    for (let i = deferredDelete.length - 1; i >= 0; i--) {
      if ([...shown.values()].includes(deferredDelete[i])) continue;
      gl.deleteTexture(deferredDelete[i].texture);
      deferredDelete.splice(i, 1);
    }
  }
  const queue = []; const queued = new Set();
  const wanted = new Map();   // tileId -> request (latest bucket)
  const shown = new Map();    // tileId -> texture entry currently displayable
  let requests = 0, rendered = 0, renderedOrders = {}, requestedOrders = {}, staleServed = 0, contextLosses = 0, rebuilds = 0;
  const renderedByMode = { rrim: 0, tint: 0 }; let lastTint = null, tintCalls = 0;
  let lastGlError = 0, stateDiffs = [];
  const missing = new Set(); let missingTiles = 0, droppedStaleJobs = 0, tileErrors = [];
  const attempts = new Map(); let retriedJobs = 0, prefetchedJobs = 0;
  const prefetchWanted = new Map(); // tileId -> req, low priority, cache-only

  function request(tiles) { wanted.clear(); prefetchWanted.clear(); // new view replaces wanted set; shown old tiles stay while pending (pan/zoom no blank)
    for (const t of tiles) {
      if ((t.face ?? 1) !== 1) continue; // M4: skip that tile only (v1 face 1)
      const bucket = radiusForScale(t.scaleDenominator, t.order).bucket;
      const req = { ...t, face: 1, bucket, mode };
      (req.prefetch ? prefetchWanted : wanted).set(tileId(req), req); requests++; requestedOrders[req.order]=(requestedOrders[req.order]||0)+1;
      const keyPrefix = `${mode}/` + reliefKey(req, bucket, '');
      const ready = [...textures.map.entries()]
        .find(([k]) => k.startsWith(keyPrefix));
      if (ready) { textures.get(ready[0]); if (!req.prefetch) shown.set(tileId(req), ready[1].value); continue; }
      if (missing.has(tileId(req))) continue; // M5: known missing, do not requeue
      if (req.prefetch && textures.bytes > 0.85 * textures.limit) continue; // prefetch must not evict shown tiles
      const qk = `${mode}/` + reliefKey(req, bucket);
      if (!queued.has(qk)) { queued.add(qk); queue.push(req); if (req.prefetch) prefetchedJobs++; }
    }
    // H2: drop queued jobs no longer wanted (old bucket/order/mode),
    // so current high-order tiles are not stuck behind stale work.
    for (let i = queue.length - 1; i >= 0; i--) {
      const q = queue[i], w = wanted.get(tileId(q)) ?? prefetchWanted.get(tileId(q));
      if (!w || w.bucket !== q.bucket || w.mode !== q.mode) {
        queued.delete(`${q.mode}/` + reliefKey(q, q.bucket));
        queue.splice(i, 1); droppedStaleJobs++;
      }
    }
    queue.sort((a, b) => (a.prefetch ? 1 : 0) - (b.prefetch ? 1 : 0)); // stable: visible (leading-edge first) before prefetch
    if (!queue.length) for (const id of [...shown.keys()])
      if (!wanted.has(id)) shown.delete(id); // gauge/readout tile count = wanted
  }
  // Process queue within frame budget; always at least one tile so
  // progress is guaranteed. Returns tiles rendered this pump.
  async function pump(now = () => performance.now()) {
    const start = now(); let done = 0;
    while (queue.length) {
      if (done && now() - start > budgetMs) break;
      const req = queue.shift(); queued.delete(`${req.mode}/` + reliefKey(req, req.bucket));
      try {
      const gk = reliefKey(req, req.bucket);
      let grid = grids.get(gk);
      if (!grid) {
        grid = await elevationGrid(driver, req);
        grids.set(gk, grid, grid.elev.byteLength + grid.mask.byteLength);
      }
      const tk = `${req.mode}/` + reliefKey(req, req.bucket, grid.neighbourMask);
      let entry = textures.get(tk);
      if (!entry) {
        const t = req.mode === 'tint' ? tintTexture(gl, grid) : reliefTexture(gl, grid);
        if (req.mode === 'tint') { tintCalls++; lastTint = t.tint; }
        lastGlError = t.glError; stateDiffs = t.stateDiffs;
        entry = { face: 1, order: req.order, ix: req.ix, iy: req.iy,
          bucket: req.bucket, mode: req.mode, neighbourMask: grid.neighbourMask,
          texture: t.texture, uvRect: t.uvRect, size: t.size };
        textures.set(tk, entry, t.size * t.size * 4);
        rendered++; renderedByMode[req.mode]++;
        renderedOrders[req.order]=(renderedOrders[req.order]||0)+1;
      }
      // Only replace shown if this is still the wanted bucket; an old
      // bucket entry remains shown until here (no blank/flash).
      const w = wanted.get(tileId(req));
      if (w?.bucket === req.bucket && w?.mode === req.mode)
        shown.set(tileId(req), entry);
      } catch (e) { // only 'tile ... missing' (not in bundle) is permanent;
        // transient Range/decode errors retry up to 3 attempts
        const msg = String(e.message || e);
        const n = (attempts.get(tileId(req)) ?? 0) + 1; attempts.set(tileId(req), n);
        if (!/missing/.test(msg) && n < 3 && (wanted.has(tileId(req)) || prefetchWanted.has(tileId(req)))) {
          const qk = `${req.mode}/` + reliefKey(req, req.bucket);
          if (!queued.has(qk)) { queued.add(qk); queue.push(req); retriedJobs++; }
        } else { missing.add(tileId(req)); missingTiles++; }
        if (tileErrors.length < 20) tileErrors.push(msg);
      }
      done++;
    }
    if (!queue.length) for (const id of [...shown.keys()])
      if (!wanted.has(id)) shown.delete(id);
    flushDeferred();
    return done;
  }
  async function settle(maxPumps = 1000) {
    let pumps = 0;
    while (queue.length && pumps < maxPumps) { await pump(); pumps++; }
    return pumps;
  }
  function currentTiles() {
    // H1: stale (old) tiles are an underlay, drawn FIRST (coarse to
    // fine); wanted tiles paint over them. Previously stale came last
    // and overpainted fresh fine tiles, then vanished in one jump.
    const wantedOut = [], staleOut = [];
    for (const [id, req] of wanted) {
      const e = shown.get(id);
      if (!e) { wantedOut.push({ ...req, texture: null, stale: false }); continue; }
      const stale = e.bucket !== req.bucket || e.mode !== req.mode;
      if (stale) staleServed++;
      (stale ? staleOut : wantedOut).push({ ...e, stale });
    }
    if (queue.length) for (const [id, e] of shown) {
      if (wanted.has(id)) continue;
      const rect = t => { const n=2**t.order; return [t.ix/n,t.iy/n,(t.ix+1)/n,(t.iy+1)/n]; };
      const r = rect(e);
      const covered = wantedOut.some(t => { if (!t.texture) return false; const q=rect(t);
        return q[0]<=r[0]&&q[1]<=r[1]&&q[2]>=r[2]&&q[3]>=r[3]; });
      if (!covered) { staleServed++; staleOut.push({ ...e, stale: true }); }
    }
    staleOut.sort((a, b) => a.order - b.order);
    wantedOut.sort((a, b) => a.order - b.order);
    return [...staleOut, ...wantedOut];
  }
  function onContextLost() {
    contextLosses++;
    textures.clear(false); // GL objects already gone; do not delete
    shown.clear();
    for (const req of wanted.values()) {
      const qk = `${req.mode}/` + reliefKey(req, req.bucket);
      if (!queued.has(qk)) { queued.add(qk); queue.push(req); }
    }
  }
  async function onContextRestored() { rebuilds++; return settle(); }
  const canvas = gl.canvas;
  canvas?.addEventListener?.('webglcontextlost', e => { e.preventDefault(); onContextLost(); });
  canvas?.addEventListener?.('webglcontextrestored', () => { onContextRestored(); });

  function setMode(next) {
    if (!['rrim', 'tint'].includes(next)) throw new Error(`relief: mode ${next} unknown`);
    if (next === mode) return false;
    mode = next;
    queue.length = 0; queued.clear(); // old-mode work superseded; shown stays as stale backdrop
    if (wanted.size) request([...wanted.values()]);
    return true;
  }
  return { request, pump, settle, currentTiles, onContextLost, onContextRestored, setMode,
    get mode() { return mode; },
    attribution,
    get pending() { return queue.length; },
    stats() { return { mode, requests, rendered, renderedByMode, tintCalls, lastTint,
      requestedOrders, renderedOrders, staleServed, contextLosses, rebuilds,
      pending: queue.length, shown: shown.size, wanted: wanted.size, retriedJobs, prefetchedJobs, prefetchWanted: prefetchWanted.size,
      deferredTextures: deferredDelete.length, missingTiles, droppedStaleJobs, tileErrors,
      deferredTextureBytes: deferredDelete.reduce((s, v) => s + (v.size ?? 0) ** 2 * 4, 0),
      glError: lastGlError, stateDiffs,
      gridCache: grids.stats(), textureCache: textures.stats(), attribution }; } };
}
