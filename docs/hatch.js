// Docking hatch: minimal raster module API.
// A module is { name, render(ctx, tile) } where tile =
// { face, order, ix, iy, width, heights:Float32Array, valid:Uint8Array|null,
//   jacobian:[[dE/dix,dE/diy],[dN/dix,dN/diy]], scaleDenominator }
// render draws into ctx (CanvasRenderingContext2D) sized width x width,
// row 0 = smallest iy at top. Returns stats object.
export function createHatch(module) {
  if (!module || typeof module.render !== 'function') throw new Error('hatch: module.render required');
  return { name: module.name || 'unnamed',
    render(ctx, tile) {
      if (!tile.heights || tile.heights.length !== tile.width*tile.width) throw new Error('hatch: heights size mismatch');
      return module.render(ctx, tile);
    } };
}
