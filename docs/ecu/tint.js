// Hypsometric tint. CC0-1.0.
// Hypsometric tint module: yotei docs colour scheme, extracted 2026-12-29
// from dwg7/yotei demo/main.ts at 5522108 (the source of docs/index.html).
// yotei is CC0-1.0 and the source comments "Own values, CC0 like the code":
// Swiss-manner tints, pale lowland greens, warm heights; ground under 0 m
// a cooler green so it reads as land and as low. Water is a separate
// height-band layer in yotei (deep teal, opaque -0.1..0.4 m, fading to
// clear at -0.3 and 0.6 m; from zoom 8 vector water areas take over, which
// this raster-only module cannot do). Hillshade in yotei is a separate
// multidirectional layer (exaggeration 0.4, lights 315/270/0 at 30 deg);
// not part of this tint module.
export const YOTEI_STOPS=[[-5,[0x6f,0x9a,0x8c]],[-0.25,[0x86,0xad,0x8f]],
  [0.5,[0x98,0xba,0x8e]],[120,[0xac,0xc6,0x8e]],[320,[0xcd,0xcd,0x8e]],
  [600,[0xdc,0xbd,0x82]],[950,[0xd3,0xae,0x86]],[1350,[0xb9,0x99,0x8f]],
  [1650,[0xd6,0xcb,0xc7]],[1900,[0xfb,0xfa,0xf7]]];
export const YOTEI_WATER=[47,93,110]; // #2f5d6e
export const YOTEI_WATER_ALPHA=[[-0.3,0],[-0.1,1],[0.4,1],[0.6,0]];
function interp(stops,h){
  if(h<=stops[0][0])return stops[0][1];
  for(let i=1;i<stops.length;i++){ if(h<=stops[i][0]){
    const [h0,c0]=stops[i-1],[h1,c1]=stops[i],t=(h-h0)/(h1-h0);
    return Array.isArray(c0)?c0.map((v,k)=>v+(c1[k]-v)*t):c0+(c1-c0)*t; } }
  return stops.at(-1)[1];
}
export const waterAlpha=h=>interp(YOTEI_WATER_ALPHA,h);
/** Colour from page-given stops [[height, [r,g,b]], …], no water band:
 *  the stops are the page's knowledge of its body (interfaces.md). */
export function stopsColour(stops, h){ return interp(stops, h).map(v=>Math.round(v)); }
export function yoteiColour(h){ // base tint + water band composited, RGB 0-255
  const base=interp(YOTEI_STOPS,h), a=waterAlpha(h);
  return base.map((v,k)=>Math.round(v*(1-a)+YOTEI_WATER[k]*a));
}
