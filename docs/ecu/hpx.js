// Derived from EqualTiles site/viewer/hpx.js (commit 0d4c923).
// Copyright (c) 2026 Kenji Yoshida. MIT License, see LICENSES/equaltiles-MIT.txt
// Changes for ecu: one body at a time, no global state. The body is a
// parameter (interfaces.md); Earth is the default.
//
// HEALPix NESTED math on the authalic latitude.
// WGS84 is used for GRS80 bundles too: the two differ by at most 0.1 mm.

const D2R = Math.PI / 180, R2D = 180 / Math.PI;
const JRLL = [2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4], JPLL = [1, 3, 5, 7, 0, 2, 4, 6, 1, 3, 5, 7];

/** Ellipsoid name -> [a (m), f]: a bundle carries the name only. */
const ELLIPSOIDS = {
	WGS84: [6378137, 1 / 298.257223563], GRS80: [6378137, 1 / 298.257222101],
	MOON: [1737400, 0], MARS: [3396190, 1 / 169.89444722361179],
	MERCURY: [2439700, 0], VENUS: [6051800, 0],
};
const qOf = (e2, s) => { const e = Math.sqrt(e2); return (1 - e2) * (s / (1 - e2 * s * s) - Math.log((1 - e * s) / (1 + e * s)) / (2 * e)); };
function makeBody(name) {
	const [a, f] = ELLIPSOIDS[name], e2 = f * (2 - f), qp = f ? qOf(e2, 1) : 2;
	const authalicR = a * Math.sqrt(qp / 2);
	return { name, key: name === "GRS80" ? "WGS84" : name, earth: name === "WGS84" || name === "GRS80",
		a, f, e2, qp, authalicR, side0: authalicR * Math.sqrt(Math.PI / 3) };
}
export const EARTH = makeBody("WGS84");
/** The body an ellipsoid name means, or null. No name is Earth. */
export function bodyOf(name) {
	if (name === undefined || name === null) return EARTH;
	const key = String(name).toUpperCase().replace(/[\s_-]/g, "");
	return Object.hasOwn(ELLIPSOIDS, key) ? (key === "WGS84" ? EARTH : makeBody(key)) : null;
}

export const A = EARTH.a, F = EARTH.f, E2 = EARTH.e2;
/** Side of an order 0 cell as a square of the same area (m), Earth */
export const SIDE0 = EARTH.side0;

/** geodetic latitude (rad) -> authalic latitude (rad) */
export const authalic = (phi, body = EARTH) => body.f
	? Math.asin(Math.max(-1, Math.min(1, qOf(body.e2, Math.sin(phi)) / body.qp))) : phi;
/** authalic latitude (rad) -> geodetic latitude (rad), by Newton's method */
export function geodetic(xi, body = EARTH) {
	if (!body.f || Math.abs(xi) >= Math.PI / 2) return xi;
	const { e2 } = body, e = Math.sqrt(e2), t = body.qp * Math.sin(xi);
	let phi = xi;
	for (let i = 0; i < 8; i++) {
		const s = Math.sin(phi), c = Math.cos(phi), w = 1 - e2 * s * s;
		const d = (w * w / (2 * c)) * (t / (1 - e2) - s / w + Math.log((1 - e * s) / (1 + e * s)) / (2 * e));
		phi += d;
		if (Math.abs(d) < 1e-15) break;
	}
	return phi;
}

// 13 bits spread to every other bit (numbers exceed 32 bits, so the high part is spread separately)
const spread13 = (v) => { v = (v | (v << 8)) & 0x00ff00ff; v = (v | (v << 4)) & 0x0f0f0f0f; v = (v | (v << 2)) & 0x33333333; return (v | (v << 1)) & 0x55555555; };
export function interleave(ix, iy) {
	return (spread13(ix >>> 13) | (spread13(iy >>> 13) << 1)) * 0x4000000 + (spread13(ix & 0x1fff) | (spread13(iy & 0x1fff) << 1));
}

/** face, (x, y) in 0..1 -> [lon, lat] in radians (lat is geodetic) */
export function faceToLonLat(face, x, y, body = EARTH) {
	const jr = JRLL[face] - x - y;
	let nr, z;
	if (jr < 1) { nr = jr; z = 1 - nr * nr / 3; } else if (jr > 3) { nr = 4 - jr; z = nr * nr / 3 - 1; } else { nr = 1; z = (2 - jr) * 2 / 3; }
	let t = JPLL[face] * nr + x - y;
	if (t < 0) t += 8 * nr;
	if (t >= 8 * nr) t -= 8 * nr;
	const phi = nr < 1e-15 ? 0 : (Math.PI / 4) * t / nr;
	return [phi > Math.PI ? phi - 2 * Math.PI : phi, geodetic(Math.asin(Math.max(-1, Math.min(1, z))), body)];
}

/** [lon, lat] in degrees (geodetic) -> { face, x, y } */
export function lonLatToFace(lon, lat, body = EARTH) {
	const z = Math.sin(authalic(Math.max(-90, Math.min(90, lat)) * D2R, body)), za = Math.abs(z);
	let tt = (lon / 90) % 4;
	if (tt < 0) tt += 4;
	let face, x, y;
	if (za <= 2 / 3) {
		const jP = 0.5 + tt - 0.75 * z, jM = 0.5 + tt + 0.75 * z, ifp = Math.floor(jP), ifm = Math.floor(jM);
		face = ifp === ifm ? (ifp | 4) : ifp < ifm ? ifp : ifm + 8;
		x = jM - ifm; y = 1 - (jP - ifp);
	} else {
		const ntt = Math.min(3, Math.floor(tt)), tp = tt - ntt, tmp = Math.sqrt(3 * (1 - za));
		const jP = tp * tmp, jM = (1 - tp) * tmp;
		if (z > 0) { face = ntt; x = 1 - jM; y = 1 - jP; } else { face = ntt + 8; x = jP; y = jM; }
	}
	const in01 = (v) => Math.min(Math.max(v, 0), 1 - 1e-15);
	return { face: face % 12, x: in01(x), y: in01(y) };
}

/** lon, lat in radians, height in m -> ECEF [x, y, z] (m) */
export function ecef(lon, lat, h = 0, body = EARTH) {
	const s = Math.sin(lat), c = Math.cos(lat), n = body.a / Math.sqrt(1 - body.e2 * s * s);
	return [(n + h) * c * Math.cos(lon), (n + h) * c * Math.sin(lon), (n * (1 - body.e2) + h) * s];
}
/** ECEF point on (or very near) the ellipsoid -> [lon, lat] in degrees */
export const ecefToLonLat = ([x, y, z], body = EARTH) => [Math.atan2(y, x) * R2D, Math.atan2(z, Math.hypot(x, y) * (1 - body.e2)) * R2D];
