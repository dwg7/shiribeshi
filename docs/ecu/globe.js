// Derived from EqualTiles site/viewer/globe.js (commit 0d4c923).
// Copyright (c) 2026 Kenji Yoshida. MIT License, see LICENSES/equaltiles-MIT.txt
// Changes for ecu: only the WebGL part is here; it draws the points of the tiles at every frame, not textures of cells; no depth buffer.
//
// A tile is a 16 × 16 grid on the ellipsoid. Its points are kept relative to the tile's centre, and the centre relative
// to the camera (float64 on the CPU), so nothing shakes when close.
// Areas: fans of triangles into the stencil (non-zero winding), then one cover in the colour. So no triangulation is needed.
// Lines: one instance for each segment, its width in screen px.

import { EARTH, ecef, faceToLonLat } from "./hpx.js";
import { AREA as AREAS } from "./yozora.js";
import { PX, pick, toView } from "./view.js";

const SEG = 16, W = SEG + 1;
const HEAD = `#version 300 es
precision highp float; uniform vec3 u_core, u_off; uniform float u_k, u_r; uniform vec2 u_size; uniform vec4 u_color, u_pen;
`;
// a point behind the horizon goes to the horizon, so that areas keep their shape at the rim
const PLACE = HEAD + `uniform mat3 u_rot; layout(location = 0) in vec4 a; layout(location = 1) in vec4 b;
vec3 place(vec3 p) {
	vec3 v = u_rot * p + u_off, n = normalize(v - u_core); bool seen = dot(v, n) < 0.0;
	if (!seen) { float d = length(u_core), c = u_r / d; vec3 u = -u_core / d; v = u_core + u_r * (c * u + sqrt(1.0 - c * c) * normalize(n - dot(n, u) * u)); }
	return vec3(v.xy * u_k / -v.z, seen);
}
`;
const AREA = [PLACE + `void main() { gl_Position = vec4(place(a.xyz).xy * 2.0 / u_size, 0, 1); }`, HEAD + `out vec4 o; void main() { o = u_color; }`];
const ALL = `#version 300 es
void main() { gl_Position = vec4(gl_VertexID == 1 ? 3 : -1, gl_VertexID == 2 ? 3 : -1, 0, 1); }`;
const GLOBE = [ALL, HEAD + `out vec4 o; void main() {
	vec3 d = normalize(vec3(gl_FragCoord.xy - u_size / 2.0, -u_k));
	if (length(u_core - dot(d, u_core) * d) > u_r) discard;
	o = u_color; }`];
// u_pen: half the width, and for dashes: px on, px on and off, px for each metre
const LINE = [PLACE + `out vec2 q; flat out vec2 s;
void main() {
	vec3 p = place(a.xyz), r = place(b.xyz); gl_Position = vec4(0);
	if (b.w <= a.w || p.z + r.z == 0.0) return;   // here a new line starts
	vec2 d = r.xy - p.xy; float l = max(length(d), 1e-4), h = u_pen.x + 0.5; vec2 t = d / l;
	q = vec2((gl_VertexID & 1) == 1 ? l + h : -h, gl_VertexID > 1 ? h : -h); s = vec2(l, a.w * u_pen.w);
	gl_Position = vec4((p.xy + t * q.x + vec2(-t.y, t.x) * q.y) * 2.0 / u_size, 0, 1);
}`, HEAD + `in vec2 q; flat in vec2 s; out vec4 o;
void main() {
	float c = min(clamp(u_pen.x - length(vec2(q.x - clamp(q.x, 0.0, s.x), q.y)) + 0.5, 0.0, 1.0), u_pen.x * 2.0);
	if (u_pen.z > 0.0) {
		if (q.x < 0.0 || q.x > s.x) discard;
		float m = mod(s.y + q.x, u_pen.z); c *= clamp(min(m, u_pen.y - m) + 0.5, 0.0, 1.0);
	}
	if (c <= 0.0) discard;
	o = vec4(u_color.rgb, c);   // the alpha picks the samples (alpha to coverage)
}`];

const colors = new Map();
/** "rgb(…)" -> four numbers from 0 to 1 */
const rgba = (c) => {
	if (!colors.has(c)) { const v = c.match(/[\d.]+/g).map(Number); colors.set(c, [v[0] / 255, v[1] / 255, v[2] / 255, v[3] ?? 1]); }
	return colors.get(c);
};

/** The renderer. ecu.js uses only this of it: lost, has, add, draw, close (documents/notes/interfaces.md).
 *  draw also takes the modules a page handed over, for the one ground slot in the stack. */
export class Globe {
	#tiles = new Map();   // tile -> its buffers, the least used first
	#off = new AbortController();

	/** again: called when the picture was lost and must be drawn again */
	constructor(canvas, again) {
		this.gl = canvas.getContext("webgl2", { antialias: true, alpha: false, depth: false, stencil: true });
		if (!this.gl) throw new Error("ecu: WebGL2 is not available in this browser.");
		this.#init();
		canvas.addEventListener("webglcontextlost", (e) => e.preventDefault(), this.#off);
		canvas.addEventListener("webglcontextrestored", () => { this.#tiles.clear(); this.#init(); again(); }, this.#off);
	}
	#init() {
		const gl = this.gl;
		[this.area, this.line, this.globe] = [AREA, LINE, GLOBE].map((src) => {
			const p = gl.createProgram();
			src.forEach((text, i) => { const s = gl.createShader(i ? gl.FRAGMENT_SHADER : gl.VERTEX_SHADER); gl.shaderSource(s, text); gl.compileShader(s); gl.attachShader(p, s); gl.deleteShader(s); });
			gl.linkProgram(p);
			if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error("ecu: " + gl.getProgramInfoLog(p));
			const u = { p };
			for (const n of ["rot", "core", "off", "k", "r", "size", "color", "pen"]) u[n] = gl.getUniformLocation(p, "u_" + n);
			return u;
		});
		this.blank = gl.createVertexArray();
		gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
		// with no samples (some devices) lines are mixed in by their alpha
		this.soft = gl.getParameter(gl.SAMPLES) > 1 ? gl.SAMPLE_ALPHA_TO_COVERAGE : gl.BLEND;
	}

	get lost() { return this.gl.isContextLost(); }
	has(t) { return this.#tiles.has(t); }
	/** One tile -> one buffer of points [x, y, z, metres along the line], one of fans, and where each style and rank is in them */
	add(t, body = EARTH) {
		const gl = this.gl, n = 2 ** t.order, grid = [];
		for (let r = 0; r < W; r++) for (let q = 0; q < W; q++) grid.push(ecef(...faceToLonLat(t.face, (t.ix + q / SEG) / n, (t.iy + r / SEG) / n, body), 0, body));
		// where the ground is round on the screen, edges are cut into short pieces
		const ctr = grid[(grid.length - 1) / 2], cut = t.order < 8 ? SEG : 0, side = Math.hypot(...ctr.map((_, k) => grid.at(-1)[k] - grid[0][k])) / Math.SQRT2;
		const features = { ground: new Map([[0, [{ parts: [[0, 0, 1, 0, 1, 1, 0, 1]] }]]]), ...t.features }, groups = {}, I = [];
		let V = new Float32Array(1 << 14), v = 0;
		const put = (x, y, d) => {
			if (v + 4 > V.length) { const old = V; V = new Float32Array(2 * old.length); V.set(old); }
			// buildings may reach out of the tile: the last square of the grid goes on there
			const gx = Math.max(0, Math.min(SEG - 1, Math.floor(x * SEG))), gy = Math.max(0, Math.min(SEG - 1, Math.floor(y * SEG))), fx = x * SEG - gx, fy = y * SEG - gy, i = gy * W + gx;
			for (let k = 0; k < 3; k++) V[v++] = (grid[i][k] * (1 - fx) + grid[i + 1][k] * fx) * (1 - fy) + (grid[i + W][k] * (1 - fx) + grid[i + W + 1][k] * fx) * fy - ctr[k];
			V[v++] = d;
		};
		for (const key of Object.keys(features)) {
			if (key === "label") continue;
			const area = AREAS.test(key);
			groups[key] = new Map();
			for (const [rank, list] of features[key]) {
				const from = area ? I.length : v / 4;
				for (const f of list) for (const a of f.parts) {
					const m = a.length / 2, start = v / 4;
					if (m < 2) continue;
					let d = 0;
					put(a[0], a[1], 0);
					for (let i = 1; i < m + area; i++) {
						const x = a[2 * i - 2], y = a[2 * i - 1], j = i % m, dx = a[2 * j] - x, dy = a[2 * j + 1] - y, l = Math.hypot(dx, dy), pieces = Math.ceil(l * cut) || 1;
						for (let s = 1; s <= pieces; s++) put(x + dx * s / pieces, y + dy * s / pieces, d += l / pieces * side);
					}
					if (area) for (let i = start + 1; i < v / 4 - 1; i++) I.push(start, i, i + 1);
				}
				groups[key].set(rank, [from, area ? I.length - from : v / 4 - from - 1]);
			}
		}
		const g = { ctr, groups, points: gl.createBuffer(), fans: gl.createBuffer(), lines: gl.createVertexArray(), areas: gl.createVertexArray() };
		gl.bindVertexArray(g.areas);
		gl.bindBuffer(gl.ARRAY_BUFFER, g.points); gl.bufferData(gl.ARRAY_BUFFER, V.subarray(0, v), gl.STATIC_DRAW);
		gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, g.fans); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, Uint32Array.from(I), gl.STATIC_DRAW);
		gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 16, 0);
		gl.bindVertexArray(g.lines);
		for (const i of [0, 1]) { gl.enableVertexAttribArray(i); gl.vertexAttribDivisor(i, 1); }
		gl.bindVertexArray(null);
		this.#tiles.set(t, g);
	}
	#drop(t, g) { const gl = this.gl; gl.deleteBuffer(g.points); gl.deleteBuffer(g.fans); gl.deleteVertexArray(g.lines); gl.deleteVertexArray(g.areas); this.#tiles.delete(t); }
	/** Free the memory but keep the canvas's context, so that another map can open on the same canvas */
	close() {
		const gl = this.gl;
		this.#off.abort();
		for (const [t, g] of this.#tiles) this.#drop(t, g);
		for (const { p } of [this.area, this.line, this.globe]) gl.deleteProgram(p);
		gl.deleteVertexArray(this.blank);
		gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
	}

	/** files: one list of tiles (added before) for each .equat, bottom first.
	 *  modules: drawn once each in the ground slot (interfaces.md), or none. */
	draw(cam, files, scale, dpr, style, modules = []) {
		const gl = this.gl, w = gl.drawingBufferWidth, h = gl.drawingBufferHeight, { east: e, north: n, up: u } = cam, core = toView(cam, [0, 0, 0]);
		const full = [[0, 0], [cam.w, 0], [0, cam.h], [cam.w, cam.h]].every(([x, y]) => pick(cam, x, y)), plain = rgba(style.ground);
		gl.viewport(0, 0, w, h);
		gl.clearColor(...(full ? plain : rgba(style.sky))); gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
		for (const s of [this.area, this.line, this.globe]) {
			gl.useProgram(s.p);
			gl.uniformMatrix3fv(s.rot, false, [e[0], n[0], u[0], e[1], n[1], u[1], e[2], n[2], u[2]]);
			gl.uniform3fv(s.core, core); gl.uniform1f(s.k, cam.f * dpr); gl.uniform1f(s.r, cam.body.a); gl.uniform2f(s.size, w, h);
		}
		const cover = (color) => { gl.useProgram(this.globe.p); gl.uniform4fv(this.globe.color, color); gl.bindVertexArray(this.blank); gl.drawArrays(gl.TRIANGLES, 0, 3); };
		if (!full) cover(plain);

		// keepStencil: leave the filled stencil standing, for the modules' ground slot; skipCover: fill only
		const areas = (on, key, color, keepStencil = false, skipCover = false) => {
			const some = on.filter(([g]) => g.groups[key]);
			if (!some.length) return;
			// fill the stencil, then put the colour where it is not 0, and make it 0 again
			gl.enable(gl.STENCIL_TEST); gl.colorMask(false, false, false, false);
			gl.stencilFunc(gl.ALWAYS, 0, 255); gl.stencilOpSeparate(gl.FRONT, gl.KEEP, gl.KEEP, gl.INCR_WRAP); gl.stencilOpSeparate(gl.BACK, gl.KEEP, gl.KEEP, gl.DECR_WRAP);
			gl.useProgram(this.area.p);
			for (const [g, off] of some) {
				gl.uniform3fv(this.area.off, off); gl.bindVertexArray(g.areas);
				for (const [first, count] of g.groups[key].values()) gl.drawElements(gl.TRIANGLES, count, gl.UNSIGNED_INT, first * 4);
			}
			gl.colorMask(true, true, true, true); gl.stencilFunc(gl.NOTEQUAL, 0, 255);
			gl.stencilOp(gl.KEEP, gl.KEEP, keepStencil ? gl.KEEP : gl.ZERO);
			if (!skipCover) cover(color); if (!keepStencil) gl.disable(gl.STENCIL_TEST);
		};
		const lines = (on, key, rank, color, width, dash) => {
			const s = this.line, faint = color[3] < 1;
			gl.useProgram(s.p); gl.uniform4fv(s.color, color);
			gl.uniform4f(s.pen, width * dpr / 2, dash ? dash[0] * width * dpr : 0, dash ? (dash[0] + dash[1]) * width * dpr : 0, dpr / (scale * PX));
			gl.enable(this.soft);
			if (faint) {   // half-transparent lines must not add up where they cross: the stencil lets each sample through once
				gl.enable(gl.BLEND); gl.blendColor(0, 0, 0, color[3]); gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE_MINUS_CONSTANT_ALPHA);
				gl.enable(gl.STENCIL_TEST); gl.stencilFunc(gl.EQUAL, 0, 255); gl.stencilOp(gl.KEEP, gl.KEEP, gl.INCR);
			}
			for (const [g, off] of on) {
				const [first, count] = g.groups[key]?.get(rank) ?? [0, 0];
				if (count < 1) continue;
				gl.uniform3fv(s.off, off); gl.bindVertexArray(g.lines); gl.bindBuffer(gl.ARRAY_BUFFER, g.points);
				// a segment is a point and the next one: the same buffer, one point apart
				for (const i of [0, 1]) gl.vertexAttribPointer(i, 4, gl.FLOAT, false, 16, (first + i) * 16);
				gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
			}
			if (faint) { gl.disable(gl.BLEND); gl.disable(gl.STENCIL_TEST); gl.clear(gl.STENCIL_BUFFER_BIT); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); }
			gl.disable(this.soft);
		};

		const used = new Set(files.flat());
		const groups = [];
		for (const tiles of files) [...new Set(tiles.map((t) => t.order))].sort((a, b) => a - b).forEach((order, i) => {
			groups.push([i, tiles.filter((t) => t.order === order).map((t) => { const g = this.#tiles.get(t); return [g, toView(cam, g.ctr)]; })]);
		});
		const drawGroup = ([i, on], keys) => {
			if (i && !keys) areas(on, "ground", plain);   // finer tiles hide the coarser ones of their file
			for (const { key, color, width, dash, from } of style.stack) {
				if (from < scale || (keys && !keys.has(key))) continue;
				if (!width) { areas(on, key, rgba(color)); continue; }
				for (const rank of [...new Set(on.flatMap(([g]) => [...(g.groups[key]?.keys() ?? [])]))].sort((a, b) => a - b)) {
					const px = width(rank, scale);
					if (px) lines(on, key, rank, rgba(color), px, dash);
				}
			}
		};
		const ground = modules.filter((m) => m.draw);
		if (!ground.length) for (const g of groups) drawGroup(g);
		else {
			// The ground slot: land, water and green of every file and order first, so no finer
			// ground paints over a module and no module is blended once per order. Then each
			// module draws once, with the land stencil standing (stencil is not 0 on land).
			// Water is painted again after, so lakes and rivers inside the land stay water.
			// Lines, buildings and names follow. A module restores the GL state it changes.
			const base = new Set(["land", "water", "landcover"]);
			for (const [i, on] of groups) { if (i) areas(on, "ground", plain); drawGroup([i, on], base); }
			// Earth: the module draws inside the land stencil. Another body has
			// no land to stencil by; its ground is the whole disc (interfaces.md).
			if (cam.body.earth) {
				for (const [, on] of groups) areas(on, "land", plain, true, true);
				gl.enable(gl.STENCIL_TEST); gl.stencilFunc(gl.NOTEQUAL, 0, 255); gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
			}
			for (const m of ground) try { m.draw(gl, cam, scale, dpr); }
				catch (e) { this.moduleError ??= e; }   // a module must not crash the map
				finally { gl.disable(gl.BLEND); gl.colorMask(true, true, true, true);
					gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight); gl.bindVertexArray(null); }
			gl.disable(gl.STENCIL_TEST); gl.clear(gl.STENCIL_BUFFER_BIT);
			const water = style.stack.find(({ key }) => key === "water");
			if (water) for (const [, on] of groups) areas(on, "water", rgba(water.color));
			for (const g of groups) drawGroup(g, new Set(style.stack.map(({ key }) => key).filter((k) => !base.has(k))));
		}
		gl.bindVertexArray(null);
		for (const t of used) { const g = this.#tiles.get(t); this.#tiles.delete(t); this.#tiles.set(t, g); }
		for (const [t, g] of this.#tiles) { if (this.#tiles.size <= Math.max(120, used.size)) break; this.#drop(t, g); }
	}
}
