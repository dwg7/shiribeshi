// The names on the map: points of the yozora plane `label`. CC0-1.0.
// They lie level on a canvas of their own over the globe: a cell is turned on the screen, and it would cut them at its edge.

import { EARTH, ecef, faceToLonLat } from "./hpx.js";
import { toScreen } from "./view.js";

/** Of names that touch, keep the higher rank; of the same rank, the one that is on the map already, then the first.
 *  A new name needs more air than one that stays. So nothing blinks while the map moves.
 *  list: [{ text, rank, x, y, w }] in px, x and y the middle. before: Set of the texts on the map. */
export function choose(list, before, size) {
	const out = [], old = (a) => before.has(a.text);
	for (const a of list.sort((a, b) => b.rank - a.rank || old(b) - old(a))) {
		const gap = old(a) ? 2 : 6;
		if (out.every((b) => Math.abs(a.x - b.x) >= (a.w + b.w) / 2 + gap || Math.abs(a.y - b.y) >= size + gap)) out.push(a);
	}
	return out;
}

/** The names of a tile that lie in this cell. A coarse tile is under many cells, so ask each cell for its own. */
export function namesIn(tile, cell, body = EARTH) {
	const n = 2 ** (cell.order - tile.order), s = 2 ** tile.order, out = [];
	for (const [rank, list] of tile.features.label ?? []) for (const f of list) {
		const [x, y] = f.parts[0];
		if (n > 1 && (Math.floor((tile.ix + x) * n) !== cell.ix || Math.floor((tile.iy + y) * n) !== cell.iy)) continue;
		f.at = ecef(...faceToLonLat(cell.face, (tile.ix + x) / s, (tile.iy + y) / s, body), 0, body);
		f.rank = rank;
		out.push(f);
	}
	return out;
}

/** Puts a canvas over the map's. Returns the function that draws names (from namesIn) on it.
 *  zooming: names may only go. New ones wait for the rest, as the cells do, or some would come and go on the way. */
export function names(canvas) {
	const over = document.createElement("canvas"), g = over.getContext("2d");
	let before = new Set();
	over.className = "ecu-names";
	canvas.after(over);
	const draw = (cam, scale, dpr, list, zooming, { name: NAME, nameFrom }) => {
		const { width, height } = canvas, { w, h, C } = cam;
		if (over.width !== width || over.height !== height) {
			over.width = width; over.height = height;
			over.style.cssText = `position:absolute;left:${canvas.offsetLeft}px;top:${canvas.offsetTop}px;width:${w}px;height:${h}px;pointer-events:none`;
		}
		g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, width, height);
		g.setTransform(dpr, 0, 0, dpr, 0, 0);
		g.font = `${NAME.size}px system-ui,sans-serif`; g.textAlign = "center"; g.textBaseline = "middle"; g.lineJoin = "round";
		g.lineWidth = NAME.halo; g.strokeStyle = NAME.around; g.fillStyle = NAME.color;
		const near = [];
		for (const f of list) {
			if (zooming && !before.has(f.name)) continue;
			const P = f.at;
			// not yet at this scale, or behind the horizon
			if (nameFrom(f.rank) < scale || P[0] * (C[0] - P[0]) + P[1] * (C[1] - P[1]) + P[2] * (C[2] - P[2]) < 0) continue;
			const [x, y] = toScreen(cam, P), wide = (f.wide ??= g.measureText(f.name).width);
			if (Math.abs(x - w / 2) < (w + wide) / 2 && y > -NAME.size && y < h + NAME.size) near.push({ text: f.name, rank: f.rank, x, y, w: wide });
		}
		const now = choose(near, before, NAME.size), px = (v) => Math.round(v * dpr) / dpr;   // whole device px keep the letters sharp
		for (const a of now) { g.strokeText(a.text, px(a.x), px(a.y)); g.fillText(a.text, px(a.x), px(a.y)); }
		before = new Set(now.map((a) => a.text));
	};
	draw.close = () => over.remove();
	return draw;
}
