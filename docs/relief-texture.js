// ecu rendering side: owns texture/FBO in ecu's GL context, calls
// redequal once per tile (not every frame) into the bound framebuffer.
// redequal draws as-is and restores GL state after the call (verified:
// stateDiffs [] in slice3-7 tests). Returns a texture, not a canvas.
// The texture holds the full halo window; uv crop is halo/size..1-halo/size
// handled by the hatch geometry (relief-hatch.js takes uvRect).
import { createRenderer } from './redequal.js';

const renderers = new WeakMap();
function upload(gl, internal, format, type, size, data) {
  const tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const prev = gl.getParameter(gl.UNPACK_ALIGNMENT);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texImage2D(gl.TEXTURE_2D, 0, internal, size, size, 0, format, type, data);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, prev);
  return tex;
}
export function reliefTexture(gl, grid) {
  if (!renderers.has(gl)) renderers.set(gl, createRenderer(gl));
  const renderer = renderers.get(gl);
  const { size, halo } = grid;
  const elevTex = upload(gl, gl.R32F, gl.RED, gl.FLOAT, size, grid.elev);
  const maskTex = upload(gl, gl.R8, gl.RED, gl.UNSIGNED_BYTE, size, grid.mask);
  const tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR); // H3
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  const fbo = gl.createFramebuffer();
  const prevFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING);
  const prevViewport = gl.getParameter(gl.VIEWPORT);
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  // Deliberately unusual state to prove redequal restores it.
  gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
  gl.viewport(3, 5, 17, 19); gl.colorMask(true, false, true, true);
  gl.activeTexture(gl.TEXTURE5);
  const snap = () => ({ viewport: [...gl.getParameter(gl.VIEWPORT)],
    blend: gl.isEnabled(gl.BLEND), blendSrc: gl.getParameter(gl.BLEND_SRC_RGB),
    colorMask: [...gl.getParameter(gl.COLOR_WRITEMASK)],
    activeTexture: gl.getParameter(gl.ACTIVE_TEXTURE),
    program: gl.getParameter(gl.CURRENT_PROGRAM),
    framebuffer: gl.getParameter(gl.FRAMEBUFFER_BINDING) });
  const before = snap();
  renderer.render({ elevationTexture: elevTex, validityTexture: maskTex,
    elevationFormat: 'r32f', width: size, height: size,
    jacobian: grid.jacobian, jacobian2: grid.jacobian2,
    diagThreshold: grid.diagThreshold, radius: grid.radiusM });
  const after = snap();
  const stateDiffs = Object.keys(before)
    .filter(k => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.generateMipmap(gl.TEXTURE_2D); // H3: minification without aliasing flicker
  const glError = gl.getError();
  gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo);
  gl.viewport(prevViewport[0], prevViewport[1], prevViewport[2], prevViewport[3]);
  gl.deleteFramebuffer(fbo); gl.deleteTexture(elevTex); gl.deleteTexture(maskTex);
  const u0 = halo / size, u1 = (halo + 512) / size;
  return { texture: tex, uvRect: [u0, u0, u1, u1], size, halo, glError, stateDiffs };
}
