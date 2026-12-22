# GeoSim — specification

GeoSim is a browser-based 3D plate-tectonics simulator: a rotating globe whose crust is
simulated as rigid plates that move, collide, subduct, rift, build mountains, erode and age.
A small Node.js server (`server.js`, done) serves it on `0.0.0.0:8642`. No build step: plain ES
modules, three.js from `node_modules` through an import map.

This document is the contract between the people (agents) building it. Code against it
exactly. If something here is ambiguous, choose the most robust interpretation and note it
in a comment at the top of your file.

---------------------------------------------------------------------------------------------

## 0. What already exists (do not change these exported APIs)

| File | Purpose |
|---|---|
| `server.js` | Static server. `/` → `public/index.html`; `/vendor/three/build/*` and `/vendor/three/examples/jsm/*` → `node_modules/three/...`; everything else from `public/`. |
| `scripts/prepare-earth-data.mjs` | Builds `public/data/earth*.{json,bin}` (already built). |
| `public/data/earth.json`, `earth-elev.bin`, `earth-plates.bin` | Present-day Earth: ETOPO1 elevation (Int16 m) and PB2002 plate index (Uint8, 16 major plates) on a 0.5° node-registered grid (721 × 361; row r → lat −90+0.5r, col c → lon −180+0.5c, index r·721+c). `earth.json.plateTable[i]` = `{index, code, name, poleLat, poleLon, omegaDegPerMyr, ...}`. |
| `public/js/sim/grid.js` | Geodesic icosphere grid + nearest-cell lookup. |
| `public/js/sim/kinematics.js` | Quaternions, Euler poles, surface velocity, boundary classification. |
| `public/js/sim/crust.js` | Crust physics: isostasy, depth–age, lithosphere thickness, subduction score. |
| `public/js/sim/rng.js` | Seeded RNG (`mulberry32`, `hashSeed`, `createRng`). |
| `public/js/sim/magnetics.js` | Deterministic geomagnetic polarity timeline. |
| `test/grid.test.mjs`, `test/shared.test.mjs` | Tests for the above (`node --test test/`). |

Bug fixes in these files are allowed only with a failing test that proves the bug, and must
keep every exported name and signature.

### 0.1 Shared API reference

`grid.js`
- `EARTH_RADIUS_KM = 6371`
- `latLonToVec(latDeg, lonDeg, out?) → Float64Array(3)`; `vecToLatLon(x, y, z) → {lat, lon}` (degrees)
- `createGrid(level)` → `grid` with: `level, count (V), triCount (T), edgeCount (E)`,
  `pos: Float32Array(V*3)` unit vectors, `tris: Uint32Array(T*3)` CCW from outside,
  `nbrOffset: Int32Array(V+1)`, `nbrList: Int32Array` (CSR, each list sorted CCW),
  `edgeA, edgeB: Int32Array(E)` (a < b), `edgeT0, edgeT1: Int32Array(E)` adjacent triangles,
  `triCenter: Float32Array(T*3)` normalised triangle centroids (≈ Voronoi vertices),
  `cellArea: Float32Array(V)` steradians (sum 4π), `meanSpacing, minSpacing, maxSpacing` (radians),
  `meanSpacingKm`, and `nearest(x, y, z, hint = -1) → cell index` (~80 ns; pass the previous
  answer as `hint` for coherent queries; input need not be normalised).
- Levels: 5 → 10 242 cells (~240 km), 6 → 40 962 (~120 km), 7 → 163 842 (~60 km).
- Axis convention: +Y north; `x = cos(lat)cos(lon), y = sin(lat), z = −cos(lat)sin(lon)`.
  Lon +90° (east) is −Z. A camera on +X looking at the origin with +Y up sees east to the right.

`kinematics.js`
- `BOUNDARY = {NONE:0, CONVERGENT:1, DIVERGENT:2, TRANSFORM:3}`, `BOUNDARY_NAMES`
- `quatIdentity, quatFromAxisAngle(ax,ay,az,angle,out?), quatMultiply(a,b,out?)` (= a∘b, apply b first),
  `quatNormalize, quatConjugate, quatToMatrix(q,out?)` (row-major 3×3), `matMulVec(m,x,y,z,out?)`,
  `matTMulVec(m,x,y,z,out?)` (inverse rotation), `rotateByQuat(q,x,y,z,out?)`
- `omegaFromPole(latDeg, lonDeg, degPerMyr, out?)` → rad/Myr vector; `poleFromOmega(omega)` → `{lat, lon, degPerMyr}`
- `surfaceVelocity(omega, x,y,z, out?)` → km/Myr world vector; `surfaceSpeedCmYr(omega, x,y,z)`;
  `toEastNorth(vx,vy,vz, x,y,z)` → `{east, north}`; `KM_PER_MYR_PER_CM_PER_YR = 10`
- `classifyBoundary(omegaA, omegaB, ax,ay,az, bx,by,bz)` → `{type, normalRate (km/Myr, >0 converging), tangentialRate, relSpeed}`

`crust.js` (state per cell: `thick` km, `felsic` 0..1, `age` Myr)
- constants `RHO_*`, `OCEANIC_CRUST_KM = 7`, `CONTINENTAL_REF_KM = 35`, `CONTINENTAL_REF_FREEBOARD_KM = 0.45`,
  `MIN_CRUST_KM = 4`, `MAX_CRUST_KM = 80`, `WATER_LOAD_FACTOR ≈ 1.454`, `CONTINENTAL_GAIN ≈ 0.167`, `OCEANIC_GAIN ≈ 0.121`
- `oceanDepthFromAge(age)` (GDH1, km positive down), `oceanAgeFromDepth(depthKm)`
- `continentalWeight(felsic)`, `isContinental(felsic)` (felsic ≥ 0.5)
- `isostaticHeight(thick, felsic, age)`, `crustElevation(thick, felsic, age)` → km relative to datum
- `continentalThicknessForElevation(elevKm)`, `crustDensity(felsic)`, `lithosphereThickness(felsic, age)` (km)
- `subductionScore(thick, felsic, age)` (higher sinks), `crustKind(thick, felsic)` → label string

`rng.js`: `mulberry32(seed)`, `hashSeed(value)`, `createRng(seed)` → `{next, range, int, gaussian, unitVector, pick, exponential}`

`magnetics.js`: `createPolarityTimeline(seed, meanChronMyr = 4)` → `{reversals, meanChronMyr, polarityAt(t) → ±1}`;
a cell's formation time is `state.time − age`.

---------------------------------------------------------------------------------------------

## 1. Ownership

Each file has exactly one owner. Do not edit files you do not own; code against this spec.

| Owner | Files |
|---|---|
| **SIM** | `public/js/sim/noise.js`, `public/js/sim/tectonics.js`, `public/js/sim/presets.js`, `public/js/sim/earth.js`, `public/js/sim/worker.js`, `test/sim.test.mjs`, `scripts/bench-sim.mjs` (you may add more files under `public/js/sim/` and `test/` if needed, never edit the shared ones in §0) |
| **GLOBE** | `public/index.html`, `public/favicon.svg`, `public/css/style.css`, `public/js/main.js`, `public/js/render/*.js`, `public/js/ui/controls.js`, `public/js/ui/inspector.js`, `public/js/ui/legend.js`, `public/js/ui/tools.js` (add more under `render/` or `ui/` with other names if needed) |
| **PANELS** | `public/js/ui/crossSection.js`, `public/js/ui/charts.js`, `public/js/ui/eventLog.js`, `public/js/ui/plateTable.js`, `public/css/panels.css` |

---------------------------------------------------------------------------------------------

## 2. Conventions

- Units: distances km, time Myr, angular velocity rad/Myr (world frame), displayed plate speeds cm/yr
  (`1 cm/yr = 10 km/Myr`), elevations km in data and metres in the UI.
- Elevation datum: `elev` values are km relative to the model datum (= initial sea level). The current
  eustatic sea level is `state.seaLevel` (km, same datum). Height above sea level = `elev − seaLevel`.
- Plate ids are stable positive integers (1..32767) that are never reused within a run.
- All modules are ES modules with relative imports (`./grid.js`), no bundler, no npm packages in the
  browser except `three` (import map: `"three": "/vendor/three/build/three.module.js"`,
  `"three/addons/": "/vendor/three/examples/jsm/"`). The simulation code must also run under Node 26
  (tests import it directly), so no DOM access in `public/js/sim/*` except inside `worker.js`
  message plumbing (`self`), and data loading must accept injected buffers (see §3.7).
- Target browsers: current Chrome/Edge/Firefox/Safari. Module workers
  (`new Worker(url, {type: 'module'})`).
- Code style: clear names, short functions where practical, JSDoc on exported functions, no dead code,
  no console spam (one `console.info` per init is fine).

---------------------------------------------------------------------------------------------

## 3. Simulation (owner: SIM)

### 3.1 Concept

Every plate owns its crust in its **own local frame**: per-plate arrays indexed by grid cell that are
never resampled while the plate moves rigidly. The plate's orientation is a quaternion `q` (local →
world). The world view is a *composite*: world cell `i` (unit vector `x_i`) is covered by plate `p` iff
`p.present[k]` where `k = grid.nearest(Mᵀ_p x_i)` (`M_p` = rotation matrix of `q_p`). This avoids the
numerical diffusion of semi-Lagrangian advection. Crust is only written (never moved) when it is
created, modified, or destroyed.

### 3.2 Data structures

```
Plate {
  id: number            // stable
  name: string
  hue: number           // 0..1 for UI colouring (golden-ratio sequence for new plates)
  q: Float64Array(4)    // local -> world
  m: Float64Array(9)    // cached rotation matrix of q
  omega: Float64Array(3)// angular velocity, rad/Myr, world frame
  present: Uint8Array(V)
  thick: Float32Array(V); felsic: Float32Array(V); age: Float32Array(V)
  born: number          // sim time of creation
  parentId: number|0
  // bookkeeping refreshed each step: area (fraction of sphere), contArea, cellCount, centroid
}
```

`Simulation` (in `tectonics.js`) also holds world-space arrays (length V): `owner: Int16Array`
(plate id, −1 none), `localIdx: Int32Array` (sampled local cell of the owner), `prevOwner`,
`elev, thick, felsic, age: Float32Array` (composite copies), `trench: Float32Array` (decaying
0..1), `boundary: Uint8Array`, `activity: Uint8Array` (bit flags below).

Activity flags (`ACTIVITY` export): `SUBDUCTION_ARC = 1` (overriding-plate arc magmatism),
`TRENCH = 2` (subducting side at the trench), `COLLISION = 4` (continental collision / orogeny),
`RIFT = 8` (new crust created this step), `HOTSPOT = 16` (hotspot volcanism).

### 3.3 Parameters (`DEFAULT_PARAMS`, all overridable with `setParams`)

```
dt: 1                    // Myr per step
speedScale: 1            // multiplies every omega when integrating motion
erosion: true, erosionRate: 0.06       // km crust removed per Myr per km of height above sea level
sedimentation: true
crustDiffusion: 0.03     // per Myr, lateral flow of thick (>40 km) continental crust
hotspots: true, hotspotRate: 1.5       // km thickness per Myr at the centre of a strength-1 hotspot
arcRate: 0.35            // km thickness per Myr added to arc cells per active subduction site
arcFelsicRate: 0.004     // felsic fraction per Myr added to arc cells (oceanic arcs mature into continent)
collisionTransfer: 0.75  // fraction of the consumed continental column added to the overriding column
trenchDepth: 2.8         // km of extra depth at a fully active trench
rifting: true, riftInterval: 80        // mean Myr between spontaneous rifts of a large plate
suturing: true, sutureTime: 25         // Myr of sustained collision before two plates may weld
plateDynamics: true, slabPull: 0.6, collisionCoupling: 0.8, basalDrag: 0.002
eustasy: true            // sea level from conserved ocean water volume
seaLevelOffsetKm: 0      // user offset added to the computed sea level
maxPlates: 30, minPlateArea: 0.002     // fraction of the sphere
maxSpeedCmYr: 20
```

### 3.4 Step algorithm

One `step()` advances `dt` Myr. Motion + ownership run in **substeps** sized so that the fastest
plate moves at most `0.5 · grid.minSpacing` per substep; the other processes run once per step.

Per substep:
1. **Rotate**: `q_p ← quatFromAxisAngle(omega_p, |omega_p|·h·speedScale) ∘ q_p`; normalise; refresh `m_p`.
2. **Ownership**: for each world cell `i`, candidate plates = distinct `prevOwner` of `i` and its
   1-ring (skip −1). For each candidate `p`: `k = grid.nearest(Mᵀ_p x_i, hint)`; it covers `i` if
   `p.present[k]`. Use the previous `localIdx[i]` as the hint when `p == prevOwner[i]`.
3. **Overlaps** (≥ 2 covering plates): winner = the column with the lowest
   `subductionScore(thick, felsic, age)`; ties and continent–continent cases go to the incumbent
   (`prevOwner[i]`), else the thicker column. Each loser column `(L, k_L)`:
   - oceanic loser (`felsic < 0.5`) → **subduction**: `L.present[k_L] = 0`; record a subduction site
     (world cell `i`, winner `W`, loser `L`).
   - continental loser → **collision**: winner column `thick += collisionTransfer · L.thick[k_L]`
     (clamp `MAX_CRUST_KM`), raise winner `felsic` toward 1, set `L.present[k_L] = 0`, flag `COLLISION`,
     add `cellArea[i]` to the contact area of the pair (W, L).
4. **Gaps** (no covering plate), handled after every non-gap cell has its new owner:
   - **hole**: some plate owns ≥ 4 of the cell's neighbours → assign to it and write the neighbour
     average of `thick/felsic/age` into its local cell `nearest(Mᵀ x_i)`.
   - **rift / spreading**: otherwise assign to `prevOwner[i]` if that plate still exists, else the most
     common neighbour owner, else the plate whose centroid is nearest. Write new oceanic crust
     (`thick = OCEANIC_CRUST_KM`, `felsic = 0`, `age = 0`) into its local cell and flag `RIFT`.
   After this pass every world cell has an owner (invariant tested).
5. Copy owner data into the world arrays; `prevOwner ← owner`.

Per step (after the substeps):
6. **Arc magmatism**: for every subduction site, cells of the winner plate between ~80 and ~300 km
   from the site (ring BFS within that plate) get `thick += arcRate·dt·w`,
   `felsic += arcFelsicRate·dt·w` (w = distance falloff), flag `SUBDUCTION_ARC`. Neighbouring cells
   owned by the subducting plate get `trench = 1`, flag `TRENCH`. `trench` decays by `exp(−dt/6)`.
7. **Hotspots** (world-fixed; precompute each hotspot's cell list within its radius):
   `thick += hotspotRate · strength · dt · falloff` on the owner column (cap: oceanic 30 km,
   continental 60 km); flag `HOTSPOT`.
8. **Surface processes**: with `h = elev − seaLevel > 0`, remove `erosionRate·h·dt` km of crust (never
   pushing a column below sea level); if `sedimentation`, deposit the eroded volume (area-weighted)
   onto lower neighbours, preferring submerged ones (oceanic columns receive at most +6 km of sediment
   in total; deposits on oceanic crust nudge `felsic` up by `0.01` per km). Lateral diffusion of thick
   (> 40 km) continental crust toward thinner continental neighbours with `crustDiffusion`
   (volume-conserving). Islands (oceanic, `h > 0`) erode the same way.
   Write every change back to the owner plate's local cell (`localIdx`).
9. **Ageing**: every plate's present cells `age += dt`.
10. **Elevation**: `elev = crustElevation(thick, felsic, age) − trenchDepth·trench`.
11. **Sea level** (`eustasy`): at init store the ocean water volume `W0 = Σ area·max(0, 0 − elev)`;
    each step solve (bisection) for `s` with `Σ area·max(0, s − elev) = W0`. `seaLevel = s + seaLevelOffsetKm`
    (with `eustasy` off, `seaLevel = seaLevelOffsetKm`).
12. **Boundaries**: for each cell with a neighbour of another plate, `classifyBoundary` against each such
    neighbour; keep the type with the largest |normalRate| (or the transform if tangential dominates).
    Sum boundary lengths per type (km) for stats.
13. **Plate dynamics** (`plateDynamics`):
    - slab pull: for each subducting plate, `omega += slabPull·dt·Σ(x_i × d_i)·cellArea_i / area_L`
      where `d_i` is the unit tangent at site `i` pointing toward the overriding plate (converted to
      rad/Myr consistently; keep the effect modest);
    - collision coupling: for a colliding pair, the smaller plate's omega relaxes toward the larger
      one's by `min(1, collisionCoupling·contactArea/area_small·dt)`;
    - basal drag: `omega *= 1 − basalDrag·dt·(1 + 2·contFraction)`;
    - slow random walk of omega (≈2 % of |omega| per Myr, seeded RNG);
    - clamp each plate's maximum surface speed to `maxSpeedCmYr`; if the area-weighted RMS speed of
      all plates drops below 2 cm/yr, scale all omegas up gently (stand-in for mantle convection).
14. **Plate events** (seeded RNG, all deterministic):
    - *spontaneous rift* (`rifting`): per plate per step probability
      `dt/riftInterval · clamp((area − 0.06)/0.15, 0, 1) · (1 + 2·contFraction)`, only if
      `plateCount < maxPlates` and ≥ 20 Myr since that plate last rifted. Rift line = great circle
      through a hotspot under the plate if any, else a random present cell near the centroid, with a
      random azimuth; wiggle the dividing line with noise. Retry (≤ 6) until each side holds ≥ 15 %
      of the plate's area. Cells on one side move to a new plate that **inherits `q` unchanged** (no
      resampling). Give the halves diverging omegas: `omega_new = omega + δ`, `omega_old = omega − δ`,
      where `δ` (≈ 2–3 cm/yr at the rift) rotates about a pole on the rift line so the halves separate.
      New plate name: parent base name + roman numeral (`"African II"`); hue: next golden-ratio hue.
    - the `rift` command (§4) uses the same split with the user's great circle (plate = the one under
      the midpoint of a→b).
    - *suture* (`suturing`): a colliding pair with cumulative contact ≥ `sutureTime` Myr and relative
      surface speed < 1 cm/yr merges: resample the smaller plate's present cells into the larger's frame
      (`k' = nearest(Mᵀ_L · (M_S g_k))`, keep the thicker column on conflict), then fill holes in the
      merged region (local cells with ≥ 4 present neighbours get the neighbour average). Remove the
      smaller plate.
    - *microplate absorption*: plates below `minPlateArea` merge into the neighbour sharing the longest
      boundary (same resampling).
    - *plate death*: a plate that owns no world cells for 3 consecutive steps is removed.
    - *supercontinent*: largest connected continental landmass (felsic ≥ 0.5, connected through the grid)
      ≥ 75 % of all continental area → `supercontinent` event; falling below 55 % afterwards → `breakup`.
    - *new collision*: first step a plate pair starts colliding → `collision` event.
15. **Stats** (§4.4) and **events** since the last post.

### 3.5 Presets (`presets.js`, `earth.js`)

Common: `seed` (uint32), `level`, `hotspotCount`. Procedural presets also take `plateCount` (4–30)
and `continentalFraction` (0.05–0.7).

- `continents` — scattered continents from fractal noise thresholded to the target area fraction.
- `pangaea` — one supercontinent (noise + a broad Gaussian bump around a random centre) plus a few
  fragments; plates are seeded so that 2–4 plates cut through the supercontinent.
- `archipelago` — young water world: small cratons (≈ 8 % by default) plus several transitional
  island-arc chains (felsic 0.3–0.45, thick 15–22 km) along initial convergent boundaries.
- `earth` — present-day Earth (§3.7).

Procedural initialisation:
- **Plates**: farthest-point-style random seeds; grow with a randomised multi-source Dijkstra whose
  edge costs are scaled by `(1 + 0.8·noise)` and a per-plate growth factor 0.5–1.6 (gives a few large
  and several small plates with irregular boundaries).
- **Continents**: `thick = 35 + 6·fbm` with ridged-noise belts (+15–25 km, ancient orogens); cells within
  1–2 cells of the ocean taper to 26–32 km (shelves/slopes); `felsic = 1` (0.8 at margins);
  continental `age` 600–3000 Myr from low-frequency noise provinces.
- **Plate motion**: random Euler poles; surface speeds 2–9 cm/yr; plates with > 50 % continental area at
  half speed.
- **Ocean floor**: classify initial boundaries; ocean `age = distance_km(to the nearest divergent
  boundary through oceanic cells of the same plate) / halfRate` (halfRate = clamp(½·spreading rate,
  10, 80) km/Myr), cap 200 Myr; unreachable oceanic cells 100–180 Myr from noise.
- **Hotspots**: `hotspotCount` random positions, strength 0.5–1.5, radius ≈ max(1.5 cells, 150 km).

`noise.js`: seeded 3D simplex noise + `fbm(x,y,z, octaves, lacunarity, gain)` + `ridged(...)`.

### 3.6 Plate names

Procedural plates get pronounceable seeded names (e.g. syllable generator → "Varenth", "Oskari");
`name` is the bare name; the UI appends "Plate" where needed.

### 3.7 Present-day Earth preset (`earth.js`)

- Load `earth.json`, `earth-elev.bin`, `earth-plates.bin`. In the worker, fetch them with
  `new URL('../../data/<file>', import.meta.url)`. The core API must accept already-loaded data
  (`{meta, elev: Int16Array, plates: Uint8Array}`) so Node tests can read the files with `fs`.
- Per cell: bilinear elevation (m → km) and nearest-node plate index. Plates: one per `plateTable`
  entry, `id = index + 1`, `name = table.name`, `omega = omegaFromPole(poleLat, poleLon, omegaDegPerMyr)`,
  identity orientation; fixed pleasant hues.
- Crust: continental if elevation > −1.2 km: `thick = continentalThicknessForElevation(e_bed)` clamped
  20–75 km, `felsic = 1`, `age` 1000–2500 Myr (noise). Ice correction: on Antarctica (lat < −60°) and
  Greenland (lat > 59°, lon −75…−10°) use bedrock ≈ `0.3·e` for land above 0.
  Oceanic otherwise: age from `oceanAgeFromDepth` applied to the depth averaged over the cell and its
  1-ring, `thick = 7 + max(0, e − (−oceanDepthFromAge(age))) / 0.176` (plateaus/seamounts), `felsic = 0`.
- Hotspots (lat, lon): Hawaii (19.4, −155.3), Iceland (64.4, −17.3), Yellowstone (44.4, −110.7),
  Galápagos (−0.4, −91.5), Réunion (−21.1, 55.5), Afar (11.0, 41.8), Kerguelen (−49.6, 69.0),
  Tristan (−37.1, −12.3), Azores (38.5, −28.4), Easter (−27.1, −109.4), Louisville (−50.4, −139.2),
  Samoa (−14.5, −168.2), Society (−17.9, −148.1), Marquesas (−10.5, −139.0), Cape Verde (14.9, −24.4),
  Canary (28.2, −17.6), St Helena (−16.0, −5.7), Bouvet (−54.4, 3.4). Give each a `name`.
- Sea level datum: elevations straight from ETOPO, so initial `seaLevel = 0`.

### 3.8 Determinism and performance

- Same config + params + seed → identical states (tests hash the arrays after N steps).
- Targets in Node on this machine: init ≤ 1.5 s at level 6; `step()` (dt = 1) ≤ 20 ms average at
  level 6 and ≤ 120 ms at level 7 on the `earth` preset. Avoid per-step allocations in hot loops.

### 3.9 Tests (`test/sim.test.mjs`, `node --test`)

At level 5 (and level 6 for one Earth case): every preset initialises without NaN/Infinity; every cell
owned; elevations within [−12, 10] km; continental fraction within ±0.05 of the target (procedural).
Run 200 steps (`continents`, `earth`): after every step every cell is owned and arrays are finite;
plate count within [2, maxPlates]; continental area within ±40 % of the initial; mean ocean age within
[5, 150] Myr; all three boundary types present; at least one subduction and one rift-flagged cell seen.
Determinism hash test. Earth: 16 plates, Pacific velocity near Hawaii is westward-northwestward,
land fraction 0.25–0.33, a Mid-Atlantic Ridge cell (lat 30, lon −42 ± 1 cell) is DIVERGENT or adjacent
to a divergent cell, the Andes margin (lat −20, lon −71) is CONVERGENT within 2 cells. The `rift`
command increases the plate count by one. `scripts/bench-sim.mjs` prints ms/step for levels 5/6/7.

---------------------------------------------------------------------------------------------

## 4. Worker protocol (SIM implements `worker.js`; GLOBE uses it from `main.js`)

Created by `new Worker(new URL('./sim/worker.js', import.meta.url), { type: 'module' })` from
`public/js/main.js`.

### 4.1 Main → worker

| message | meaning |
|---|---|
| `{type:'init', config:{preset, seed, level, plateCount, continentalFraction, hotspotCount}, params?}` | (re)build a world; posts `progress`* then `ready` then one `state`. Starts paused. |
| `{type:'play'}` / `{type:'pause'}` | run continuously / stop (a `state` is posted on pause). |
| `{type:'step', count}` | run `count` steps (while paused), then post a `state`. |
| `{type:'setSpeed', myrPerSecond}` | target simulated Myr per wall-clock second while playing (0.25–500). The worker runs as fast as it can if the target is unreachable. |
| `{type:'setParams', params}` | merge partial params (§3.3). Posts a `params` message with the full set. |
| `{type:'command', command:'rift', a:[x,y,z], b:[x,y,z]}` | split the plate under the midpoint along the great circle through a and b. |
| `{type:'command', command:'addHotspot', pos:[x,y,z], strength?}` | add a hotspot (strength default 1). |
| `{type:'command', command:'removeHotspot', id}` | remove a hotspot. |
| `{type:'recycle', buffers: ArrayBuffer[]}` | hand back the buffers of a consumed state for reuse. |
| `{type:'requestState'}` | post the current state now. |

### 4.2 Worker → main

| message | meaning |
|---|---|
| `{type:'progress', phase: string, fraction: 0..1}` | during init. |
| `{type:'ready', level, count, preset, seed, magneticSeed, meanChronMyr, params, attribution}` | world built. `meanChronMyr` is 8 / 4 / 2 for levels 5 / 6 / 7. `attribution` is a short string (data sources for Earth, `''` otherwise). |
| `{type:'state', state}` | snapshot (§4.3); typed-array buffers are transferred. |
| `{type:'params', params}` | full current params after `setParams`. |
| `{type:'playing', playing: bool}` | play/pause acknowledgement. |
| `{type:'error', message, stack}` | any failure (the worker must catch errors in every handler). |

While playing, the worker posts at most 30 states per second and never more often than steps complete.
It must keep handling messages while playing (yield between batches; ≤ ~40 ms of compute per batch).

### 4.3 State snapshot

```
state = {
  time,                  // Myr since start (can be fractional)
  step,                  // integer step counter
  level, count,
  seaLevel,              // km, datum-relative (includes seaLevelOffsetKm)
  owner:    Int16Array(V)   // plate id per cell
  elev:     Float32Array(V) // km rel. datum, includes trench dynamic topography
  thick:    Float32Array(V) // km
  felsic:   Float32Array(V) // 0..1
  age:      Float32Array(V) // Myr
  boundary: Uint8Array(V)   // BOUNDARY type of the strongest boundary at this cell (0 if interior)
  activity: Uint8Array(V)   // ACTIVITY flags accumulated over the step(s) since the previous post
  plates: [{ id, name, hue, omega:[x,y,z], pole:{lat, lon, degPerMyr}, area, contArea,
             cellCount, speedCmYr /*area-weighted RMS*/, centroid:[x,y,z], born, parentId,
             kind /*'oceanic'|'continental'|'mixed'*/ }],
  hotspots: [{ id, name, pos:[x,y,z], strength, radius /*radians*/ }],
  stats: { time, step, plateCount, seaLevel, landFraction, continentalFraction, meanOceanAge,
           maxElevation, minElevation /*both km relative to sea level*/, largestLandmassFraction,
           meanSpeedCmYr, boundaryKm:{convergent, divergent, transform}, stepMs },
  events: [{ id, time, kind, message, pos?:[x,y,z], plates?:[ids] }]   // new since previous post
}
```
`kind` ∈ `rift, suture, absorb, plate-death, collision, supercontinent, breakup, hotspot, info`.
The transfer list holds the seven typed arrays' buffers. Main returns them with `recycle` after use.

---------------------------------------------------------------------------------------------

## 5. Front end

### 5.1 Layout (GLOBE owns `index.html` and `style.css`)

```
#app (CSS grid, full viewport, dark)
 ├─ header#topbar      brand · time readout #time-readout · #btn-play #btn-step · speed #speed-slider
 │                     · stat chips (plates, land %, sea level) · #btn-help · #btn-screenshot
 ├─ aside#left-panel   controls (collapsible sections, scrollable)
 ├─ main#viewport      canvas#globe-canvas, #tooltip, #legend, #toolbar (tools), #tool-hint, #loading, #toast
 ├─ aside#right-panel  #inspector-card · #plate-table · #event-log
 └─ section#bottom-drawer   tabs "Cross-section" (#cross-section-panel) and "Charts" (#charts-panel);
                            collapsible, resizable height (drag handle), remembers state in localStorage
```
Side panels collapse on narrow screens (< 1100 px: right panel becomes an overlay toggled from the
top bar; < 760 px: left panel too).

### 5.2 Visual design

Dark "mission control" look: deep navy background with a subtle radial vignette behind the globe;
translucent panels (`backdrop-filter: blur`) with hairline borders; restrained accent colour; numbers
in tabular monospace. CSS variables (defined by GLOBE in `style.css`; PANELS uses only these):

```
--bg #070b14  --panel rgba(13,19,33,.86)  --panel-solid #0d1321  --border rgba(148,163,184,.16)
--text #e2e8f0  --text-dim #94a3b8  --text-faint #64748b  --accent #38bdf8  --accent-2 #f59e0b
--danger #f87171  --ok #34d399  --convergent #f43f5e  --divergent #22d3ee  --transform #a3e635
--radius 10px  --font-ui "Inter", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif
--font-mono ui-monospace, "Cascadia Code", "JetBrains Mono", Consolas, monospace
```
No external fonts or CDNs (offline-capable). Icons are inline SVG.

### 5.3 Globe rendering (GLOBE, three.js)

- `WebGLRenderer` (antialias, DPR capped at 2), `PerspectiveCamera` (fov ≈ 35°, initial distance ≈ 3.4,
  looking at lon 0 / lat 20°N), `OrbitControls` (damping, no pan, zoom 1.25–8, rotate speed scaled
  with distance).
- **Terrain mesh**: one `BufferGeometry` indexed by `grid.tris`; per-vertex position
  `r = 1 + exaggeration · displayElev / 6371`, normal, colour. Default exaggeration 20× (slider 0–80×).
  Apply at most one state per animation frame (drop stale ones, recycling their buffers); reuse typed
  arrays; recompute normals after displacement.
- **Water**: sphere at `1 + exaggeration · seaLevel / 6371`, glossy, translucent, avoids z-fighting with
  coasts (e.g. lift land vertices to at least the water radius + ε); shown in terrain/elevation modes
  (toggle).
- **Atmosphere** rim glow (fresnel shader, additive, back side), **starfield** background.
- **Lighting**: key light attached to the camera with an offset (relief always readable) + hemisphere
  fill.
- **Overlays** (toggles): plate boundaries drawn along Voronoi edges (for each grid edge whose two cells
  belong to different plates, a segment between `triCenter[edgeT0]` and `triCenter[edgeT1]`), coloured by
  `classifyBoundary` (convergent / divergent / transform variables above), opacity scaled by relative
  speed — use `LineSegments2`/`LineMaterial` from `three/addons/lines/` for ≥ 2 px lines; velocity
  arrows (~1 000 evenly spread cells; length ∝ speed; colour by plate); graticule every 30°; hotspot
  glows (pulsing sprites); cross-section path (bright line with A/B end labels); selection marker;
  rift-tool preview line.
- **Picking**: analytic ray–sphere hit (radius 1) → `grid.nearest` → cell index.
- `flyTo(vec)`: animate the camera to look at a point (~0.8 s, eased).
- Handles WebGL context loss and the absence of WebGL with a readable message.

### 5.4 View modes (keys 1–9; each has a legend in `#legend`)

1. **Terrain** – biomes on land + bathymetry. Temperature `T = 28 − 0.006·lat² − 6.5·h_km` (°C);
   moisture from latitude belts (wet equator, dry ~25°, wet ~50°, dry poles) × `exp(−d/1500 km)`
   with `d` = distance to coast (grid BFS, recomputed at most every 10 states); biomes: ice/snow,
   tundra, boreal forest, cold steppe, temperate forest, grassland, desert, savanna, tropical forest;
   rock above 3 km and snow above 4.5 km; ocean in depth-graded blues with light shelves; optional sea
   ice where `T < −2` at sea level.
2. **Elevation** – continuous hypsometric/bathymetric scale in metres (relative to sea level).
3. **Plates** – categorical colour per plate from `hue` (continental crust lighter, oceanic darker).
4. **Crust age** – oceanic 0 → 200 Myr (red → yellow → green → blue → violet), continental neutral grey.
5. **Crust type** – basaltic oceanic, transitional/arc, continental; orogenic roots (> 50 km) emphasised.
6. **Thickness** – 0 → 80 km sequential scale.
7. **Magnetic stripes** – oceanic crust coloured by `polarityAt(time − age)` (normal dark, reversed
   light); continents muted. Timeline from `createPolarityTimeline(ready.magneticSeed, ready.meanChronMyr)`.
8. **Activity** – dark relief base with glowing subduction arcs, trenches, collisions, rifts, hotspots
   (from `activity` flags; fade over a few states so they read as "recent activity").
9. **Plate speed** – surface speed in cm/yr (0 → 15) from each plate's omega.

### 5.5 Controls (left panel, GLOBE)

- **World**: preset select (Present-day Earth · Pangaea-style supercontinent · Scattered continents ·
  Young water world), seed (+ random button), plates (4–30), continental crust % (5–70), hotspots
  (0–30), resolution (Low 10k · Medium 41k · High 164k cells), *Generate*. Procedural-only inputs are
  disabled for Earth. Default on first load: **Present-day Earth, Medium**.
- **Simulation**: play/pause, step, speed (Myr/s, log slider 0.25–200), dt (0.5 / 1 / 2 Myr),
  plate-speed multiplier (0.25–3×), process toggles (erosion & sedimentation, hotspot volcanism,
  spontaneous rifting, suturing, plate dynamics, eustatic sea level), sea-level offset (−2000…+2000 m,
  sent as `seaLevelOffsetKm`).
- **View**: mode buttons, overlay toggles (boundaries, velocity arrows, hotspots, graticule, water,
  atmosphere, stars, auto-rotate), relief exaggeration, water opacity.
- Settings persist in `localStorage`; URL hash may carry `preset/seed/level` for sharing.

### 5.6 Tools and interaction (GLOBE: `tools.js`, `inspector.js`)

Toolbar in the viewport, keys in brackets: **Inspect [I]** (default; hover tooltip, click pins a cell in
`#inspector-card`), **Cross-section [C]** (click A then B → `crossSection.setPath(a, b)`, opens the
drawer), **Rift [R]** (click A then B → confirm → `command rift`), **Hotspot [H]** (click to add;
Shift+click removes the nearest). `Esc` cancels, `Space` play/pause, `.` single step, `1`–`9` view
modes, `F` fly to selection, `?` help overlay (shortcuts, model notes, data credits: ETOPO1/NOAA,
PB2002/Bird 2003, NNR-MORVEL56/Argus et al. 2011, GDH1/Stein & Stein 1992).

Tooltip / inspector content: lat/lon, elevation (m, relative to sea level), crust kind (`crustKind`),
thickness, age, felsic %, plate name + speed (cm/yr) + azimuth, nearest boundary type and rate,
active processes from `activity`, biome (terrain mode). The pinned card updates with every state.

### 5.7 Panels (owner: PANELS) — exact APIs

All components render inside the container element they are given (fill it, follow its size via
`ResizeObserver`), are DPR-aware for canvases, never throw on an empty/early state, and use only the
CSS variables of §5.2 (styles in `public/css/panels.css`, which GLOBE links from `index.html`).

```js
// public/js/ui/crossSection.js
export class CrossSectionPanel {
  constructor(container, { grid, onHover /* (pointOnSphere:[x,y,z]|null) => void */ })
  setPath(a, b)        // unit vectors [x,y,z]; null clears. Samples the minor great-circle arc (512 samples).
  getPathPoints()      // Float32Array(n*3) of sampled unit vectors, or null
  update(state, plateInfo /* Map<id,{name, color:'#rrggbb'}> */)  // redraw (internally ≤ 15 fps)
  setVisible(visible)  // skip drawing while hidden
  destroy()
}
// public/js/ui/charts.js
export class StatsCharts {
  constructor(container)
  push(stats)          // append a sample when stats.time advanced; reset automatically if time went back
  reset()
  setVisible(visible)
  destroy()
}
// public/js/ui/eventLog.js
export class EventLog {
  constructor(container, { onSelect /* (event) => void */ })
  add(events)          // newest last in the array; keep the last 300; newest shown first
  clear()
  destroy()
}
// public/js/ui/plateTable.js
export class PlateTable {
  constructor(container, { onSelect /* (plateId) => void */, onHover /* (plateId|null) => void */ })
  update(plates, colorForPlate /* (id) => '#rrggbb' */)  // ≤ 4 re-renders/s, keep scroll position
  setSelected(plateId /* or null */)
  destroy()
}
```

**Cross-section** (the showcase of "simulating the crust"): profile along the arc with distance (km) on
x and a piecewise depth axis on y (+10…0 km 15 % of the height, 0…−15 km 25 %, −15…−80 km 30 %,
−80…−250 km 30 %, labelled ticks). Layers: sky gradient, sea water (between sea level and the seafloor),
crust from the surface to the Moho (`surface − thick`) coloured continental ↔ oceanic by felsic,
lithospheric mantle down to `lithosphereThickness(felsic, age)` below the surface, asthenosphere
gradient below. Draw dipping subducting slabs (≈ 30–45°, toward the overriding plate, to ~250 km) where
`activity & TRENCH` / convergent boundaries occur on the path; upwelling under divergent boundaries;
plume columns where a hotspot lies within ~250 km of the path. Top strip: plate ownership band with
names; boundary markers (C/D/T). Hover: vertical cursor with a readout (distance, elevation m, crust
kind, thickness, age, plate) and `onHover(point)` so the globe shows a marker. Empty state text:
"Pick two points with the Cross-section tool (C)". Show the vertical exaggeration factor.

**Charts**: small multiples over sim time — land area %, continental crust %, sea level (m), mean ocean-
floor age (Myr), plate count, largest landmass (% of continental area), highest elevation (m), mean plate
speed (cm/yr). Each shows the current value; a synced hover crosshair shows values at a time. Keep ≤ 2 000
samples (decimate older ones).

**Event log**: newest first, coloured kind icon, `t = 123.4 Myr`, message; filter chips (All, Rifts,
Collisions, Sutures, Other); clicking an event with `pos` calls `onSelect(event)` (GLOBE flies there).

**Plate table**: swatch, name, kind badge (O/C/M), area %, speed cm/yr, age (Myr since `born`, "—" for
initial plates); sortable columns; selected row highlighted; hover → `onHover`.

### 5.8 Integration (GLOBE, `main.js`)

Boot: build `grid = createGrid(level)` on the main thread (same as the worker), create the worker,
send `init` with the saved/default config, show `#loading` with `progress`, then wire `state` →
globe + inspector + legend + top-bar + panels (`plateInfo` map with colours from the same palette
function the globe uses). Event-log `onSelect` → `flyTo(event.pos)`. Plate-table hover → highlight that
plate on the globe; select → fly to its centroid. Cross-section `onHover` → globe marker. Re-init
rebuilds the grid when the level changes. Errors from the worker show in `#toast`.

### 5.9 Performance

60 fps rendering at level 6 on an integrated GPU; applying a state ≤ 8 ms at level 6; no per-frame
allocations in hot paths; the UI stays responsive while the simulation runs.

---------------------------------------------------------------------------------------------

## 6. Acceptance

`npm start` serves on `0.0.0.0:8642`; opening `/` shows present-day Earth within ~2 s; pressing play
drifts the continents; all view modes, overlays, tools and panels work with no console errors;
`npm test` passes.
