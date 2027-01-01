# yotei (shiribeshi)

shiribeshi is a rendering of the yotei product, and part of Yotei.
The site title is kept short; the explanation lives here.

A web map of Hokkaido drawn on the ellipsoid itself — EqualTiles
(HEALPix, authalic latitude) tiles, a scale denominator instead of
a zoom level, and terrain relief painted over the land: the Red
Relief Image Map, or a hypsometric tint, at the flip of a switch.
HEALPix (EqualTiles) × Red Relief Image Map (RRIM), on an ecu base
map. A front page and a fullscreen web map, in the shape of
dorayaki. shiribeshi is data and site, conceptually one with
Yotei; the map library and the relief module live in dwg7/ecu.

## What is being combined

**EqualTiles / HEALPix.** The base map is an `.equat` bundle of
EqualTiles cells on the authalic sphere, drawn by ecu in WebGL2
directly on the ellipsoid — no Mercator, no latitude tax. The view
is addressed by scale denominator (1:89,000 means what it says, at
any latitude), and the relief order follows the scale, with an
*order density* parameter (−1…+1) to trade sample density against
load.

**Red Relief.** The Red Relief Image Map method — slope in red
saturation, ridge/valley openness in brightness — was devised by
Tatsuro Chiba of Asia Air Survey. This is an independent
implementation, metric-corrected in HEALPix face space: gradients
and openness rays go through the inverse Jacobian of the face, so
a metre is a metre in every direction. The alternative relief is
a hypsometric tint in the dwg7/yotei colour scheme (CC0): pale
lowland greens rising to warm heights and a white summit.

**One hatch, two reliefs.** Both reliefs are textures rendered
once per elevation tile and drawn exactly once per frame, inside
the land stencil, under roads, buildings and names. Toggling
keeps the old relief on screen until the new one is ready — no
blank, no flicker.

## Data, read by Range

Elevation is `hokkaido.equat` from the yotei project
(https://dwg7.unopengis.org/yotei/): 9,057,215,033 bytes,
EqualTiles A, orders 0–13, hpxd v2, hosted on Source Cooperative.
The browser never downloads it whole — it Range-reads the header,
the directories, and only the elevation tiles on screen (plus
their halo neighbours and ancestors, which the parent-diff hpxd
encoding needs). A first view costs a few megabytes, not nine
gigabytes. The vector base map is the `osm-world-1.equat` bundle
from dwg7/mix, in the yozora schema with the nightsky style.

Coverage is the DEM's coverage: Hokkaido, face 1 of the HEALPix
sphere. Outside it the map still draws, without relief.

Status: published as dwg7/shiribeshi, part of Yotei. Survey Act
approval pending for the GSI DEM use (applied for); files may
change or be withdrawn.

- `docs/index.html` — front page: title, map links, credits.
- `docs/map.html` — fullscreen ecu map with hypsometric tint / RRIM
  toggle and an order-density parameter. Elevation is read by HTTP
  Range from `hokkaido.equat` (EqualTiles A, orders 0–13, hpxd v2,
  via https://dwg7.unopengis.org/yotei/); the vector base is
  `osm-world-1.equat` (dwg7/mix). Neither bundle is downloaded whole.
- `docs/ecu/` — vendored, unmodified copy of dwg7/ecu `docs/ecu/`
  (core, hatch, hpxd driver, relief module) at ecu main
  `212f645`; see `docs/ecu/VENDORED.md`. No local patches: site code
  only chooses bundles, UI, defaults and the autoload table
  (below). Experiments happen here; ecu changes
  land in dwg7/ecu first and this copy is updated wholesale.
- `docs/hash.js` — scale-denominator URL hash (`#S25000/lat/lon`).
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

## Autoload (stage 1 proof, stage 2 landed)

`docs/map.html` no longer imports `dem.js` / `relief.js` statically.
It hands ecu a site-side stub module (attribution present from the
start with `shown=0`, `pending=1` while loading) and starts the
dynamic `import()` after the first picture is drawn, so the relief
JS chain (13 files, 111,949 bytes) is not read before it. One swap
to the real module; failure is one error event, no retry, and the
map settles vector-only; mode/density changes before the swap are
applied on swap. This proves late loading only: the page knows the
DEM bundle and declares the entry itself, so core kind dispatch
(`options.autoload[kind]` in ecu, stage 2) is not proven here.
Measured headless (SwiftShader, Range proxy, Mt Yotei 1:89,000,
150 ms / 1.6 Mbit/s throttle, median of 5): first picture 3,316 ms
vs 5,054 ms for the explicit-import version; relief JS first read
at/after the first picture in every run; one swap, settle after the
swap, attribution appears with the relief; DEM 53 requests /
6,720,274 bytes (6,575,321 in runs where a prefetch tile had not
landed by settle, same as baseline). Load-start to swap was
2,114 ms median under throttle (JS chain 1,279 ms; DEM bundle open
overlaps it and finishes last), so the 300 ms local-vendor target
is not met when the loader also opens the DEM bundle over the
network; unthrottled JS alone was ~0.2 s. Settle was later than
baseline (52,370 ms vs 48,969 ms median): the first picture is
earlier, the finished picture is not. Real-GPU frame time, direct
browser Range/CORS and the
visual pop-in judgement on a real device remain unverified.

## Credits and status

Red Relief Image Map was devised by Tatsuro Chiba (Asia Air Survey);
this is an independent implementation after patent expiry, and
differs from Asia Air Survey's latest version. Elevation: GSI
Fundamental Geospatial Data DEM, processed by Project Yotei;
Copernicus data where applicable. EqualTiles / OSM contributors.

Survey Act (測量法) use approval has been applied for and is
pending. Files may change or be withdrawn.

Provenance: hpxd decoding is a port of the CC0 decoder vendored in
dwg7/yotei (`vendor/plugin/dem.ts`, CC0-1.0); v3/v4 support
(ancestor prediction, range-coded residuals) is written from the
equaltiles `HPXD.md` specification (CC BY 4.0). ecu/yotei are CC0
(EqualTiles viewer-derived parts keep their MIT header). No GPL
code is copied. The hatch, hpxd driver and relief module landed in
dwg7/ecu main (`cf7cef9`, PR #25) on 2026-12-31; this site now uses
that vendored copy instead of its own ecu copy and patches, which
were removed in the same change.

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
- CPU perf (2026-12-30, WebGPU review section 4 items 1-4; WebGPU
  itself deferred until real-GPU numbers and an ecu-side agreement
  exist). `assembleHalo` reads only the centre tile plus each
  neighbour's halo band instead of all 9 tiles, and `elevationGrid`
  builds elev/mask/missing-count in one fused pass: output verified
  identical (diff 0 incl. NaN/missing, halo 1/15/30/64, masked and
  unmasked). Node on the dev VM, synthetic tiles, median ms/tile:
  assembleHalo halo 15 unmasked 2.75 -> 1.17, masked 10.89 -> 1.39;
  elevationGrid (halo 14, in-memory driver) 12.15 -> 2.61. Grid
  fetch/decode now runs ahead of the serial bake with a bounded
  lookahead (4 tiles in flight, queue order = priority: visible
  leading-edge first, prefetch last; stale jobs still drop, and a
  grid fetched for a dropped job is discarded, not cached). With a
  50 ms/tile fake fetch delay, 12 tiles took 2242 -> 987 ms wall
  (bake unchanged, still one tile at a time in the frame budget).
  The grid cache cap now derives from the texture cap at 5/4
  (80 MiB grid + 64 MiB texture = 144 MiB total bound, was
  32 + 64 = 96 MiB): a grid is elev+mask at 5 B/px over the same
  window a texture holds at 4 B/px, so one grid per cached texture
  survives for mode-toggle/context-loss reuse; when the last
  texture baked from a grid is evicted, the grid is demoted to the
  eviction front (linked eviction). This fixes the long-session
  0 hits / 194 misses: a 40-tile view now rebuilds with 40/40 grid
  hits and no refetch (was 0/40, full refetch), and a headless
  RRIM -> tint -> RRIM toggle reuses 12/12 grids, then 12/12
  textures, glError 0, stateDiffs [], coverage 12/12 each mode
  (SwiftShader; not a real-GPU timing).
- Face 1 only in v1; other faces and missing DEM tiles are skipped
  per tile, not fatal. Real-GPU frame time is unverified headless.
- hpxd v1-v4 tiles decode (2026-12-31: real equaltiles-dem v4 and
  moon-dem v3 ancestor chains, synthetic round-trips bit-exact,
  v1/v2 fixtures bit-exact). ecu's `dem.js` passes catalogue
  `rootOrder`/`orderStep` to the decoder, so a v3/v4 `.equat`
  bundle should read; no such bundle exists yet to test against.
  Per-face PMTiles bundles (equaltiles-dem itself) are not read:
  that container needs separate work. Masked real v3/v4 tiles and
  browser real-device decode are unverified.

Stage 2 (2027-01-01): ecu main `4032524` (PR #26) vendored
wholesale; the site-side stub is gone. `docs/map.html` puts the DEM
bundle in the same URL list as the vector bundle and declares
`options.autoload['raster-dem']`; the bundle names its kind in its
metadata and ecu core dispatches to the entry, whose loader
dynamic-imports `dem.js`/`relief.js` after the first picture.
Verified headless (SwiftShader, Range proxy, Mt Yotei 1:89,000):
vector first picture with pending 1, one swap, settle after swap,
attribution with relief, relief JS read only after the first
picture, DEM driver 53 requests / 6,720,274 bytes (plus one
16,384-byte metadata head read by core kind dispatch), glError 0.
One throttled run (150 ms / 1.6 Mbit/s): first picture 4,883 ms
(stage-1 median was 3,316 ms; single run, proxy variance included),
settle 49,675 ms. Real-GPU frame time, direct browser Range/CORS
and visual pop-in on a real device remain unverified.

Lazy bundles (2027-01-01): ecu main `212f645` (PR #27) vendored
wholesale; `docs/map.html` declares the DEM bundle as
`{ url: demUrl, lazy: true }`, so neither `Ecu.open` nor the swap
waits on DEM head/metadata/root reads. The loader receives the
core's kind-check reads (`meta`, `head`, `etag`) and `demLazy`
returns at once; root and tiles are read in the background and
counted by the odometer as they come.
