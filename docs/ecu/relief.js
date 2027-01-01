// Relief: elevation shading on the ground of an ecu map. CC0-1.0.
// The first module through the hatch (documents/notes/interfaces.md):
// a page hands it over in options.modules; the core imports none of it.
//
//   import { dem } from "./ecu/dem.js";
//   import { relief } from "./ecu/relief.js";
//   const driver = await dem("https://…/hokkaido.equat");
//   const map = await Ecu.open(canvas, ["world.equat"],
//     { modules: [relief({ canvas, driver })] });
//
// Mode 'rrim' (Red Relief Image Map) or 'tint' (hypsometric tint, the
// yotei palette), toggled with setMode(); both share the scheduler and
// its halo-grid cache. The elevation side knows no GPU and returns a
// haloed grid; textures are baked here, once per tile, never per frame.
// Strength is overlay opacity; the shading constants do not change.
// Face 1 only for now: other faces are skipped and counted in stats,
// the map does not crash. Documents: documents/notes/elevation.md.
import { createRelief } from "./relief-draw.js";
import { disposeReliefRenderer } from "./relief-texture.js";
import { createReliefScheduler } from "./relief-scheduler.js";
import { createZoomController } from "./relief-order.js";
import { radiusForScale } from "./relief-grid.js";

export const TEXTURE_BYTE_LIMIT = 64 * 1024 * 1024;
// One relief texture is (512 + 2*halo)^2 RGBA bytes, halo typically
// ~15, so ~1.18 MB; 1.3 MB is the planning estimate (measured:
// 108 fullscreen density+1 tiles at ~140 MB against the 64 MB cap).
export const EST_TEXTURE_BYTES = 1_300_000;
// Grid cache cap defaults in the scheduler to 5/4 of the texture cap
// (80 MiB here): a grid is elev+mask at 5 B/px over the same window
// a texture holds at 4 B/px, so this keeps one grid per cached
// texture for mode-toggle/context-loss reuse. Decoder and driver
// caches sit on top of these two caps; see elevation.md.

export function relief({ canvas, gl = canvas?.getContext('webgl2',
      { antialias: true, alpha: false, depth: false, stencil: true }),
    driver, density = 0, opacity = 1, mode = 'rrim', tintStops = null,
    budgetMs = 8, gridByteLimit, textureByteLimit = TEXTURE_BYTE_LIMIT,
    tilesForView, attribution } = {}) {
  if (!gl) throw new Error('relief: give canvas or gl (the WebGL2 context ecu draws with)');
  if (!driver?.tile) throw new Error('relief: give a driver, as dem(url) returns');
  attribution ??= [driver.attribution,
    'Red Relief Image Map method by Tatsuro Chiba, Asia Air Survey (own implementation); ' +
    'hypsometric tint scheme from dwg7/yotei (CC0)']
    .filter(Boolean).join('; ');
  const scheduler = createReliefScheduler({ gl, driver, budgetMs, mode, tintStops, attribution,
    ...(gridByteLimit ? { gridByteLimit } : {}),
    textureByteLimit });
  const hatch = createRelief([]); hatch.opacity = opacity;
  const zoom = createZoomController({ density, authalicR: driver.body?.authalicR,
    minOrder: driver.minOrder ?? 5, maxOrder: driver.maxOrder ?? 13 });
  let pumping = null, frames = 0, pumps = 0, errors = [], lastViewKey = '';
  let capWarning = null, skippedNonFace1 = 0, prevCentroid = null;
  const skippedThisFrame = new Set();
  const frameLog = [];
  const maxTiles = Math.max(1, Math.floor(textureByteLimit / EST_TEXTURE_BYTES));

  function tilesFromCells(cells, scale, order) {
    const out = new Map();
    for (const c of cells) {
      if (c.face !== 1) { skippedThisFrame.add(c.face+'/'+order+'/'+c.ix+'/'+c.iy); continue; }
      if (order <= c.order) {
        const k = 2 ** (c.order - order);
        const ix = Math.floor(c.ix / k), iy = Math.floor(c.iy / k);
        out.set(`${order}/${ix}/${iy}`, { face: 1, order, ix, iy, scaleDenominator: scale });
      } else {
        let k = 2 ** (order - c.order), o = order;
        if (k > 4) { k = 4; o = c.order + 2; } // a coarser relief tile covers foreground/background instead of a gap
        for (let dy = 0; dy < k; dy++) for (let dx = 0; dx < k; dx++) {
          const ix = c.ix * k + dx, iy = c.iy * k + dy;
          out.set(`${o}/${ix}/${iy}`, { face: 1, order: o, ix, iy, scaleDenominator: scale });
        }
      }
    }
    return [...out.values()];
  }

  // Called by ecu #render each frame. Returns {pending, draw} where
  // draw is hatch function for globe; ecu schedules another frame
  // while pending, and settle waits for pending==0.
  function frame({ scale, cells, on }) {
    skippedThisFrame.clear();
    frames++;
    const sel = zoom.update(scale);
    let tiles;
    try {
      if (tilesForView) {
        tiles = tilesForView({ scale, cells, on, order: sel.order, sel });
        capWarning = tiles.length > maxTiles
          ? { requestedOrder: sel.order, effectiveOrder: sel.order,
              tiles: tiles.length, maxTiles,
              estimatedBytes: tiles.length * EST_TEXTURE_BYTES,
              textureByteLimit, capped: false }
          : null;
      } else {
        // Density cap: if the wanted set would exceed the texture byte
        // cap (fullscreen density +1), step the relief order down until
        // it fits. Coarser tiles cover the same area, so coverage is
        // kept and the scheduler cache stays within its byte cap.
        let order = sel.order;
        tiles = tilesFromCells(on?.length ? on : cells, scale, order);
        const wantedTiles = tiles.length;
        while (tiles.length > maxTiles && order > (driver.minOrder ?? 5)) {
          order--;
          tiles = tilesFromCells(on?.length ? on : cells, scale, order);
        }
        // Prefetch: ecu margin cells (64px beyond screen) become
        // low-priority cache-only relief tiles, so a horizontal pan's
        // newly revealed strip is already rendered (real-device flicker
        // was only there). Visible tiles stay first in the queue.
        if (cells?.length && on?.length) {
          const vis = new Set(tiles.map(t => `${t.order}/${t.ix}/${t.iy}`));
          for (const t of tilesFromCells(cells, scale, order))
            if (!vis.has(`${t.order}/${t.ix}/${t.iy}`)) tiles.push({ ...t, prefetch: true });
        }
        // Leading-edge first: sort visible tiles by projection on the
        // pan direction (centroid shift since last request), so the
        // newly exposed column renders before trailing tiles.
        const visTiles = tiles.filter(t => !t.prefetch);
        if (visTiles.length) {
          const c = [visTiles.reduce((s, t) => s + t.ix, 0) / visTiles.length,
                     visTiles.reduce((s, t) => s + t.iy, 0) / visTiles.length];
          if (prevCentroid) {
            const dx = c[0] - prevCentroid[0], dy = c[1] - prevCentroid[1];
            if (dx || dy) tiles.sort((a, b) =>
              ((a.prefetch ? 1 : 0) - (b.prefetch ? 1 : 0)) ||
              ((b.ix * dx + b.iy * dy) - (a.ix * dx + a.iy * dy)));
          }
          prevCentroid = c;
        }
        capWarning = wantedTiles > maxTiles
          ? { requestedOrder: sel.order, effectiveOrder: order,
              tiles: tiles.length, wantedTiles, maxTiles,
              estimatedBytes: tiles.length * EST_TEXTURE_BYTES,
              wantedEstimatedBytes: wantedTiles * EST_TEXTURE_BYTES,
              textureByteLimit, capped: order !== sel.order }
          : null;
      }
      const key = tiles.map(t => `${t.order}/${t.ix}/${t.iy}/b${radiusForScale(scale, t.order, driver.body?.authalicR).bucket}`).sort().join(',') + '@' + scheduler.mode;
      if (key !== lastViewKey) { lastViewKey = key; scheduler.request(tiles); }
    } catch (e) { if (errors.length < 20) errors.push(String(e.message || e)); }
    const cur = scheduler.currentTiles();
    hatch.setTiles(cur.filter(t => t.texture));
    skippedNonFace1 = skippedThisFrame.size;   // per frame, not cumulative
    frameLog.push({ frame: frames, scale: Math.round(scale), order: sel.order,
      pending: scheduler.pending, shown: cur.filter(t => t.texture).length,
      blank: cur.filter(t => !t.texture).length, stale: cur.filter(t => t.stale).length });
    if (frameLog.length > 120) frameLog.shift();
    if (scheduler.pending && !pumping) {
      pumping = scheduler.pump().then(() => { pumps++; pumping = null; })
        .catch(e => { if (errors.length < 20) errors.push(String(e.message || e)); pumping = null; });
    }
    return { pending: scheduler.pending, order: sel.order, sel };   // prefetch does not hold settle
  }
  const onLost = () => { hatch.invalidate(); disposeReliefRenderer(gl); };
  canvas?.addEventListener?.('webglcontextlost', onLost);
  return {
    name: 'relief', body: driver.body, center: driver.center,
    minOrder: driver.minOrder, maxOrder: driver.maxOrder,
    draw: (gl2, cam, scale, dpr) => hatch(gl2, cam, scale, dpr),
    get shown() { return scheduler.shownCount; },
    ready: driver.ready ?? Promise.resolve(),
    close() { canvas?.removeEventListener?.('webglcontextlost', onLost);
      scheduler.close(); hatch.close?.(); disposeReliefRenderer(gl); driver.close?.(); },
    frame, scheduler, hatch, zoom, frameLog,
    get mode() { return scheduler.mode; },
    // Toggle tint/RRIM. Old mode stays shown (stale) until the new
    // mode's textures are ready; caller redraws (map.go({})) so the
    // frame loop pumps the scheduler and settle waits for pending==0.
    setMode(next) { const changed = scheduler.setMode(next);
      if (changed) lastViewKey = ''; return changed; },
    get density() { return zoom.density; },
    setDensity(d) { zoom.setDensity(d); lastViewKey = ''; },
    attribution: scheduler.attribution,
    get pending() { return scheduler.pending; },
    get capWarning() { return capWarning; },
    stats() { const dem = driver.stats ? driver.stats() : null;
      return { requests: dem?.requests ?? 0, bytes: dem?.bytes ?? 0,
      frames, pumps, density: zoom.density, mode: scheduler.mode, errors,
      capWarning, maxTiles, textureByteLimit, skippedNonFace1,
      zoomTransitions: zoom.transitions, scheduler: scheduler.stats(),
      dem, hatch: hatch.stats ? hatch.stats() : null,
      attribution: scheduler.attribution }; },
  };
}
