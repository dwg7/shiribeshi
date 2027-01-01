// Relief tile scheduling + byte-bounded LRU caches. CC0-1.0.
// Two modes share the GPU-free halo grid cache -- 'rrim'
// (redequal texture) and 'tint' (yotei hypsometric tint texture, CC0).
// Texture cache keys carry the mode; toggling keeps the old mode's
// textures shown (stale) until the new mode's are ready, so no blank.
// Contract unchanged: elevation module knows no GPU and returns a halo
// grid; ecu rendering side owns texture/FBO; redequal once per tile,
// never per frame. Cache key: mode/order/face/ix/iy/bucket/neighbourMask.
// Old bucket texture stays on screen until the new bucket is ready.
// Provenance: hpxd CC0 (yotei vendor/plugin/dem.ts); no GPL code copied.
//
// Perf (2026-12-30, WebGPU review section 4 items 3-4): grid fetch /
// decode runs ahead of the serial bake (bounded lookahead, queue
// order = priority), and the grid cache is sized/linked to the
// texture cache so a mode toggle or context-loss rebuild can reuse
// grids instead of refetching (was 0 hits / 194 misses in a long
// session at grid 32 MiB vs texture 64 MiB).
import { elevationGrid } from "./relief-elevation.js";
import { reliefTexture } from "./relief-texture.js";
import { tintTexture } from "./tint-texture.js";
import { radiusForScale } from "./relief-grid.js";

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
  // Move an entry to the eviction front (least recently used) without
  // counting a hit/miss. Used for linked eviction between caches.
  demote(key) {
    const e = this.map.get(key);
    if (!e) return;
    // Map order is insertion order (LRU first); rebuild with the
    // demoted entry first. Caches hold tens of entries, so this is
    // negligible next to a tile bake.
    const rest = [...this.map.entries()].filter(([k]) => k !== key);
    this.map.clear();
    this.map.set(key, e);
    for (const [k, v] of rest) this.map.set(k, v);
  }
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

// Grid fetch/decode lookahead: at most this many tiles' Range reads +
// hpxd decode in flight ahead of the serial bake. Each grid job reads
// centre + 8 neighbours (decoder/Range caches dedupe shared
// ancestors and overlapping neighbours), so 4 jobs already overlap
// network latency without flooding the bundle host.
const GRID_FETCH_CONCURRENCY = 4;
// A grid entry is elev (4 B/px) + mask (1 B/px) over the same
// (512+2*halo)^2 window a texture holds at 4 B/px, so grids for
// every cached texture need 5/4 the texture bytes.
const GRID_TO_TEXTURE_BYTE_RATIO = 5 / 4;

export function createReliefScheduler({ gl, driver, budgetMs = 8, mode = 'rrim', tintStops = null,
    // Default grid cap derives from the texture cap (64 MiB texture
    // -> 80 MiB grid, ~57 grids for ~57 textures at halo ~15) so the
    // pair stays matched if the texture cap is retuned. These two
    // caps are not the whole memory story: the hpxd decoder cache and
    // the driver caches sit on top (see documents/notes/elevation.md).
    // Pass an explicit gridByteLimit to lower the total.
    gridByteLimit = null, textureByteLimit = 64 * 1024 * 1024,
    attribution = 'Red Relief Image Map method by Tatsuro Chiba, Asia Air Survey (own implementation)' } = {}) {
  if (!['rrim', 'tint'].includes(mode)) throw new Error(`relief: mode ${mode} unknown`);
  if (!(textureByteLimit > 0) || !Number.isFinite(textureByteLimit))
    throw new Error(`relief: textureByteLimit ${textureByteLimit} invalid`);
  const gridLimit = gridByteLimit ?? Math.ceil(textureByteLimit * GRID_TO_TEXTURE_BYTE_RATIO);
  if (!(gridLimit > 0) || !Number.isFinite(gridLimit))
    throw new Error(`relief: gridByteLimit ${gridByteLimit} invalid`);
  const grids = new ByteLRU(gridLimit);
  // Found fullscreen: evicting a texture that is still
  // shown deleted a GL object the hatch then bound every frame
  // (INVALID_OPERATION bindTexture). Defer deletion until the entry
  // leaves `shown`; flushDeferred runs at the end of pump().
  const deferredDelete = [];
  const textures = new ByteLRU(textureByteLimit, (k, v) => {
    // Linked eviction: a grid earns its keep while a texture baked
    // from it (either mode, same tile+bucket) is cached -- that is
    // the mode-toggle / rebuild reuse path. Once the last such
    // texture is evicted, demote the grid to the eviction front so
    // grids with live textures survive longest.
    const tileBucket = k.split('/').slice(1, 6).join('/');
    const stillCached = [...textures.map.keys()]
      .some(tk => tk.split('/').slice(1, 6).join('/') === tileBucket);
    if (!stillCached) grids.demote(`${tileBucket}/n*`);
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
  const missing = new Map();   // tileId -> time; retried after 30 s, not forever
  const incomplete = new Map(); // tileId -> time a partial-halo texture was accepted
  let missingTiles = 0, droppedStaleJobs = 0, tileErrors = [];
  let closed = false;
  const attempts = new Map(); let retriedJobs = 0, prefetchedJobs = 0;
  const prefetchWanted = new Map(); // tileId -> req, low priority, cache-only
  // In-flight grid fetch/decode, keyed by grid key (mode-independent,
  // so a mode toggle reuses fetches already running). Jobs stay in
  // `queue` while fetching: pending, stale-drop and leading-edge
  // order are unchanged, and the bake in pump() remains serial.
  const inflightGrids = new Map(); // gridKey -> Promise<grid>
  let gridFetchStarts = 0, gridResultsDropped = 0;

  function gridStillWanted(req) {
    const w = wanted.get(tileId(req)) ?? prefetchWanted.get(tileId(req));
    return !!w && w.bucket === req.bucket;
  }
  // Start (or join) the fetch/decode for one queued job. A cache hit
  // resolves immediately. A fetched grid is cached only if the tile
  // is still wanted at the same bucket when it lands; a result for a
  // job dropped as stale meanwhile is discarded, not cached, so it
  // cannot evict grids the current view needs. Fetch errors surface
  // to pump() when the job reaches the head (existing retry logic);
  // the side branch below keeps a dropped job's error from becoming
  // an unhandled rejection.
  function startGrid(req) {
    const gk = reliefKey(req, req.bucket);
    let p = inflightGrids.get(gk);
    if (p) return p;
    const cached = grids.get(gk);
    if (cached) {
      p = Promise.resolve(cached);
    } else {
      gridFetchStarts++;
      p = elevationGrid(driver, req).then(grid => {
        if (gridStillWanted(req))
          grids.set(gk, grid, grid.elev.byteLength + grid.mask.byteLength);
        else gridResultsDropped++;
        return grid;
      });
    }
    inflightGrids.set(gk, p);
    const done = () => { if (inflightGrids.get(gk) === p) inflightGrids.delete(gk); };
    p.then(done, done);
    return p;
  }
  // Top up the fetch window in queue order. The queue is sorted
  // visible (leading-edge first) before prefetch, so prefetch
  // fetches start only once every visible job ahead of them is
  // already fetching or grid-cached: prefetch stays low priority.
  function startLookahead() {
    // Count every in-flight fetch, including one whose job was
    // dropped as stale (it still holds Range/decode resources).
    let fetching = inflightGrids.size;
    for (const req of queue) {
      const gk = reliefKey(req, req.bucket);
      if (inflightGrids.has(gk)) continue;
      if (grids.peek(gk)) continue; // bake will hit the cache; no fetch slot needed
      if (fetching >= GRID_FETCH_CONCURRENCY) break;
      startGrid(req);
      fetching++;
    }
  }

  function request(tiles) { wanted.clear(); prefetchWanted.clear(); // new view replaces wanted set; shown old tiles stay while pending (pan/zoom no blank)
    for (const t of tiles) {
      if ((t.face ?? 1) !== 1) continue;   // face 1 only for now; skip that tile
      const bucket = radiusForScale(t.scaleDenominator, t.order, driver.body?.authalicR).bucket;
      const req = { ...t, face: 1, bucket, mode };
      (req.prefetch ? prefetchWanted : wanted).set(tileId(req), req); requests++; requestedOrders[req.order]=(requestedOrders[req.order]||0)+1;
      const keyPrefix = `${mode}/` + reliefKey(req, bucket, '');
      const ready = [...textures.map.entries()]
        .find(([k]) => k.startsWith(keyPrefix));
      const fullHalo = ready?.[1].value.neighbourMask === '1111x1111';
      const recentPartial = Date.now() - (incomplete.get(tileId(req)) ?? -Infinity) < 30000;
      if (ready && (fullHalo || recentPartial)) {
        textures.get(ready[0]);
        if (!req.prefetch) shown.set(tileId(req), ready[1].value);
        continue;
      }
      if (Date.now() - (missing.get(tileId(req)) ?? -Infinity) < 30000) continue;
      if (req.prefetch && textures.bytes > 0.85 * textures.limit) continue; // prefetch must not evict shown tiles
      const qk = `${mode}/` + reliefKey(req, bucket);
      if (!queued.has(qk)) { queued.add(qk); queue.push(req); if (req.prefetch) prefetchedJobs++; }
    }
    // Drop queued jobs no longer wanted (old bucket/order/mode),
    // so current high-order tiles are not stuck behind stale work.
    // A kept job takes the latest wanted/prefetch standing: a
    // margin tile queued as prefetch and then panned into view
    // must become visible work, or pending stays 0, pump never
    // starts, and the neighbour cell never loads (iPhone report
    // 2027-01-01). The reverse demotes it out of pending.
    for (let i = queue.length - 1; i >= 0; i--) {
      const q = queue[i], w = wanted.get(tileId(q)) ?? prefetchWanted.get(tileId(q));
      if (!w || w.bucket !== q.bucket || w.mode !== q.mode) {
        queued.delete(`${q.mode}/` + reliefKey(q, q.bucket));
        queue.splice(i, 1); droppedStaleJobs++;
      } else q.prefetch = !!w.prefetch;
    }
    queue.sort((a, b) => (a.prefetch ? 1 : 0) - (b.prefetch ? 1 : 0)); // stable: visible (leading-edge first) before prefetch
    if (!queue.length) for (const id of [...shown.keys()])
      if (!wanted.has(id)) shown.delete(id); // gauge/readout tile count = wanted
    startLookahead(); // fetch/decode ahead of the bake, in queue order
  }
  // Process queue within frame budget; always at least one tile so
  // progress is guaranteed. Returns tiles rendered this pump.
  // The bake (texture upload + redequal/tint) stays serial, one tile
  // at a time inside the budget; only grid fetch/decode runs ahead
  // (startLookahead), so GL state handling is unchanged.
  async function pump(now = () => performance.now()) {
    const start = now(); let done = 0;
    while (queue.length && !closed) {
      if (done && now() - start > budgetMs) break;
      startLookahead();
      const req = queue.shift(); queued.delete(`${req.mode}/` + reliefKey(req, req.bucket));
      try {
      const grid = await startGrid(req);
      if (closed) break;   // close() during fetch: bake nothing, cache nothing
      startLookahead(); // issue next fetches before the serial bake
      const tk = `${req.mode}/` + reliefKey(req, req.bucket, grid.neighbourMask);
      let entry = textures.get(tk);
      if (!entry) {
        const t = req.mode === 'tint' ? tintTexture(gl, grid, tintStops) : reliefTexture(gl, grid);
        if (req.mode === 'tint') { tintCalls++; lastTint = t.tint; }
        lastGlError = t.glError; stateDiffs = t.stateDiffs;
        entry = { face: 1, order: req.order, ix: req.ix, iy: req.iy,
          bucket: req.bucket, mode: req.mode, neighbourMask: grid.neighbourMask,
          texture: t.texture, uvRect: t.uvRect, size: t.size };
        textures.set(tk, entry, Math.ceil(t.size * t.size * 4 * 4 / 3));   // with mipmaps
        rendered++; renderedByMode[req.mode]++;
        renderedOrders[req.order]=(renderedOrders[req.order]||0)+1;
      }
      // Only replace shown if this is still the wanted bucket; an old
      // bucket entry remains shown until here (no blank/flash).
      attempts.delete(tileId(req)); missing.delete(tileId(req));
      if (grid.neighbourMask !== '1111x1111') incomplete.set(tileId(req), Date.now());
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
        } else { missing.set(tileId(req), Date.now()); missingTiles++; }
        if (tileErrors.length < 20) tileErrors.push(msg);
      }
      done++;
    }
    startLookahead(); // fetches keep running between frames; bake waits for budget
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
    // Stale (old) tiles are an underlay, drawn FIRST (coarse to
    // fine); wanted tiles paint over them. Previously stale came last
    // and overpainted fresh fine tiles, then vanished in one jump.
    const wantedOut = [], staleOut = [];
    for (const [id, req] of wanted) {
      const e = shown.get(id);
      if (!e) { wantedOut.push({ ...req, texture: null, stale: false }); continue; }
      const stale = e.bucket !== req.bucket || e.mode !== req.mode;
      (stale ? staleOut : wantedOut).push({ ...e, stale });
    }
    if (queue.length) for (const [id, e] of shown) {
      if (wanted.has(id)) continue;
      const rect = t => { const n=2**t.order; return [t.ix/n,t.iy/n,(t.ix+1)/n,(t.iy+1)/n]; };
      const r = rect(e);
      const covered = wantedOut.some(t => { if (!t.texture) return false; const q=rect(t);
        return q[0]<=r[0]&&q[1]<=r[1]&&q[2]>=r[2]&&q[3]>=r[3]; });
      if (!covered) staleOut.push({ ...e, stale: true });
    }
    staleServed = staleOut.length;   // gauge, not a counter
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
  function onContextRestored() { rebuilds++; }   // the frame loop pumps again
  const canvas = gl.canvas;
  const lost = e => { e.preventDefault(); onContextLost(); };
  const restored = () => { onContextRestored(); };
  canvas?.addEventListener?.('webglcontextlost', lost);
  canvas?.addEventListener?.('webglcontextrestored', restored);
  function close() {
    closed = true;
    canvas?.removeEventListener?.('webglcontextlost', lost);
    canvas?.removeEventListener?.('webglcontextrestored', restored);
    queue.length = 0; queued.clear(); wanted.clear(); shown.clear();
    textures.clear(true); grids.clear(false);
    for (const v of deferredDelete) if (v.texture) gl.deleteTexture(v.texture);
    deferredDelete.length = 0;
  }

  function setMode(next) {
    if (!['rrim', 'tint'].includes(next)) throw new Error(`relief: mode ${next} unknown`);
    if (next === mode) return false;
    mode = next;
    queue.length = 0; queued.clear(); // old-mode work superseded; shown stays as stale backdrop
    // In-flight grid fetches are mode-independent and kept: the
    // re-request below rejoins them by grid key instead of refetching.
    if (wanted.size) request([...wanted.values()]);
    return true;
  }
  return { request, pump, settle, currentTiles, onContextLost, onContextRestored, setMode, close,
    get mode() { return mode; },
    attribution,
    get pending() { return queue.filter(r => !r.prefetch).length; },   // prefetch does not hold settle
    get shownCount() { return shown.size; },
    stats() { return { mode, tileRequests: requests, rendered, renderedByMode, tintCalls, lastTint,
      requestedOrders, renderedOrders, staleServed, contextLosses, rebuilds,
      pending: queue.filter(r => !r.prefetch).length,
      prefetchPending: queue.filter(r => r.prefetch).length, shown: shown.size, wanted: wanted.size, retriedJobs, prefetchedJobs, prefetchWanted: prefetchWanted.size,
      deferredTextures: deferredDelete.length, missingTiles, droppedStaleJobs, tileErrors,
      deferredTextureBytes: deferredDelete.reduce((s, v) => s + Math.ceil((v.size ?? 0) ** 2 * 4 * 4 / 3), 0),
      inflightGrids: inflightGrids.size, gridFetchStarts, gridResultsDropped,
      gridFetchConcurrency: GRID_FETCH_CONCURRENCY,
      cacheByteLimitTotal: grids.limit + textures.limit,
      glError: lastGlError, stateDiffs,
      gridCache: grids.stats(), textureCache: textures.stats(), attribution }; } };
}
