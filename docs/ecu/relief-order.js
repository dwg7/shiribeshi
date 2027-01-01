// Which relief order a scale asks for. CC0-1.0.
// Which relief order a scale asks for (parameters, not fixed
// look values). density (in orders, fractional allowed): +1 selects one
// order finer at the same scale (more samples per screen px,
// less overzoom of a coarse tile); -1 selects one order coarser (e.g.
// Kushiro flat terracing at o13 is less visible when o12 is held
// longer). Default 0 = tile displays 256..512 CSS px, pxPerSample
// 0.5..1. Radius/strength parameters are untouched here.
import { sampleMetres, radiusForScale } from "./relief-grid.js";
export const MM_PER_CSS_PX = 0.28;

export function orderForScale(scaleDenominator,
    { density = 0, minOrder = 5, maxOrder = 13, authalicR } = {}) {
  if (!(scaleDenominator > 0) || !Number.isFinite(scaleDenominator))
    throw new Error(`scale denominator ${scaleDenominator} invalid`);
  if (!Number.isFinite(density)) throw new Error(`density ${density} invalid`);
  const effScale = scaleDenominator / 2 ** density;
  let order = minOrder;
  while (order < maxOrder &&
         sampleMetres(order, authalicR) / (effScale * MM_PER_CSS_PX / 1000) > 1) order++;
  const pxPerSample =
    sampleMetres(order, authalicR) / (scaleDenominator * MM_PER_CSS_PX / 1000);
  const { radiusM, radiusSamples, bucket } =
    radiusForScale(scaleDenominator, order, authalicR);
  return { order, density, pxPerSample, tileCssPx: 512 * pxPerSample,
    overzoom: Math.max(1, pxPerSample), // >1: screen px finer than data
    radiusM, radiusSamples, bucket };
}

// Stateful zoom: hysteresis so jitter at an order boundary does not
// flip-flop tile loads. Order changes only when scale crosses the
// boundary by `hysteresis` (fraction, default 6%) in the new direction.
export function createZoomController({ density = 0, hysteresis = 0.06,
    minOrder = 5, maxOrder = 13, authalicR } = {}) {
  let current = null; const transitions = [];
  return {
    get order() { return current; },
    get density() { return density; },
    // Live density parameter. Resetting current makes the
    // next update re-select the order at the new density.
    setDensity(d) { if (!Number.isFinite(d)) throw new Error(`density ${d} invalid`);
      density = d; current = null; },
    transitions,
    update(scaleDenominator) {
      const sel = orderForScale(scaleDenominator,
        { density, minOrder, maxOrder, authalicR });
      if (current === null) { current = sel.order;
        transitions.push({ scale: scaleDenominator, from: null, to: current });
        return { ...sel, changed: true }; }
      if (sel.order === current) return { ...sel, order: current, changed: false };
      // Boundary scale where order would change: pxPerSample=1 at the
      // finer of the two orders (density-shifted).
      const coarser = Math.min(sel.order, current);
      const boundary = sampleMetres(coarser, authalicR) * 1000 / MM_PER_CSS_PX * 2 ** density;
      const zoomingIn = sel.order > current;
      const crossed = Math.abs(sel.order-current)>1 || (zoomingIn
        ? scaleDenominator < boundary * (1 - hysteresis)
        : scaleDenominator > boundary * (1 + hysteresis));
      if (!crossed) {
        const held = orderForScale(scaleDenominator,
          { density, minOrder: current, maxOrder: current, authalicR });
        return { ...held, changed: false, heldByHysteresis: true };
      }
      transitions.push({ scale: scaleDenominator, from: current, to: sel.order });
      current = sel.order;
      return { ...sel, changed: true };
    },
  };
}
