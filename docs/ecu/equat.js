// Reads one .equat file over HTTP Range. CC0-1.0.
// A plain JavaScript port of @equat/core and @equat/reader (hfu/equat, commit d6a4d40, CC0-1.0),
// cut down to what ecu needs: one URL, vector, MLT, authalic, one body.
// Format: https://github.com/hfu/equat/blob/main/documents/SPEC.md

import { bodyOf, interleave } from "./hpx.js";
import { PLANES } from "./yozora.js";

const HEAD = 16384, GZIP = 2, MLT = 6;
// Declared lengths are capped before reading (real bundles: ~1 KB / ~0.3 KB,
// hokkaido/osm-world-1, 2027-01-01): a lazy bundle must not eat memory on a claim.
const META_CAP = 1 << 20, ROOT_CAP = 64 << 20;
const fail = (why) => { throw new Error("ecu: " + why); };

const nameOf = (url) => String(url).split(/[?#]/)[0].split("/").pop() || String(url);

export class Equat {
	requests = 0;
	bytes = 0;
	#leaves = new Map();
	#ac = new AbortController();
	close() { this.#ac.abort(); }

	/** any: do not ask for the layers of the yozora schema.
	 *  autoload: the page's kind -> entry table (interfaces.md). A bundle whose kind is in it
	 *  is not checked as a vector bundle; ecu.js hands it to that entry's loader. */
	static async open(url, any, autoload) {
		const e = Equat.start(url, any, autoload);
		await e.ready;
		return e;
	}
	/** Begin opening without waiting: counts are live, `ready` settles when
	 *  the kind is known, close() aborts the reads. */
	static start(url, any, autoload) {
		const e = new Equat();
		e.url = String(url); e.name = nameOf(url);
		e.ready = (async () => {
			if (/(\/|\.json|\.pmtiles)$/i.test(e.url.split(/[?#]/)[0])) fail("this looks like a bundle of 12 PMTiles files or its catalog. ecu opens one .equat file. Pack the bundle with `equat pack` first.");
			await e.#init(any, autoload);
			return e;
		})().catch((err) => { throw new Error(`${err.message} (${e.name})`, { cause: err }); });
		e.ready.catch(() => {});   // an abandoned start must not go unhandled; awaiters still see it
		return e;
	}

	async #init(any, autoload) {
		const b = (this.head = await this.#range(0, HEAD, true));
		if (String.fromCharCode(...b.subarray(0, 7)) === "PMTiles") fail("this is a PMTiles file. ecu opens one .equat file.");
		if (b.length < 144 || String.fromCharCode(...b.subarray(0, 7)) !== "equat\0\0") fail("this is not an .equat file.");
		if (b[7] !== 1) fail(`.equat version ${b[7]} is not known.`);
		const dv = new DataView(b.buffer, b.byteOffset), u64 = (o) => Number(dv.getBigUint64(o, true)), deg = (o) => dv.getInt32(o, true) / 1e7;
		this.leafOffset = u64(40); this.dataOffset = u64(56);
		this.zip = b[0x61]; this.tileZip = b[0x62];
		this.minOrder = b[0x64]; this.maxOrder = b[0x65];
		this.center = [deg(0x77), deg(0x7b)];
		for (const z of [this.zip, this.tileZip]) if (z > GZIP) fail("this file uses brotli or zstd. ecu reads gzip only.");
		if (u64(32) > META_CAP) fail(`the metadata claims ${u64(32)} bytes. ecu reads at most ${META_CAP}.`);
		const meta = u64(32) ? JSON.parse(new TextDecoder().decode(await unzip(await this.#range(u64(24), u64(32)), this.zip, META_CAP))) : {};
		this.body = bodyOf(meta.ellipsoid);
		if (!this.body) fail(`the ellipsoid "${meta.ellipsoid}" is not one ecu knows.`);
		if (meta.kind !== undefined) {
			// a module bundle: the catalog names its kind, the page's table says what loads for it.
			// Nothing in the metadata is an instruction; in particular no URL in it is ever imported.
			if (!autoload || !Object.hasOwn(autoload, meta.kind) || !autoload[meta.kind]) fail(`this bundle holds "${meta.kind}". ecu draws vector bundles only, unless options.autoload names a module for that kind.`);
			this.kind = meta.kind; this.meta = meta;
			this.attribution = String(meta.attribution ?? meta.source ?? "");
			return;
		}
		if (meta.lat !== "authalic") fail(`this bundle is on the ${meta.lat ?? "geodetic"} latitude, so it would be drawn ${this.body.earth ? "up to 14 km" : "in the wrong place"} off. ecu draws authalic bundles only. Bake it again on the authalic latitude.`);
		if (b[0x63] !== MLT) fail(`the tiles are ${b[0x63] === 1 ? "MVT" : "not MLT"}. ecu reads MLT only. Bake the bundle again as MLT.`);
		const layers = meta.layers ?? meta.vector_layers?.map((l) => l.id);
		if (!any && layers && !layers.some((l) => PLANES.includes(l))) fail(`the layers (${layers.slice(0, 3).join(", ")}, …) are not in the yozora schema.`);
		this.attribution = String(meta.attribution ?? meta.source ?? "");
		if (u64(16) > ROOT_CAP) fail(`the root directory claims ${u64(16)} bytes. ecu reads at most ${ROOT_CAP}.`);
		this.root = directory(await unzip(await this.#range(u64(8), u64(16)), this.zip, ROOT_CAP));
	}

	async #range(offset, length, first) {
		if (this.head && offset + length <= this.head.length) return this.head.subarray(offset, offset + length);
		this.requests++;
		// Chromium makes Range requests to one URL wait for each other behind its HTTP cache, so do not use that cache
		const r = await fetch(this.url, { headers: { Range: `bytes=${offset}-${offset + length - 1}` }, cache: "no-store", signal: this.#ac.signal });
		if (r.status !== 206) { r.body?.cancel(); fail(r.ok ? "this server does not support HTTP Range requests." : `HTTP ${r.status}`); }
		const etag = r.headers.get("etag");
		if (first) this.etag = etag; else if (etag !== this.etag) { r.body?.cancel(); fail("the file changed while it was open. Load the page again."); }
		const b = new Uint8Array(await r.arrayBuffer());
		this.bytes += b.length;
		if (!first && b.length < length) fail("the file ends too early.");
		return b;
	}

	/** Directory entry { id, offset, length } of a tile, or null */
	async find(order, face, ix, iy) {
		const id = 4 * (4 ** order - 1) + face * 4 ** order + interleave(ix, iy);
		let dir = this.root;
		for (let depth = 0; depth < 4; depth++) {
			let lo = 0, hi = dir.length;
			while (lo < hi) { const m = (lo + hi) >> 1; if (dir[m].id <= id) lo = m + 1; else hi = m; }
			const e = dir[lo - 1];
			if (!e) return null;
			if (e.run) return id < e.id + e.run ? e : null;
			let leaf = this.#leaves.get(e.offset);
			if (!leaf) {
				leaf = this.#range(this.leafOffset + e.offset, e.length).then((b) => unzip(b, this.zip)).then(directory);
				leaf.catch(() => this.#leaves.delete(e.offset));
				if (this.#leaves.size > 63) this.#leaves.delete(this.#leaves.keys().next().value);
				this.#leaves.set(e.offset, leaf);
			}
			dir = await leaf;
		}
		return fail("the directories are nested too deeply.");
	}
	/** The MLT bytes of an entry */
	async read(e) { return unzip(await this.#range(this.dataOffset + e.offset, e.length), this.tileZip); }
}

async function unzip(b, how, cap = Infinity) {
	if (how !== GZIP) { if (b.length > cap) fail(`this part expands to more than ${cap} bytes.`); return b; }
	const parts = []; let total = 0;
	for await (const part of new Blob([b]).stream().pipeThrough(new DecompressionStream("gzip"))) {
		total += part.length;
		if (total > cap) fail(`this part expands to more than ${cap} bytes.`);
		parts.push(part);
	}
	const out = new Uint8Array(total); let at = 0;
	for (const part of parts) { out.set(part, at); at += part.length; }
	return out;
}

/** Directory: a count, then the id steps, run lengths, lengths and offsets, all as varints */
function directory(b) {
	let p = 0;
	const varint = () => { let v = 0, m = 1, c; do { c = b[p++]; v += (c & 127) * m; m *= 128; } while (c > 127); return v; };
	const out = Array.from({ length: varint() }, () => ({ id: 0, run: 0, length: 0, offset: 0 }));
	let id = 0, end = 0;
	for (const e of out) e.id = id += varint();
	for (const e of out) e.run = varint();
	for (const e of out) e.length = varint();
	for (const e of out) { const v = varint(); e.offset = v ? v - 1 : end; end = e.offset + e.length; }
	return out;
}
