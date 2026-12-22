// World presets (SPEC §3.5): procedural 'continents', 'pangaea' and 'archipelago' worlds, and
// dispatch to the present-day 'earth' preset (earth.js).
//
//   normalizeConfig(config, level) -> { preset, seed, level, plateCount, continentalFraction, hotspotCount }
//   buildWorld(grid, config, earthData?, onProgress?) -> world description consumed by tectonics.js:
//     { preset, attribution, plates: [{id, name, hue, omega: Float64Array(3)}],
//       owner: Int16Array(V), thick, felsic, age: Float32Array(V),
//       hotspots: [{name, pos: [x,y,z], strength}], targetContinentalFraction }
//
// Interpretation notes: the archipelago preset uses config.continentalFraction like the others
// (its default, when the field is absent, is 0.08); continental fractions are hit within ±0.01
// by bisecting the noise threshold after small specks / lakes have been cleaned up.

import { EARTH_RADIUS_KM } from './grid.js';
import { BOUNDARY } from './kinematics.js';
import { OCEANIC_CRUST_KM, subductionScore } from './crust.js';
import { createRng, hashSeed } from './rng.js';
import { createNoise } from './noise.js';
import { createNameGenerator, nextHue } from './names.js';
import { buildEarthWorld } from './earth.js';
import {
  MinHeap, classifyStaticBoundaries, ridgeDistanceAges, ringDistance, connectedComponents, smoothstep,
} from './worldgen.js';

export const PRESETS = Object.freeze(['earth', 'continents', 'pangaea', 'archipelago']);

const R_KM = EARTH_RADIUS_KM;
const FOUR_PI = 4 * Math.PI;
const KM2_PER_SR = R_KM * R_KM;
const MIN_CONTINENT_KM2 = 1.5e5; // smaller continental specks are drowned
const MAX_LAKE_KM2 = 4e5; // smaller enclosed seas are filled
const CONTINENT_GROWTH_COST = 0.35; // plate-growth cost factor across continental crust (cheap: whole continents join one plate)

/**
 * Validate and complete a world configuration.
 * @param {object} config partial { preset, seed, level, plateCount, continentalFraction, hotspotCount }
 * @param {number} level grid level actually used
 */
export function normalizeConfig(config = {}, level) {
  const c = config || {};
  const preset = PRESETS.includes(c.preset) ? c.preset : 'earth';
  const num = (v, def) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : def);
  const seed = Math.floor(Math.abs(num(c.seed, 1))) >>> 0;
  const defaultFraction = preset === 'archipelago' ? 0.08 : 0.35;
  return {
    preset,
    seed,
    level: Number.isInteger(level) ? level : num(c.level, 6),
    plateCount: Math.round(Math.min(30, Math.max(4, num(c.plateCount, 12)))),
    continentalFraction: Math.min(0.7, Math.max(0.05, num(c.continentalFraction, defaultFraction))),
    hotspotCount: Math.round(Math.min(30, Math.max(0, num(c.hotspotCount, preset === 'earth' ? 18 : 10)))),
  };
}

/**
 * Build the initial world for a preset (see header).
 * @param {object} grid createGrid(level)
 * @param {object} config
 * @param {{meta: object, elev: Int16Array, plates: Uint8Array}} [earthData] required for 'earth'
 * @param {(phase: string, fraction: number) => void} [onProgress]
 */
export function buildWorld(grid, config, earthData, onProgress = () => {}) {
  const cfg = normalizeConfig(config, grid.level);
  if (cfg.preset === 'earth') return buildEarthWorld(grid, cfg, earthData, onProgress);
  return buildProceduralWorld(grid, cfg, onProgress);
}

function buildProceduralWorld(grid, cfg, progress) {
  const V = grid.count;
  const pos = grid.pos;
  const rng = createRng(hashSeed(`${cfg.seed}:${cfg.preset}:world`));
  const noise = createNoise(hashSeed(`${cfg.seed}:${cfg.preset}:noise`));
  const detail = createNoise(hashSeed(`${cfg.seed}:${cfg.preset}:detail`));
  const nextName = createNameGenerator(rng);

  progress('Shaping continents', 0.05);
  const center = rng.unitVector();
  const field = continentField(grid, cfg, noise, center);
  const cont = maskForFraction(grid, field, cfg.continentalFraction);

  progress('Growing plates', 0.25);
  const seeds = plateSeeds(grid, cfg, rng, center);
  const owner = growPlates(grid, seeds, rng, detail, cont);
  const plateCount = seeds.length;

  progress('Building crust', 0.45);
  const thick = new Float32Array(V);
  const felsic = new Float32Array(V);
  const age = new Float32Array(V);
  buildContinentalCrust(grid, cont, noise, detail, thick, felsic, age, cfg.preset === 'archipelago');

  progress('Setting plates in motion', 0.6);
  const plates = [];
  let hue = rng.next();
  for (let p = 0; p < plateCount; p++) {
    plates.push({ id: p + 1, name: nextName(), hue, omega: new Float64Array(3) });
    hue = nextHue(hue);
  }
  assignPlateMotions(grid, owner, cont, plates, rng);

  progress('Ageing the ocean floor', 0.75);
  const omegaOf = (id) => plates[id - 1].omega;
  const boundaries = classifyStaticBoundaries(grid, owner, omegaOf);
  const young = cfg.preset === 'archipelago';
  const ridgeAge = ridgeDistanceAges(grid, owner, felsic, boundaries, { maxAge: young ? 90 : 200 });
  for (let i = 0; i < V; i++) {
    if (cont[i]) continue;
    thick[i] = OCEANIC_CRUST_KM;
    felsic[i] = 0;
    if (Number.isNaN(ridgeAge[i])) {
      const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
      const u = 0.5 + 0.5 * detail.fbm(x * 1.7 + 9.1, y * 1.7, z * 1.7, 3);
      age[i] = young ? 30 + 50 * u : 100 + 80 * u;
    } else {
      age[i] = ridgeAge[i];
    }
  }
  if (cfg.preset === 'archipelago') addIslandArcs(grid, owner, boundaries, detail, thick, felsic, age);

  progress('Placing hotspots', 0.9);
  const hotspots = [];
  for (let h = 0; h < cfg.hotspotCount; h++) {
    const p = rng.unitVector();
    hotspots.push({ name: nextName(), pos: [p[0], p[1], p[2]], strength: rng.range(0.5, 1.5) });
  }

  progress('World ready', 1);
  return {
    preset: cfg.preset,
    attribution: '',
    plates,
    owner,
    thick,
    felsic,
    age,
    hotspots,
    targetContinentalFraction: cfg.continentalFraction,
  };
}

/** Scalar field whose upper quantile becomes continental crust. */
function continentField(grid, cfg, noise, center) {
  const V = grid.count, pos = grid.pos;
  const field = new Float32Array(V);
  const capAngle = Math.acos(1 - 2 * cfg.continentalFraction);
  for (let i = 0; i < V; i++) {
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    // domain warp for irregular, wandering coastlines
    const wx = x + 0.35 * noise.fbm(x * 1.3 + 3.7, y * 1.3, z * 1.3, 3);
    const wy = y + 0.35 * noise.fbm(x * 1.3, y * 1.3 + 7.1, z * 1.3, 3);
    const wz = z + 0.35 * noise.fbm(x * 1.3, y * 1.3, z * 1.3 + 1.9, 3);
    if (cfg.preset === 'pangaea') {
      const d = Math.acos(Math.max(-1, Math.min(1, x * center[0] + y * center[1] + z * center[2])));
      const bump = Math.exp(-((d / (capAngle * 1.05)) ** 4));
      field[i] = 1.2 * bump + 0.45 * noise.fbm(wx * 1.8, wy * 1.8, wz * 1.8, 6);
    } else if (cfg.preset === 'archipelago') {
      field[i] = noise.fbm(wx * 2.6, wy * 2.6, wz * 2.6, 6);
    } else {
      field[i] = noise.fbm(wx * 1.25, wy * 1.25, wz * 1.25, 6) + 0.25 * noise.fbm(wx * 3.1, wy * 3.1, wz * 3.1, 4);
    }
  }
  return field;
}

/**
 * Continental mask covering `fraction` of the sphere: threshold the field, drown specks and
 * fill small enclosed seas, and bisect the threshold so the cleaned mask hits the target.
 */
function maskForFraction(grid, field, fraction) {
  const V = grid.count, area = grid.cellArea;
  const order = Array.from({ length: V }, (_, i) => i).sort((a, b) => field[b] - field[a]);
  const target = fraction * FOUR_PI;
  let acc = 0, t0 = field[order[V - 1]];
  for (const i of order) {
    acc += area[i];
    if (acc >= target) { t0 = field[i]; break; }
  }
  const minCont = Math.max(MIN_CONTINENT_KM2 / KM2_PER_SR, 2.5 * grid.cellArea[0]);
  const maxLake = MAX_LAKE_KM2 / KM2_PER_SR;
  const build = (t) => {
    const mask = new Uint8Array(V);
    for (let i = 0; i < V; i++) mask[i] = field[i] > t ? 1 : 0;
    const land = connectedComponents(grid, (i) => mask[i] === 1);
    for (let i = 0; i < V; i++) if (mask[i] && land.areas[land.label[i]] < minCont) mask[i] = 0;
    const sea = connectedComponents(grid, (i) => mask[i] === 0);
    for (let i = 0; i < V; i++) if (!mask[i] && sea.areas[sea.label[i]] < maxLake) mask[i] = 1;
    let a = 0;
    for (let i = 0; i < V; i++) if (mask[i]) a += area[i];
    return { mask, frac: a / FOUR_PI };
  };
  let lo = t0 - 0.25, hi = t0 + 0.25;
  let best = build(t0);
  for (let it = 0; it < 14 && Math.abs(best.frac - fraction) > 0.004; it++) {
    const mid = (lo + hi) / 2;
    const r = build(mid);
    if (Math.abs(r.frac - fraction) < Math.abs(best.frac - fraction)) best = r;
    if (r.frac > fraction) lo = mid; else hi = mid;
  }
  return best.mask;
}

/** Farthest-point-style plate seeds; Pangaea puts 2–4 seeds inside the supercontinent. */
function plateSeeds(grid, cfg, rng, center) {
  const V = grid.count, pos = grid.pos;
  const seeds = [];
  if (cfg.preset === 'pangaea') {
    const capAngle = Math.acos(1 - 2 * cfg.continentalFraction);
    const k = Math.min(cfg.plateCount, rng.int(2, 4));
    // tangent basis at the centre
    let ex = center[2], ey = 0, ez = -center[0];
    const el = Math.hypot(ex, ey, ez) || 1;
    ex /= el; ey /= el; ez /= el;
    const nx = center[1] * ez - center[2] * ey, ny = center[2] * ex - center[0] * ez, nz = center[0] * ey - center[1] * ex;
    const phase = rng.range(0, Math.PI * 2);
    for (let s = 0; s < k; s++) {
      const az = phase + (s * 2 * Math.PI) / k + rng.range(-0.3, 0.3);
      const r = capAngle * rng.range(0.35, 0.6);
      const tx = Math.cos(az) * ex + Math.sin(az) * nx, ty = Math.cos(az) * ey + Math.sin(az) * ny, tz = Math.cos(az) * ez + Math.sin(az) * nz;
      const px = Math.cos(r) * center[0] + Math.sin(r) * tx;
      const py = Math.cos(r) * center[1] + Math.sin(r) * ty;
      const pz = Math.cos(r) * center[2] + Math.sin(r) * tz;
      seeds.push(grid.nearest(px, py, pz));
    }
  }
  while (seeds.length < cfg.plateCount) {
    let best = -1, bestD = -Infinity;
    for (let c = 0; c < 14; c++) {
      const cell = rng.int(0, V - 1);
      let dmin = Infinity;
      for (const s of seeds) {
        const d = 1 - (pos[cell * 3] * pos[s * 3] + pos[cell * 3 + 1] * pos[s * 3 + 1] + pos[cell * 3 + 2] * pos[s * 3 + 2]);
        if (d < dmin) dmin = d;
      }
      if (dmin > bestD && !seeds.includes(cell)) { bestD = dmin; best = cell; }
    }
    seeds.push(best);
  }
  return seeds;
}

/**
 * Randomised multi-source Dijkstra: edge costs × (1 + 0.8·noise), per-plate growth factor 0.5–1.6.
 * Edges inside continents cost CONTINENT_GROWTH_COST times more, so most initial boundaries run
 * through oceans (as on Earth) instead of starting dozens of continental collisions at once.
 */
function growPlates(grid, seeds, rng, noise, cont) {
  const V = grid.count, pos = grid.pos;
  const { nbrOffset, nbrList } = grid;
  const growth = seeds.map(() => rng.range(0.5, 1.6));
  const cellNoise = new Float32Array(V);
  for (let i = 0; i < V; i++) {
    cellNoise[i] = noise.fbm(pos[i * 3] * 3.2, pos[i * 3 + 1] * 3.2, pos[i * 3 + 2] * 3.2, 4);
  }
  const owner = new Int16Array(V).fill(-1);
  const cost = new Float64Array(V).fill(Infinity);
  const done = new Uint8Array(V);
  const heap = new MinHeap(V * 2);
  seeds.forEach((s, p) => { cost[s] = 0; owner[s] = p + 1; heap.push(0, s); });
  while (heap.size > 0) {
    const c = heap.pop();
    if (done[c]) continue;
    done[c] = 1;
    const g = growth[owner[c] - 1];
    for (let n = nbrOffset[c]; n < nbrOffset[c + 1]; n++) {
      const j = nbrList[n];
      if (done[j]) continue;
      const d = 1 - (pos[c * 3] * pos[j * 3] + pos[c * 3 + 1] * pos[j * 3 + 1] + pos[c * 3 + 2] * pos[j * 3 + 2]);
      const len = Math.sqrt(2 * Math.max(0, d)) * (cont[c] && cont[j] ? CONTINENT_GROWTH_COST : 1);
      const w = (len * (1 + 0.8 * Math.max(-0.95, Math.min(0.95, 1.6 * 0.5 * (cellNoise[c] + cellNoise[j]))))) / g;
      const nc = cost[c] + w;
      if (nc < cost[j]) { cost[j] = nc; owner[j] = owner[c]; heap.push(nc, j); }
    }
  }
  return owner;
}

/** Continental thickness, felsic fraction and age (SPEC §3.5 "Continents"). */
function buildContinentalCrust(grid, cont, noise, detail, thick, felsic, age, smallCratons) {
  const V = grid.count, pos = grid.pos;
  const rings = ringDistance(grid, (i) => !cont[i], 3);
  for (let i = 0; i < V; i++) {
    if (!cont[i]) continue;
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    // 35 km is the sea-level reference column; +2.5 km puts the median interior ~0.9 km high
    const base = 37.5 + 6 * Math.max(-1, Math.min(1, 1.8 * detail.fbm(x * 2.1, y * 2.1, z * 2.1, 5)));
    // ancient orogens: ridged-noise belts, only where a low-frequency mask allows them
    const ridge = noise.ridged(x * 2.4 + 5.3, y * 2.4, z * 2.4, 4);
    const beltMask = smoothstep(-0.1, 0.35, detail.fbm(x * 1.1 + 2.2, y * 1.1, z * 1.1, 3));
    const beltHeight = 15 + 10 * (0.5 + 0.5 * detail.fbm(x * 3.3, y * 3.3 + 4.4, z * 3.3, 2));
    let t = base + smoothstep(0.62, 0.9, ridge) * beltMask * beltHeight;
    let f = 1;
    const r = rings[i];
    if (r === 1) {
      // small cratons (archipelago) keep a narrower, shallower shelf so they still emerge
      t = smallCratons
        ? 29 + 3 * (0.5 + 0.5 * detail.fbm(x * 4.0, y * 4.0, z * 4.0 + 1.1, 2))
        : 26 + 3 * (0.5 + 0.5 * detail.fbm(x * 4.0, y * 4.0, z * 4.0 + 1.1, 2));
      f = 0.8;
    } else if (r === 2 && !smallCratons) {
      t = Math.min(t, 30 + 2 * (0.5 + 0.5 * detail.fbm(x * 4.0 + 2.3, y * 4.0, z * 4.0, 2)));
      f = 0.9;
    }
    thick[i] = t;
    felsic[i] = f;
    const prov = detail.fbm(x * 1.4 + 11.3, y * 1.4, z * 1.4, 3);
    age[i] = 600 + 2400 * smoothstep(-0.45, 0.45, prov);
  }
}

/** Random Euler poles; area-weighted RMS speed 2–9 cm/yr (half for mostly continental plates). */
function assignPlateMotions(grid, owner, cont, plates, rng) {
  const V = grid.count, pos = grid.pos, area = grid.cellArea;
  const n = plates.length;
  const contArea = new Float64Array(n + 1), totArea = new Float64Array(n + 1);
  for (let i = 0; i < V; i++) {
    totArea[owner[i]] += area[i];
    if (cont[i]) contArea[owner[i]] += area[i];
  }
  for (const p of plates) {
    const pole = rng.unitVector();
    let speed = rng.range(2, 9);
    if (contArea[p.id] > 0.5 * totArea[p.id]) speed *= 0.5;
    // RMS of sin(angle to pole) over the plate
    let s2 = 0;
    for (let i = 0; i < V; i++) {
      if (owner[i] !== p.id) continue;
      const d = pos[i * 3] * pole[0] + pos[i * 3 + 1] * pole[1] + pos[i * 3 + 2] * pole[2];
      s2 += (1 - d * d) * area[i];
    }
    const rmsSin = Math.max(0.25, Math.sqrt(s2 / Math.max(totArea[p.id], 1e-12)));
    const w = (speed * 10) / (R_KM * rmsSin);
    p.omega[0] = pole[0] * w; p.omega[1] = pole[1] * w; p.omega[2] = pole[2] * w;
  }
}

/** Archipelago: transitional island-arc chains on the overriding side of convergent boundaries. */
function addIslandArcs(grid, owner, boundaries, noise, thick, felsic, age) {
  const V = grid.count, pos = grid.pos;
  const { nbrOffset, nbrList } = grid;
  const seedCells = [];
  for (let i = 0; i < V; i++) {
    if (boundaries.type[i] !== BOUNDARY.CONVERGENT || felsic[i] >= 0.5) continue;
    // overriding side: lower subduction score than the foreign neighbours
    const si = subductionScore(thick[i], felsic[i], age[i]);
    let overriding = true;
    for (let n = nbrOffset[i]; n < nbrOffset[i + 1]; n++) {
      const j = nbrList[n];
      if (owner[j] !== owner[i]) {
        if (subductionScore(thick[j], felsic[j], age[j]) < si) { overriding = false; break; }
      }
    }
    if (overriding) seedCells.push(i);
  }
  // arc band: 1 ring inward from the boundary, chains broken up by noise
  const band = new Uint8Array(V);
  for (const i of seedCells) {
    band[i] = 1;
    for (let n = nbrOffset[i]; n < nbrOffset[i + 1]; n++) {
      const j = nbrList[n];
      if (owner[j] === owner[i]) band[j] = 1;
    }
  }
  for (let i = 0; i < V; i++) {
    if (!band[i] || felsic[i] >= 0.5) continue;
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    const chain = noise.fbm(x * 5.0 + 1.7, y * 5.0, z * 5.0, 3);
    if (chain < -0.12) continue;
    const u = 0.5 + 0.5 * noise.fbm(x * 7.0, y * 7.0 + 3.3, z * 7.0, 2);
    felsic[i] = 0.3 + 0.15 * u;
    thick[i] = 15 + 7 * smoothstep(-0.12, 0.4, chain);
  }
}
