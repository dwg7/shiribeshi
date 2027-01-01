// What ecu draws, in which order and how wide: ground, water, green, roads, rails, buildings, boundaries, names. CC0-1.0.
// Only the colours can change: nightsky.js and starlight.js are tables of them.
// Order and widths are from dwg7/mix styles/yozora-nightsky.json (commit c522b81, CC0-1.0); its starlight has the same.
// The other layers there are left out on purpose (documents/DECISIONS.md, 15).
//
// Zoom became scale. An order k cell is a 512 px tile at zoom k + 2 in the source style, so
// zoom 12, 16 and 20 are the scales 1:44,400, 1:2,780 and 1:173 at every latitude on Earth.

import { EARTH } from "./hpx.js";
import { CELL, PX } from "./view.js";

const lerp = (x, stops) => {
	let i = 1;
	while (i < stops.length - 1 && x > stops[i][0]) i++;
	const [x0, y0] = stops[i - 1], [x1, y1] = stops[i];
	return y0 + (y1 - y0) * Math.max(0, Math.min(1, (x - x0) / (x1 - x0)));
};
/** width 0 draws nothing; dash is in line widths; from is the coarsest scale that shows the line */
const line = (key, color, width, dash, from = Infinity) => ({ key, color, width, dash, from });
const px = (w) => () => w;

/** A table of colours -> what ecu draws, on one body. `stack` is for the renderer, `name` and `nameFrom` are for the names. */
export function style(c, body = EARTH) {
	const zoom = (z) => body.side0 / 2 ** (z - 2) / (PX * CELL);
	/** "exponential 1.6" between zoom 12, 16 and 20, written for the scale */
	const P = Math.log2(1.6);
	const grow = (scale) => lerp((zoom(12) / scale) ** P, [[1, 0.35], [(zoom(12) / zoom(16)) ** P, 1], [(zoom(12) / zoom(20)) ** P, 8]]);
	const byRank = (rank) => lerp(rank, [[0.1, 1], [0.5, 3], [0.9, 6], [1, 7]]);
	const way = (times) => (rank, scale) => byRank(rank) * grow(scale) * times;
	/** A road is one line while it is thin. From 3 to 5 px wide it opens into two edges (documents/DECISIONS.md, 31). */
	const open = (w) => lerp(w, [[3, 0], [5, 1]]);
	const edges = (rank, scale) => { const w = way(1)(rank, scale); return w + 1.6 * open(w); };
	const inside = (rank, scale) => { const w = way(1)(rank, scale); return w * open(w); };
	const level = (n) => [
		line("tunnel" + n, c.faint, way(1), [2, 2]),
		line("road" + n, c.road, edges),
		line("road" + n, c.ground, inside),
		line("subway" + n, c.faint, way(0.64), [3, 2]),
		line("rail" + n, c.line, way(0.64)),
		// The source style starts rail tracks at zoom 16 and road edges at 17. Here both start at 1:5,550, where the
		// order 14 cells begin: bvmap has them there in place of the centre lines (documents/DECISIONS.md, 7).
		...(n ? [] : [line("rail-track", c.line, px(1), null, zoom(15)), line("road-edge", c.edge, px(1), null, zoom(15))]),
		{ key: "building" + n, color: c.building },
	];
	/** Bottom to top: the planes of yozora, then level by level for roads, rails and buildings. No width: an area. */
	const stack = [
		{ key: "land", color: c.ground },
		{ key: "water", color: c.water },
		{ key: "landcover", color: c.landcover },
		line("river-centerline", c.river, px(1)),
		line("boundary", c.boundary, (rank) => lerp(rank, [[0.4, 0.8], [0.9, 2]])),
		...level(0), ...level(1), ...level(2),
	];
	/** The coarsest scale for a name. Below rank 0.1 are house numbers. */
	const nameFrom = (rank) => rank < 0.1 ? zoom(17) : Infinity;
	const out = { ...c, stack, nameFrom, name: { size: 12, halo: 3, color: c.text, around: c.halo } };
	for (const { key, color } of [...out.stack, { key: "ground", color: c.ground }, { key: "sky", color: c.sky }]) if (!/^rgba?\(/.test(color)) throw new Error(`ecu: the style has no rgb(…) colour for "${key}".`);
	return out;
}
