// Red Relief Image Map in HEALPix face space, metric corrected. CC0-1.0.
// R32F elevation input, optional validity mask, full WebGL state
// preservation. Slope and openness are computed with the Jacobian of
// the face, so the radius is in metres at every latitude: no latitude
// tax from the display. Method by Tatsuro Chiba, Asia Air Survey;
// this is an independent implementation (documents/notes/elevation.md).

const vertexShaderSource = `#version 300 es
 layout(location=0) in vec2 p; out vec2 uv;
 void main(){uv=p*0.5+0.5; gl_Position=vec4(p,0,1);}`;

// Shader variants are compiled from one source with #defines:
//   ELEV_R32F  elevation texture is R32F, texel value is metres directly.
//              Without it, elevation is the legacy RG 16-bit encoding
//              (high byte R, low byte G, scaled by lo..hi).
//   HAS_MASK   validityMask texture bound; texel .r > 0.5 means valid.
function fragmentSource(defines) {
  return `#version 300 es
 precision highp float; in vec2 uv; out vec4 o;
 ${defines}
 uniform sampler2D dem;
#ifdef HAS_MASK
 uniform sampler2D validityMask;
#endif
 ivec2 lastPixel; uniform mat2 Jinv; uniform float lo,hi,radius;
#ifdef DUAL_J
 uniform mat2 Jinv2; uniform float diagThreshold;
#endif
 float texelElev(ivec2 q){q=clamp(q,ivec2(0),lastPixel);
#ifdef ELEV_R32F
  return texelFetch(dem,q,0).r;}
#else
  vec3 t=texelFetch(dem,q,0).rgb;
  float v=(t.r*255.0*256.0+t.g*255.0)/65535.0; return lo+v*(hi-lo);}
#endif
 bool texelValid(ivec2 q){
#ifdef HAS_MASK
  q=clamp(q,ivec2(0),lastPixel);
  return texelFetch(validityMask,q,0).r>0.5;
#else
  return true;
#endif
 }
 // Validity of a continuous sample position: nearest texel.
 bool sampleValid(vec2 pix){return texelValid(ivec2(floor(pix+0.5)));}
 float elev(vec2 pix){ // bilinear, matching the Python reference
  pix=clamp(pix,vec2(0.0),vec2(lastPixel)-0.001);
  ivec2 q=ivec2(floor(pix)); vec2 f=pix-vec2(q);
#ifdef HAS_MASK
  // Renormalise over valid corners so invalid heights (often 0) do not
  // bleed into edge pixels. All-valid case is identical to plain bilinear.
  float w00=(1.0-f.x)*(1.0-f.y), w10=f.x*(1.0-f.y);
  float w01=(1.0-f.x)*f.y,       w11=f.x*f.y;
  float sum=0.0, wsum=0.0;
  if(texelValid(q)){sum+=w00*texelElev(q); wsum+=w00;}
  if(texelValid(q+ivec2(1,0))){sum+=w10*texelElev(q+ivec2(1,0)); wsum+=w10;}
  if(texelValid(q+ivec2(0,1))){sum+=w01*texelElev(q+ivec2(0,1)); wsum+=w01;}
  if(texelValid(q+ivec2(1,1))){sum+=w11*texelElev(q+ivec2(1,1)); wsum+=w11;}
  return wsum>0.0 ? sum/wsum : texelElev(ivec2(floor(pix+0.5)));
#else
  return mix(mix(texelElev(q),texelElev(q+ivec2(1,0)),f.x),
             mix(texelElev(q+ivec2(0,1)),texelElev(q+ivec2(1,1)),f.x),f.y);
#endif
 }
 // Gradient component along one axis. If one neighbour sample is invalid,
 // fall back to the one-sided difference against the centre; if both are
 // invalid, the component is 0. All-valid case matches the reference.
 float gradientAxis(vec2 pix, float c, vec2 dir, float lo1, float hi1){
  vec2 pLo=pix+dir*lo1, pHi=pix+dir*hi1;
  bool vLo=sampleValid(pLo), vHi=sampleValid(pHi);
  if(vLo&&vHi) return (elev(pHi)-elev(pLo))/(hi1-lo1);
  if(vHi&&hi1!=0.0) return (elev(pHi)-c)/hi1;
  if(vLo&&lo1!=0.0) return (c-elev(pLo))/(-lo1);
  return 0.0;
 }
 void main(){
  lastPixel=textureSize(dem,0)-1;
  vec2 pix=vec2(uv.x,1.0-uv.y)*vec2(lastPixel+1)-0.5; // array coords: x=col(ix), y=row(iy), as in Python
  if(!sampleValid(pix)){o=vec4(0.0); return;} // invalid centre: alpha 0
  float c=elev(pix);
  float x0=max(pix.x-1.0,0.0)-pix.x, x1=min(pix.x+1.0,float(lastPixel.x))-pix.x;
  float y0=max(pix.y-1.0,0.0)-pix.y, y1=min(pix.y+1.0,float(lastPixel.y))-pix.y;
  float gx=gradientAxis(pix,c,vec2(1.0,0.0),x0,x1);
  float gy=gradientAxis(pix,c,vec2(0.0,1.0),y0,y1);
#ifdef DUAL_J
  // 41.8N diagonal tile: per-pixel Jacobian by side of x+y=1 (no smoothing)
  mat2 Ji=(pix.x+pix.y<diagThreshold)?Jinv:Jinv2;
#else
  mat2 Ji=Jinv;
#endif
  vec2 g=transpose(Ji)*vec2(gx,gy);
  float slope=degrees(atan(length(g)));
  float pos=0.0,neg=0.0;
  float steps[8]=float[8](1.,2.,3.,4.,6.,8.,10.,12.);
  for(int k=0;k<8;k++){
   float ang=float(k)*3.14159265/4.0;
   vec2 u=vec2(cos(ang),sin(ang));
   float mx=-1e9,mn=1e9;
   int taps=0;
   for(int i=0;i<8;i++){
    float dist=radius*steps[i]/12.0;
    vec2 off=Ji*(u*dist);
    if(!sampleValid(pix+off)) break; // invalid tap ends this direction
    float a=degrees(atan(elev(pix+off)-c,dist));
    mx=max(mx,a); mn=min(mn,a); taps++;
   }
   if(taps==0){pos+=90.0; neg+=90.0;} // no valid tap: neutral direction
   else {pos+=90.0-mx; neg+=90.0+mn;}
  }
  float ridge=(pos-neg)/8.0;
  float s=pow(clamp(slope/45.0,0.0,1.0),0.7);
  float b=clamp(0.6+ridge/40.0,0.1,1.0);
  o=vec4(b,b*(1.0-s),b*(1.0-s),1.0);
 }`;
}


function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
  const message = gl.getShaderInfoLog(shader);
  gl.deleteShader(shader);
  throw new Error(message);
}

// --- WebGL state save/restore -------------------------------------------------
// ecu shares this context, so render() must leave it exactly as found.

const UNPACK_PARAMS = [
  'UNPACK_ALIGNMENT', 'UNPACK_ROW_LENGTH', 'UNPACK_SKIP_PIXELS',
  'UNPACK_SKIP_ROWS', 'UNPACK_SKIP_IMAGES', 'UNPACK_IMAGE_HEIGHT',
  'UNPACK_FLIP_Y_WEBGL', 'UNPACK_PREMULTIPLY_ALPHA_WEBGL',
  'UNPACK_COLORSPACE_CONVERSION_WEBGL',
];

function saveState(gl) {
  const activeTexture = gl.getParameter(gl.ACTIVE_TEXTURE);
  const textureBindings = [], samplerBindings = [];
  for (let unit = 0; unit < 2; unit++) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    textureBindings.push(gl.getParameter(gl.TEXTURE_BINDING_2D));
    samplerBindings.push(gl.getParameter(gl.SAMPLER_BINDING));
  }
  gl.activeTexture(activeTexture);
  return {
    framebuffer: gl.getParameter(gl.FRAMEBUFFER_BINDING),
    readFramebuffer: gl.getParameter(gl.READ_FRAMEBUFFER_BINDING),
    viewport: gl.getParameter(gl.VIEWPORT),
    program: gl.getParameter(gl.CURRENT_PROGRAM),
    vao: gl.getParameter(gl.VERTEX_ARRAY_BINDING),
    arrayBuffer: gl.getParameter(gl.ARRAY_BUFFER_BINDING),
    activeTexture,
    textureBindings, samplerBindings,
    unpack: UNPACK_PARAMS.map((name) => gl.getParameter(gl[name])),
    blend: gl.isEnabled(gl.BLEND),
    blendSrcRgb: gl.getParameter(gl.BLEND_SRC_RGB),
    blendDstRgb: gl.getParameter(gl.BLEND_DST_RGB),
    blendSrcAlpha: gl.getParameter(gl.BLEND_SRC_ALPHA),
    blendDstAlpha: gl.getParameter(gl.BLEND_DST_ALPHA),
    blendEqRgb: gl.getParameter(gl.BLEND_EQUATION_RGB),
    blendEqAlpha: gl.getParameter(gl.BLEND_EQUATION_ALPHA),
    blendColor: gl.getParameter(gl.BLEND_COLOR),
    stencilTest: gl.isEnabled(gl.STENCIL_TEST),
    stencilFunc: gl.getParameter(gl.STENCIL_FUNC),
    stencilRef: gl.getParameter(gl.STENCIL_REF),
    stencilValueMask: gl.getParameter(gl.STENCIL_VALUE_MASK),
    stencilFail: gl.getParameter(gl.STENCIL_FAIL),
    stencilPassDepthFail: gl.getParameter(gl.STENCIL_PASS_DEPTH_FAIL),
    stencilPassDepthPass: gl.getParameter(gl.STENCIL_PASS_DEPTH_PASS),
    stencilBackFunc: gl.getParameter(gl.STENCIL_BACK_FUNC),
    stencilBackRef: gl.getParameter(gl.STENCIL_BACK_REF),
    stencilBackValueMask: gl.getParameter(gl.STENCIL_BACK_VALUE_MASK),
    stencilBackFail: gl.getParameter(gl.STENCIL_BACK_FAIL),
    stencilBackPassDepthFail: gl.getParameter(gl.STENCIL_BACK_PASS_DEPTH_FAIL),
    stencilBackPassDepthPass: gl.getParameter(gl.STENCIL_BACK_PASS_DEPTH_PASS),
    stencilWriteMask: gl.getParameter(gl.STENCIL_WRITEMASK),
    stencilBackWriteMask: gl.getParameter(gl.STENCIL_BACK_WRITEMASK),
    depthTest: gl.isEnabled(gl.DEPTH_TEST),
    scissorTest: gl.isEnabled(gl.SCISSOR_TEST),
    scissorBox: gl.getParameter(gl.SCISSOR_BOX),
    cullFace: gl.isEnabled(gl.CULL_FACE),
    cullFaceMode: gl.getParameter(gl.CULL_FACE_MODE),
    frontFace: gl.getParameter(gl.FRONT_FACE),
    dither: gl.isEnabled(gl.DITHER),
    rasterizerDiscard: gl.isEnabled(gl.RASTERIZER_DISCARD),
    sampleAlphaToCoverage: gl.isEnabled(gl.SAMPLE_ALPHA_TO_COVERAGE),
    sampleCoverage: gl.isEnabled(gl.SAMPLE_COVERAGE),
    sampleCoverageValue: gl.getParameter(gl.SAMPLE_COVERAGE_VALUE),
    sampleCoverageInvert: gl.getParameter(gl.SAMPLE_COVERAGE_INVERT),
    colorMask: gl.getParameter(gl.COLOR_WRITEMASK),
  };
}

function restoreState(gl, s) {
  gl.bindFramebuffer(gl.FRAMEBUFFER, s.framebuffer);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, s.readFramebuffer);
  gl.viewport(s.viewport[0], s.viewport[1], s.viewport[2], s.viewport[3]);
  gl.useProgram(s.program);
  gl.bindVertexArray(s.vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, s.arrayBuffer);
  for (let unit = 0; unit < 2; unit++) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, s.textureBindings[unit]);
    gl.bindSampler(unit, s.samplerBindings[unit]);
  }
  gl.activeTexture(s.activeTexture);
  UNPACK_PARAMS.forEach((name, i) => gl.pixelStorei(gl[name], s.unpack[i]));
  if (s.blend) gl.enable(gl.BLEND); else gl.disable(gl.BLEND);
  gl.blendFuncSeparate(s.blendSrcRgb, s.blendDstRgb, s.blendSrcAlpha, s.blendDstAlpha);
  gl.blendEquationSeparate(s.blendEqRgb, s.blendEqAlpha);
  gl.blendColor(s.blendColor[0], s.blendColor[1], s.blendColor[2], s.blendColor[3]);
  if (s.stencilTest) gl.enable(gl.STENCIL_TEST); else gl.disable(gl.STENCIL_TEST);
  gl.stencilFuncSeparate(gl.FRONT, s.stencilFunc, s.stencilRef, s.stencilValueMask);
  gl.stencilFuncSeparate(gl.BACK, s.stencilBackFunc, s.stencilBackRef, s.stencilBackValueMask);
  gl.stencilOpSeparate(gl.FRONT, s.stencilFail, s.stencilPassDepthFail, s.stencilPassDepthPass);
  gl.stencilOpSeparate(gl.BACK, s.stencilBackFail, s.stencilBackPassDepthFail, s.stencilBackPassDepthPass);
  gl.stencilMaskSeparate(gl.FRONT, s.stencilWriteMask);
  gl.stencilMaskSeparate(gl.BACK, s.stencilBackWriteMask);
  if (s.depthTest) gl.enable(gl.DEPTH_TEST); else gl.disable(gl.DEPTH_TEST);
  if (s.scissorTest) gl.enable(gl.SCISSOR_TEST); else gl.disable(gl.SCISSOR_TEST);
  gl.scissor(s.scissorBox[0], s.scissorBox[1], s.scissorBox[2], s.scissorBox[3]);
  if (s.cullFace) gl.enable(gl.CULL_FACE); else gl.disable(gl.CULL_FACE);
  gl.cullFace(s.cullFaceMode); gl.frontFace(s.frontFace);
  if (s.dither) gl.enable(gl.DITHER); else gl.disable(gl.DITHER);
  if (s.rasterizerDiscard) gl.enable(gl.RASTERIZER_DISCARD); else gl.disable(gl.RASTERIZER_DISCARD);
  if (s.sampleAlphaToCoverage) gl.enable(gl.SAMPLE_ALPHA_TO_COVERAGE); else gl.disable(gl.SAMPLE_ALPHA_TO_COVERAGE);
  if (s.sampleCoverage) gl.enable(gl.SAMPLE_COVERAGE); else gl.disable(gl.SAMPLE_COVERAGE);
  gl.sampleCoverage(s.sampleCoverageValue, s.sampleCoverageInvert);
  gl.colorMask(s.colorMask[0], s.colorMask[1], s.colorMask[2], s.colorMask[3]);
}

/**
 * Render one output pixel per elevation texel into the currently bound
 * framebuffer, leaving all WebGL state as it was found.
 *
 * Upload DEM rows in array order (first row at the top of the output).
 * Each dimension must be at least 2. width/height must equal the
 * elevation (and validity) texture size: WebGL2 cannot query texture
 * dimensions, so a mismatch silently stretches/crops. Caller contract.
 *
 * elevationFormat:
 *   'rg16' (default) normalized RG/RGBA texture, high byte R, low byte G,
 *                    elevation = lo + v*(hi-lo). lo/hi required.
 *   'r32f'           R32F texture, texel value is elevation in metres.
 * validityTexture (optional): same size as elevation; texel .r > 0.5 is
 *   valid (R8, RGBA8 or R32F all work). Invalid centre -> alpha 0; an
 *   openness tap on an invalid sample ends the search in that direction.
 * jacobian contains east/north rows and face x/y columns (meters per texel).
 */
export function createRenderer(gl) {
  if (!gl) throw new Error('redequal: WebGL2 context required');
  let disposed = false;
  const vertex = compileShader(gl, gl.VERTEX_SHADER, vertexShaderSource);
  const programs = new Map();

  function programFor(defines) {
    let entry = programs.get(defines);
    if (entry) return entry;
    const fragment = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource(defines));
    const program = gl.createProgram();
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const message = gl.getProgramInfoLog(program);
      gl.deleteProgram(program);
      throw new Error(message);
    }
    entry = {
      program,
      dem: gl.getUniformLocation(program, 'dem'),
      mask: gl.getUniformLocation(program, 'validityMask'),
      inverse: gl.getUniformLocation(program, 'Jinv'),
      inverse2: gl.getUniformLocation(program, 'Jinv2'),
      diag: gl.getUniformLocation(program, 'diagThreshold'),
      low: gl.getUniformLocation(program, 'lo'),
      high: gl.getUniformLocation(program, 'hi'),
      distance: gl.getUniformLocation(program, 'radius'),
    };
    programs.set(defines, entry);
    return entry;
  }

  const savedVao = gl.getParameter(gl.VERTEX_ARRAY_BINDING);
  const savedArrayBuffer = gl.getParameter(gl.ARRAY_BUFFER_BINDING);
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const triangle = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, triangle);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.bindVertexArray(savedVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, savedArrayBuffer);

  return {
    render({ elevationTexture, validityTexture = null, elevationFormat = 'rg16',
             width, height, jacobian, jacobian2 = null, diagThreshold = null, lo, hi, radius }) {
      if (disposed) throw new Error('redequal: renderer disposed');
      if (elevationFormat !== 'rg16' && elevationFormat !== 'r32f')
        throw new Error(`redequal: elevationFormat ${elevationFormat} unknown`);
      if (!elevationTexture) throw new Error('redequal: elevationTexture required');
      if (!Number.isInteger(width) || width < 2 || !Number.isInteger(height) || height < 2)
        throw new Error('redequal: width/height must be integers >= 2');
      if (!(radius > 0) || !Number.isFinite(radius))
        throw new Error(`redequal: radius ${radius} invalid`);
      if (elevationFormat === 'rg16' && !(Number.isFinite(lo) && Number.isFinite(hi) && hi > lo))
        throw new Error('redequal: lo/hi required with hi > lo for rg16');
      const defines = [
        elevationFormat === 'r32f' ? '#define ELEV_R32F' : '',
        validityTexture ? '#define HAS_MASK' : '',
        jacobian2 ? '#define DUAL_J' : '',
      ].join('\n');
      const entry = programFor(defines);
      const [[a, b], [c, d]] = jacobian;
      const determinant = a * d - b * c;
      if (![a, b, c, d].every(Number.isFinite) || determinant === 0)
        throw new Error('redequal: singular jacobian');
      let inv2 = null;
      if (jacobian2) {
        const [[a2, b2], [c2, d2]] = jacobian2, det2 = a2 * d2 - b2 * c2;
        if (![a2, b2, c2, d2].every(Number.isFinite) || det2 === 0 ||
            !Number.isFinite(diagThreshold))
          throw new Error('redequal: singular jacobian2 or bad diagThreshold');
        inv2 = [d2 / det2, -c2 / det2, -b2 / det2, a2 / det2];
      }
      const state = saveState(gl);
      try {
        gl.disable(gl.BLEND);
        gl.disable(gl.STENCIL_TEST);
        gl.disable(gl.DEPTH_TEST);
        gl.disable(gl.SCISSOR_TEST);
        gl.disable(gl.CULL_FACE);
        gl.disable(gl.DITHER);
        gl.disable(gl.RASTERIZER_DISCARD);
        gl.disable(gl.SAMPLE_ALPHA_TO_COVERAGE);
        gl.disable(gl.SAMPLE_COVERAGE);
        gl.bindSampler(0, null);
        gl.bindSampler(1, null);
        gl.colorMask(true, true, true, true);
        gl.useProgram(entry.program);
        gl.bindVertexArray(vao);
        gl.viewport(0, 0, width, height);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, elevationTexture);
        gl.uniform1i(entry.dem, 0);
        if (validityTexture) {
          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, validityTexture);
          gl.uniform1i(entry.mask, 1);
        }
        gl.uniformMatrix2fv(entry.inverse, false,
          [d / determinant, -c / determinant, -b / determinant, a / determinant]);
        if (inv2) {
          gl.uniformMatrix2fv(entry.inverse2, false, inv2);
          gl.uniform1f(entry.diag, diagThreshold);
        }
        if (elevationFormat !== 'r32f') {
          gl.uniform1f(entry.low, lo);
          gl.uniform1f(entry.high, hi);
        }
        gl.uniform1f(entry.distance, radius);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      } finally {
        restoreState(gl, state);
      }
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      for (const { program } of programs.values()) gl.deleteProgram(program);
      programs.clear();
      gl.deleteShader(vertex);
      gl.deleteVertexArray(vao);
      gl.deleteBuffer(triangle);
    },
  };
}
