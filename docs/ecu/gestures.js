// Touch gestures a phone map is expected to have. CC0-1.0.
// A module a page chooses (documents/notes/modules.md rule 2): the
// core does not import it, so it does not count in the 45 KB.
// Whether and when to load it is the page's policy, not ecu's:
//
//   if (matchMedia("(any-pointer: coarse)").matches)
//     import("./ecu/gestures.js").then((m) => m.installGestures(canvas, map));
//
// The core already does drag pan + glide, pinch, wheel and
// dblclick. This adds, with MapLibre's meanings:
//
//   double-tap             zoom in  (scale denominator x 0.5)
//   tap, then drag up/down one-finger zoom (up = in, down = out)
//   two-finger tap         zoom out (scale denominator x 2)
//
// Listeners sit on the canvas parent in the capture phase.
// Ordinary touches pass through untouched, so pan, glide and
// pinch stay the core's own. Only the second touch of a
// tap-then-... sequence is intercepted (the core never sees it,
// so it cannot pan or glide): lifted quickly it was a
// double-tap, moved vertically it is the one-finger zoom. A
// two-finger tap is only observed; the core's pinch sees two
// still fingers, which changes nothing, and then this module
// animates the zoom out. Mouse is not touched.
//
// Anchoring reuses the core's camera/pick and the same centre
// correction as the core's drag, driven through map.view /
// map.go, with the map's body, so it holds on the Moon too.
//
// This is a hypothesis, not a settlement (DECISIONS 55): input
// as a module, with the evidence that would move it into the
// core written down there.
//
// Tuning, settled on a phone in the shiribeshi prototype:
//   TAP_MS / TAP_SLOP   what counts as a tap
//   AGAIN_MS / AGAIN_PX how soon / how near the next touch must be
//   DRAG_K              one-finger zoom sensitivity (ln scale / px;
//                       0.0045 is one doubling per ~154 px)
//   ZOOM_MS             double-tap / two-finger animation length
import { camera, pick } from "./view.js";

const TAP_MS = 300, TAP_SLOP = 12;
const AGAIN_MS = 350, AGAIN_PX = 48;
const DRAG_K = 0.0045, DRAG_SLOP = 6;
const ZOOM_MS = 300;

// Returns { dispose, stats }: dispose removes every listener and
// stops any animation; stats counts the gestures handled.
export function installGestures(canvas, map) {
	const host = canvas.parentElement ?? canvas;
	const stats = { doubleTap: 0, tapDrag: 0, twoFingerTap: 0 };
	const reduced = () =>
		matchMedia("(prefers-reduced-motion: reduce)").matches;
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
		const a = pick(camera({ scale: view0.scale, lon: lon0, lat: lat0 }, w, h, map.body), x, y);
		const scale = view0.scale * factor;
		const b = a && pick(camera({ scale, lon: lon0, lat: lat0 }, w, h, map.body), x, y);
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
			const k = 1 - (1 - t) ** 3; // easeOutCubic, like the core's glide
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

	const onDown = (e) => {
		if (e.target !== canvas || e.pointerType === "mouse") return;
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
	};

	const onMove = (e) => {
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
	};

	const finish = (e) => {
		const [x, y] = pos(e);
		if (cand && e.pointerId === cand.id) {
			stop(e);
			const wasZoom = cand.zooming;
			const quick = e.timeStamp - cand.t <= TAP_MS &&
				Math.hypot(x - cand.x, y - cand.y) <= TAP_SLOP;
			const { x: cx, y: cy } = cand;
			cand = null;
			if (!wasZoom && quick && e.type === "pointerup") {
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
		if (e.type !== "pointerup") return;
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

	// A handled double-tap may also surface as dblclick (the core
	// would zoom a second time). Swallow that one; mouse dblclick,
	// which never sets suppressDbl, keeps the core's own zoom.
	const onDbl = (e) => {
		if (e.target !== canvas || !suppressDbl) return;
		const [x, y] = pos(e);
		if (e.timeStamp - suppressDbl.t <= 600 &&
				Math.hypot(x - suppressDbl.x, y - suppressDbl.y) <= AGAIN_PX) {
			stop(e); suppressDbl = null;
		}
	};

	const opts = { capture: true, passive: false };
	host.addEventListener("pointerdown", onDown, opts);
	host.addEventListener("pointermove", onMove, opts);
	host.addEventListener("pointerup", finish, opts);
	host.addEventListener("pointercancel", finish, opts);
	host.addEventListener("dblclick", onDbl, opts);

	const dispose = () => {
		cancelAnimationFrame(anim); anim = 0;
		host.removeEventListener("pointerdown", onDown, opts);
		host.removeEventListener("pointermove", onMove, opts);
		host.removeEventListener("pointerup", finish, opts);
		host.removeEventListener("pointercancel", finish, opts);
		host.removeEventListener("dblclick", onDbl, opts);
	};
	return { dispose, stats };
}
