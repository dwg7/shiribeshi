// The yozora schema: which plane and class a feature belongs to. CC0-1.0.

/** The areas that make a place fully covered */
export const BASE = ["land", "water", "landcover"];
/** The keys that are areas; the others are lines. "ground" is a whole tile (globe.js) */
export const AREA = /^(ground|land|water|building)/;
/** The planes of yozora. A bundle with none of them is not yozora. */
export const PLANES = ["zone", "contour", "stream", "boundary", "transport", "building", "works", "zone-outline", "label"];

const ROAD = { tunnel: "tunnel", surface: "road", bridge: "road" }, RAIL = { tunnel: "subway", underground: "subway", surface: "rail", bridge: "rail" };
/** The key of a yozora feature in the stack of style.js, or null when ecu does not draw it. type: 0 point, 1 line, 2 area.
 *  level and state are optional in yozora. Number(): MLT gives 64 bit integers as BigInt. */
export function keyOf({ plane, class: c, state, level, name }, type) {
	const n = Math.min(2, Number(level ?? 0));
	if (plane === "label") return type === 0 && name ? "label" : null;
	if (type === 0 || n < 0) return null;
	if (plane === "zone") return type === 2 && BASE.includes(c) ? c : null;
	if (plane === "building") return type === 2 ? "building" + n : null;
	if (plane === "boundary") return "boundary";
	if (c === "road") return ROAD[state ?? "surface"]?.concat(n) ?? null;
	if (c === "rail") return RAIL[state ?? "surface"]?.concat(n) ?? null;
	return ["river-centerline", "rail-track", "road-edge"].includes(c) ? c : null;
}
