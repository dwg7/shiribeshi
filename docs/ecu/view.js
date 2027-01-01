// Derived from EqualTiles site/viewer/globe.js (commit 0d4c923).
// Copyright (c) 2026 Kenji Yoshida. MIT License, see LICENSES/equaltiles-MIT.txt
// Changes for ecu: the scale sets the camera height and the order; cells are found by walking
// from the middle of the view to the neighbours; no WebGL here, so Node can test it.
//
// The view: { scale, lon, lat }. Straight down, north up. Lengths on screen are CSS px.

import { EARTH, ecef, ecefToLonLat, faceToLonLat, lonLatToFace } from "./hpx.js";

/** One CSS px on paper (m) */
export const PX = 0.00028;
/** A cell is drawn from CELL / 2 up to CELL px wide */
export const CELL = 512;
/** Finer than the bundle by at most this many orders */
export const EXTRA = 4;

const D2R = Math.PI / 180, FOV2 = Math.tan(20 * D2R);
const dot = (p, q) => p[0] * q[0] + p[1] * q[1] + p[2] * q[2];
const sub = (p, q) => [p[0] - q[0], p[1] - q[1], p[2] - q[2]];

/** The order to draw. It depends on the scale only, never on the latitude. */
export const orderFor = (scale, body = EARTH) => Math.max(0, Math.floor(Math.log2(body.side0 / (scale * PX * CELL))) + 1);
/** The scales a bundle can show: [finest, coarsest] */
export const scaleRange = (minOrder, maxOrder, body = EARTH) => [
	body.side0 / 2 ** (maxOrder + EXTRA) / (PX * CELL) * (1 + 1e-9),
	body.side0 / 2 ** minOrder / (PX * CELL / 2) * (1 - 1e-9),
];

/** The nearest round scale by ratio: 1, 2, 2.5 or 5 times a power of ten */
export const roundScale = (s) => {
	const d = 10 ** Math.floor(Math.log10(s)), far = (v) => Math.abs(Math.log(v / s));
	return [1, 2, 2.5, 5, 10].map((v) => v * d).reduce((a, b) => (far(b) < far(a) ? b : a));
};

export function camera({ scale, lon, lat }, w, h, body = EARTH) {
	const lo = lon * D2R, la = lat * D2R, high = scale * PX * h / (2 * FOV2);
	const sl = Math.sin(la), cl = Math.cos(la), so = Math.sin(lo), co = Math.cos(lo);
	return {
		w, h, body, high, f: h / (2 * FOV2), C: ecef(lo, la, high, body),
		east: [-so, co, 0], north: [-sl * co, -sl * so, cl], up: [cl * co, cl * so, sl], here: lonLatToFace(lon, lat, body),
	};
}
/** ECEF -> camera space: x east, y north, z up */
export function toView(cam, P) { const d = sub(P, cam.C); return [dot(d, cam.east), dot(d, cam.north), dot(d, cam.up)]; }
/** ECEF -> CSS px */
export function toScreen(cam, P) {
	const v = toView(cam, P), k = cam.f / Math.max(-v[2], 1e-3);
	return [cam.w / 2 + v[0] * k, cam.h / 2 - v[1] * k];
}
/** CSS px -> [lon, lat] in degrees, or null in the sky */
export function pick(cam, x, y) {
	const vx = (x - cam.w / 2) / cam.f, vy = (cam.h / 2 - y) / cam.f, k = 1 / (1 - cam.body.f);
	const d = [0, 1, 2].map((i) => vx * cam.east[i] + vy * cam.north[i] - cam.up[i]);
	// the ellipsoid becomes a sphere when z is stretched by a / b
	const o = [cam.C[0], cam.C[1], cam.C[2] * k], e = [d[0], d[1], d[2] * k];
	const a = dot(e, e), b = dot(o, e), c = dot(o, o) - cam.body.a ** 2, disc = b * b - a * c;
	if (disc < 0) return null;
	const t = c / (-b + Math.sqrt(disc));   // the near hit, in a form that keeps its digits close to the ground
	return ecefToLonLat(cam.C.map((v, i) => v + d[i] * t), cam.body);
}

/** How a pan goes on after the hand lets go, with the numbers of MapLibre GL JS (handler_inertia.ts).
 *  track: [ms, x, y] of the last moves, now: ms of the release. Returns { x, y, ms }: how far, in px, and for how long. Null: stay. */
export function glide(track, now) {
	const last = track.filter(([t]) => now - t <= 160), from = last.find(([t], i) => now - t <= 60 || i === last.length - 2), to = last.at(-1);
	if (!from || from === to) return null;
	const x = to[1] - from[1], y = to[2] - from[2], px = Math.hypot(x, y);
	if (!px) return null;
	const speed = Math.min(1400, 300 * px / Math.max(16, now - from[0])), s = speed / 750;
	return { x: x / px * speed * s / 2, y: y / px * speed * s / 2, ms: s * 1000 };
}

/** Outline (south, east, north, west corners with the edge middles between them) and centre, ECEF */
const RING = [[0, 0], [0.5, 0], [1, 0], [1, 0.5], [1, 1], [0.5, 1], [0, 1], [0, 0.5], [0.5, 0.5]];
const at = (c, x, y, body) => { const s = 2 ** c.order, [lo, la] = faceToLonLat(c.face, (c.ix + x) / s, (c.iy + y) / s, body); return ecef(lo, la, 0, body); };
const outlines = new Map();
export function outline(c, body = EARTH) {
	const key = body.key + "/" + c.key;
	let r = outlines.get(key);
	if (!r) {
		if (outlines.size > 5000) outlines.clear();
		outlines.set(key, (r = RING.map(([x, y]) => at(c, x, y, body))));
	}
	return r;
}
export const cellAt = (order, face, ix, iy) => ({ order, face, ix, iy, key: `${order}/${face}/${ix}/${iy}` });

/** The cell over one edge: dx, dy is one of (1,0) (-1,0) (0,1) (0,-1). Works over face edges. */
function next(c, dx, dy, body) {
	const n = 2 ** c.order, ix = c.ix + dx, iy = c.iy + dy;
	if (ix >= 0 && iy >= 0 && ix < n && iy < n) return cellAt(c.order, c.face, ix, iy);
	const edge = at(c, 0.5 + dx / 2, 0.5 + dy / 2, body), inside = at(c, 0.5 + dx * 0.45, 0.5 + dy * 0.45, body);
	const f = lonLatToFace(...ecefToLonLat(edge.map((v, i) => 2 * v - inside[i]), body), body);
	return cellAt(c.order, f.face, Math.floor(f.x * n), Math.floor(f.y * n));
}

/** Does the cell touch the screen, grown by `margin` px? */
export function touches(cam, c, margin = 0) {
	const pts = outline(c, cam.body), b2 = (1 - cam.body.f) ** 2;
	if (!pts.some((P) => dot(sub(cam.C, P), [P[0], P[1], P[2] / b2]) > 0)) return false;   // behind the horizon
	const s = pts.slice(0, 8).map((P) => toScreen(cam, P)), x0 = -margin, y0 = -margin, x1 = cam.w + margin, y1 = cam.h + margin;
	const axes = [[1, 0], [0, 1]];
	for (let i = 0; i < 8; i += 2) { const p = s[i], q = s[(i + 2) % 8]; axes.push([q[1] - p[1], p[0] - q[0]]); }
	return axes.every(([ax, ay]) => {
		const a = s.map((p) => p[0] * ax + p[1] * ay), b = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map((p) => p[0] * ax + p[1] * ay);
		return Math.max(...a) > Math.min(...b) && Math.min(...a) < Math.max(...b);
	});
}

/** Every cell of `order` on the screen grown by `margin` px, nearest the middle first. `on` marks those on the screen itself. */
export function select(cam, order, margin = 0) {
	const n = 2 ** order, { face, x, y } = cam.here;
	const queue = [cellAt(order, face, Math.floor(x * n), Math.floor(y * n))], seen = new Set([queue[0].key]);
	for (let i = 0; i < queue.length; i++) {
		const c = queue[i];
		c.on = i === 0 || touches(cam, c, 0);
		for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
			const m = next(c, dx, dy, cam.body);
			if (!seen.has(m.key)) { seen.add(m.key); if (touches(cam, m, margin)) queue.push(m); }
		}
	}
	return queue;
}
