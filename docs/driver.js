// HEALPix raster driver (slice): fixture tile files -> decoded tile + geometry.
import { createDecoder } from './hpxd.js';
import { tileJacobian, sampleMetres } from './relief-grid.js';
export function createDriver(base){ // base: dir or dirs containing tiles/o{order}_{ix}_{iy}.hpxd
 const bases=[].concat(base);
 const read=async(face,order,ix,iy)=>{ for(const b of bases){
   const r=await fetch(`${b}/tiles/o${order}_${ix}_${iy}.hpxd`);
   if(r.ok) return new Uint8Array(await r.arrayBuffer()); } return null; };
 const dec=createDecoder({read,rootOrder:0});
 return { async tile(face,order,ix,iy,scaleDenominator){
   const t=await dec.heights(order,ix,iy,face); if(!t) throw new Error('tile missing');
   return {face,order,ix,iy,width:t.width,heights:t.data,valid:t.valid,
     jacobian:tileJacobian(face,order,ix,iy),scaleDenominator,
     sampleMetres:sampleMetres(order)}; } };
}
// Slice2 addition: fetch 8 neighbours (same face) for halo assembly.
// Returns neighbours keyed "dx,dy" (dy = +iy), missing ones omitted.
export async function tileNeighbours(driver, face, order, ix, iy, scaleDenominator){
 const out={};
 // Slice13: neighbours in parallel (decoder/Range caches dedupe
 // ancestors); sequential awaits made fullscreen high-order loads
 // crawl. Missing neighbours are omitted: halo mask marks them.
 await Promise.all([-1,0,1].flatMap(dy=>[-1,0,1].map(async dx=>{
  if(!dx&&!dy)return;
  try{ const t=await driver.tile(face,order,ix+dx,iy+dy,scaleDenominator);
   out[`${dx},${dy}`]={face,ix:ix+dx,iy:iy+dy,data:t.heights,valid:t.valid};
  }catch(e){ /* missing neighbour: halo mask will mark it */ }
 })));
 return out;
}
