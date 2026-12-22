# GeoSim — a 3D plate-tectonics crust simulator

GeoSim is a browser app that simulates Earth's crust on an interactive 3D globe. Rigid plates rotate
about Euler poles. Where plates converge, oceanic crust subducts and feeds volcanic arcs, and continents
collide, thicken and suture. Where plates diverge, ridges create new seafloor that records magnetic
reversals. Erosion, sedimentation, hotspots and isostasy shape the relief, and sea level follows a
conserved ocean volume.

The default world is **present-day Earth**, built from real data: ETOPO1 relief, the PB2002 plates,
and NNR-MORVEL56 plate motions. Procedural worlds are also available.

**Live demo:** <https://artofscripting.github.io/geosim/>

## Quick start

Requires Node.js 20 or newer (developed on Node 26). The only runtime dependency is three.js.

```sh
npm install
npm start            # serves on http://0.0.0.0:8642
```

Open <http://localhost:8642/>. Other devices on your network can use `http://<this-machine's-IP>:8642/`;
the server prints these addresses at startup.

| Variable | Default   | Meaning                                       |
|----------|-----------|-----------------------------------------------|
| `HOST`   | `0.0.0.0` | Interface to bind (`127.0.0.1` = local only)  |
| `PORT`   | `8642`    | Port to listen on                             |
| `QUIET`  | unset     | `QUIET=1` turns off request logging           |

The server has no dependencies (`node:http`). It serves `public/` and, from `node_modules/three`, only
`build/` and `examples/jsm/`. It compresses responses with Brotli or gzip, answers conditional requests
from ETags, and rejects path traversal.

## Using the simulator

**World panel (left).**
- Presets:
  - *Present-day Earth*.
  - *Pangaea-style supercontinent*.
  - *Scattered continents*.
  - *Young water world*: small cratons and island arcs.
- Seed: procedural worlds are reproducible from their seed.
- Plate count, continental-crust fraction and hotspot count. Earth uses its own 16 plates.
- Resolution:
  - Low: 10,242 cells, about 240 km apart.
  - Medium: 40,962 cells, about 120 km apart.
  - High: 163,842 cells, about 60 km apart.

The URL hash (`#preset=earth&seed=…&level=6`) records the world, so a link reproduces it.

**Simulation.**
- Play, pause, single step and +10 steps.
- Speed in Myr per second; time step of 0.5, 1 or 2 Myr.
- Plate-speed multiplier.
- Switches for each process: erosion, hotspots, spontaneous rifting, suturing, plate dynamics and
  eustatic sea level.
- A sea-level offset.

**View modes** (keys `1`–`9`):

| Key | View        | Shows                                           |
|-----|-------------|-------------------------------------------------|
| 1   | Terrain     | Biomes from a simple climate model; ocean depth |
| 2   | Elevation   | Elevation relative to sea level                 |
| 3   | Plates      | Plate colours, with continental crust lighter   |
| 4   | Crust age   | Age of the oceanic crust                        |
| 5   | Crust type  | Oceanic, plateau, arc, continental, orogenic    |
| 6   | Thickness   | Crustal thickness                               |
| 7   | Magnetic    | Polarity recorded when the seafloor formed      |
| 8   | Activity    | Recent subduction, trenches, collisions, rifting and hotspots |
| 9   | Plate speed | Surface speed of the owning plate               |

**Overlays:** plate boundaries coloured by type (red convergent, cyan divergent, green transform),
velocity arrows, hotspots, graticule, water, atmosphere, stars and auto-rotate. You can also set the
relief exaggeration and the water opacity.

**Tools** (toolbar, or keys):

| Key | Tool          | Use                                                          |
|-----|---------------|--------------------------------------------------------------|
| `I` | Inspect       | Hover for details; click to pin a location in the Inspector  |
| `C` | Cross-section | Click A, then B: a crust and mantle profile along the great circle |
| `R` | Rift          | Click A, then B, then confirm: splits the plate under the line |
| `H` | Hotspot       | Click to add a mantle plume; `Shift`+click removes the nearest |

**Other keys:**

| Key            | Action                                   |
|----------------|------------------------------------------|
| `Space`        | Play or pause                            |
| `.`            | Step                                     |
| `F`            | Fly to the pinned location               |
| `Esc`          | Cancel the current tool action           |
| `?`            | Help                                     |
| Arrow keys     | Rotate (globe focused)                   |
| `+` / `−`      | Zoom (globe focused)                     |

**Right panel.**
- **Inspector**: elevation, crust kind, thickness, age, composition, the plate, its motion, and the
  nearest boundary.
- **Plates table**: sortable; click to select, hover to highlight.
- **Event log**: rifts, collisions, sutures, plate deaths, supercontinent assembly and breakup. Click an
  event to fly to it.

**Analysis drawer (bottom).**
- A schematic cross-section of crust, lithosphere, slabs and plumes. Vertical scale is exaggerated.
- Time-series charts:
  - land and continental area;
  - sea level and mean seafloor age;
  - plate count and largest landmass;
  - relief and RMS plate speed.
  Each chart has a table view.

Settings are saved in `localStorage` (key `geosim.settings.v1`).

## The model in brief

- **Grid.** A geodesic icosphere at level 5, 6 or 7, with cube-map nearest-cell lookup.
- **Plates.** Each plate stores its crust in its own rotating frame: thickness, felsic fraction and
  age. Plates move rigidly, so the crust does not smear numerically. Motion is integrated in substeps
  of at most half a cell.
- **Interactions.**
  - Overlaps resolve by buoyancy: old, dense oceanic crust subducts, and continents collide and
    thicken.
  - Gaps between diverging plates fill with new oceanic crust at age 0.
  - Subduction builds trenches and volcanic arcs, and accretes terranes. Hotspots build volcanic crust.
- **Elevation.** Airy isostasy from crustal thickness and density. The seafloor deepens with age
  following GDH1 (Stein & Stein 1992).
- **Sea level.** Solved each step so the ocean volume is conserved (eustasy).
- **Plate dynamics.** Slab pull, collision coupling, basal drag and a small random walk.
- **Plate events.**
  - Spontaneous and user-made rifts.
  - Suturing after a long continental collision.
  - Absorption of microplates and plate death.
  - Detection of supercontinent assembly and breakup.
- **Magnetics.** A seeded reversal timeline. The mean chron shortens at higher resolution so the
  stripes stay visible.

The simulation runs in a module Web Worker and streams typed-array states to the main thread at no more
than 30 states per second. The main thread returns the buffers for reuse.

## Project layout

```
server.js                     static server (HOST/PORT)
public/index.html             app shell; css/ holds the styles
public/js/main.js             front-end entry: wires worker, globe, UI and panels
public/js/render/             three.js globe, overlays, colour maps, shaders
public/js/ui/                 controls, tools, inspector, legend, settings, and the panels:
                              crossSection.js, charts.js, eventLog.js, plateTable.js
public/js/sim/                simulation (also runs headless in Node):
  worker.js                   worker protocol (docs/SPEC.md §4)
  tectonics.js                the engine: createSimulation()
  presets.js, earth.js        world builders (procedural and present-day Earth)
  grid.js, kinematics.js, crust.js, magnetics.js, rng.js, noise.js, worldgen.js, names.js
public/data/                  baked Earth data (elevation, plate raster, plate table)
public/dev/panels.html        development harness for the analysis panels
scripts/                      data preparation, benchmark, headless PNG snapshots
test/                         node:test suites
docs/SPEC.md                  design spec and module contracts
```

## Development

```sh
npm test                      # unit, simulation and worker-protocol tests (node:test)
npm run bench                 # ms per step at levels 5/6/7
npm run snapshots -- --preset earth --level 6 --times 0,100,500
                              # headless equirectangular PNGs (written to the OS temp dir by default)
npm run prepare-data          # re-download the raw data and rebuild public/data/
```

`prepare-data` downloads into `data-raw/`, which is git-ignored.

The app is fully static, so it also runs on GitHub Pages. On each push to `main`,
`.github/workflows/pages.yml` runs the tests, copies `public/` and the three.js files into one folder,
and deploys it.

## Data sources and credits

- **ETOPO1** 1 arc-minute global relief model (ice surface), NOAA National Centers for Environmental
  Information. Amante, C. & Eakins, B. W. (2009), NOAA Technical Memorandum NESDIS NGDC-24. Retrieved
  through the NOAA CoastWatch ERDDAP `etopo180` service and subsampled to 0.5°. A U.S. Government work.
- **PB2002** plate model. Bird, P. (2003), *An updated digital model of plate boundaries*, Geochemistry
  Geophysics Geosystems 4(3), 1027, doi:10.1029/2001GC000252.
  - GeoJSON conversion by Hugo Ahlenius (Nordpil), <https://github.com/fraxen/tectonicplates>, under the
    Open Data Commons Attribution License (ODC-By 1.0).
  - GeoSim merges the 52 PB2002 plates into 16 major plates.
- **NNR-MORVEL56** angular velocities. Argus, D. F., Gordon, R. G. & DeMets, C. (2011), *Geologically
  current motion of 56 plates relative to the no-net-rotation reference frame*, G-cubed 12, Q11001.
  GeoSim uses approximate Euler poles for the 16 merged plates.
- **GDH1** seafloor depth versus age. Stein, C. A. & Stein, S. (1992), Nature 359, 123–129.
- **three.js** (MIT license) for rendering.

## Limitations

- GeoSim is an educational model, not a research code. Plate driving forces, mantle convection and
  climate are heavily simplified, and the cross-section's slabs and plumes are schematic.
- Long runs drift away from present-day Earth statistics, for example in mean seafloor age and sea
  level. Results also depend somewhat on resolution.
- Tested in Chromium-based browsers. It needs WebGL 2 and module workers.
