// Present-day Earth preset (SPEC §3.7): ETOPO1 relief + PB2002 plates (16 majors) with
// NNR-MORVEL56 angular velocities, sampled onto the simulation grid.
//
//   loadEarthData(fetchFn?)                 -> Promise<{meta, elev: Int16Array, plates: Uint8Array}>
//                                              (browser / worker: fetches public/data/* relative to this module)
//   buildEarthWorld(grid, config, data, onProgress?) -> world description (see presets.js)
//   EARTH_HOTSPOTS, EARTH_ATTRIBUTION, EARTH_FILES
//
// Interpretation notes (robustness refinements of SPEC §3.7):
//   - "Continental" components smaller than 3e5 km² that are not attached to a continent
//     (Iceland, Hawaii, Azores, Kerguelen...) are treated as oceanic islands / plateaus:
//     felsic 0 and a thickness that reproduces their elevation through oceanic isostasy.
//   - Ocean ages: real seafloor is 0.3-0.5 km shallower than GDH1 predicts for its age (sediment
//     load), so oceanAgeFromDepth alone gives ages ~40% too young (mean 37 Myr instead of ~60);
//     the young ocean then subsides fast and sea level falls by ~0.8 km within 50 Myr. Ages are
//     therefore distance (through the plate's own oceanic cells) to the present spreading ridges of
//     PB2002 / NNR-MORVEL56 divided by the half spreading rate (clamped 10-80 km/Myr, cap 200 Myr),
//     as for the procedural presets. Where no ridge is reachable (marginal basins, Philippine Sea),
//     the depth-derived age is used: oceanAgeFromDepth on the 1-ring-averaged depth, with shallow
//     cells (< 3.3 km, > 500 km from a ridge: rises, plateaus, seamounts) and trench cells
//     (> 5.9 km) taking the age of the nearest reliable cell. Plateau thickness then follows
//     SPEC §3.7 (thick = 7 + max(0, e + depth(age)) / 0.176), so t = 0 relief matches ETOPO1.

import { vecToLatLon } from './grid.js';
import { BOUNDARY, omegaFromPole } from './kinematics.js';
import {
  OCEANIC_CRUST_KM, OCEANIC_GAIN, WATER_LOAD_FACTOR, MAX_CRUST_KM,
  continentalThicknessForElevation, oceanDepthFromAge, oceanAgeFromDepth,
} from './crust.js';
import { createRng, hashSeed } from './rng.js';
import { createNoise } from './noise.js';
import { classifyStaticBoundaries, connectedComponents, ridgeDistanceAges, ringDistance } from './worldgen.js';

export const EARTH_FILES = Object.freeze({ meta: 'earth.json', elev: 'earth-elev.bin', plates: 'earth-plates.bin' });

export const EARTH_ATTRIBUTION =
  'Relief: ETOPO1 (NOAA NCEI) · Plates: PB2002 (Bird, 2003) · Motions: NNR-MORVEL56 (Argus et al., 2011)';

/** Major hotspots (SPEC §3.7), in the order used when hotspotCount < 18. */
export const EARTH_HOTSPOTS = Object.freeze([
  { name: 'Hawaii', lat: 19.4, lon: -155.3, strength: 1.5 },
  { name: 'Iceland', lat: 64.4, lon: -17.3, strength: 1.4 },
  { name: 'Yellowstone', lat: 44.4, lon: -110.7, strength: 0.9 },
  { name: 'Galápagos', lat: -0.4, lon: -91.5, strength: 1.0 },
  { name: 'Réunion', lat: -21.1, lon: 55.5, strength: 1.1 },
  { name: 'Afar', lat: 11.0, lon: 41.8, strength: 1.2 },
  { name: 'Kerguelen', lat: -49.6, lon: 69.0, strength: 0.9 },
  { name: 'Tristan', lat: -37.1, lon: -12.3, strength: 0.8 },
  { name: 'Azores', lat: 38.5, lon: -28.4, strength: 0.8 },
  { name: 'Easter', lat: -27.1, lon: -109.4, strength: 0.9 },
  { name: 'Louisville', lat: -50.4, lon: -139.2, strength: 0.8 },
  { name: 'Samoa', lat: -14.5, lon: -168.2, strength: 0.8 },
  { name: 'Society', lat: -17.9, lon: -148.1, strength: 0.9 },
  { name: 'Marquesas', lat: -10.5, lon: -139.0, strength: 0.8 },
  { name: 'Cape Verde', lat: 14.9, lon: -24.4, strength: 0.8 },
  { name: 'Canary', lat: 28.2, lon: -17.6, strength: 0.7 },
  { name: 'St Helena', lat: -16.0, lon: -5.7, strength: 0.6 },
  { name: 'Bouvet', lat: -54.4, lon: 3.4, strength: 0.6 },
]);

// Fixed, well-separated hues per plateTable index (PA NA EU AF SO AN AU IN AR SA NZ CO CA PS SC JF).
const EARTH_HUES = [0.58, 0.08, 0.30, 0.13, 0.20, 0.52, 0.95, 0.75, 0.03, 0.38, 0.66, 0.85, 0.46, 0.90, 0.25, 0.70];

const CONTINENT_THRESHOLD_KM = -1.2;
const MIN_CONTINENT_KM2 = 3e5;
const SHALLOW_DEPTH_KM = 3.3;
const TRENCH_DEPTH_KM = 5.9;
const RIDGE_RELIABLE_KM = 500;

/**
 * Fetch the Earth data files (worker / browser). Paths resolve relative to this module.
 * @param {typeof fetch} [fetchFn]
 */
export async function loadEarthData(fetchFn = globalThis.fetch) {
  const get = async (file) => {
    const res = await fetchFn(new URL(`../../data/${file}`, import.meta.url));
    if (!res.ok) throw new Error(`failed to load ${file}: HTTP ${res.status}`);
    return res;
  };
  const [metaRes, elevRes, platesRes] = await Promise.all([get(EARTH_FILES.meta), get(EARTH_FILES.elev), get(EARTH_FILES.plates)]);
  const meta = await metaRes.json();
  const elev = new Int16Array(await elevRes.arrayBuffer());
  const plates = new Uint8Array(await platesRes.arrayBuffer());
  return validateEarthData({ meta, elev, plates });
}

/** Throws a readable error if the Earth data is incomplete; returns it otherwise. */
export function validateEarthData(data) {
  if (!data || !data.meta || !data.elev || !data.plates) {
    throw new Error('Earth preset needs earthData = { meta, elev: Int16Array, plates: Uint8Array }');
  }
  const { width, height } = data.meta.grid || {};
  const n = width * height;
  if (!(n > 0) || data.elev.length !== n || data.plates.length !== n) {
    throw new Error(`Earth data size mismatch: expected ${n} nodes, got elev ${data.elev.length}, plates ${data.plates.length}`);
  }
  if (!Array.isArray(data.meta.plateTable) || data.meta.plateTable.length === 0) {
    throw new Error('Earth data has no plate table');
  }
  return data;
}

/**
 * Sample present-day Earth onto the grid (see header).
 * @param {object} grid
 * @param {{seed: number, hotspotCount: number}} config normalised config
 * @param {{meta: object, elev: Int16Array, plates: Uint8Array}} earthData
 * @param {(phase: string, fraction: number) => void} [progress]
 */
export function buildEarthWorld(grid, config, earthData, progress = () => {}) {
  const data = validateEarthData(earthData);
  const { meta } = data;
  const V = grid.count, pos = grid.pos;
  const W = meta.grid.width, H = meta.grid.height;
  const step = meta.grid.step, lat0 = meta.grid.lat0, lon0 = meta.grid.lon0;
  const table = meta.plateTable;

  progress('Sampling Earth relief', 0.1);
  const e = new Float32Array(V); // km
  const lat = new Float32Array(V);
  const lon = new Float32Array(V);
  const owner = new Int16Array(V);
  for (let i = 0; i < V; i++) {
    const ll = vecToLatLon(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]);
    lat[i] = ll.lat; lon[i] = ll.lon;
    const fr = Math.min(H - 1, Math.max(0, (ll.lat - lat0) / step));
    const fc = Math.min(W - 1, Math.max(0, (ll.lon - lon0) / step));
    const r0 = Math.min(H - 2, Math.floor(fr)), c0 = Math.min(W - 2, Math.floor(fc));
    const tr = fr - r0, tc = fc - c0;
    const v00 = data.elev[r0 * W + c0], v01 = data.elev[r0 * W + c0 + 1];
    const v10 = data.elev[(r0 + 1) * W + c0], v11 = data.elev[(r0 + 1) * W + c0 + 1];
    e[i] = ((v00 * (1 - tc) + v01 * tc) * (1 - tr) + (v10 * (1 - tc) + v11 * tc) * tr) / 1000;
    const idx = data.plates[Math.round(fr) * W + Math.round(fc)];
    owner[i] = (idx < table.length ? idx : 0) + 1;
  }

  const plates = table.map((t) => ({
    id: t.index + 1,
    name: t.name,
    hue: EARTH_HUES[t.index % EARTH_HUES.length],
    omega: omegaFromPole(t.poleLat, t.poleLon, t.omegaDegPerMyr),
  }));

  progress('Building continental crust', 0.35);
  const noise = createNoise(hashSeed(`${config.seed}:earth:noise`));
  const thick = new Float32Array(V);
  const felsic = new Float32Array(V);
  const age = new Float32Array(V);
  const isCont = new Uint8Array(V);
  for (let i = 0; i < V; i++) isCont[i] = e[i] > CONTINENT_THRESHOLD_KM ? 1 : 0;
  // small isolated "continents" are oceanic islands / plateaus
  const comps = connectedComponents(grid, (i) => isCont[i] === 1);
  const minSr = MIN_CONTINENT_KM2 / (6371 * 6371);
  for (let i = 0; i < V; i++) if (isCont[i] && comps.areas[comps.label[i]] < minSr) isCont[i] = 0;

  for (let i = 0; i < V; i++) {
    if (!isCont[i]) continue;
    const iced = lat[i] < -60 || (lat[i] > 59 && lon[i] >= -75 && lon[i] <= -10);
    const bed = iced && e[i] > 0 ? 0.3 * e[i] : e[i];
    thick[i] = Math.min(75, Math.max(20, continentalThicknessForElevation(bed)));
    felsic[i] = 1;
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    const u = Math.min(1, Math.max(0, 0.5 + 0.9 * noise.fbm(x * 1.6, y * 1.6, z * 1.6, 3)));
    age[i] = 1000 + 1500 * u;
  }

  progress('Dating the ocean floor', 0.6);
  oceanFloor(grid, owner, plates, e, isCont, thick, felsic, age);

  progress('Placing hotspots', 0.9);
  const hotspots = earthHotspots(config);
  progress('World ready', 1);
  return {
    preset: 'earth',
    attribution: EARTH_ATTRIBUTION,
    plates,
    owner,
    thick,
    felsic,
    age,
    hotspots,
    targetContinentalFraction: null,
  };
}

/** Oceanic ages and thicknesses (see header notes). */
function oceanFloor(grid, owner, plates, e, isCont, thick, felsic, age) {
  const V = grid.count;
  const { nbrOffset, nbrList } = grid;
  const depthAvg = new Float32Array(V);
  for (let i = 0; i < V; i++) {
    if (isCont[i]) continue;
    let sum = -e[i], n = 1;
    for (let k = nbrOffset[i]; k < nbrOffset[i + 1]; k++) {
      const j = nbrList[k];
      if (isCont[j] || e[j] > CONTINENT_THRESHOLD_KM) continue;
      sum += -e[j]; n++;
    }
    depthAvg[i] = sum / n;
  }
  const omegaOf = (id) => plates[id - 1].omega;
  const bnd = classifyStaticBoundaries(grid, owner, omegaOf);
  const ridgeRings = Math.ceil(RIDGE_RELIABLE_KM / grid.meanSpacingKm);
  const nearRidge = ringDistance(grid, (i) => bnd.type[i] === BOUNDARY.DIVERGENT, ridgeRings);

  // reliable depth-derived ages seed a breadth-first propagation into the unreliable cells
  const ageOf = new Float32Array(V).fill(NaN);
  let frontier = [];
  for (let i = 0; i < V; i++) {
    if (isCont[i]) continue;
    const d = depthAvg[i];
    const reliable = d <= TRENCH_DEPTH_KM && (d >= SHALLOW_DEPTH_KM || nearRidge[i] <= ridgeRings);
    if (reliable) { ageOf[i] = oceanAgeFromDepth(d); frontier.push(i); }
  }
  while (frontier.length) {
    const next = [];
    for (const c of frontier) {
      for (let k = nbrOffset[c]; k < nbrOffset[c + 1]; k++) {
        const j = nbrList[k];
        if (isCont[j] || !Number.isNaN(ageOf[j])) continue;
        ageOf[j] = ageOf[c];
        next.push(j);
      }
    }
    frontier = next;
  }
  const ridgeAge = ridgeDistanceAges(grid, owner, felsic, bnd, { maxAge: 200 });
  for (let i = 0; i < V; i++) {
    if (isCont[i]) continue;
    let a = ridgeAge[i];
    if (Number.isNaN(a)) a = Number.isNaN(ageOf[i]) ? oceanAgeFromDepth(depthAvg[i]) : ageOf[i];
    age[i] = a;
    felsic[i] = 0;
    const depth = oceanDepthFromAge(a);
    let t;
    if (e[i] <= 0) t = OCEANIC_CRUST_KM + Math.max(0, e[i] + depth) / (OCEANIC_GAIN * WATER_LOAD_FACTOR);
    else t = OCEANIC_CRUST_KM + (e[i] + depth / WATER_LOAD_FACTOR) / OCEANIC_GAIN; // subaerial island
    thick[i] = Math.min(MAX_CRUST_KM, t);
  }
}

function earthHotspots(config) {
  const count = Number.isInteger(config.hotspotCount) ? config.hotspotCount : EARTH_HOTSPOTS.length;
  const list = EARTH_HOTSPOTS.slice(0, Math.min(count, EARTH_HOTSPOTS.length)).map((h) => {
    const la = (h.lat * Math.PI) / 180, lo = (h.lon * Math.PI) / 180;
    return { name: h.name, pos: [Math.cos(la) * Math.cos(lo), Math.sin(la), -Math.cos(la) * Math.sin(lo)], strength: h.strength };
  });
  if (count > EARTH_HOTSPOTS.length) {
    const rng = createRng(hashSeed(`${config.seed}:earth:hotspots`));
    for (let k = EARTH_HOTSPOTS.length; k < count; k++) {
      const p = rng.unitVector();
      list.push({ name: `Hotspot ${k + 1}`, pos: [p[0], p[1], p[2]], strength: rng.range(0.5, 1.2) });
    }
  }
  return list;
}
