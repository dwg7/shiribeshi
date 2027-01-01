// Face-boundary halo for relief. CC0-1.0. Plain JS, no GPU.
//
// Crossing a face edge is an affine map in face coordinates,
// (x, y) -> M (x, y) + T, M a rotation by a multiple of 90 degrees,
// never a reflection; the parameter along the edge is preserved.
// Derived from the face tables in hpx.js; verified against numeric
// stepping across all 48 edges (240/240, slice16) and in
// test/relief-face.test.js. E/W/N/S name the face-coordinate edges
// x=1, x=0, y=1, y=0; they are not geographic directions.
//
// Parallel edges (equatorial<->polar, M = identity): the sample
// lattice continues physically, copy is exact. Rotated edges
// (polar<->polar meridian seams): the grid kinks, a copied sample
// sits hundreds of metres from where the centre tile's Jacobian
// predicts, and copy invents slope. Those bands, and the corner
// block at a three-face vertex, are resampled at the physical
// positions the shader's regular-grid model assumes: reckoned from
// the nearest centre-tile pixel with that pixel's Jacobian, so J
// variation along the edge and the diagonal branch are followed.
import { TILE, faceToLonLat, jacobianAt } from "./relief-grid.js";

const I = [[1, 0], [0, 1]];
const R90 = [[0, 1], [-1, 0]];   // (x, y) -> (y, -x)
const R270 = [[0, -1], [1, 0]];  // (x, y) -> (-y, x)

export function edgeMap(face, dir) {
  if (!Number.isInteger(face) || face < 0 || face > 11)
    throw new Error(`face ${face} out of range`);
  if (face < 4) {           // north polar faces
    const f = face;
    if (dir === 'E') return { face: (f + 1) % 4, M: R90, T: [0, 2] };
    if (dir === 'W') return { face: 4 + f, M: I, T: [1, 0] };
    if (dir === 'N') return { face: (f + 3) % 4, M: R270, T: [2, 0] };
    if (dir === 'S') return { face: 4 + (f + 1) % 4, M: I, T: [0, 1] };
  } else if (face < 8) {    // equatorial faces
    const k = face - 4;
    if (dir === 'E') return { face: k, M: I, T: [-1, 0] };
    if (dir === 'W') return { face: 8 + (k + 3) % 4, M: I, T: [1, 0] };
    if (dir === 'N') return { face: (k + 3) % 4, M: I, T: [0, -1] };
    if (dir === 'S') return { face: 8 + k, M: I, T: [0, 1] };
  } else {                  // south polar faces
    const k = face - 8;
    if (dir === 'E') return { face: 4 + (k + 1) % 4, M: I, T: [-1, 0] };
    if (dir === 'W') return { face: 8 + (k + 3) % 4, M: R90, T: [0, 0] };
    if (dir === 'N') return { face: 4 + k, M: I, T: [0, -1] };
    if (dir === 'S') return { face: 8 + (k + 1) % 4, M: R270, T: [0, 0] };
  }
  throw new Error(`dir ${dir} out of range`);
}

export const isRotated = M => M[0][1] !== 0 || M[1][0] !== 0;

// Sample-index form: centre-face global sample indices g (sample
// centres at (g + 0.5) / Ns) map to g' = M g + B in the neighbour
// face, B integer: the lattice continues across the edge exactly.
function sampleMap(face, dir, order) {
  const { face: f2, M, T } = edgeMap(face, dir);
  const Ns = TILE * 2 ** order;
  return { face: f2, M, B: [T[0] * Ns + (M[0][0] + M[0][1]) / 2 - 0.5,
                             T[1] * Ns + (M[1][0] + M[1][1]) / 2 - 0.5] };
}

// The neighbour tile at (dx, dy) from (face, order, ix, iy), or null
// for the diagonal across a face corner (both axes out): at a
// three-face vertex no one tile fills the corner block; the
// resample plan fetches its source tiles by position instead.
export function neighbourTile(face, order, ix, iy, dx, dy) {
  const n = 2 ** order, tx = ix + dx, ty = iy + dy;
  const inX = tx >= 0 && tx < n, inY = ty >= 0 && ty < n;
  if (inX && inY) return { face, ix: tx, iy: ty, M: I, B: [0, 0] };
  if (!inX && !inY) return null;
  const dir = !inX ? (dx > 0 ? 'E' : 'W') : (dy > 0 ? 'N' : 'S');
  const sm = sampleMap(face, dir, order);
  const gx = sm.M[0][0] * (tx * TILE + 256) + sm.M[0][1] * (ty * TILE + 256) + sm.B[0];
  const gy = sm.M[1][0] * (tx * TILE + 256) + sm.M[1][1] * (ty * TILE + 256) + sm.B[1];
  const ix2 = Math.floor(gx / TILE), iy2 = Math.floor(gy / TILE);
  if (ix2 < 0 || ix2 >= n || iy2 < 0 || iy2 >= n)
    throw new Error(`neighbour tile ${ix2},${iy2} out of face ${sm.face}`);
  return { face: sm.face, ix: ix2, iy: iy2, M: sm.M, B: sm.B };
}

// Assemble the window like relief-grid assembleHalo, copying the
// centre tile and every neighbour whose lattice continues (same
// face or a parallel edge). Rotated neighbours are left missing
// for the resample plan. neighbours keyed "dx,dy", each as
// neighbourTile returns plus {data, valid?}.
export function assembleHaloFace(tile, neighbours, h) {
  if (!Number.isInteger(h) || h < 0 || h > TILE)
    throw new Error(`halo ${h} out of range`);
  const size = TILE + 2 * h;
  const data = new Float32Array(size * size).fill(NaN);
  const missing = new Uint8Array(size * size).fill(1);
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const src = (dx === 0 && dy === 0)
      ? { ...tile, M: I, B: [0, 0] } : neighbours[`${dx},${dy}`];
    if (!src) continue;
    if (!src.data || src.data.length !== TILE * TILE)
      throw new Error(`neighbour ${dx},${dy} data length mismatch`);
    if (isRotated(src.M)) continue;   // resampled, not copied
    // Identity M: source sample (sx, sy) lands at window position
    // (sx + (src.ix - tile.ix) * TILE + h, ...). For a parallel-edge
    // neighbour src.ix - tile.ix is not dx (the tile indices jump),
    // so place by the sample map B instead: a centre-face global
    // sample g is at g' = g + B in the source face, and the source
    // tile covers [src.ix*TILE, src.iy*TILE) there.
    const ox = src.ix * TILE - src.B[0] - tile.ix * TILE;  // window x of src sx=0, less h
    const oy = src.iy * TILE - src.B[1] - tile.iy * TILE;
    const x0 = Math.max(0, -h - ox), x1 = Math.min(TILE, TILE + h - ox);
    const y0 = Math.max(0, -h - oy), y1 = Math.min(TILE, TILE + h - oy);
    const sd = src.data, sv = src.valid;
    for (let y = y0; y < y1; y++) {
      const sRow = y * TILE, oRow = (y + oy + h) * size + ox + h;
      if (sv) {
        for (let x = x0; x < x1; x++) {
          const v = sd[sRow + x];
          if (v > -Infinity && v < Infinity && sv[sRow + x]) {
            data[oRow + x] = v; missing[oRow + x] = 0;
          }
        }
      } else {
        for (let x = x0; x < x1; x++) {
          const v = sd[sRow + x];
          if (v > -Infinity && v < Infinity) {
            data[oRow + x] = v; missing[oRow + x] = 0;
          }
        }
      }
    }
  }
  return { data, missing, size, halo: h };
}

// Authalic lon/lat (radians) -> face and face coordinates. The
// inverse of relief-grid faceToLonLat; hpx.js lonLatToFace takes
// geodetic degrees, which is the wrong latitude here.
export function lonLatToFaceAuthalic(lon, lat) {
  const z = Math.sin(Math.max(-Math.PI / 2, Math.min(Math.PI / 2, lat)));
  const za = Math.abs(z);
  let tt = (lon / (Math.PI / 2)) % 4;
  if (tt < 0) tt += 4;
  let face, x, y;
  if (za <= 2 / 3) {
    const jP = 0.5 + tt - 0.75 * z, jM = 0.5 + tt + 0.75 * z;
    const ifp = Math.floor(jP), ifm = Math.floor(jM);
    face = ifp === ifm ? (ifp | 4) : ifp < ifm ? ifp : ifm + 8;
    x = jM - ifm; y = 1 - (jP - ifp);
  } else {
    const ntt = Math.min(3, Math.floor(tt)), tp = tt - ntt;
    const tmp = Math.sqrt(3 * (1 - za));
    const jP = tp * tmp, jM = (1 - tp) * tmp;
    if (z > 0) { face = ntt; x = 1 - jM; y = 1 - jP; }
    else { face = ntt + 8; x = jP; y = jM; }
  }
  const in01 = v => Math.min(Math.max(v, 0), 1 - 1e-15);
  return { face: face % 12, x: in01(x), y: in01(y) };
}

// Plan the resample: every still-missing halo position gets its
// source face and continuous global sample coordinates there
// (sample centres at integers), reckoned from the nearest
// centre-tile pixel with that pixel's Jacobian. Returns the
// positions and the source tiles they need, so the caller fetches
// exactly those (the corner block's third face included) before
// sampling. dirOf records which of the 8 directions each position
// belongs to, for the neighbourMask.
export function planResample(win, tile, neighbours, order, R) {
  const h = win.halo, size = win.size, Ns = TILE * 2 ** order;
  const cap = size * size - TILE * TILE;
  const at = new Int32Array(cap), face = new Uint8Array(cap);
  const gx = new Float64Array(cap), gy = new Float64Array(cap);
  const dir = new Int8Array(cap);   // (dy + 1) * 3 + dx + 1, centre unused
  const need = new Map();           // "face/ix/iy" -> {face, ix, iy}
  // Base-pixel Jacobians and lon/lat, cached by centre pixel: a
  // side band reuses one column of them, the corner one pixel.
  const base = new Map();
  const nTiles = 2 ** order, lastNeed = [-1, -1, -1, -1];
  let lastBaseKey = -1, lastBase = null;
  let count = 0;
  for (let wy = -h; wy < TILE + h; wy++) {
    const by = Math.max(0, Math.min(TILE - 1, wy));
    for (let wx = -h; wx < TILE + h; wx++) {
      if (wx >= 0 && wx < TILE && wy >= 0 && wy < TILE) continue;
      const o = (wy + h) * size + wx + h;
      if (!win.missing[o]) continue;
      // Only positions a copy did not cover: a present same-face or
      // parallel neighbour already attempted this band, and its
      // masked samples stay missing. Rotated, corner-diagonal and
      // absent cross-face directions are resampled.
      const ddx = wx < 0 ? -1 : wx >= TILE ? 1 : 0;
      const ddy = wy < 0 ? -1 : wy >= TILE ? 1 : 0;
      const nb = neighbours[`${ddx},${ddy}`];
      if (nb && !isRotated(nb.M)) continue;
      if (!nb && neighbourTile(tile.face, order, tile.ix, tile.iy, ddx, ddy)?.face === tile.face)
        continue;   // absent same-face neighbour: missing stays missing
      const bx = Math.max(0, Math.min(TILE - 1, wx));
      const key = by * TILE + bx;
      let e = key === lastBaseKey ? lastBase : base.get(key);
      if (!e) {
        const fx = (tile.ix * TILE + bx + 0.5) / Ns;
        const fy = (tile.iy * TILE + by + 0.5) / Ns;
        const ll = faceToLonLat(tile.face, fx, fy);
        e = { J: jacobianAt(tile.face, fx, fy, order, R),
              lon: ll.lon, lat: ll.lat, cosLat: Math.cos(ll.lat) };
        base.set(key, e);
      }
      lastBaseKey = key; lastBase = e;
      const dE = e.J[0][0] * (wx - bx) + e.J[0][1] * (wy - by);
      const dN = e.J[1][0] * (wx - bx) + e.J[1][1] * (wy - by);
      const f = lonLatToFaceAuthalic(e.lon + dE / (R * e.cosLat), e.lat + dN / R);
      const sx = f.x * Ns - 0.5, sy = f.y * Ns - 0.5;
      at[count] = o; face[count] = f.face; gx[count] = sx; gy[count] = sy;
      dir[count] = (ddy + 1) * 3 + ddx + 1;
      count++;
      // Bilinear corners can reach one sample past the position.
      // Source tiles change slowly along a band: only a corner tile
      // different from the last one seen needs the Map.
      for (let c = 0; c < 4; c++) {
        const cx = Math.floor(sx) + (c & 1), cy = Math.floor(sy) + (c >> 1);
        const tx = Math.floor(cx / TILE), ty = Math.floor(cy / TILE);
        if (tx < 0 || ty < 0 || tx >= nTiles || ty >= nTiles) continue;
        const k = (f.face * nTiles + ty) * nTiles + tx;
        if (k === lastNeed[c]) continue;
        lastNeed[c] = k;
        const ks = `${f.face}/${tx}/${ty}`;
        if (!need.has(ks)) need.set(ks, { face: f.face, ix: tx, iy: ty });
      }
    }
  }
  return { at, face, gx, gy, dir, count, need: [...need.values()] };
}

// Sample a plan from fetched source tiles (Map "face/ix/iy" ->
// {data, valid?}; a tile absent from the map is missing data).
// Bilinear with valid renormalisation, the shader's rule. Returns
// {filled, dirComplete}: dirComplete[d] is false when a source
// tile a position in direction d needed was absent.
export function applyResample(win, plan, sources, order) {
  const n = 2 ** order;
  const dirComplete = new Array(9).fill(true);
  let filled = 0, lastKey = '', last = null;
  const tileAt = (face, tx, ty) => {
    if (tx < 0 || ty < 0 || tx >= n || ty >= n) return null;
    const k = `${face}/${tx}/${ty}`;
    if (k !== lastKey) { lastKey = k; last = sources.get(k) ?? null; }
    return last;
  };
  for (let i = 0; i < plan.count; i++) {
    const sx = plan.gx[i], sy = plan.gy[i], f = plan.face[i];
    const qx = Math.floor(sx), qy = Math.floor(sy);
    const fx = sx - qx, fy = sy - qy;
    let s = 0, w = 0;
    for (let c = 0; c < 4; c++) {
      const cx = qx + (c & 1), cy = qy + (c >> 1);
      const cw = (c & 1 ? fx : 1 - fx) * (c >> 1 ? fy : 1 - fy);
      if (!cw) continue;
      const tx = Math.floor(cx / TILE), ty = Math.floor(cy / TILE);
      const t = tileAt(f, tx, ty);
      if (!t) {
        // A bilinear corner past the source face edge renormalises
        // away; a tile inside the face that was not obtained does not.
        if (tx >= 0 && ty >= 0 && tx < n && ty < n) dirComplete[plan.dir[i]] = false;
        continue;
      }
      const idx = (cy - ty * TILE) * TILE + (cx - tx * TILE);
      const v = t.data[idx];
      if (v > -Infinity && v < Infinity && (!t.valid || t.valid[idx])) {
        s += cw * v; w += cw;
      }
    }
    if (w > 0) {
      win.data[plan.at[i]] = s / w;
      win.missing[plan.at[i]] = 0;
      filled++;
    }
  }
  return { filled, dirComplete };
}
