// Elevation content module: knows no GPU (ecu interfaces.md: content
// knows no GPU, a grid W x W over one tile; elevation becomes a grid by
// shading). Returns the elevation grid with halo; the ecu rendering side
// owns texture/FBO and calls redequal once per tile (relief-texture.js).
// hpxd is parent-diff: the stage1 decoder asks for ancestors 0..order-1
// (order 13 needs 0-12) through the driver. Face 1 only in v1; other
// faces are an explicit error. Halo width per tile from J^-1.
import { tileNeighbours } from './driver.js';
import { radiusForScale, haloWidth, assembleHalo, diagonalJacobians, sampleMetres } from './relief-grid.js';

export async function elevationGrid(driver, {face=1, order, ix, iy, scaleDenominator,
                                             radiusSamplesOverride=null}) {
  if (face !== 1) throw new Error('elevation: not supported yet: another face (v1 face 1 only)');
  const tile = await driver.tile(face, order, ix, iy, scaleDenominator);
  const neighbours = await tileNeighbours(driver, face, order, ix, iy, scaleDenominator);
  const sel = radiusForScale(scaleDenominator, order);
  const radiusSamples = radiusSamplesOverride ?? sel.radiusSamples;
  const radiusM = radiusSamples * sampleMetres(order);
  const dual = diagonalJacobians(face, order, ix, iy);
  const jacobians = dual ? [dual.equatorial, dual.polar] : [tile.jacobian];
  const halo = Math.max(...jacobians.map(J => haloWidth(radiusM, J)));
  const win = assembleHalo({face, ix, iy, data: tile.heights, valid: tile.valid}, neighbours, halo);
  const elev = new Float32Array(win.data);
  for (let i = 0; i < elev.length; i++) if (!Number.isFinite(elev[i])) elev[i] = 0;
  const mask = new Uint8Array(win.size * win.size);
  for (let i = 0; i < mask.length; i++) mask[i] = win.missing[i] ? 0 : 255;
  let missingCentrePx = 0;
  for (let y = 0; y < 512; y++) for (let x = 0; x < 512; x++)
    if (win.missing[(y+halo)*win.size + x+halo]) missingCentrePx++;
  return { face, order, ix, iy, width: 512, size: win.size, halo,
    elev, mask, missingCentrePx,
    neighboursUsed: Object.keys(neighbours).length,
    neighbourMask: [-1,0,1].flatMap(dy=>[-1,0,1].map(dx=>
      (!dx&&!dy)?'x':(neighbours[`${dx},${dy}`]?'1':'0'))).join(''),
    jacobian: dual ? dual.equatorial : tile.jacobian,
    jacobian2: dual ? dual.polar : null,
    // pix.x+pix.y threshold for x+y=1 in window coords (diagonal tiles)
    diagThreshold: dual ? 511 + 2*halo : null,
    radiusM, radiusSamples, bucket: sel.bucket };
}
