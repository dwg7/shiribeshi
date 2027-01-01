// ecu: draws .equat files, one over the other, on a WebGL2 globe.
// Loading, input and the draw loop follow EqualTiles site/viewer/globe.js and main.js (commit 0d4c923).
// Copyright (c) 2026 Kenji Yoshida. MIT License, see LICENSES/equaltiles-MIT.txt
//
//   const map = await Ecu.open(canvas, ["world.equat", "town.equat"], { scale: 25000, center: [141.35, 43.07] });
//   map.view, map.go({ scale, center }), map.stats, map.on("settle", fn), map.close()

import { Equat } from "./equat.js";
import { EARTH } from "./hpx.js";
import { Globe } from "./globe.js";
import { covers, decode } from "./cell.js";
import { dial } from "./dial.js";
import { names, namesIn } from "./names.js";
import { nightsky } from "./nightsky.js";
import { style } from "./style.js";
import { camera, glide, orderFor, pick, roundScale, scaleRange, select } from "./view.js";

const LOADS = 8;       // requests at one time
const MARGIN = 64;     // load cells this many px outside the screen: their buildings may reach into it
const REST = 120;      // ms without a change of scale before new names come
const BUDGET = 12;     // ms per frame to hand tiles to the GPU

export class Ecu {
	/** urls: .equat files, first at the bottom. A plain URL is required: if it cannot
	 *  be drawn, none is opened. { url, lazy: true } may arrive late (interfaces.md):
	 *  its head/metadata are read in the background, it must turn out to be a module
	 *  bundle, and it never counts as the vector bundle a map needs.
	 *  options: scale, center: [lon, lat], yozora(layer, props, type), style (nightsky.js),
	 *  renderer(canvas, again) (globe.js), modules (interfaces.md; the core imports none),
	 *  autoload: kind -> { name, hatch, attribution, load }. The page writes the table;
	 *  a bundle only names its kind. Loading never blocks the first picture. */
	static async open(canvas, urls, options = {}) {
		for (const [kind, entry] of Object.entries(options.autoload ?? {}))
			if (entry?.slot !== undefined && entry.slot !== "ground")
				throw new Error(`ecu: autoload slot "${entry.slot}" for "${kind}" is not known. The one slot is "ground".`);
		const given = [urls].flat().map((u) => (u && typeof u === "object" ? u : { url: u }));
		if (!given.length || given.some((g) => !g.url)) throw new Error("ecu: no .equat file was given.");
		// lazy bundles start reading now, in the background; required ones are awaited
		const slots = given.map((g) => (g.lazy ? lazyStub(g.url, options, canvas) : null));
		let opened;
		try {
			opened = await Promise.all(given.map((g, i) => slots[i] ?? Equat.open(g.url, !!options.yozora, options.autoload)));
		} catch (e) { for (const s of slots) s?.close(); throw e; }
		const files = opened.filter((f) => f && !f.kind && !f.autoload);
		// One map, one body, named by the required bundles (interfaces.md).
		const bodies = [...new Set(opened.filter((f) => f?.body).map((f) => f.body.key))];
		const givenModules = [options.modules ?? []].flat();
		for (const m of givenModules) if (m?.body && !bodies.includes(m.body.key)) bodies.push(m.body.key);
		if (bodies.length > 1) {
			for (const s of slots) s?.close();
			throw new Error(`ecu: these bundles are not one body (${bodies.join(", ")}).`);
		}
		const body = opened.find((f) => f?.body)?.body ?? givenModules.find((m) => m?.body)?.body ?? EARTH;
		if (!files.length && body.earth) {
			for (const s of slots) s?.close();
			throw new Error("ecu: no vector .equat file was given. A module bundle needs a vector bundle under it, declared as a required bundle.");
		}
		const stubs = opened.map((f, i) => slots[i] ?? (f.kind ? autoloadStub(options.autoload[f.kind], f, canvas) : null)).filter(Boolean);
		for (const stub of stubs) stub.body = body;
		let map;
		const again = () => map?.go({});
		try {
			map = new Ecu(canvas, files, { ...options, body, modules: [...givenModules, ...stubs] },
				await (options.renderer?.(canvas, again) ?? new Globe(canvas, again)));
		} catch (e) { for (const stub of stubs) stub.close(); throw e; }
		for (const stub of stubs) stub.start();   // after the map exists: the first picture does not wait
		return map;
	}

	#style;
	#cells = new Map();     // cell key -> { tiles, done, used }: the finest tile of each file, none under a full cover
	#tiles = new Map();     // tile key -> Promise of a decoded tile
	#drawn = [];            // the tiles handed to the renderer in its last frame
	#shown = [];            // the tiles of the last complete picture, one list per file, kept while the new one loads
	#names = { order: -1, list: [] };   // the names to show, of one order
	#frame = 0; #timer = 0; #loading = 0; #count = 0; #visible = [];
	#start = 0; #zoomed = -Infinity; #settled = null; #failed = 0;
	#down = new Map(); #glide = null;   // the fingers on the map; the way left after a flick
	#on = {}; #off = new AbortController();

	constructor(canvas, files, { scale = 25000, center, yozora, style = nightsky, modules = [], body = EARTH }, globe) {
		this.canvas = canvas; this.files = files; this.yozora = yozora; this.body = body;
		const orders = [...files, ...modules].filter((f) => f?.minOrder !== undefined);
		this.range = orders.length
			? scaleRange(Math.min(...orders.map((f) => f.minOrder)), Math.max(...orders.map((f) => f.maxOrder)), body)
			: scaleRange(0, 13, body);
		center ??= files.at(-1)?.center ?? modules.find((m) => m?.center)?.center ?? [0, 0];
		this.modules = [modules].flat();
		for (const m of this.modules) {
			if (!m || typeof m !== "object") throw new Error("ecu: a module is an object (documents/notes/interfaces.md).");
			for (const k of ["frame", "draw", "stats", "close"])
				if (m[k] !== undefined && typeof m[k] !== "function") throw new Error(`ecu: module ${k} must be a function.`);
		}
		this.globe = globe;
		for (const m of this.modules) if (m.autoload) m.credit = (a) => this.#credit(a);   // a lazy bundle's source line arrives late
		this.names = names(canvas);
		this.#note();
		this.style = style;
		this.#input();
		this.go({ scale, center });
	}

	/** The colours. They may change at any time: nothing is read or decoded again */
	get style() { return this.#style; }
	set style(colors) {
		this.#style = style(colors, this.body);
		this.note.style.color = colors.note; this.note.style.setProperty("--ecu", colors.ground);
		this.#draw();
	}
	get view() { return { scale: this.at.scale, center: [this.at.lon, this.at.lat] }; }
	/** Copy the tile addresses of the last frame, in file order from bottom to top. */
	drawnTiles() {
		return this.#drawn.map((tiles) => tiles.map(({ order, face, ix, iy }) => ({ order, face, ix, iy })));
	}
	/** cells on the screen, requests and bytes since open (modules counted in), ms from the last move to the
	 *  complete picture (null until then). files: the same for each file, bottom first; its cells are those it has
	 *  a tile for. modules, when any: what each module's stats() said, with its name. */
	get stats() {
		const files = this.files.map(({ name, requests, bytes }, i) => ({ name, cells: this.#visible.filter((c) => this.#cells.get(c.key)?.tiles[i]).length, requests, bytes }));
		const sum = (k) => files.reduce((a, f) => a + f[k], 0);
		const modules = this.modules.map((m) => {
			let said = {};
			try { said = m.stats?.() ?? {}; } catch (e) { said = { error: String(e?.message ?? e) }; }
			return { ...said, name: m.name ?? "module" };
		});
		const msum = (k) => modules.reduce((a, m) => a + (Number.isFinite(m[k]) ? m[k] : 0), 0);
		return { cells: this.#visible.length, requests: sum("requests") + msum("requests"), bytes: sum("bytes") + msum("bytes"),
			settledMs: this.#settled, files, ...(modules.length ? { modules } : {}) };
	}
	go({ scale = this.at?.scale, center = [this.at.lon, this.at.lat] }) {
		const [lon, lat] = center.map(Number);
		if (![+scale, lon, lat].every(Number.isFinite) || !(scale > 0)) throw new Error("ecu: scale and center must be numbers.");
		this.#glide = null;
		if (this.#failed) { this.#failed = 0; for (const [k, s] of this.#cells) if (s.failed) this.#cells.delete(k); }
		// however the scale changes, new names wait for a rest (a linked map gets its scale from a page)
		if (this.at && this.#clamp(+scale) !== this.at.scale) this.#zoomed = performance.now();
		this.at = { scale: this.#clamp(+scale), lon: wrap(lon), lat: Math.max(-89.9, Math.min(89.9, lat)) };
		this.#touch();
	}
	/** events: "draw" (nothing), "settle" (stats), "error" (Error) */
	on(name, fn) { (this.#on[name] ??= []).push(fn); return this; }
	close() {
		this.#off.abort(); this.sizes.disconnect(); this.note.remove(); this.names.close();
		cancelAnimationFrame(this.#frame); clearTimeout(this.#timer);
		for (const m of this.modules) try { m.close?.(); } catch (e) { this.#emit("error", e); }
		this.globe.close();
		this.#drawn = [];
	}

	#emit(name, v) { for (const fn of this.#on[name] ?? []) fn(v); }
	#clamp(s) { return Math.max(this.range[0], Math.min(this.range[1], s)); }
	#touch() { this.#start = performance.now(); this.#settled = null; this.#draw(); }
	#draw() { if (!this.#off.signal.aborted) this.#frame ||= requestAnimationFrame(() => { this.#frame = 0; this.#render(); }); }

	#render() {
		const cv = this.canvas, w = cv.clientWidth, h = cv.clientHeight, dpr = Math.min(devicePixelRatio || 1, 2);
		if (!w || !h || this.globe.lost) return;
		if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
		const now = performance.now();
		if (this.#glide) this.#slide(now);
		const { scale } = this.at, cam = camera(this.at, w, h, this.body), order = orderFor(scale, this.body), cells = select(cam, order, MARGIN), on = cells.filter((c) => c.on);
		this.#count++; this.#visible = on;

		for (const c of cells) {
			const s = this.#cells.get(c.key);
			if (s) s.used = this.#count;
			else if (this.#loading < LOADS) this.#load(c);
		}
		const zooming = now - this.#zoomed < REST;   // then there is one more frame, for the names
		let added = 0;
		const ready = (s) => s?.done && s.tiles.every((t) => {
			if (!t || this.globe.has(t)) return true;
			if (added && performance.now() - now > BUDGET) return false;
			this.globe.add(t, this.body); added++;
			return true;
		});
		const here = cells.map((c) => this.#cells.get(c.key)).filter(ready), done = here.length === cells.length;
		const tiles = this.files.map((_, i) => [...new Set([...(done ? [] : this.#shown[i] ?? []), ...here.map((s) => s.tiles[i])])].filter((t) => t && this.globe.has(t)));
		let pending = 0;
		for (const m of this.modules) if (m.autoload && m.error && !m.reported) { m.reported = true; this.#emit("error", m.error); }
		for (const m of this.modules) {
			try {
				const said = m.frame?.({ scale, cells, on, order, gl: this.globe.gl })?.pending ?? m.pending ?? 0;
				if (Number.isFinite(said) && said > 0) pending += Math.ceil(said);
			} catch (e) { this.#emit("error", e); }   // a module must not crash the map
		}
		this.globe.draw(cam, tiles, scale, dpr, this.#style, this.modules);
		if (this.globe.moduleError) { const e = this.globe.moduleError; this.globe.moduleError = null; this.#emit("error", e); }
		if (pending) this.#draw();   // another frame while a module works, none at rest
		this.#drawn = tiles;
		if (done) this.#shown = tiles; else if (!this.#loading) this.#draw();
		// at a new order the old names stay until the new picture is complete, like the picture itself
		if (done || order === this.#names.order) this.#names = { order, list: cells.flatMap((c) => (this.#cells.get(c.key)?.tiles ?? []).flatMap((t) => (t ? namesIn(t, c, this.body) : [])).reverse()) };
		this.names(cam, scale, dpr, this.#names.list, zooming, this.#style);

		// the sources: a new one at once, an old one goes when the new picture is complete
		for (const [line, a] of this.credits) {
			const has = this.files.some((f, i) => f.attribution === a && on.some((c) => this.#cells.get(c.key)?.tiles[i]))
				|| this.modules.some((m) => m.attribution === a && (m.shown ?? 1) > 0);
			if (line.hidden === has && (has || done)) line.hidden = !has;
		}

		trim(this.#cells, 400, this.#count);
		if (zooming) { clearTimeout(this.#timer); this.#timer = setTimeout(() => this.#draw(), REST); }
		if (done && !zooming && !this.#down.size && !this.#glide && !this.#loading && !pending && this.#settled === null) {   // settle waits for the modules too
			this.#settled = Math.round(performance.now() - this.#start);
			this.#emit("settle", this.stats);
		}
		this.#gauge(cells.filter((c) => !this.#cells.get(c.key)?.done).length + pending);   // the dial counts modules too
		this.#emit("draw");   // last: the page may call go() here
	}

	/** Read what a cell needs, from the top file down. Under a tile that covers the whole cell nothing is read. */
	#load(c) {
		const s = { tiles: [], done: false, used: this.#count };
		this.#cells.set(c.key, s);
		this.#loading++;
		(async () => {
			for (let i = this.files.length - 1; i >= 0; i--) {
				const t = (s.tiles[i] = await this.#tile(i, c));
				if (t && i && covers(t, c)) break;
			}
		})().catch((e) => {
			// show the ground now, and try again at the next move
			s.failed = true; this.#failed++;
			if (this.#on.error) this.#emit("error", e); else console.error(e);
		}).finally(() => { s.done = true; this.#loading--; this.#draw(); });
	}
	/** The finest tile of file i over a cell, or null */
	async #tile(i, c) {
		const file = this.files[i];
		for (let k = Math.min(c.order, file.maxOrder); k >= file.minOrder; k--) {
			const n = 2 ** (c.order - k), ix = Math.floor(c.ix / n), iy = Math.floor(c.iy / n), key = `${i}/${k}/${c.face}/${ix}/${iy}`;
			if (!this.#tiles.has(key)) {
				const e = await file.find(k, c.face, ix, iy);
				if (!e) continue;
				// another cell may have asked for the same tile while we looked it up
				if (!this.#tiles.has(key)) {
					const t = file.read(e).then((b) => decode(b, this.yozora)).then((features) => ({ order: k, face: c.face, ix, iy, features }));
					t.catch(() => this.#tiles.delete(key));
					this.#tiles.set(key, t);
					if (this.#tiles.size > 200) this.#tiles.delete(this.#tiles.keys().next().value);
				}
			}
			return this.#tiles.get(key);
		}
		return null;
	}

	/** Over the canvas: the numbers (open with the dial), the sources (close with the i), and under them the dial, the scale and the i */
	#note() {
		// plates with no light through them: names of the map lie under them
		const plate = ";width:fit-content;border-radius:4px;background:var(--ecu)", box = (this.note = document.createElement("div")), parent = this.canvas.parentElement;
		if (getComputedStyle(parent).position === "static") parent.style.position = "relative";
		box.className = "ecu-note";
		box.style.cssText = "position:absolute;left:0;right:0;bottom:0;display:grid;gap:6px;padding:6px 8px;font:10px/1.5 system-ui,sans-serif;pointer-events:none";
		this.gauge = box.appendChild(document.createElement("div"));
		this.gauge.style.cssText = "padding:4px 8px;white-space:pre-line;font-variant-numeric:tabular-nums" + plate;
		this.gauge.hidden = true;
		// some bundles write their attribution as HTML: show its text only. A line shows while a file that has it is on the screen.
		// A lazy bundle's line is added when its kind is known, hidden, and shows with its module (see #credit).
		const credit = box.appendChild(document.createElement("div"));
		credit.style.cssText = "padding:0 8px" + plate;
		this.creditBox = credit; this.credits = [];
		for (const a of [...this.files.map((f) => f.attribution), ...this.modules.map((m) => m.attribution)])
			this.#credit(a);
		const row = box.appendChild(document.createElement("div"));
		// the size of MapLibre's NavigationControl: 29 px, one plate, a thin line between the buttons. The colours stay under those of the map
		row.style.cssText = "display:flex;box-shadow:0 0 0 1px rgba(128,128,128,.3)" + plate;
		const button = (onclick) => {
			const b = row.appendChild(document.createElement("button"));
			b.type = "button"; b.onclick = onclick;
			b.style.cssText = "pointer-events:auto;cursor:pointer;height:29px;min-width:29px;padding:0;border:0;border-radius:4px;background:none;color:inherit;font:12px system-ui,sans-serif;font-variant-numeric:tabular-nums";
			return b;
		};
		this.dial = dial(button((e) => { e.currentTarget.ariaExpanded = !(this.gauge.hidden = !this.gauge.hidden); this.#draw(); }));
		this.button = button(() => this.go({ scale: roundScale(this.at.scale) }));
		this.button.title = "Go to the nearest round scale";
		const info = button(() => { info.ariaExpanded = !(credit.hidden = !credit.hidden); });
		info.title = "Sources of the data on the screen"; info.ariaExpanded = true;
		info.innerHTML = '<svg viewBox="0 0 16 16" width="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" style="display:block;margin:auto"><circle cx="8" cy="8" r="7"/><path d="M8 7.5v4M8 4.5h0"/></svg>';
		this.button.style.padding = "0 8px";
		for (const b of [this.button, info]) b.style.cssText += "border-left:1px solid rgba(128,128,128,.3);border-radius:0";
		this.canvas.nextSibling.after(box);
	}
	/** Add a source line, hidden, unless it is already there. Text only, never HTML. */
	#credit(a) {
		if (!a || this.credits.some(([, had]) => had === a)) return;
		const line = this.creditBox.appendChild(document.createElement("div"));
		line.textContent = new DOMParser().parseFromString(a, "text/html").body.textContent;
		line.hidden = true;
		this.credits.push([line, a]);
	}
	#gauge(waiting) {
		this.dial(waiting, this.#failed);
		this.button.textContent = "1:" + Math.round(this.at.scale).toLocaleString("en");
		if (this.gauge.hidden) return;
		const { settledMs, files, modules, ...sum } = this.stats;
		const row = (s) => `${s.cells} cells · ${s.requests} requests · ${Math.round(s.bytes / 1000).toLocaleString("en")} kB`;
		this.gauge.textContent = [`${row(sum)} · ${settledMs ?? "…"} ms`,
			...(files.length > 1 ? files.map((f) => `${f.name} · ${row(f)}`).reverse() : []),
			...(modules ?? []).map((m) => `${m.name} · ${m.requests ?? 0} requests · ${Math.round((m.bytes ?? 0) / 1000).toLocaleString("en")} kB`)].join("\n");
	}

	/** Move the ground under px (x0, y0) to px (x1, y1), and multiply the scale by f */
	#drag(x0, y0, x1, y1, f = 1) {
		const { clientWidth: w, clientHeight: h } = this.canvas, a = pick(camera(this.at, w, h, this.body), x0, y0), scale = this.#clamp(this.at.scale * f);
		const b = pick(camera({ ...this.at, scale }, w, h, this.body), x1, y1);
		this.go({ scale, center: a && b ? [this.at.lon + wrap(a[0] - b[0]), this.at.lat + a[1] - b[1]] : undefined });
	}
	/** One frame of a glide: fast first, then slower, and at the end nothing runs */
	#slide(now) {
		const g = this.#glide, t = Math.min(1, (now - g.start) / g.ms), k = 1 - (1 - t) ** 3, x = this.canvas.clientWidth / 2, y = this.canvas.clientHeight / 2;
		this.#drag(x, y, x + g.x * (k - g.k), y + g.y * (k - g.k));
		g.k = k;
		if (t < 1) this.#glide = g;   // go() has stopped it
	}
	#input() {
		let track = null;   // the last moves of one finger; none after a pinch
		const cv = this.canvas, down = this.#down, signal = this.#off.signal;
		const listen = (name, fn) => cv.addEventListener(name, fn, { signal, passive: false });
		cv.style.touchAction = "none";
		listen("pointerdown", (e) => {
			cv.setPointerCapture(e.pointerId); down.set(e.pointerId, [e.offsetX, e.offsetY]);
			track = down.size === 1 ? [[e.timeStamp, e.offsetX, e.offsetY]] : null;
			this.#glide = null;
		});
		listen("pointermove", (e) => {
			const p = down.get(e.pointerId), q = [e.offsetX, e.offsetY];
			if (!p) return;
			down.set(e.pointerId, q);
			if (track?.push([e.timeStamp, ...q]) > 32) track.shift();
			if (down.size === 1) this.#drag(...p, ...q);
			else if (down.size === 2) {
				const o = [...down].find(([id]) => id !== e.pointerId)[1], mid = (r) => [(r[0] + o[0]) / 2, (r[1] + o[1]) / 2], far = (r) => Math.max(1, Math.hypot(r[0] - o[0], r[1] - o[1]));
				this.#drag(...mid(p), ...mid(q), far(p) / far(q));
			}
		});
		for (const name of ["pointerup", "pointercancel"]) listen(name, (e) => {
			if (!down.delete(e.pointerId) || down.size) return;
			const g = name === "pointerup" && track && !matchMedia("(prefers-reduced-motion: reduce)").matches && glide(track, e.timeStamp);
			if (g) this.#glide = { ...g, start: performance.now(), k: 0 };
			this.#touch();
		});
		listen("wheel", (e) => { e.preventDefault(); this.#drag(e.offsetX, e.offsetY, e.offsetX, e.offsetY, Math.exp(e.deltaY * (e.deltaMode ? 0.05 : 0.002))); });
		listen("dblclick", (e) => this.#drag(e.offsetX, e.offsetY, e.offsetX, e.offsetY, 0.5));
		this.sizes = new ResizeObserver(() => this.#touch());
		this.sizes.observe(cv);
	}
}

/** The stub a page's autoload entry gets while its module loads (interfaces.md).
	 *  It is a module like any other: pending 1, shown 0, its attribution from the start.
	 *  The loader runs once, after open; failure is held for the first frame's error event. */
	export function autoloadStub(entry, file, canvas) {
		let real = null, closed = false, started = false;
		const stub = {
			autoload: true, error: null, reported: false,
			attribution: [file.attribution, entry?.attribution].filter(Boolean).join("; "),   // data credit, then the page's line
			get name() { return real?.name ?? entry?.name ?? file.kind; },
			get shown() { return real ? real.shown ?? 1 : 0; },
			get pending() { return stub.error ? 0 : real ? real.pending ?? 0 : 1; },
			frame(args) { return real ? real.frame?.(args) : { pending: stub.error ? 0 : 1 }; },
			draw(...args) { real?.draw?.(...args); },
			stats() {
				// odometer: the core's kind-check reads plus the module's
				const base = { requests: file.requests ?? 0, bytes: file.bytes ?? 0 };
				if (real) { const said = real.stats?.() ?? {};
					return { ...said, requests: base.requests + (said.requests ?? 0), bytes: base.bytes + (said.bytes ?? 0) }; }
				return stub.error ? { ...base, error: String(stub.error.message ?? stub.error) }
					: { ...base, loading: true };
			},
			close() { closed = true; real?.close?.(); },
			start() {
				if (started) return;
				started = true;
				if ((entry?.hatch ?? 1) !== 1) { stub.error = new Error(`ecu: autoload hatch ${entry.hatch} for "${file.kind}" is not hatch 1.`); return; }
				if (typeof entry?.load !== "function") { stub.error = new Error(`ecu: autoload entry for "${file.kind}" has no load function.`); return; }
				Promise.resolve().then(() => entry.load({ canvas, url: file.url, kind: file.kind, meta: file.meta, head: file.head, etag: file.etag })).then((m) => {
					if (!m || typeof m !== "object") throw new Error("ecu: a module is an object (documents/notes/interfaces.md).");
					for (const k of ["frame", "draw", "stats", "close"])
						if (m[k] !== undefined && typeof m[k] !== "function") throw new Error(`ecu: module ${k} must be a function.`);
					if (closed) { m.close?.(); return; }   // the map is gone: free it, never draw with it
					real = m;
					// swapped in before its data opened: an early ready
					// failure is a load failure, held for the next frame
					m.ready?.catch?.((e) => { if (!closed && !(real.shown > 0)) stub.error = e instanceof Error ? e : new Error(String(e)); });
				}).catch((e) => { if (!closed) stub.error = e instanceof Error ? e : new Error(String(e)); });
			},
		};
		return stub;
	}

/** Placeholder for a { url, lazy: true } bundle while its kind is unknown
 *  (interfaces.md): pending 1, shown 0, no attribution yet, stats are the
 *  reads as they happen. Becomes an autoload stub, or one error. */
export function lazyStub(url, options, canvas) {
	// any=true: a lazy bundle is never drawn as vector, so vector checks are
	// moot; a vector bundle is refused as one, whatever its layers
	const file = Equat.start(url, true, options.autoload);
	let inner = null, closed = false, started = false, error = null;
	const stub = {
		autoload: true, reported: false, credit: null,
		get error() { return error ?? inner?.error ?? null; },
		set error(e) { error = e; },
		get attribution() { return inner?.attribution ?? ""; },
		get name() { return inner?.name ?? file.name; },
		get shown() { return inner?.shown ?? 0; },
		get pending() { return stub.error ? 0 : inner ? inner.pending : 1; },
		frame(args) { return inner ? inner.frame(args) : { pending: stub.error ? 0 : 1 }; },
		draw(...args) { inner?.draw(...args); },
		stats() {
			if (inner) return inner.stats();
			const base = { requests: file.requests, bytes: file.bytes };
			return stub.error ? { ...base, error: String(stub.error.message ?? stub.error) } : { ...base, loading: true };
		},
		close() { closed = true; file.close(); inner?.close(); },
		start() { started = true; inner?.start(); },
	};
	file.ready.then((f) => {
		if (closed) return;
		if (stub.body && f.body && f.body.key !== stub.body.key) {
			stub.error = new Error(`ecu: the lazy bundle "${f.name}" is ${f.body.name}, and this map is ${stub.body.name}. The bundle is dropped.`);
			return;
		}
		if (!f.kind) {
			stub.error = new Error(`ecu: the lazy bundle "${f.name}" turned out to be a vector bundle. Declare it as a required bundle (a plain URL), not { lazy: true }.`);
			return;
		}
		inner = autoloadStub(options.autoload[f.kind], f, canvas);
		stub.credit?.(inner.attribution);   // hidden; it shows with the module
		if (started) inner.start();
	}, (e) => { if (!closed) stub.error = e instanceof Error ? e : new Error(String(e)); });
	return stub;
}

const wrap = (lon) => (lon >= -180 && lon < 180 ? lon : ((lon + 540) % 360 + 360) % 360 - 180);
/** Forget the oldest entries that this frame did not use */
function trim(map, max, frame) {
	if (map.size <= max) return;
	for (const [k] of [...map].filter(([, v]) => v.used < frame).sort((a, b) => a[1].used - b[1].used).slice(0, map.size - max)) map.delete(k);
}
