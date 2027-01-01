// Hypsometric tint texture. CC0-1.0. Same contract as
// relief-texture.js. The elevation module is GPU-free and returns a halo
// grid; this ecu-side module is called once per tile (never per frame)
// and returns a texture, not a canvas. Colour is the yotei palette
// (tint.js, CC0) applied per sample on the CPU and uploaded once;
// alpha is the validity mask, so missing samples stay transparent and
// the land stencil in globe.js keeps tint off the sea (valid ~0 m sea
// samples would otherwise paint the yotei water band everywhere).
// Texture orientation matches redequal's output as consumed by
// relief-hatch.js: v = 1 - halo/size is grid row `halo` (smallest iy
// side), so uploaded row j holds grid row size-1-j.
import { stopsColour, yoteiColour, waterAlpha } from "./tint.js";

// Palette LUT built once from yoteiColour (exact at grid points):
// 0.002 m steps across the water band (-10..10 m), 0.5 m above.
// Direct per-sample yoteiColour measured ~500 ms/tile in headless
// Chromium; the LUT keeps a tile well inside a frame budget.
// Max channel deviation vs yoteiColour is checked in README/verify.
let lutLow = null, lutHigh = null;
const stopsLuts = new WeakMap();   // page stops -> {lo, hi, lut} over the stops' height range
function stopsLut(stops) {
  let e = stopsLuts.get(stops);
  if (!e) {
    const lo = stops[0][0], hi = stops.at(-1)[0], n = 8192, lut = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) lut.set(stopsColour(stops, lo + (hi - lo) * i / (n - 1)), i * 3);
    stopsLuts.set(stops, e = { lo, hi, lut });
  }
  return e;
}
function buildLuts() {
  lutLow = new Uint8Array(10001 * 3);  // -10..10 m, 0.002 m
  for (let i = 0; i <= 10000; i++)
    lutLow.set(yoteiColour(-10 + i * 0.002), i * 3);
  lutHigh = new Uint8Array(7981 * 3);  // 10..4000 m, 0.5 m
  for (let i = 0; i <= 7980; i++)
    lutHigh.set(yoteiColour(10 + i * 0.5), i * 3);
}
function lutColour(h, out, o) {
  if (h <= 10) {
    const i = Math.max(0, Math.min(10000, Math.round((h + 10) * 500))) * 3;
    out[o] = lutLow[i]; out[o + 1] = lutLow[i + 1]; out[o + 2] = lutLow[i + 2];
  } else {
    const i = Math.max(0, Math.min(7980, Math.round((h - 10) * 2))) * 3;
    out[o] = lutHigh[i]; out[o + 1] = lutHigh[i + 1]; out[o + 2] = lutHigh[i + 2];
  }
}

export function tintTexture(gl, grid, stops = null) {
  const { size, halo } = grid;
  if (stops) var sl = stopsLut(stops); else if (!lutLow) buildLuts();
  const t0 = performance.now();
  const pixels = new Uint8Array(size * size * 4);
  let mn = Infinity, mx = -Infinity, sum = 0, waterPx = 0, validPx = 0;
  for (let y = 0; y < size; y++) {
    const srcRow = y * size, dstRow = (size - 1 - y) * size;
    const centreRow = y >= halo && y < halo + 512;
    for (let x = 0; x < size; x++) {
      const i = srcRow + x, o = (dstRow + x) * 4;
      if (!grid.mask[i]) continue; // alpha 0, rgb 0
      const h = grid.elev[i];
      if (sl) { const i = Math.max(0, Math.min(8191, Math.round((h - sl.lo) / (sl.hi - sl.lo) * 8191))) * 3;
        pixels[o] = sl.lut[i]; pixels[o + 1] = sl.lut[i + 1]; pixels[o + 2] = sl.lut[i + 2]; }
      else lutColour(h, pixels, o);
      pixels[o + 3] = 255;
      if (centreRow && x >= halo && x < halo + 512) {
        validPx++; sum += h;
        if (h < mn) mn = h;
        if (h > mx) mx = h;
        if (waterAlpha(h) > 0.5) waterPx++;
      }
    }
  }
  const cpuMs = performance.now() - t0;

  const snap = () => ({ viewport: [...gl.getParameter(gl.VIEWPORT)],
    blend: gl.isEnabled(gl.BLEND),
    blendSrc: gl.getParameter(gl.BLEND_SRC_RGB),
    blendDst: gl.getParameter(gl.BLEND_DST_RGB),
    colorMask: [...gl.getParameter(gl.COLOR_WRITEMASK)],
    activeTexture: gl.getParameter(gl.ACTIVE_TEXTURE),
    textureBinding: gl.getParameter(gl.TEXTURE_BINDING_2D),
    unpackAlignment: gl.getParameter(gl.UNPACK_ALIGNMENT),
    unpackFlipY: gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL),
    program: gl.getParameter(gl.CURRENT_PROGRAM),
    framebuffer: gl.getParameter(gl.FRAMEBUFFER_BINDING) });
  const restore = (s) => {
    gl.viewport(s.viewport[0], s.viewport[1], s.viewport[2], s.viewport[3]);
    if (s.blend) gl.enable(gl.BLEND); else gl.disable(gl.BLEND);
    gl.blendFunc(s.blendSrc, s.blendDst);
    gl.colorMask(...s.colorMask);
    gl.activeTexture(s.activeTexture);
    gl.bindTexture(gl.TEXTURE_2D, s.textureBinding);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, s.unpackAlignment);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, s.unpackFlipY);
  };
  const incoming = snap();
  const before = incoming;
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);   // no aliasing flicker on minification
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, size, size, 0,
    gl.RGBA, gl.UNSIGNED_BYTE, pixels);
  gl.generateMipmap(gl.TEXTURE_2D);
  gl.bindTexture(gl.TEXTURE_2D, before.textureBinding);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, before.unpackAlignment);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, before.unpackFlipY);
  const after = snap();
  const stateDiffs = Object.keys(before)
    .filter(k => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
  const glError = gl.getError();
  restore(incoming);
  const u0 = halo / size, u1 = (halo + 512) / size;
  return { texture: tex, uvRect: [u0, u0, u1, u1], size, halo, glError,
    stateDiffs,
    tint: { cpuMs: +cpuMs.toFixed(1), validCentrePx: validPx,
      missingCentrePx: 512 * 512 - validPx, waterBandCentrePx: waterPx,
      heightMin: validPx ? +mn.toFixed(1) : null,
      heightMax: validPx ? +mx.toFixed(1) : null,
      heightMean: validPx ? +(sum / validPx).toFixed(1) : null } };
}
