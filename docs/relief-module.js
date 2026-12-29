// Relief module for ecu frame loop (slice12, local copy only).
// Slice12: mode 'rrim' | 'tint' (hypsometric tint, yotei palette CC0),
// toggled with setMode(); both share the halo-grid scheduler contract.
// ecu core imports nothing of this; page passes object as options.relief.
// Contract: texture not canvas; elevation module GPU-free halo grid;
// redequal once per tile; strength = opacity; constants unchanged.
// Face 1 only v1: visible non-face-1 relief tiles are explicit error
// recorded in stats (frame loop must not crash the map; difficulty
// reported openly) -- scheduler itself still throws on request.
import { createRelief } from './relief-hatch.js';
import { createReliefScheduler } from './relief-scheduler.js';
import { createZoomController } from './zoom.js';

export function createReliefModule({ gl, driver, density = 0, opacity = 1, mode = 'rrim',
    budgetMs = 8, gridByteLimit, textureByteLimit, tilesForView, attribution } = {}) {
  const scheduler = createReliefScheduler({ gl, driver, budgetMs, mode,
    ...(attribution ? { attribution } : {}),
    ...(gridByteLimit ? { gridByteLimit } : {}),
    ...(textureByteLimit ? { textureByteLimit } : {}) });
  const hatch = createRelief([]); hatch.opacity = opacity;
  const zoom = createZoomController({ density });
  let pumping = null, frames = 0, pumps = 0, errors = [], lastViewKey = '';
  const frameLog = [];

  function tilesFromCells(cells, scale, order) {
    const out = new Map();
    for (const c of cells) {
      if (c.face !== 1) throw new Error('relief: not supported yet: another face (v1 face 1 only)');
      if (order <= c.order) {
        const k = 2 ** (c.order - order);
        const ix = Math.floor(c.ix / k), iy = Math.floor(c.iy / k);
        out.set(`${order}/${ix}/${iy}`, { face: 1, order, ix, iy, scaleDenominator: scale });
      } else {
        let k = 2 ** (order - c.order), o = order;
        if (k > 4) { k = 4; o = c.order + 2; } // slice11: coarser relief tile covers foreground/background instead of a gap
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
    frames++;
    const sel = zoom.update(scale);
    let tiles;
    try {
      tiles = tilesForView ? tilesForView({ scale, cells, on, order: sel.order, sel })
                           : tilesFromCells(on?.length ? on : cells, scale, sel.order);
      const key = tiles.map(t => `${t.order}/${t.ix}/${t.iy}`).join(',') + '@' + scale;
      if (key !== lastViewKey) { lastViewKey = key; scheduler.request(tiles); }
    } catch (e) { errors.push(String(e.message || e)); }
    hatch.setTiles(scheduler.currentTiles().filter(t => t.texture));
    const cur = scheduler.currentTiles();
    frameLog.push({ frame: frames, scale: Math.round(scale), order: sel.order,
      pending: scheduler.pending, shown: cur.filter(t => t.texture).length,
      blank: cur.filter(t => !t.texture).length, stale: cur.filter(t => t.stale).length });
    if (scheduler.pending && !pumping) {
      pumping = scheduler.pump().then(() => { pumps++; pumping = null; })
        .catch(e => { errors.push(String(e.message || e)); pumping = null; });
    }
    return { pending: scheduler.pending + (pumping ? 1 : 0), order: sel.order, sel };
  }
  return {
    draw: (gl2, cam, scale, dpr) => hatch(gl2, cam, scale, dpr),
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
    get pending() { return scheduler.pending + (pumping ? 1 : 0); },
    stats() { return { frames, pumps, density: zoom.density, mode: scheduler.mode, errors,
      zoomTransitions: zoom.transitions, scheduler: scheduler.stats(),
      attribution: scheduler.attribution }; },
  };
}
