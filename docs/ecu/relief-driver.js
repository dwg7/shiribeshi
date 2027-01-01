// Neighbour tiles for halo assembly. CC0-1.0.
// Fetch the 8 neighbours for halo assembly, across face edges
// where the tile sits on one (relief-face.js neighbourTile; the
// diagonal across a face corner has no one tile and is omitted,
// its source tiles are fetched by the resample plan instead).
// Returns neighbours keyed "dx,dy" (dy = +iy), missing ones omitted.
import { neighbourTile } from "./relief-face.js";

export async function tileNeighbours(driver, face, order, ix, iy, scaleDenominator){
 const out={};
 // Neighbours in parallel (decoder/Range caches dedupe
 // ancestors); sequential awaits made fullscreen high-order loads
 // crawl. Missing neighbours are omitted: halo mask marks them.
 await Promise.all([-1,0,1].flatMap(dy=>[-1,0,1].map(async dx=>{
  if(!dx&&!dy)return;
  const nt=neighbourTile(face,order,ix,iy,dx,dy);
  if(!nt)return;
  try{ const t=await driver.tile(nt.face,order,nt.ix,nt.iy,scaleDenominator);
   out[`${dx},${dy}`]={...nt,data:t.heights,valid:t.valid};
  }catch(e){ /* missing neighbour: halo mask will mark it */ }
 })));
 return out;
}

// Fetch resample source tiles the neighbour set does not already
// hold (the corner block's third face, the pole). have: Map
// "face/ix/iy" -> {data, valid?}, filled in place; missing tiles
// stay absent. Returns how many were fetched.
export async function sourceTiles(driver, order, need, have, scaleDenominator){
 let fetched=0;
 await Promise.all(need.map(async t=>{
  const k=`${t.face}/${t.ix}/${t.iy}`;
  if(have.has(k))return;
  try{ const d=await driver.tile(t.face,order,t.ix,t.iy,scaleDenominator);
   have.set(k,{data:d.heights,valid:d.valid}); fetched++;
  }catch(e){ /* missing source: resample mask will mark it */ }
 }));
 return fetched;
}
