// Zoom-driven order selection (slice9 mechanism; parameters, not fixed
// look values). density (in orders, fractional allowed): +1 selects one
// order finer at the same scale ('濃いめ', more samples per screen px,
// less overzoom of a coarse tile); -1 selects one order coarser (e.g.
// Kushiro flat terracing at o13 is less visible when o12 is held
// longer). Default 0 = tile displays 256..512 CSS px, pxPerSample
// 0.5..1. Radius/strength parameters are untouched here.
import { sampleMetres, radiusForScale } from './relief-grid.js';
export const MM_PER_CSS_PX = 0.28;

export function orderForScale(scaleDenominator,
    { density = 0, minOrder = 5, maxOrder = 13 } = {}) {
  if (!(scaleDenominator > 0) || !Number.isFinite(scaleDenominator))
    throw new Error(`scale denominator ${scaleDenominator} invalid`);
  if (!Number.isFinite(density)) throw new Error(`density ${density} invalid`);
  const effScale = scaleDenominator / 2 ** density;
  let order = minOrder;
  while (order < maxOrder &&
         sampleMetres(order) / (effScale * MM_PER_CSS_PX / 1000) > 1) order++;
  const pxPerSample =
    sampleMetres(order) / (scaleDenominator * MM_PER_CSS_PX / 1000);
  const { radiusM, radiusSamples, bucket } =
    radiusForScale(scaleDenominator, order);
  return { order, density, pxPerSample, tileCssPx: 512 * pxPerSample,
    overzoom: Math.max(1, pxPerSample), // >1: screen px finer than data
    radiusM, radiusSamples, bucket };
}

// Stateful zoom: hysteresis so jitter at an order boundary does not
// flip-flop tile loads. Order changes only when scale crosses the
// boundary by `hysteresis` (fraction, default 6%) in the new direction.
export function createZoomController({ density = 0, hysteresis = 0.06,
    minOrder = 5, maxOrder = 13 } = {}) {
  let current = null; const transitions = [];
  return {
    get order() { return current; },
    get density() { return density; },
    // Slice13: live density parameter. Resetting current makes the
    // next update re-select the order at the new density.
    setDensity(d) { if (!Number.isFinite(d)) throw new Error(`density ${d} invalid`);
      density = d; current = null; },
    transitions,
    update(scaleDenominator) {
      const sel = orderForScale(scaleDenominator,
        { density, minOrder, maxOrder });
      if (current === null) { current = sel.order;
        transitions.push({ scale: scaleDenominator, from: null, to: current });
        return { ...sel, changed: true }; }
      if (sel.order === current) return { ...sel, order: current, changed: false };
      // Boundary scale where order would change: pxPerSample=1 at the
      // finer of the two orders (density-shifted).
      const coarser = Math.min(sel.order, current);
      const boundary = sampleMetres(coarser) * 1000 / MM_PER_CSS_PX * 2 ** density;
      const zoomingIn = sel.order > current;
      const crossed = Math.abs(sel.order-current)>1 || (zoomingIn
        ? scaleDenominator < boundary * (1 - hysteresis)
        : scaleDenominator > boundary * (1 + hysteresis));
      if (!crossed) {
        const held = orderForScale(scaleDenominator,
          { density, minOrder: current, maxOrder: current });
        return { ...held, changed: false, heldByHysteresis: true };
      }
      transitions.push({ scale: scaleDenominator, from: current, to: sel.order });
      current = sel.order;
      return { ...sel, changed: true };
    },
  };
}

// Tile(s) covering a centre given in sample coords at `refOrder`,
// at the selected order. Single tile when the view fits; caller may
// widen. Face 1 only in v1.
export function centreTile({ order, refOrder, centreIx, centreIy }) {
  const k = 2 ** (refOrder - order);
  return { face: 1, order,
    ix: Math.floor((centreIx + 0.5) / k), iy: Math.floor((centreIy + 0.5) / k) };
}
