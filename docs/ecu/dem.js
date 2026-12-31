// Elevation from a raster-dem .equat file, read by HTTP Range. CC0-1.0.
// A module a page chooses (documents/notes/modules.md rule 2), loaded by
// autoload for kind:"raster-dem" bundles: this opens them. The file is never
// downloaded whole: header, metadata, directory leaves and the hpxd
// The container reading follows equat.js in this repository.
// tiles on the screen. Tile bytes are deflate-raw hpxd, as hpxd.js
// createDecoder's read() expects. Which bundle is the page's choice.
//
//   const driver = await dem("https://…/hokkaido.equat");
//   const map = await Ecu.open(canvas, ["world.equat"],
//     { modules: [relief({ canvas, driver })] });
import { interleave } from "./hpx.js";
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

  static async open(url) {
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
    if (d.zip > 2 || d.tileZip > 2)
      throw new Error(`equat-dem: compression ${d.zip}/${d.tileZip} unknown`);
    if (!(d.metaLen > 0) || !(d.rootLen > 0))
      throw new Error('equat-dem: empty metadata or root directory');
    d.meta = JSON.parse(new TextDecoder().decode(
      await unzip(await d.#range(d.metaOff, d.metaLen), d.zip)));
    if (d.meta.kind !== 'raster-dem' || d.meta.format !== 'hpxd')
      throw new Error(`equat-dem: kind/format ${d.meta.kind}/${d.meta.format}, want raster-dem/hpxd`);
    if (d.meta.width !== undefined && d.meta.width !== 512)
      throw new Error(`equat-dem: tile width ${d.meta.width}, want 512`);
    if (d.meta.ellipsoid !== undefined &&
        !/^(grs ?80|wgs ?84)$/i.test(String(d.meta.ellipsoid)))
      throw new Error(`equat-dem: ellipsoid ${d.meta.ellipsoid}, want GRS 80 or WGS 84`);
    for (const k of ['rootOrder', 'orderStep'])
      if (d.meta[k] !== undefined &&
          (!Number.isInteger(d.meta[k]) || d.meta[k] < (k === 'orderStep' ? 1 : 0) || d.meta[k] > 30))
        throw new Error(`equat-dem: ${k} ${d.meta[k]} out of range`);
    if (d.meta.lat !== 'authalic')
      throw new Error(`equat-dem: lat ${d.meta.lat ?? 'missing'}, want authalic; a geodetic bundle would be drawn up to 14 km off`);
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

/** A driver for relief.js: tile(face, order, ix, iy) -> decoded heights
 *  with their geometry, stats() with requests and bytes, attribution
 *  from the bundle metadata. */
export async function dem(url) {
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
    dem, attribution: dem.meta.attribution ?? dem.meta.source ?? "",
    minOrder: dem.minOrder, maxOrder: dem.maxOrder,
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
