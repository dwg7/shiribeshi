// Elevation grid for relief. CC0-1.0.
// Elevation content module: knows no GPU (ecu interfaces.md: content
// knows no GPU, a grid W x W over one tile; elevation becomes a grid by
// shading). Returns the elevation grid with halo; the ecu rendering side
// owns texture/FBO and calls redequal once per tile (relief-texture.js).
// hpxd is parent-diff: the decoder asks for ancestors 0..order-1
// (order 13 needs 0-12) through the driver. All 12 faces: a tile on a
// face edge takes its halo across the edge (relief-face.js: parallel
// edges copy, rotated edges and corner blocks resample). A face the
// bundle does not hold is missing halo, marked in the mask; the map
// does not crash. Halo width per tile from J^-1.
import { tileNeighbours, sourceTiles } from "./relief-driver.js";
import { radiusForScale, haloWidth, assembleHalo, diagonalJacobians, sampleMetres } from "./relief-grid.js";
import { assembleHaloFace, planResample, applyResample, isRotated } from "./relief-face.js";

export async function elevationGrid(driver, {face=1, order, ix, iy, scaleDenominator}) {
  // Centre and neighbours fetch/decode in parallel (2026-12-30 perf):
  // they are independent reads; the decoder dedupes shared ancestors.
  // tileNeighbours never rejects (missing neighbours are omitted), so
  // a missing centre tile still throws exactly as before.
  const [tile, neighbours] = await Promise.all([
    driver.tile(face, order, ix, iy, scaleDenominator),
    tileNeighbours(driver, face, order, ix, iy, scaleDenominator)]);

  const R = driver.body?.authalicR, sel = radiusForScale(scaleDenominator, order, R);
  const radiusSamples = sel.radiusSamples;
  const radiusM = radiusSamples * sampleMetres(order, R);
  const dual = diagonalJacobians(face, order, ix, iy, R);
  const jacobians = dual ? [dual.low, dual.high] : [tile.jacobian];
  const halo = Math.max(...jacobians.map(J => haloWidth(radiusM, J)));
  const n = 2 ** order;
  const onEdge = ix === 0 || iy === 0 || ix === n - 1 || iy === n - 1;
  let win, neighbourMask;
  if (!onEdge) {
    // Interior tile: the same-face assembly, byte for byte as before.
    win = assembleHalo({face, ix, iy, data: tile.heights, valid: tile.valid}, neighbours, halo);
    neighbourMask = [-1,0,1].flatMap(dy=>[-1,0,1].map(dx=>
      (!dx&&!dy)?'x':(neighbours[`${dx},${dy}`]?'1':'0'))).join('');
  } else {
    win = assembleHaloFace({face, ix, iy, data: tile.heights, valid: tile.valid}, neighbours, halo);
    const plan = planResample(win, {face, ix, iy}, neighbours, order, R);
    const sources = new Map();
    for (const nb of Object.values(neighbours))
      sources.set(`${nb.face}/${nb.ix}/${nb.iy}`, {data: nb.data, valid: nb.valid});
    if (plan.count) await sourceTiles(driver, order, plan.need, sources, scaleDenominator);
    const { dirComplete } = applyResample(win, plan, sources, order);
    // A direction bit means its band was filled from data that was
    // obtained: a copied neighbour present, or every source tile
    // the resample needed for that direction present. Masked
    // samples inside obtained data do not clear the bit, as before.
    neighbourMask = [-1,0,1].flatMap(dy=>[-1,0,1].map(dx=>{
      if (!dx && !dy) return 'x';
      const nb = neighbours[`${dx},${dy}`];
      if (nb && !isRotated(nb.M)) return '1';
      return dirComplete[(dy+1)*3+dx+1] && plan.dir.subarray(0, plan.count).some(d => d === (dy+1)*3+dx+1) ? '1' : '0';
    })).join('');
  }
  // One fused pass (2026-12-30 perf): elev copy with non-finite -> 0,
  // mask from missing, and the centre missing count, instead of three
  // full-window scans. Output identical (verified diff 0).
  const size = win.size, wd = win.data, wm = win.missing;
  const elev = new Float32Array(size * size);
  const mask = new Uint8Array(size * size);
  let missingCentrePx = 0;
  for (let y = 0; y < size; y++) {
    const row = y * size;
    const centreRow = y >= halo && y < halo + 512;
    for (let x = 0; x < size; x++) {
      const i = row + x, v = wd[i];
      elev[i] = (v > -Infinity && v < Infinity) ? v : 0; // finite, as in assembleHalo
      if (wm[i]) {
        if (centreRow && x >= halo && x < halo + 512) missingCentrePx++;
      } else mask[i] = 255;
    }
  }
  return { face, order, ix, iy, width: 512, size: win.size, halo,
    elev, mask, missingCentrePx,
    neighboursUsed: Object.keys(neighbours).length,
    neighbourMask,
    jacobian: dual ? dual.low : tile.jacobian,
    jacobian2: dual ? dual.high : null,
    // pix.x+pix.y threshold for x+y=1 in window coords (diagonal tiles)
    diagThreshold: dual ? 511 + 2*halo : null,
    radiusM, radiusSamples, bucket: sel.bucket };
}
