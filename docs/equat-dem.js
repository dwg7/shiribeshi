// Browser Range driver for a raster-dem .equat bundle (slice12/13,
// local copy only). The adopted Hokkaido bundle is 9,057,215,033 bytes
// (EqualTiles A, orders 0-13, hpxd v2) on Source Cooperative, linked
// from https://dwg7.unopengis.org/yotei/ ; it is never downloaded
// whole -- header, metadata, directory leaves and individual hpxd
// tiles are read with HTTP Range, exactly the bytes stage0 cut its
// fixtures from. ecu's own reader refuses kind:"raster-dem", so this
// keeps ecu's header/directory/id math (src/equat.js, src/hpx.js
// interleave) without that refusal, as stage0/equat-range.mjs did in
// Node. Tile bytes are deflate-raw hpxd (tileZip 1), which is what
// hpxd.js createDecoder's read() expects.
import { interleave } from './ecu/src/hpx.js';
import { createDecoder } from './hpxd.js';
import { tileJacobian, sampleMetres } from './relief-grid.js';

export const HOKKAIDO_DEM_URL =
  'https://data.source.coop/smartmaps/foil4gr1/yotei/hokkaido.equat';
export const HOKKAIDO_DEM_BYTES = 9057215033;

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
async function unzip(b, how) {
  if (how !== 2) return b;
  return new Uint8Array(await new Response(
    new Blob([b]).stream().pipeThrough(new DecompressionStream('gzip'))
  ).arrayBuffer());
}

export class EquatDem {
  requests = 0; bytes = 0; tileRequests = 0; tileBytes = 0;
  #leaves = new Map(); #tiles = new Map(); #etag = null;
  constructor(url) { this.url = String(url); }

  static async open(url = HOKKAIDO_DEM_URL) {
    const d = new EquatDem(url);
    const head = await d.#range(0, 16384, true);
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
    d.meta = JSON.parse(new TextDecoder().decode(
      await unzip(await d.#range(d.metaOff, d.metaLen), d.zip)));
    if (d.meta.kind !== 'raster-dem' || d.meta.format !== 'hpxd')
      throw new Error(`equat-dem: kind/format ${d.meta.kind}/${d.meta.format}, want raster-dem/hpxd`);
    if (d.meta.lat !== undefined && d.meta.lat !== 'authalic')
      throw new Error(`equat-dem: lat ${d.meta.lat}, want authalic (EqualTiles A)`);
    d.root = directory(await unzip(await d.#range(d.rootOff, d.rootLen), d.zip));
    return d;
  }

  async #range(offset, length, first = false) {
    this.requests++;
    // cache:'no-store' as in ecu: Chromium serialises Range requests
    // to one URL behind its HTTP cache otherwise.
    const r = await fetch(this.url, {
      headers: { Range: `bytes=${offset}-${offset + length - 1}` },
      cache: 'no-store' });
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
      meta: { kind: this.meta.kind, format: this.meta.format,
        encoding: this.meta.encoding ?? null,
        rootOrder: this.meta.rootOrder ?? null,
        orderStep: this.meta.orderStep ?? null,
        lat: this.meta.lat ?? null, ellipsoid: this.meta.ellipsoid ?? null,
        width: this.meta.width ?? null, face: this.meta.face ?? null,
        attribution: this.meta.attribution ?? this.meta.source ?? null } };
  }
}

/** Driver with the same tile() shape as driver.js (fixture driver),
 *  backed by Range reads of the DEM bundle instead of fixture files. */
export async function createEquatDemDriver(url = HOKKAIDO_DEM_URL) {
  const dem = await EquatDem.open(url);
  // hpxd v3/v4 catalogues may hold only every orderStep-th order above
  // rootOrder (HPXD.md section 4); v1/v2 bundles like hokkaido.equat
  // have neither field and keep rootOrder = minOrder, orderStep = 1.
  const dec = createDecoder({
    read: (face, order, ix, iy) => dem.tileBytesRaw(face, order, ix, iy),
    minOrder: dem.minOrder,
    rootOrder: dem.meta.rootOrder ?? dem.minOrder,
    orderStep: dem.meta.orderStep ?? 1 });
  return {
    dem,
    stats: () => dem.stats(),
    async tile(face, order, ix, iy, scaleDenominator) {
      const t = await dec.heights(order, ix, iy, face);
      if (!t) throw new Error(`equat-dem: tile ${order}/${ix}/${iy} missing`);
      return { face, order, ix, iy, width: t.width, heights: t.data,
        valid: t.valid, jacobian: tileJacobian(face, order, ix, iy),
        scaleDenominator, sampleMetres: sampleMetres(order) };
    },
  };
}
