// RRIM (Red Relief Image Map) hatch module: same API as tint.js,
// { name, render(ctx, tile) }. Wraps redequal.js (R32F + validity mask,
// GL state preservation). tile may carry neighbours ("dx,dy" -> {face,ix,iy,data})
// for halo assembly; without them the edge clamps (reported in stats).
import { createRenderer } from './redequal.js';
import { radiusForScale, haloWidth, assembleHalo, diagonalJacobians } from './relief-grid.js';

let glCanvas=null, gl=null, renderer=null;
function ensureGL(size){
 if(!glCanvas){ glCanvas=document.createElement('canvas');
  gl=glCanvas.getContext('webgl2',{preserveDrawingBuffer:true});
  if(!gl) throw new Error('rrim: WebGL2 unavailable');
  renderer=createRenderer(gl); }
 glCanvas.width=size; glCanvas.height=size;
 return gl;
}
function upload(gl, internal, format, type, size, data){
 const tex=gl.createTexture();
 gl.bindTexture(gl.TEXTURE_2D, tex);
 gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
 gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
 gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
 gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
 const prevAlign=gl.getParameter(gl.UNPACK_ALIGNMENT);
 gl.pixelStorei(gl.UNPACK_ALIGNMENT,1); // R8 width need not be multiple of 4
 gl.texImage2D(gl.TEXTURE_2D,0,internal,size,size,0,format,type,data);
 gl.pixelStorei(gl.UNPACK_ALIGNMENT,prevAlign);
 return tex;
}
// Render RRIM for tile (+halo), return {pixels:Uint8Array RGBA width*width
// in tint orientation (canvas top = largest iy), stats}
export function renderRRIM(tile, {useHalo=true,forceSingleJacobian=false}={}){
 const W=tile.width;
 const {radiusM, radiusSamples, bucket, rawM}=radiusForScale(tile.scaleDenominator, tile.order);
 const dual=forceSingleJacobian?null:diagonalJacobians(tile.face,tile.order,tile.ix,tile.iy);
 const jac=dual?dual.equatorial:tile.jacobian;
 const h=useHalo?Math.max(haloWidth(radiusM,jac),dual?haloWidth(radiusM,dual.polar):0):0;
 const win=assembleHalo({face:tile.face,ix:tile.ix,iy:tile.iy,data:tile.heights,valid:tile.valid},
   useHalo?(tile.neighbours||{}):{}, h);
 const size=win.size;
 const elev=new Float32Array(win.data); // NaN where missing; mask marks it
 for(let i=0;i<elev.length;i++) if(!Number.isFinite(elev[i])) elev[i]=0;
 const mask=new Uint8Array(size*size);
 for(let i=0;i<mask.length;i++) mask[i]=win.missing[i]?0:255;
 const gl=ensureGL(size);
 // Set deliberately unusual GL state to prove preservation.
 gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
 gl.viewport(3,5,17,19); gl.colorMask(true,false,true,true);
 gl.activeTexture(gl.TEXTURE5);
 const before={viewport:[...gl.getParameter(gl.VIEWPORT)],blend:gl.isEnabled(gl.BLEND),
   blendSrc:gl.getParameter(gl.BLEND_SRC_RGB),colorMask:[...gl.getParameter(gl.COLOR_WRITEMASK)],
   activeTexture:gl.getParameter(gl.ACTIVE_TEXTURE),program:gl.getParameter(gl.CURRENT_PROGRAM)};
 const err0=gl.getError(); const elevTex=upload(gl, gl.R32F, gl.RED, gl.FLOAT, size, elev);
 const maskTex=upload(gl, gl.R8, gl.RED, gl.UNSIGNED_BYTE, size, mask);
 gl.activeTexture(gl.TEXTURE5); // restore unusual active unit before render
 renderer.render({elevationTexture:elevTex, validityTexture:maskTex,
   elevationFormat:'r32f', width:size, height:size,
   jacobian:jac, jacobian2:dual?dual.polar:null, diagThreshold:dual?511+2*h:null, radius:radiusM});
 const after={viewport:[...gl.getParameter(gl.VIEWPORT)],blend:gl.isEnabled(gl.BLEND),
   blendSrc:gl.getParameter(gl.BLEND_SRC_RGB),colorMask:[...gl.getParameter(gl.COLOR_WRITEMASK)],
   activeTexture:gl.getParameter(gl.ACTIVE_TEXTURE),program:gl.getParameter(gl.CURRENT_PROGRAM)};
 const stateDiffs=Object.keys(before).filter(k=>JSON.stringify(before[k])!==JSON.stringify(after[k]));
 const glError=gl.getError(); const errStages={beforeUpload:err0,afterRender:glError};
 // Read full window, crop centre W x W, flip rows to tint orientation.
 // redequal output row 0 (readPixels bottom row) ... readPixels origin is
 // bottom-left; output top = first uploaded row = smallest iy.
 const raw=new Uint8Array(size*size*4);
 gl.readPixels(0,0,size,size,gl.RGBA,gl.UNSIGNED_BYTE,raw);
 gl.deleteTexture(elevTex); gl.deleteTexture(maskTex);
 const pixels=new Uint8Array(W*W*4);
 for(let r=0;r<W;r++){ // canvas row r = iy index W-1-r
   const iy=W-1-r;
   const srcRow=size-1-(h+iy); // readPixels row for output row h+iy
   pixels.set(raw.subarray((srcRow*size+h)*4,(srcRow*size+h+W)*4), r*W*4);
 }
 let missingCentre=0;
 for(let y=0;y<W;y++)for(let x=0;x<W;x++) if(win.missing[(y+h)*size+x+h]) missingCentre++;
 return {pixels, stats:{radiusM:+radiusM.toFixed(2),radiusSamples,bucket,rawRadiusM:+rawM.toFixed(2),
   haloWidth:h,windowSize:size,neighboursUsed:Object.keys(tile.neighbours||{}).length,
   missingCentrePx:missingCentre,glError,errStages,stateDiffs,diagonal:!!dual}};
}
export const rrimModule={ name:'rrim (Red Relief Image Map)',
 render(ctx,tile){
  const {pixels,stats}=renderRRIM(tile);
  const img=new ImageData(new Uint8ClampedArray(pixels), tile.width, tile.width);
  ctx.putImageData(img,0,0);
  return stats;
 } };
