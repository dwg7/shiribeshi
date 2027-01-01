// MapLibre-compatible touch gestures, as site code (prototype).
// ecu core (vendored, unmodified) already does drag pan + glide,
// pinch, wheel and dblclick. This layer adds the touch idioms it
// lacks, without touching the vendor copy:
//
//   double-tap            zoom in  (scale denominator x 0.5)
//   tap, then drag up/down one-finger zoom (up = in, down = out)
//   two-finger tap        zoom out (scale denominator x 2)
//
// How it stays out of ecu's way: listeners sit on the canvas parent
// in the capture phase. Ordinary touches pass through untouched, so
// pan/glide/pinch are ecu's own. Only the second touch of a
// tap-then-... sequence is intercepted (ecu never sees it, so it
// cannot pan or glide): if it lifts quickly it was a double-tap,
// if it moves vertically it is the one-finger zoom. A two-finger
// tap is only observed; ecu's pinch sees two still fingers, which
// changes nothing, and then this layer animates the zoom out.
//
// Anchoring reuses ecu's own camera/pick (ecu/view.js) and the same
// centre correction as ecu's internal drag, driven through the
// public map.view / map.go API. When this graduates into ecu, the
// state machine below is the part that moves; the anchor maths is
// already there.
//
// Tuning knobs, to settle on a real phone:
//   TAP_MS / TAP_SLOP   what counts as a tap
//   AGAIN_MS / AGAIN_PX how soon / how near the next touch must be
//   DRAG_K              one-finger zoom sensitivity (ln scale / px;
//                       0.0045 is one doubling per ~154 px)
//   ZOOM_MS             double-tap / two-finger animation length
import { camera, pick } from './ecu/view.js';

const TAP_MS = 300, TAP_SLOP = 12;
const AGAIN_MS = 350, AGAIN_PX = 48;
const DRAG_K = 0.0045, DRAG_SLOP = 6;
const ZOOM_MS = 300;

export function installGestures(canvas, map) {
  const host = canvas.parentElement ?? canvas;
  const stats = { doubleTap: 0, tapDrag: 0, twoFingerTap: 0 };
  const reduced = () =>
    matchMedia('(prefers-reduced-motion: reduce)').matches;
  const pos = (e) => {
    const r = canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };
  const wrap = (lon) => ((lon + 540) % 360) - 180;

  // Zoom from view0 by `factor` (multiplier on the scale
  // denominator), keeping the ground under (x, y) under (x, y).
  const zoomFrom = (view0, x, y, factor) => {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    const [lon0, lat0] = view0.center;
    const a = pick(camera({ scale: view0.scale, lon: lon0, lat: lat0 }, w, h), x, y);
    const scale = view0.scale * factor;
    const b = a && pick(camera({ scale, lon: lon0, lat: lat0 }, w, h), x, y);
    map.go({ scale, center: a && b
      ? [wrap(lon0 + a[0] - b[0]), lat0 + a[1] - b[1]] : view0.center });
  };

  let anim = 0;
  const animateZoom = (x, y, factor) => {
    cancelAnimationFrame(anim); anim = 0;
    const view0 = map.view;
    if (reduced()) { zoomFrom(view0, x, y, factor); return; }
    const t0 = performance.now(), logF = Math.log(factor);
    const frame = (now) => {
      const t = Math.min(1, (now - t0) / ZOOM_MS);
      const k = 1 - (1 - t) ** 3; // easeOutCubic, like ecu's glide
      zoomFrom(view0, x, y, Math.exp(logF * k));
      anim = t < 1 ? requestAnimationFrame(frame) : 0;
    };
    anim = requestAnimationFrame(frame);
  };

  let lastTap = null;   // { t, x, y } of a completed single tap
  let cand = null;      // intercepted second touch: double-tap or zoom-drag
  let held = new Set(); // extra touches intercepted alongside cand
  const touches = new Map(); // passing-through touches, by pointerId
  let ups = [];         // recent completed touches, for two-finger tap
  let suppressDbl = null; // { t, x, y } of a handled double-tap

  const stop = (e) => { e.stopPropagation(); e.preventDefault(); };

  host.addEventListener('pointerdown', (e) => {
    if (e.target !== canvas || e.pointerType === 'mouse') return;
    cancelAnimationFrame(anim); anim = 0;
    const [x, y] = pos(e);
    if (cand) { held.add(e.pointerId); stop(e); return; }
    if (lastTap && touches.size === 0 &&
        e.timeStamp - lastTap.t <= AGAIN_MS &&
        Math.hypot(x - lastTap.x, y - lastTap.y) <= AGAIN_PX) {
      cand = { id: e.pointerId, x, y, t: e.timeStamp,
               view0: map.view, zooming: false };
      lastTap = null;
      stop(e);
      return;
    }
    touches.set(e.pointerId, { x, y, t: e.timeStamp, moved: 0, alone: touches.size === 0 });
    if (touches.size > 1) for (const t of touches.values()) t.alone = false;
  }, { capture: true, passive: false });

  host.addEventListener('pointermove', (e) => {
    if (e.target !== canvas && !cand && !held.has(e.pointerId)) return;
    const [x, y] = pos(e);
    if (cand && e.pointerId === cand.id) {
      stop(e);
      const dy = y - cand.y;
      if (!cand.zooming && Math.hypot(x - cand.x, dy) <= DRAG_SLOP) return;
      if (!cand.zooming) { cand.zooming = true; stats.tapDrag++; }
      const eff = dy - Math.sign(dy) * DRAG_SLOP;
      zoomFrom(cand.view0, cand.x, cand.y, Math.exp(eff * DRAG_K));
      return;
    }
    if (held.has(e.pointerId)) { stop(e); return; }
    const t = touches.get(e.pointerId);
    if (t) t.moved = Math.max(t.moved, Math.hypot(x - t.x, y - t.y));
  }, { capture: true, passive: false });

  const finish = (e) => {
    const [x, y] = pos(e);
    if (cand && e.pointerId === cand.id) {
      stop(e);
      const wasZoom = cand.zooming;
      const quick = e.timeStamp - cand.t <= TAP_MS &&
        Math.hypot(x - cand.x, y - cand.y) <= TAP_SLOP;
      const { x: cx, y: cy } = cand;
      cand = null;
      if (!wasZoom && quick && e.type === 'pointerup') {
        stats.doubleTap++;
        suppressDbl = { t: e.timeStamp, x: cx, y: cy };
        animateZoom(cx, cy, 0.5);
      }
      return;
    }
    if (held.has(e.pointerId)) { held.delete(e.pointerId); stop(e); return; }
    const t = touches.get(e.pointerId);
    if (!t) return;
    touches.delete(e.pointerId);
    if (e.type !== 'pointerup') return;
    const isTap = e.timeStamp - t.t <= TAP_MS && t.moved <= TAP_SLOP;
    if (!isTap) { lastTap = null; return; }
    ups = ups.filter((u) => e.timeStamp - u.t <= 200);
    ups.push({ t: e.timeStamp, down: t.t, x: t.x, y: t.y, alone: t.alone });
    const pair = ups.filter((u) => !u.alone);
    if (pair.length >= 2 &&
        Math.abs(pair[0].down - pair[1].down) <= 200) {
      // Two fingers tapped together: zoom out around their middle.
      ups = []; lastTap = null; stats.twoFingerTap++;
      animateZoom((pair[0].x + pair[1].x) / 2,
                  (pair[0].y + pair[1].y) / 2, 2);
      return;
    }
    if (t.alone) lastTap = { t: e.timeStamp, x: t.x, y: t.y };
  };
  host.addEventListener('pointerup', finish, { capture: true, passive: false });
  host.addEventListener('pointercancel', finish, { capture: true, passive: false });

  // A handled double-tap may also surface as dblclick (ecu would
  // zoom a second time). Swallow that one; mouse dblclick, which
  // never sets suppressDbl, keeps ecu's own zoom.
  host.addEventListener('dblclick', (e) => {
    if (e.target !== canvas || !suppressDbl) return;
    const [x, y] = pos(e);
    if (e.timeStamp - suppressDbl.t <= 600 &&
        Math.hypot(x - suppressDbl.x, y - suppressDbl.y) <= AGAIN_PX) {
      stop(e); suppressDbl = null;
    }
  }, { capture: true, passive: false });

  return stats;
}
