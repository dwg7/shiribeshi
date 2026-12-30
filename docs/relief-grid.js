// relief-grid.js — Stage 2 geometry for ecu elevation relief.
// Plain JS, no GPU. Authalic sphere, standard HEALPix face numbering
// (0-3 north polar, 4-7 equatorial, 8-11 south polar). Japan is in
// standard face 1 (Sapporo in the polar cap, Tokyo in the equatorial
// band of the same face); this matches dwg7/ecu src/hpx.js and
// dwg7/yotei vendor/healpix.ts, which share the tables below.
//
// Coordinate convention (aligned with ecu/yotei tile coordinates):
// face coordinates (x, y) in [0,1]^2 as in ecu faceToLonLat. Tile
// indices ix, iy increase with x, y respectively; tile data rows
// increase with iy (row r of a tile is iy direction, as stored by
// yotei). Jacobian columns are per-sample steps in +ix and +iy.
// (An earlier draft used (u,v) = (x, 1-y); that flipped the sign of
// the iy column. Do not reintroduce it.)
export const AUTHALIC_R = 6371007.1809; // GRS80 authalic radius, metres
export const TILE = 512;
export const SCREEN_RADIUS_PX = 12.5;
const MM_PER_CSS_PX = 0.28; // 12.5 px = 3.5 mm; 312 m at 1:89,000
const JRLL = [2,2,2,2,3,3,3,3,4,4,4,4];
const JPLL = [1,3,5,7,0,2,4,6,1,3,5,7];

function checkOrder(order) {
  if (!Number.isInteger(order) || order < 0 || order > 30)
    throw new Error(`order ${order} out of range`);
}
function checkFace(face) {
  if (!Number.isInteger(face) || face < 0 || face > 11)
    throw new Error(`face ${face} out of range`);
}
export function sampleMetres(order) {
  checkOrder(order);
  return AUTHALIC_R * Math.sqrt(Math.PI / 3) / (TILE * 2 ** order);
}

// Face (x,y) in [0,1]^2 -> {lon, lat} radians, authalic latitude.
// Same formula as ecu src/hpx.js faceToLonLat. jr = JRLL - x - y
// selects the branch: jr<1 north polar cap, 1<=jr<=3 equatorial
// band, jr>3 south polar cap. Note a polar face (0-3) contains
// equatorial-band points where x+y<1 (e.g. most of Honshu in face 1,
// south of 41.81N where z=2/3, the diagonal x+y=1).
export function faceToLonLat(face, x, y) {
  checkFace(face);
  if (!(x >= 0 && x <= 1)) throw new Error(`x ${x} out of range`);
  if (!(y >= 0 && y <= 1)) throw new Error(`y ${y} out of range`);
  const jr = JRLL[face] - x - y;
  let nr, z;
  if (jr < 1) { nr = jr; z = 1 - nr * nr / 3; }
  else if (jr > 3) { nr = 4 - jr; z = nr * nr / 3 - 1; }
  else { nr = 1; z = (2 - jr) * 2 / 3; }
  if (nr === 0) return { lon: 0, lat: z > 0 ? Math.PI / 2 : -Math.PI / 2 };
  let t = JPLL[face] * nr + x - y;
  if (t < 0) t += 8 * nr;
  if (t >= 8 * nr) t -= 8 * nr;
  return { lon: Math.PI / 4 * t / nr,
           lat: Math.asin(Math.max(-1, Math.min(1, z))) };
}

// Jacobian at a face point: metres east/north per sample step.
// Returns [[dE/dix, dE/diy],[dN/dix, dN/diy]] (columns = ix, iy steps,
// iy increasing with y). Analytic derivatives of faceToLonLat,
// branch selected by jr exactly as there.
export function jacobianAt(face, x, y, order) {
  checkFace(face); checkOrder(order);
  if (!(x >= 0 && x <= 1)) throw new Error(`x ${x} out of range`);
  if (!(y >= 0 && y <= 1)) throw new Error(`y ${y} out of range`);
  const jr0 = JRLL[face] - x - y;
  if (jr0 <= 0 || jr0 >= 4)
    throw new Error('jacobian undefined at pole (jr outside (0,4))');
  const Ns = TILE * 2 ** order;          // samples across one face
  const jr = JRLL[face] - x - y;
  const d = x - y;
  let dlonDx, dlonDy, dzDs;              // s = x + y; dz/dx = dz/dy = dzDs
  if (jr < 1) {                          // north polar cap, nr = jr
    dlonDx = Math.PI / 4 * (1 / jr + d / (jr * jr));
    dlonDy = Math.PI / 4 * (-1 / jr + d / (jr * jr));
    dzDs = 2 * jr / 3;
  } else if (jr > 3) {                   // south polar cap, nr = 4 - jr
    const nr = 4 - jr;
    dlonDx = Math.PI / 4 * (1 / nr - d / (nr * nr));
    dlonDy = Math.PI / 4 * (-1 / nr - d / (nr * nr));
    dzDs = 2 * nr / 3;
  } else {                               // equatorial band, nr = 1
    dlonDx = Math.PI / 4;
    dlonDy = -Math.PI / 4;
    dzDs = 2 / 3;
  }
  const { lat } = faceToLonLat(face, x, y);
  const cosb = Math.cos(lat);
  const dE = (dlon) => AUTHALIC_R * cosb * dlon / Ns;
  const dN = AUTHALIC_R * dzDs / cosb / Ns;   // same for ix and iy
  return [[dE(dlonDx), dE(dlonDy)], [dN, dN]];
}

// Jacobian at tile centre. tileIx/tileIy: tile indices within the face,
// iy increasing with y (yotei row direction).
export function tileJacobian(face, order, tileIx, tileIy) {
  checkFace(face); checkOrder(order);
  const across = 2 ** order;
  if (!Number.isInteger(tileIx) || tileIx < 0 || tileIx >= across ||
      !Number.isInteger(tileIy) || tileIy < 0 || tileIy >= across)
    throw new Error(`tile ${tileIx},${tileIy} out of range for order ${order}`);
  return jacobianAt(face, (tileIx + 0.5) / across, (tileIy + 0.5) / across, order);
}

export function invert2(J) {
  const det = J[0][0] * J[1][1] - J[0][1] * J[1][0];
  return [[J[1][1] / det, -J[0][1] / det], [-J[1][0] / det, J[0][0] / det]];
}

// Radius from scale denominator, sqrt(2) buckets, floor of 6 samples.
export function radiusForScale(scaleDenominator, order) {
  checkOrder(order);
  if (!(scaleDenominator > 0) || !Number.isFinite(scaleDenominator))
    throw new Error(`scale denominator ${scaleDenominator} invalid`);
  const rawM = SCREEN_RADIUS_PX * MM_PER_CSS_PX / 1000 * scaleDenominator;
  const sM = sampleMetres(order);
  const rawSamples = rawM / sM;
  let bucket = Math.floor(2 * Math.log2(rawSamples / SCREEN_RADIUS_PX));
  let samples = SCREEN_RADIUS_PX * 2 ** (bucket / 2);
  if (samples < 6) { samples = 6; bucket = -3; } // floor: clamp bucket too, else identical textures re-render per bucket
  return { radiusM: samples * sM, radiusSamples: samples, bucket, rawM };
}

export function haloWidth(radiusM, J) {
  if (!(radiusM >= 0) || !Number.isFinite(radiusM))
    throw new Error(`radius ${radiusM} invalid`);
  const det = J[0][0] * J[1][1] - J[0][1] * J[1][0];
  if (!Number.isFinite(det) || det === 0)
    throw new Error('singular jacobian');
  const Ji = invert2(J);                 // samples per metre
  const row = (r) => Math.hypot(r[0], r[1]);
  return Math.ceil(radiusM * Math.max(row(Ji[0]), row(Ji[1]))) + 1;
}

// Assemble (512+2h)^2 window. tile/neighbours: {face, ix, iy, data}
// data row-major 512x512, row index increases with iy (yotei rows),
// column with ix. neighbours keyed "dx,dy" with dy in +iy direction.
// Output row 0 is the smallest iy (iy - halo side). Returns
// {data: Float32Array (NaN where missing), missing: Uint8Array, size, halo}
// Band-only scan (2026-12-30 perf): each of the 9 sources is read
// only where it intersects the window -- the centre tile whole, each
// neighbour only its halo band (h rows/columns, h x h corners) --
// instead of walking all 9 x 512^2 samples and discarding the rest.
// Output is identical to the full scan (verified diff 0 incl.
// NaN/missing at h=1/15/30/64, masked and unmasked); neighbour
// validation still runs for every present neighbour, even at h=0
// where no neighbour sample lands in the window.
export function assembleHalo(tile, neighbours, h) {
  if (!Number.isInteger(h) || h < 0 || h > TILE)
    throw new Error(`halo ${h} out of range (0..${TILE}; wider needs more than adjacent neighbours)`);
  if (!tile.data || tile.data.length !== TILE * TILE)
    throw new Error('tile data length mismatch');
  const size = TILE + 2 * h;
  const data = new Float32Array(size * size).fill(NaN);
  const missing = new Uint8Array(size * size).fill(1);
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const src = (dx === 0 && dy === 0) ? tile : neighbours[`${dx},${dy}`];
    if (!src) continue;
    if (src.face !== tile.face) throw new Error('not supported yet: neighbour in another face');
    if (src.ix !== tile.ix + dx || src.iy !== tile.iy + dy)
      throw new Error(`neighbour ${dx},${dy} has wrong ix,iy ${src.ix},${src.iy}`);
    if (!src.data || src.data.length !== TILE * TILE)
      throw new Error(`neighbour ${dx},${dy} data length mismatch`);
    // Source range landing in the window: ox = x + dx*TILE + h must
    // satisfy 0 <= ox < size, likewise oy. For the centre this is the
    // whole tile; for a neighbour it is the h-wide band facing centre.
    const x0 = Math.max(0, -dx * TILE - h), x1 = Math.min(TILE, size - dx * TILE - h);
    const y0 = Math.max(0, -dy * TILE - h), y1 = Math.min(TILE, size - dy * TILE - h);
    const sd = src.data, sv = src.valid;
    // Finite test written as a range check: NaN fails both sides,
    // +/-Infinity fail one. Measured >2x faster than Number.isFinite
    // per sample in Node (2026-12-30); semantics identical.
    for (let y = y0; y < y1; y++) {
      const sRow = y * TILE, oRow = (y + dy * TILE + h) * size + dx * TILE + h;
      if (sv) {
        for (let x = x0; x < x1; x++) {
          const v = sd[sRow + x];
          if (v > -Infinity && v < Infinity && sv[sRow + x]) {
            data[oRow + x] = v;
            missing[oRow + x] = 0;
          } // NaN/Infinity/invalid heights stay missing, never reach the shader
        }
      } else {
        for (let x = x0; x < x1; x++) {
          const v = sd[sRow + x];
          if (v > -Infinity && v < Infinity) {
            data[oRow + x] = v;
            missing[oRow + x] = 0;
          }
        }
      }
    }
  }
  return { data, missing, size, halo: h };
}

// Throw if the tile sits on a face edge and halo would cross it.
export function assertHaloWithinFace(order, tileIx, tileIy) {
  checkOrder(order);
  const across = 2 ** order;
  if (!Number.isInteger(tileIx) || tileIx < 0 || tileIx >= across ||
      !Number.isInteger(tileIy) || tileIy < 0 || tileIy >= across)
    throw new Error(`tile ${tileIx},${tileIy} out of range for order ${order}`);
  if (tileIx <= 0 || tileIy <= 0 || tileIx >= across - 1 || tileIy >= across - 1)
    throw new Error('not supported yet: neighbour in another face');
}

// 41.8N diagonal (Fujimura, 2026-12-29): no tolerance, no smoothing.
// The line is the face-1 diagonal x+y=1 (authalic latitude 41.81N,
// map latitude ~41.94N), corner to corner only through tiles with
// ix+iy = 2^order-1. Those tiles carry two Jacobians, one at each
// triangle centroid; per pixel, choose by side of the diagonal.
// Returns null for ordinary tiles.
export function diagonalJacobians(face, order, tileIx, tileIy) {
  checkFace(face); checkOrder(order);
  const n = 2 ** order;
  if (face !== 1 || tileIx + tileIy !== n - 1) return null;
  return {
    equatorial: jacobianAt(face, (tileIx + 1/3) / n, (tileIy + 1/3) / n, order),
    polar: jacobianAt(face, (tileIx + 2/3) / n, (tileIy + 2/3) / n, order),
  };
}
