// Elevation from a raster-dem .equat file, read by HTTP Range. CC0-1.0.
// A module a page chooses (documents/notes/modules.md rule 2), loaded by
// autoload for kind:"raster-dem" bundles: this opens them. The file is never
// downloaded whole: header, metadata, directory leaves and the hpxd
// The container reading follows equat.js in this repository.
// tiles on the screen. Tile bytes are deflate-raw hpxd, as hpxd.js
// createDecoder's read() expects. Which bundle is the page's choice.
//
//   const driver = await dem("https://…/hokkaido.equat");
//   const driver = demLazy(url, { meta, head, etag });  // returns at once
//   const map = await Ecu.open(canvas, ["world.equat"],
//     { modules: [relief({ canvas, driver })] });
import { bodyOf, interleave } from "./hpx.js";
import { createDecoder } from "./hpxd.js";
import { tileJacobian, sampleMetres } from "./relief-grid.js";

const tileId = (order, face, ix, iy) =>
  4 * (4 ** order - 1) + face * 4 ** order + interleave(ix, iy);

function directory(b) {
  let p = 0;
  const varint = () => { let v = 0, m = 1, c;
    do { c = b[p++]; v += (c & 127) * m; m *= 128; } while (c > 127); return v; };
  const out = Array.from({ length: varint() },
    () => ({ id: 0, run: 0, length: 0, offset: 0 }));
  let id = 0, end = 0;
  for (const e of out) e.id = id += varint();
  for (const e of out) e.run = varint();
  for (const e of out) e.length = varint();
  for (const e of out) { const v = varint(); e.offset = v ? v - 1 : end; end = e.offset + e.length; }
  return out;
}
// Declared metadata/root lengths are capped before reading, as in
// equat.js: real bundles measure ~1 KB / ~0.3 KB (2027-01-01).
const META_CAP = 1 << 20, ROOT_CAP = 64 << 20;
async function unzip(b, how, cap = Infinity) {
  if (how !== 2) {
    if (b.length > cap) throw new Error(`equat-dem: part expands past ${cap} bytes`);
    return b;
  }
  const parts = []; let total = 0;
  for await (const part of new Blob([b]).stream()
      .pipeThrough(new DecompressionStream('gzip'))) {
    total += part.length;
    if (total > cap) throw new Error(`equat-dem: part expands past ${cap} bytes`);
    parts.push(part);
  }
  const out = new Uint8Array(total); let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

export class EquatDem {
  requests = 0; bytes = 0; tileRequests = 0; tileBytes = 0;
  #leaves = new Map(); #tiles = new Map(); #etag = null;
  #ac = new AbortController();
  constructor(url) { this.url = String(url); }

  close() { this.#ac.abort(); }

  static async open(url) {
    const d = new EquatDem(url);
    await d.#init();
    return d;
  }

  /** Lazy open: returns at once. With the head bytes and metadata the
   *  core already read for the kind check, validation and the order
   *  range are known synchronously and the only network left before
   *  tiles can be found is the root directory, read in the
   *  background (`ready`). Without them, head and metadata are read
   *  in the background too. Tile reads await `ready`; requests and
   *  bytes count from the start, so the odometer turns before any
   *  relief shows. */
  static lazy(url, { meta, head, etag } = {}) {
    const d = new EquatDem(url);
    if (etag) d.#etag = etag;
    if (head && meta) {
      d.#head(head);          // offsets, orders, compression; throws now
      d.#checkMeta(meta);     // kind/format/lat; throws now
      d.meta = meta;
      d.ready = d.#root();
    } else {
      d.ready = d.#init();
    }
    d.ready.catch(() => {});  // tile()/ready callers still see it
    return d;
  }

  async #init() {
    const d = this;
    const head = await d.#range(0, 16384, true);
    d.#head(head);
    d.meta = JSON.parse(new TextDecoder().decode(
      await unzip(await d.#range(d.metaOff, d.metaLen), d.zip, META_CAP)));
    d.#checkMeta(d.meta);
    await d.#root();
    return d;
  }

  #head(head) {
    const d = this;
    if (String.fromCharCode(...head.subarray(0, 7)) !== 'equat\0\0')
      throw new Error('equat-dem: not an .equat file');
    if (head[7] !== 1) throw new Error(`equat-dem: version ${head[7]} unknown`);
    const dv = new DataView(head.buffer, head.byteOffset);
    const u64 = o => Number(dv.getBigUint64(o, true));
    d.rootOff = u64(8); d.rootLen = u64(16);
    d.metaOff = u64(24); d.metaLen = u64(32);
    d.leafOff = u64(40); d.leafLen = u64(48);
    d.dataOff = u64(56); d.dataLen = u64(64);
    d.zip = head[0x61]; d.tileZip = head[0x62]; d.tileType = head[0x63];
    d.minOrder = head[0x64]; d.maxOrder = head[0x65];
    const deg = o => new DataView(head.buffer, head.byteOffset).getInt32(o, true) / 1e7;
    d.center = [deg(0x77), deg(0x7b)];
    if (d.zip > 2 || d.tileZip > 2)
      throw new Error(`equat-dem: compression ${d.zip}/${d.tileZip} unknown`);
    if (!(d.metaLen > 0) || !(d.rootLen > 0))
      throw new Error('equat-dem: empty metadata or root directory');
    if (d.metaLen > META_CAP || d.rootLen > ROOT_CAP)
      throw new Error(`equat-dem: metadata/root claim ${d.metaLen}/${d.rootLen} bytes, caps are ${META_CAP}/${ROOT_CAP}`);
  }

  #checkMeta(meta) {
    const d = this;
    d.meta = meta;
    if (d.meta.kind !== 'raster-dem' || d.meta.format !== 'hpxd')
      throw new Error(`equat-dem: kind/format ${d.meta.kind}/${d.meta.format}, want raster-dem/hpxd`);
    if (d.meta.width !== undefined && d.meta.width !== 512)
      throw new Error(`equat-dem: tile width ${d.meta.width}, want 512`);
    d.body = bodyOf(d.meta.ellipsoid);
    if (!d.body)
      throw new Error(`equat-dem: ellipsoid ${d.meta.ellipsoid} is not one ecu knows (WGS84, GRS80, Moon, Mars, Mercury, Venus)`);
    for (const k of ['rootOrder', 'orderStep'])
      if (d.meta[k] !== undefined &&
          (!Number.isInteger(d.meta[k]) || d.meta[k] < (k === 'orderStep' ? 1 : 0) || d.meta[k] > 30))
        throw new Error(`equat-dem: ${k} ${d.meta[k]} out of range`);
    if (d.meta.lat !== 'authalic')
      throw new Error(`equat-dem: lat ${d.meta.lat ?? 'missing'}, want authalic; a geodetic bundle would be drawn in the wrong place`);
  }

  async #root() {
    this.root = directory(await unzip(
      await this.#range(this.rootOff, this.rootLen, !this.#etag), this.zip, ROOT_CAP));
    return this;
  }

  async #range(offset, length, first = false) {
    this.requests++;
    // cache:'no-store' as in ecu: Chromium serialises Range requests
    // to one URL behind its HTTP cache otherwise.
    const r = await fetch(this.url, {
      headers: { Range: `bytes=${offset}-${offset + length - 1}` },
      cache: 'no-store', signal: this.#ac.signal });
    if (r.status !== 206) { r.body?.cancel();
      throw new Error(`equat-dem: range ${offset}+${length}: HTTP ${r.status}`); }
    const etag = r.headers.get('etag');
    if (first) this.#etag = etag;
    else if (etag && this.#etag && etag !== this.#etag) { r.body?.cancel();
      throw new Error('equat-dem: file changed while open; load again'); }
    const b = new Uint8Array(await r.arrayBuffer());
    if (b.length !== length)
      throw new Error(`equat-dem: range ${offset}+${length}: got ${b.length}`);
    this.bytes += b.length;
    return b;
  }

  #leaf(e) {
    if (!this.#leaves.has(e.offset)) {
      const p = this.#range(this.leafOff + e.offset, e.length)
        .then(b => unzip(b, this.zip)).then(directory);
      p.catch(() => this.#leaves.delete(e.offset));
      this.#leaves.set(e.offset, p);
      if (this.#leaves.size > 128) this.#leaves.delete(this.#leaves.keys().next().value);
    }
    return this.#leaves.get(e.offset);
  }

  async #find(order, face, ix, iy) {
    const id = tileId(order, face, ix, iy);
    let dir = this.root;
    for (let depth = 0; depth < 4; depth++) {
      let lo = 0, hi = dir.length;
      while (lo < hi) { const m = (lo + hi) >> 1;
        if (dir[m].id <= id) lo = m + 1; else hi = m; }
      const e = dir[lo - 1];
      if (!e) return null;
      if (e.run) return id < e.id + e.run ? e : null;
      dir = await this.#leaf(e);
    }
    throw new Error('equat-dem: directories nested too deeply');
  }

  /** Compressed hpxd bytes for one tile, or null where bundle has none. */
  tileBytesRaw(face, order, ix, iy) {
    const key = `${face}/${order}/${ix}/${iy}`;
    let p = this.#tiles.get(key);
    if (p) { this.#tiles.delete(key); this.#tiles.set(key, p); return p; }
    p = (async () => {
      const e = await this.#find(order, face, ix, iy);
      if (!e) return null;
      const b = await this.#range(this.dataOff + e.offset, e.length);
      this.tileRequests++; this.tileBytes += b.length;
      return this.tileZip === 2 ? unzip(b, 2) : b;
    })();
    p.catch(() => { if (this.#tiles.get(key) === p) this.#tiles.delete(key); });
    this.#tiles.set(key, p);
    while (this.#tiles.size > 256) this.#tiles.delete(this.#tiles.keys().next().value);
    return p;
  }

  stats() {
    return { url: this.url, requests: this.requests, bytes: this.bytes,
      tileRequests: this.tileRequests, tileBytes: this.tileBytes,
      minOrder: this.minOrder, maxOrder: this.maxOrder,
      dataBytes: this.dataLen,
      meta: { kind: this.meta?.kind, format: this.meta?.format,
        encoding: this.meta?.encoding ?? null,
        rootOrder: this.meta?.rootOrder ?? null,
        orderStep: this.meta?.orderStep ?? null,
        lat: this.meta?.lat ?? null, ellipsoid: this.meta?.ellipsoid ?? null,
        width: this.meta?.width ?? null, face: this.meta?.face ?? null,
        attribution: this.meta?.attribution ?? this.meta?.source ?? null } };
  }
}

/** A driver for relief.js: tile(face, order, ix, iy) -> decoded heights
 *  with their geometry, stats() with requests and bytes, attribution
 *  from the bundle metadata. */
export async function dem(url) {
  return driver(await EquatDem.open(url));
}

/** The same driver, without waiting for the bundle to open: the
 *  root directory (and, without head/meta, the head and metadata)
 *  is read in the background. `ready` settles when tiles can be
 *  found, or rejects with the open error; tile() awaits it, so the
 *  relief module can be built and swapped in at once and its
 *  pending counts the tiles the current picture needs. */
export function demLazy(url, opts) {
  return driver(EquatDem.lazy(url, opts));
}

function driver(dem) {
  // hpxd v3/v4 catalogues may hold only every orderStep-th order above
  // rootOrder (HPXD.md section 4); v1/v2 bundles like hokkaido.equat
  // have neither field and keep rootOrder = minOrder, orderStep = 1.
  let dec = null;
  const decoder = () => dec ??= createDecoder({
    read: (face, order, ix, iy) => dem.tileBytesRaw(face, order, ix, iy),
    minOrder: dem.minOrder,
    rootOrder: dem.meta.rootOrder ?? dem.minOrder,
    orderStep: dem.meta.orderStep ?? 1 });
  return {
    dem, body: dem.body, center: dem.center,
    attribution: dem.meta?.attribution ?? dem.meta?.source ?? "",
    minOrder: dem.minOrder, maxOrder: dem.maxOrder,
    ready: dem.ready ?? Promise.resolve(dem),
    close: () => dem.close(),
    stats: () => dem.stats(),
    async tile(face, order, ix, iy, scaleDenominator) {
      await dem.ready;
      const t = await decoder().heights(order, ix, iy, face);
      if (!t) throw new Error(`equat-dem: tile ${order}/${ix}/${iy} missing`);
      return { face, order, ix, iy, width: t.width, heights: t.data,
        valid: t.valid, jacobian: tileJacobian(face, order, ix, iy, dem.body.authalicR),
        scaleDenominator, sampleMetres: sampleMetres(order, dem.body.authalicR) };
    },
  };
}
