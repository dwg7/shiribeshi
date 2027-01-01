// Drawing relief tiles in the ground slot. CC0-1.0.
// The renderer calls this once a frame with the land stencil standing
// (stencil != 0 on land), after land/water/green and before lines and
// names, so relief replaces the flat land fill and the sea keeps the
// water colour: sea elevation is valid, about 0 m, not missing.
// Tiles are textures baked once per tile (relief-texture.js).
// Strength is overlay opacity; the shading constants do not change.
// Face 1 only for now; other faces are skipped by the module.
import { ecef, faceToLonLat } from "./hpx.js";
import { toView } from "./view.js";

const VS = `#version 300 es
precision highp float;
uniform mat3 u_rot; uniform vec3 u_core, u_off; uniform float u_k, u_r; uniform vec2 u_size;
layout(location=0) in vec3 a; layout(location=1) in vec2 uv; out vec2 v_uv;
void main(){ vec3 v = u_rot * a + u_off; v_uv = uv;
  // a point behind the horizon goes to the horizon (as in globe.js),
  // so a tile at the rim does not mirror onto land
  vec3 n = normalize(v - u_core);
  if (dot(v, n) >= 0.0) { float d = length(u_core), c = u_r / d;
    vec3 u = -u_core / d;
    v = u_core + u_r * (c * u + sqrt(1.0 - c * c) * normalize(n - dot(n, u) * u)); }
  gl_Position = vec4(v.xy * u_k / -v.z * 2.0 / u_size, 0, 1); }`;
const FS = `#version 300 es
precision highp float; uniform sampler2D u_tex; uniform float u_opacity; in vec2 v_uv; out vec4 o;
void main(){ vec4 c = texture(u_tex, v_uv); o = vec4(c.rgb, c.a * u_opacity); }`;

export function createRelief(tiles, {opacity=1}={}) { // tiles: [{face,order,ix,iy,texture,uvRect}]
  // Per-tile VAO cache keyed by tile+bucket+mode+neighbourMask
  // + texture identity; set/order changes rebuild only the diff.
  const texIds = new WeakMap(); let nextTexId = 1;
  const texId = tex => { if (!texIds.has(tex)) texIds.set(tex, nextTexId++); return texIds.get(tex); };
  const keyOfTile = t => `${bodyKey}/${t.order}/${t.ix}/${t.iy}/${t.bucket??''}/${t.mode??''}/${t.neighbourMask??''}/x${texId(t.texture)}`;
  let prog = null, uni = null, lastGl = null, bodyKey = "", current = tiles.filter(t=>t.texture && t.face===1);
  const cache = new Map(); // key -> built
  let builds = 0, reuses = 0;
  function buildOne(gl, t, body) {
    const n = 2 ** t.order, SEG = 16, pts = [], uvs = [], idx = [];
    const ctr = ecef(...faceToLonLat(t.face, (t.ix + .5) / n, (t.iy + .5) / n, body), 0, body);
    for (let r = 0; r <= SEG; r++) for (let q = 0; q <= SEG; q++) {
      const p = ecef(...faceToLonLat(t.face, (t.ix + q / SEG) / n, (t.iy + r / SEG) / n, body), 0, body);
      pts.push(p[0]-ctr[0], p[1]-ctr[1], p[2]-ctr[2]); uvs.push(t.uvRect[0]+(t.uvRect[2]-t.uvRect[0])*q/SEG, 1-(t.uvRect[1]+(t.uvRect[3]-t.uvRect[1])*r/SEG));
    }
    for (let r = 0; r < SEG; r++) for (let q = 0; q < SEG; q++) {
      const a = r*(SEG+1)+q, b = a+1, c = a+SEG+1, d = c+1; idx.push(a,b,c, b,d,c);
    }
    const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
    const pb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, pb);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(pts), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    const ub = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, ub);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(uvs), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 0, 0);
    const ib = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(idx), gl.STATIC_DRAW);
    builds++;
    return { ctr, vao, buffers:[pb,ub,ib], tex: t.texture, count: idx.length };
  }
  function relief(gl, cam, scale, dpr) {
    lastGl = gl; bodyKey = cam.body.key;
    if (!prog) {
      prog = gl.createProgram();
      [VS, FS].forEach((src, i) => { const s = gl.createShader(i ? gl.FRAGMENT_SHADER : gl.VERTEX_SHADER);
        gl.shaderSource(s, src); gl.compileShader(s); gl.attachShader(prog, s); gl.deleteShader(s); });
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error("relief: " + gl.getProgramInfoLog(prog));
      uni = {}; for (const n of ["rot","core","off","k","r","size","tex","opacity"]) uni[n] = gl.getUniformLocation(prog, "u_" + n);
    }
    const wantedKeys = new Set(current.map(keyOfTile));
    for (const [k, b] of [...cache]) if (!wantedKeys.has(k)) {
      gl.deleteVertexArray(b.vao); for (const buf of b.buffers) gl.deleteBuffer(buf);
      cache.delete(k);
    }
    const built = current.map(t => {
      const k = keyOfTile(t);
      if (!cache.has(k)) cache.set(k, buildOne(gl, t, cam.body)); else reuses++;
      return cache.get(k);
    });
    const { east: e, north: n, up: u } = cam;
    gl.useProgram(prog);
    gl.uniformMatrix3fv(uni.rot, false, [e[0],n[0],u[0], e[1],n[1],u[1], e[2],n[2],u[2]]);
    gl.uniform3fv(uni.core, toView(cam, [0,0,0]));
    gl.uniform1f(uni.k, cam.f * dpr); gl.uniform1f(uni.r, cam.body.a);
    gl.uniform2f(uni.size, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.uniform1i(uni.tex, 0); gl.uniform1f(uni.opacity, relief.opacity);
    gl.activeTexture(gl.TEXTURE0);
    gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    // Earth: inside the land stencil. Another body: the whole disc.
    if (cam.body.earth) {
      gl.enable(gl.STENCIL_TEST);
      gl.stencilFunc(gl.NOTEQUAL, 0, 255); gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
    } else gl.disable(gl.STENCIL_TEST);
    // Draw in scheduler order: stale underlay first, wanted over it.
    for (const b of built) {
      gl.uniform3fv(uni.off, toView(cam, b.ctr));
      gl.bindVertexArray(b.vao); gl.bindTexture(gl.TEXTURE_2D, b.tex);
      gl.drawElements(gl.TRIANGLES, b.count, gl.UNSIGNED_INT, 0);
    }
    gl.bindVertexArray(null); gl.disable(gl.BLEND);
  };
  relief.opacity = opacity;
  relief.setTiles = (next) => {
    current = next.filter(t=>t.texture && t.face===1);
  };
  relief.stats = () => ({ vaoBuilds: builds, vaoReuses: reuses, vaoCached: cache.size });
  relief.invalidate = () => { prog = null; uni = null; cache.clear(); current = []; };
  relief.close = () => { current = [];
    if (lastGl) { for (const b of cache.values()) {
      lastGl.deleteVertexArray(b.vao);
      for (const buf of b.buffers) lastGl.deleteBuffer(buf); }
      if (prog) lastGl.deleteProgram(prog); }
    cache.clear(); prog = null; uni = null; };
  return relief;
}
