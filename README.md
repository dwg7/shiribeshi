# shiribeshi

HEALPix (EqualTiles) × Red Relief Image Map (RRIM), on an ecu base map.
A front page and a fullscreen web map, in the shape of dorayaki.

- `docs/index.html` — front page: explanation, credits, caveats.
- `docs/map.html` — fullscreen ecu map with hypsometric tint / RRIM
  toggle and an order-density parameter. Elevation is read by HTTP
  Range from `hokkaido.equat` (EqualTiles A, orders 0–13, hpxd v2,
  via https://dwg7.unopengis.org/yotei/); the vector base is
  `osm-world-1.equat` (dwg7/mix). Neither bundle is downloaded whole.
- `test/verify.py` — headless verification used during development.

## How it works

Openness and slope are computed in HEALPix face space with Jacobian
metric correction, so no latitude tax is brought in by the display
projection. The elevation module knows no GPU and returns a haloed
elevation grid; the ecu rendering side owns textures/FBO and calls
redequal once per tile, not every frame. Relief strength is an
ecu-side overlay opacity; redequal constants are unchanged. Halo
width is computed per tile from J^-1. Tiles on the face-1 diagonal
(x + y = 1, about 41.8° authalic) carry two Jacobians chosen per
pixel. Version 1 is face 1 only; other faces are an explicit error.

## Credits and status

Red Relief Image Map was devised by Tatsuro Chiba (Asia Air Survey);
this is an independent implementation after patent expiry, and
differs from Asia Air Survey's latest version. Elevation: GSI
Fundamental Geospatial Data DEM, processed by Project Yotei;
Copernicus data where applicable. EqualTiles / OSM contributors.

Survey Act (測量法) use approval has been applied for and is
pending. Files may change or be withdrawn.

Provenance: hpxd decoding is a port of the CC0 decoder vendored in
dwg7/yotei (`vendor/plugin/dem.ts`, CC0-1.0). ecu/yotei are CC0
(EqualTiles viewer-derived parts keep their MIT header). No GPL
code is copied.

## Known difficulties

- Inland water: vector water is repainted over relief (v1 mitigation);
  sea-view water-colour change measured 0% headless (was 1.688% at
  512 px before). Lakes follow the vector water polygons.
- Order density +1 fullscreen can want more relief textures than the
  64 MiB texture cache holds (Sapporo 1:22,000: 108 tiles, ~140 MB).
  The relief order is then capped down (effective order shown in the
  readout, `capWarning` in stats); density 0 is the default.
- Flicker fixes (2026-12-30 review): stale tiles are an underlay
  drawn before wanted tiles, stale queued jobs are dropped on
  request, relief textures use mipmaps, VAOs are cached per tile.
  Remaining flicker was only in newly revealed area on horizontal
  pan: ecu margin cells now become low-priority prefetch relief
  tiles (skipped when the texture cache is over 85% full), and
  visible tiles queue leading-edge first. Zoom-out into a ring
  with no stale underlay can still flash flat ground.
- Map URL hash is `#S25000/lat/lon` (scale denominator, not zoom);
  relief mode and order density stay in the query string.
- Deep verification (2026-12-30): shader vs Python reference
  99.7-99.95% exact, max channel diff 1; dual-Jacobian slope error
  mean 0.0026° on the Hakodate diagonal tile (single-J 0.142°);
  hokkaido.equat Range reads decoded 271/271 present tiles across
  8 locations x orders 7-13 (401 requests, 0.299% of the bundle);
  odometer matched proxy measurement to the byte. Kushiro plain
  texture is dominated by the 0.25 m height quantum (slope exactly
  0° at 65.1% of pixels); tint and RRIM disagree maximally there.
  Grid cache never hit in a long session (0 hits / 194 misses) --
  its cap ratio is too small for reuse.
- Face 1 only in v1; other faces and missing DEM tiles are skipped
  per tile, not fatal. Real-GPU frame time is unverified headless.
