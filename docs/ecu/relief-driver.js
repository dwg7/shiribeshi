// Neighbour tiles for halo assembly. CC0-1.0.
// Fetch the 8 neighbours (same face) for halo assembly.
// Returns neighbours keyed "dx,dy" (dy = +iy), missing ones omitted.
export async function tileNeighbours(driver, face, order, ix, iy, scaleDenominator){
 const out={};
 // Neighbours in parallel (decoder/Range caches dedupe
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
