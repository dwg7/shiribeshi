// Derived from the vector part of EqualTiles site/viewer/sources.js (commit 0d4c923).
// Copyright (c) 2026 Kenji Yoshida. MIT License, see LICENSES/equaltiles-MIT.txt
// Changes for ecu: the yozora schema, no canvas: globe.js draws.
//
// MLT bytes -> features sorted by style.

import { decodeTile, extra } from "./vendor/mlt.js";
import { AREA, BASE, keyOf } from "./yozora.js";

/** MLT bytes -> { style key: Map(rank -> [{ box, parts, name }]) }. Coordinates are 0..1 over the tile, y to the north-west.
 *  `yozora(layer, props, type)` may turn other data into yozora properties (null drops the feature). */
export async function decode(bytes, yozora) {
	try { return features(bytes, yozora); } catch (e) {
		if (e !== extra) throw e;
	}
	// this tile is packed with FastPFOR, which few files use: get that part of the decoder, and start again
	Object.assign(extra, await import("./vendor/mlt-fastpfor.js"));
	return features(bytes, yozora);
}

function features(bytes, yozora) {
	const out = {};
	for (const table of decodeTile(bytes, undefined, true, true)) {
		const s = 1 / (table.extent || 4096);
		for (const f of table.getFeatures()) {
			const type = f.geometry.type % 3;   // 0 point, 1 line, 2 area (3..5 are the multi types)
			const p = yozora ? yozora(table.name, f.properties, type) : { plane: table.name, ...f.properties };
			const key = p && keyOf(p, type);
			if (!key) continue;
			const box = [Infinity, Infinity, -Infinity, -Infinity], parts = [];
			for (const ring of f.geometry.coordinates) {
				const a = new Float32Array(ring.length * 2);
				ring.forEach((c, i) => {
					const x = (a[2 * i] = c.x * s), y = (a[2 * i + 1] = c.y * s);
					box[0] = Math.min(box[0], x); box[1] = Math.min(box[1], y); box[2] = Math.max(box[2], x); box[3] = Math.max(box[3], y);
				});
				if (type === 2 && !AREA.test(key)) parts.push(...border(a)); else parts.push(a);
			}
			const rank = Math.round(Number(p.rank ?? 0.3) * 100) / 100, ranks = (out[key] ??= new Map());
			if (!ranks.has(rank)) ranks.set(rank, []);
			ranks.get(rank).push({ box, parts, name: p.name });
		}
	}
	return out;
}

/** The outline of an area as lines, without the parts that only follow the cut at the tile's edge */
function border(a) {
	const out = [], n = a.length / 2;
	let run = [];
	const flush = () => { if (run.length > 2) out.push(Float32Array.from(run)); run = []; };
	for (let i = 0; i < n; i++) {
		const j = (i + 1) % n, x = a[2 * i], y = a[2 * i + 1], u = a[2 * j], v = a[2 * j + 1];
		if ((x === u && (x === 0 || x === 1)) || (y === v && (y === 0 || y === 1))) { flush(); continue; }
		if (!run.length) run.push(x, y);
		run.push(u, v);
	}
	flush();
	return out;
}

/** Is the cell inside the areas of the ground on this tile, with no gap? Looks at 16 × 16 points. */
export function covers(tile, cell) {
	const S = 16, n = 2 ** (cell.order - tile.order), x0 = cell.ix / n - tile.ix, y0 = cell.iy / n - tile.iy, hit = new Uint8Array(S * S);
	for (const key of BASE) for (const f of [...(tile.features[key]?.values() ?? [])].flat()) for (let r = 0; r < S; r++) {
		const y = y0 + (r + 0.5) / S / n, xs = [];
		if (y < f.box[1] || y > f.box[3] || f.box[2] < x0 || f.box[0] > x0 + 1 / n) continue;
		for (const a of f.parts) for (let i = 0, j = a.length - 2; i < a.length; j = i, i += 2) {
			if ((a[i + 1] > y) !== (a[j + 1] > y)) xs.push(a[i] + (a[j] - a[i]) * (y - a[i + 1]) / (a[j + 1] - a[i + 1]));
		}
		for (let q = 0; q < S; q++) { const x = x0 + (q + 0.5) / S / n; if (xs.filter((v) => v < x).length % 2) hit[r * S + q] = 1; }
	}
	return hit.every(Boolean);
}
