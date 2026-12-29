// hash.js — MapLibre hash:'map' equivalent, with scale denominator
// instead of zoom:  #S25000/43.06180/141.35450
// (S<scale denominator>/<lat>/<lon>, lat/lon in degrees, 5 dp ~ 1 m).
// Relief mode and order density stay in the query string
// (?mode=tint&density=0.5), so a shared link carries both.
export function parseHash(hash) {
  const m = /^#S(\d+(?:\.\d+)?)\/(-?\d+(?:\.\d+)?)\/(-?\d+(?:\.\d+)?)$/
    .exec(String(hash ?? ''));
  if (!m) return null;
  const scale = Number(m[1]), lat = Number(m[2]), lon = Number(m[3]);
  if (!(scale > 0) || !Number.isFinite(scale)) return null;
  if (!(lat >= -89.9 && lat <= 89.9)) return null;
  if (!(lon >= -180 && lon <= 180)) return null;
  return { scale, lat, lon };
}
export function formatHash({ scale, center }) {
  const [lon, lat] = center;
  return `#S${Math.round(scale)}/${lat.toFixed(5)}/${lon.toFixed(5)}`;
}
