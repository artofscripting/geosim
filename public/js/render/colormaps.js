// View modes (SPEC §5.4): per-cell colours for the terrain mesh plus the matching legends.
//
// Colours are computed as gamma-encoded sRGB (so blends and legends agree with CSS) and
// converted to linear RGB when written into the vertex-colour arrays (three.js expects
// linear vertex colours; the renderer encodes back to sRGB on output).

import { continentalWeight } from '../sim/crust.js';
import { toLinear, hexToRgb, plateRgb } from './palette.js';
import { ACTIVITY_CHANNELS } from './world.js';

/** The nine view modes, in key order (keys 1-9). */
export const VIEW_MODES = [
  { id: 'terrain', key: '1', label: 'Terrain', hint: 'Biomes on land, bathymetry at sea' },
  { id: 'elevation', key: '2', label: 'Elevation', hint: 'Hypsometric / bathymetric scale' },
  { id: 'plates', key: '3', label: 'Plates', hint: 'One colour per plate' },
  { id: 'age', key: '4', label: 'Crust age', hint: 'Age of the oceanic crust' },
  { id: 'crust', key: '5', label: 'Crust type', hint: 'Oceanic, arc and continental crust' },
  { id: 'thickness', key: '6', label: 'Thickness', hint: 'Crustal thickness' },
  { id: 'magnetic', key: '7', label: 'Magnetic', hint: 'Seafloor magnetic stripes' },
  { id: 'activity', key: '8', label: 'Activity', hint: 'Recent tectonic activity' },
  { id: 'speed', key: '9', label: 'Plate speed', hint: 'Surface speed of the plates' },
];

export const VIEW_MODE_IDS = VIEW_MODES.map((m) => m.id);

// ------------------------------------------------------------------ continuous scales

/** Piecewise-linear colour scale sampled into a lookup table (sRGB 0..1). */
class Scale {
  /** @param {Array<[number, string]>} stops value / '#hex' pairs, increasing values */
  constructor(stops, size = 1024) {
    this.stops = stops;
    this.min = stops[0][0];
    this.max = stops[stops.length - 1][0];
    this.size = size;
    this.lut = new Float32Array(size * 3);
    const rgb = stops.map(([, hex]) => hexToRgb(hex));
    let s = 0;
    for (let i = 0; i < size; i++) {
      const v = this.min + ((this.max - this.min) * i) / (size - 1);
      while (s < stops.length - 2 && v > stops[s + 1][0]) s++;
      const v0 = stops[s][0], v1 = stops[s + 1][0];
      const t = v1 > v0 ? Math.min(1, Math.max(0, (v - v0) / (v1 - v0))) : 0;
      for (let c = 0; c < 3; c++) this.lut[i * 3 + c] = rgb[s][c] + (rgb[s + 1][c] - rgb[s][c]) * t;
    }
    this._k = (size - 1) / (this.max - this.min);
  }

  /** LUT offset (index * 3) for a value, clamped to the scale range. */
  offset(v) {
    let i = ((v - this.min) * this._k + 0.5) | 0;
    if (!(i > 0)) i = 0; else if (i >= this.size) i = this.size - 1;
    return i * 3;
  }

  /** CSS linear-gradient of the scale (left = min) for legends. */
  cssGradient() {
    const span = this.max - this.min;
    const parts = this.stops.map(([v, hex]) => `${hex} ${(((v - this.min) / span) * 100).toFixed(2)}%`);
    return `linear-gradient(90deg, ${parts.join(', ')})`;
  }

  /** Legend position (0..1) of a value. */
  position(v) {
    return (v - this.min) / (this.max - this.min);
  }
}

/** Bathymetry for the Terrain view: depth below sea level (km) -> blue. */
const OCEAN = new Scale([
  [0, '#6cbdd4'], [0.12, '#4ea6c9'], [0.45, '#3486bb'], [1.5, '#2567a5'],
  [3, '#1b508c'], [4.5, '#143f75'], [6, '#0f315f'], [8, '#0a2449'], [11, '#071a37'],
]);

/** Elevation relative to sea level, metres. */
const ELEVATION = new Scale([
  [-11000, '#050f2b'], [-8000, '#0a1d4a'], [-6000, '#10306a'], [-4000, '#1c4d8c'],
  [-2000, '#2e6eae'], [-500, '#5799cd'], [-100, '#8cc4e3'], [0, '#bfe2ef'],
  [1, '#3f7d4c'], [200, '#5f9654'], [600, '#9cb565'], [1200, '#d6cd84'],
  [2000, '#c9a066'], [3000, '#a8744a'], [4200, '#8d6d5e'], [5500, '#d9d3cd'], [8000, '#ffffff'],
]);

/** Oceanic crust age, Myr (Müller-style rainbow, red = young). */
const AGE = new Scale([
  [0, '#d7263d'], [15, '#f46d43'], [35, '#fdd94e'], [60, '#8fd16a'],
  [95, '#2bb3a1'], [130, '#3a7dc9'], [165, '#5b4fb5'], [200, '#7a3d9a'],
]);

/** Crustal thickness, km (viridis). */
const THICKNESS = new Scale([
  [0, '#440154'], [10, '#482878'], [20, '#3e4a89'], [30, '#31688e'], [40, '#26828e'],
  [50, '#1f9e89'], [60, '#35b779'], [70, '#6ece58'], [80, '#fde725'],
]);

/** Plate surface speed, cm/yr (plasma). */
const SPEED = new Scale([
  [0, '#0d0887'], [3, '#5302a3'], [6, '#8b0aa5'], [8, '#b83289'],
  [10, '#db5c68'], [12, '#f48849'], [14, '#febc2a'], [15, '#f0f921'],
]);

// ------------------------------------------------------------------ biome model

/** Biome ids. */
export const BIOME = Object.freeze({
  OCEAN: 0, SEA_ICE: 1, ICE: 2, TUNDRA: 3, BOREAL: 4, COLD_STEPPE: 5, TEMPERATE_FOREST: 6,
  GRASSLAND: 7, DESERT: 8, SAVANNA: 9, TROPICAL_FOREST: 10, ROCK: 11, SNOW: 12,
});

/** Name and colour of every biome (index = id). */
export const BIOMES = [
  { name: 'Ocean', color: '#2770ad' },
  { name: 'Sea ice', color: '#dde8f0' },
  { name: 'Ice / snow', color: '#eef3f8' },
  { name: 'Tundra', color: '#959a7c' },
  { name: 'Boreal forest', color: '#35583c' },
  { name: 'Cold steppe', color: '#aaa47e' },
  { name: 'Temperate forest', color: '#4a7a3d' },
  { name: 'Grassland', color: '#9caa61' },
  { name: 'Desert', color: '#dcc28e' },
  { name: 'Savanna', color: '#b8a75c' },
  { name: 'Tropical forest', color: '#2c6a30' },
  { name: 'Alpine rock', color: '#8b7f71' },
  { name: 'Alpine snow', color: '#f3f5f7' },
];
const BIOME_RGB = BIOMES.map((b) => hexToRgb(b.color));

/** Mean-annual temperature model of SPEC §5.4 (°C). */
export function temperatureC(latDeg, heightKm) {
  return 28 - 0.006 * latDeg * latDeg - 6.5 * Math.max(0, heightKm);
}

// Latitude moisture belts: wet equator, dry subtropics (~25°), wet mid-latitudes (~50°), dry poles.
const MOISTURE_KNOTS = [
  [0, 1.0], [8, 0.95], [15, 0.6], [21, 0.25], [26, 0.12], [32, 0.25], [40, 0.55],
  [48, 0.75], [56, 0.75], [64, 0.6], [72, 0.4], [80, 0.25], [90, 0.18],
];
const MOISTURE_LUT = new Float32Array(91);
for (let d = 0, s = 0; d <= 90; d++) {
  while (s < MOISTURE_KNOTS.length - 2 && d > MOISTURE_KNOTS[s + 1][0]) s++;
  const [a0, m0] = MOISTURE_KNOTS[s], [a1, m1] = MOISTURE_KNOTS[s + 1];
  const t = (d - a0) / (a1 - a0);
  const st = t * t * (3 - 2 * t);
  MOISTURE_LUT[d] = m0 + (m1 - m0) * st;
}

/** Moisture index 0..1 from latitude belts and distance to the coast (SPEC §5.4). */
export function moistureIndex(latDeg, coastKm) {
  const a = Math.min(90, Math.abs(latDeg));
  const i = a | 0;
  const f = a - i;
  const belt = i >= 90 ? MOISTURE_LUT[90] : MOISTURE_LUT[i] + (MOISTURE_LUT[i + 1] - MOISTURE_LUT[i]) * f;
  return belt * Math.exp(-coastKm / 1500);
}

/** Biome of a land column from temperature (°C), moisture (0..1) and height above sea level (km). */
export function classifyBiome(T, M, heightKm = 0) {
  if (heightKm > 4.5) return BIOME.SNOW;
  if (T < -8) return BIOME.ICE;
  if (heightKm > 3) return BIOME.ROCK;
  return classifyClimate(T, M);
}

function classifyClimate(T, M) {
  if (T < -8) return BIOME.ICE;
  if (T < -1) return BIOME.TUNDRA;
  if (T < 6) return M >= 0.22 ? BIOME.BOREAL : BIOME.COLD_STEPPE;
  if (T < 18) return M >= 0.42 ? BIOME.TEMPERATE_FOREST : M >= 0.16 ? BIOME.GRASSLAND : BIOME.DESERT;
  return M >= 0.32 ? BIOME.TROPICAL_FOREST : M >= 0.14 ? BIOME.SAVANNA : BIOME.DESERT;
}

// Climate colour table on a (T, M) lattice; bilinear lookup gives soft ecotones while the
// interior of every biome keeps exactly its legend colour.
const CT_T0 = -24, CT_DT = 2, CT_NT = 31; // -24 .. 36 °C
const CT_DM = 0.05, CT_NM = 21;           // 0 .. 1
const CLIMATE_TABLE = new Float32Array(CT_NT * CT_NM * 3);
for (let a = 0; a < CT_NT; a++) {
  for (let b = 0; b < CT_NM; b++) {
    const rgb = BIOME_RGB[classifyClimate(CT_T0 + a * CT_DT, b * CT_DM)];
    CLIMATE_TABLE.set(rgb, (a * CT_NM + b) * 3);
  }
}

function climateColor(T, M, out) {
  let ft = (T - CT_T0) / CT_DT;
  let fm = M / CT_DM;
  if (ft < 0) ft = 0; else if (ft > CT_NT - 1.001) ft = CT_NT - 1.001;
  if (fm < 0) fm = 0; else if (fm > CT_NM - 1.001) fm = CT_NM - 1.001;
  const a = ft | 0, b = fm | 0;
  const u = ft - a, v = fm - b;
  const i00 = (a * CT_NM + b) * 3, i01 = i00 + 3, i10 = i00 + CT_NM * 3, i11 = i10 + 3;
  for (let c = 0; c < 3; c++) {
    const top = CLIMATE_TABLE[i00 + c] + (CLIMATE_TABLE[i01 + c] - CLIMATE_TABLE[i00 + c]) * v;
    const bot = CLIMATE_TABLE[i10 + c] + (CLIMATE_TABLE[i11 + c] - CLIMATE_TABLE[i10 + c]) * v;
    out[c] = top + (bot - top) * u;
  }
  return out;
}

/** Sea-ice cover 0..1 at sea level for a latitude (T < -2 °C, soft edge). */
export function seaIceFraction(latDeg) {
  const T = 28 - 0.006 * latDeg * latDeg;
  return smoothstep(-1, -4, T);
}

function smoothstep(e0, e1, x) {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

// ------------------------------------------------------------------ categorical palettes

const CRUST_TYPES = [
  { name: 'Oceanic (basaltic)', color: '#2f5486' },
  { name: 'Oceanic plateau / seamount', color: '#3f8f8c' },
  { name: 'Transitional / volcanic arc', color: '#e0953f' },
  { name: 'Continental (juvenile / accreted)', color: '#d2c08f' },
  { name: 'Continental', color: '#a98d66' },
  { name: 'Orogenic root (> 50 km)', color: '#c8385a' },
];
const CRUST_RGB = CRUST_TYPES.map((c) => hexToRgb(c.color));

const MAG_NORMAL = hexToRgb('#1d222b');
const MAG_REVERSED = hexToRgb('#ebe6da');
const MAG_CONTINENT = hexToRgb('#5d5a54');
const AGE_CONTINENT = hexToRgb('#8d9199');
const ROCK = BIOME_RGB[BIOME.ROCK];
const SNOW = BIOME_RGB[BIOME.SNOW];
const SEA_ICE = BIOME_RGB[BIOME.SEA_ICE];
const DIM_GREY = [0.32, 0.34, 0.38];

const ACTIVITY_RGB = ACTIVITY_CHANNELS.map((c) => hexToRgb(c.color));

// ------------------------------------------------------------------ legends

/**
 * Legend description for a view mode: `{title, subtitle, gradient?, items?, note?, singleColumn?}`.
 * `gradient = {css, ticks:[{pos, label}], unit}`; `items = [{label, color}]`.
 */
export function legendFor(mode) {
  switch (mode) {
    case 'terrain':
      return {
        title: 'Terrain', subtitle: 'Biomes from a climate model; ocean depth',
        items: [
          BIOME.TROPICAL_FOREST, BIOME.SAVANNA, BIOME.DESERT, BIOME.GRASSLAND, BIOME.TEMPERATE_FOREST,
          BIOME.COLD_STEPPE, BIOME.BOREAL, BIOME.TUNDRA, BIOME.ICE, BIOME.ROCK, BIOME.SEA_ICE,
        ].map((id) => ({ label: BIOMES[id].name, color: BIOMES[id].color })),
        gradient: gradientLegend(OCEAN, [0, 2, 4, 6, 8, 11], (v) => (v === 0 ? '0' : `${v}`), 'Depth, km'),
      };
    case 'elevation':
      return {
        title: 'Elevation', subtitle: 'Relative to current sea level',
        gradient: gradientLegend(ELEVATION, [-8000, -4000, 0, 2000, 4000, 8000], (v) => fmtThousands(v), 'Metres'),
      };
    case 'plates':
      return {
        title: 'Plates', subtitle: 'Continental crust lighter, oceanic darker',
        items: [
          { label: 'Continental crust', color: '#d7d2c4' },
          { label: 'Oceanic crust', color: '#4f5b6b' },
        ],
        note: 'Plate colours match the plate table.',
      };
    case 'age':
      return {
        title: 'Crust age', subtitle: 'Oceanic crust; continents in grey',
        gradient: gradientLegend(AGE, [0, 50, 100, 150, 200], (v) => `${v}`, 'Myr'),
        items: [{ label: 'Continental crust', color: '#8d9199' }],
      };
    case 'crust':
      return {
        title: 'Crust type', subtitle: 'Composition and thickness',
        items: CRUST_TYPES.map((c) => ({ label: c.name, color: c.color })),
        singleColumn: true,
      };
    case 'thickness':
      return {
        title: 'Crustal thickness', subtitle: 'Surface to Moho',
        gradient: gradientLegend(THICKNESS, [0, 20, 40, 60, 80], (v) => `${v}`, 'km'),
      };
    case 'magnetic':
      return {
        title: 'Magnetic stripes', subtitle: 'Polarity recorded when the seafloor formed',
        items: [
          { label: 'Normal polarity', color: '#1d222b' },
          { label: 'Reversed polarity', color: '#ebe6da' },
          { label: 'Continental crust', color: '#5d5a54' },
        ],
      };
    case 'activity':
      return {
        title: 'Activity', subtitle: 'Processes in the last few states',
        items: ACTIVITY_CHANNELS.map((c) => ({ label: c.label, color: c.color, glow: true })),
      };
    case 'speed':
      return {
        title: 'Plate speed', subtitle: 'Surface velocity of the owning plate',
        gradient: gradientLegend(SPEED, [0, 5, 10, 15], (v) => `${v}`, 'cm/yr'),
      };
    default:
      return { title: mode, subtitle: '' };
  }
}

function gradientLegend(scale, ticks, fmt, unit) {
  return {
    css: scale.cssGradient(),
    ticks: ticks.map((v) => ({ pos: scale.position(v), label: fmt(v) })),
    unit,
  };
}

function fmtThousands(v) {
  if (v === 0) return '0';
  const s = Math.abs(v) >= 1000 ? `${v / 1000}k` : `${v}`;
  return v > 0 ? `+${s}` : s.replace('-', '−');
}

// ------------------------------------------------------------------ colorizer

/** Cheap per-cell hash in [0, 1) for subtle texture. */
function cellNoise(i) {
  let h = Math.imul(i ^ 0x9e3779b9, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

export class Colorizer {
  /** @param {import('./world.js').World} world */
  constructor(world) {
    this.world = world;
    const V = world.count;
    /** Biome id per cell, valid after a Terrain colorize. */
    this.biome = new Uint8Array(V);
    this._noise = new Float32Array(V);
    // Static per-cell climate terms (depend on latitude only).
    this._t0 = new Float32Array(V);    // sea-level temperature, °C
    this._belt = new Float32Array(V);  // latitude moisture belt
    this._seaIce = new Float32Array(V);
    for (let i = 0; i < V; i++) {
      this._noise[i] = cellNoise(i) - 0.5;
      const lat = world.lat[i];
      this._t0[i] = temperatureC(lat, 0);
      this._belt[i] = moistureIndex(lat, 0);
      this._seaIce[i] = seaIceFraction(lat);
    }
    this._moist = new Float32Array(V);
    this._moistVersion = -1;
    this.polarity = null;
    this._srgb = new Float32Array(V * 3);
    this._plateCols = new Float32Array(0);
  }

  /** Magnetic polarity timeline (`createPolarityTimeline` result). */
  setPolarityTimeline(timeline) {
    this.polarity = timeline;
  }

  /**
   * Fill linear-RGB vertex colours (and emissive glow) for a view mode.
   * @param {string} mode view mode id
   * @param {Float32Array} colors out, V*3 linear RGB
   * @param {Float32Array} emissive out, V*3 linear RGB
   * @param {{highlightPlate?: number}} [opts]
   */
  colorize(mode, colors, emissive, opts = {}) {
    const w = this.world;
    const V = w.count;
    const srgb = this._srgb;
    emissive.fill(0);
    if (!w.hasState) {
      srgb.fill(0.2);
    } else {
      switch (mode) {
        case 'elevation': this._elevation(srgb); break;
        case 'plates': this._plates(srgb); break;
        case 'age': this._age(srgb); break;
        case 'crust': this._crust(srgb); break;
        case 'thickness': this._scalar(srgb, THICKNESS, w.thick); break;
        case 'magnetic': this._magnetic(srgb); break;
        case 'activity': this._activity(srgb, emissive); break;
        case 'speed': this._speed(srgb); break;
        default: this._terrain(srgb); break;
      }
    }
    const hl = opts.highlightPlate | 0;
    if (hl > 0 && w.hasState) this._dimOthers(srgb, emissive, hl);
    for (let i = 0; i < V * 3; i++) colors[i] = toLinear(srgb[i]);
  }

  _terrain(out) {
    const w = this.world;
    const { elev, coastKm } = w;
    const sea = w.seaLevel;
    const noise = this._noise;
    const biome = this.biome;
    const t0 = this._t0, seaIce = this._seaIce, moist = this._moist;
    if (this._moistVersion !== w.coastVersion) {
      const belt = this._belt;
      for (let i = 0; i < w.count; i++) moist[i] = belt[i] * Math.exp(-coastKm[i] / 1500);
      this._moistVersion = w.coastVersion;
    }
    const c = [0, 0, 0];
    for (let i = 0; i < w.count; i++) {
      const h = elev[i] - sea;
      const o = i * 3;
      if (h > 0) {
        const T = t0[i] - 6.5 * h;
        const M = moist[i];
        climateColor(T, M, c);
        const rock = smoothstep(2.8, 3.7, h);
        const snow = Math.max(smoothstep(4.5, 5.5, h), smoothstep(-6, -10, T));
        let r = c[0] + (ROCK[0] - c[0]) * rock, g = c[1] + (ROCK[1] - c[1]) * rock, b = c[2] + (ROCK[2] - c[2]) * rock;
        r += (SNOW[0] - r) * snow; g += (SNOW[1] - g) * snow; b += (SNOW[2] - b) * snow;
        const n = 1 + 0.07 * noise[i] * (1 - snow);
        out[o] = r * n; out[o + 1] = g * n; out[o + 2] = b * n;
        biome[i] = classifyBiome(T, M, h);
      } else {
        const lut = OCEAN.lut, k = OCEAN.offset(-h);
        let r = lut[k], g = lut[k + 1], b = lut[k + 2];
        const ice = seaIce[i];
        if (ice > 0) {
          r += (SEA_ICE[0] - r) * ice; g += (SEA_ICE[1] - g) * ice; b += (SEA_ICE[2] - b) * ice;
        }
        out[o] = r; out[o + 1] = g; out[o + 2] = b;
        biome[i] = ice > 0.5 ? BIOME.SEA_ICE : BIOME.OCEAN;
      }
    }
  }

  _elevation(out) {
    const w = this.world;
    const { elev } = w;
    const sea = w.seaLevel;
    const lut = ELEVATION.lut;
    for (let i = 0; i < w.count; i++) {
      let hm = (elev[i] - sea) * 1000;
      if (hm > 0 && hm < 1) hm = 1; // land never takes the sea-level colour
      const k = ELEVATION.offset(hm);
      out[i * 3] = lut[k]; out[i * 3 + 1] = lut[k + 1]; out[i * 3 + 2] = lut[k + 2];
    }
  }

  _scalar(out, scale, values) {
    const lut = scale.lut;
    for (let i = 0; i < this.world.count; i++) {
      const k = scale.offset(values[i]);
      out[i * 3] = lut[k]; out[i * 3 + 1] = lut[k + 1]; out[i * 3 + 2] = lut[k + 2];
    }
  }

  _plateColours() {
    const w = this.world;
    const n = w.plates.length;
    if (this._plateCols.length < n * 6) this._plateCols = new Float32Array(Math.max(n, 32) * 6);
    const cols = this._plateCols;
    const tmp = [0, 0, 0];
    for (let k = 0; k < n; k++) {
      const hue = w.plateHue(w.plates[k].id);
      plateRgb(hue, 'oceanic', tmp); cols.set(tmp, k * 6);
      plateRgb(hue, 'continental', tmp); cols.set(tmp, k * 6 + 3);
    }
    return cols;
  }

  _plates(out) {
    const w = this.world;
    const { owner, felsic } = w;
    const cols = this._plateColours();
    const noise = this._noise;
    for (let i = 0; i < w.count; i++) {
      const k = w.plateIndex(owner[i]);
      const o = i * 3;
      if (k < 0) { out[o] = DIM_GREY[0]; out[o + 1] = DIM_GREY[1]; out[o + 2] = DIM_GREY[2]; continue; }
      const t = continentalWeight(felsic[i]);
      const n = 1 + 0.035 * noise[i];
      for (let c = 0; c < 3; c++) {
        const oc = cols[k * 6 + c], cc = cols[k * 6 + 3 + c];
        out[o + c] = (oc + (cc - oc) * t) * n;
      }
    }
  }

  _age(out) {
    const w = this.world;
    const { age, felsic } = w;
    const lut = AGE.lut;
    for (let i = 0; i < w.count; i++) {
      const k = AGE.offset(age[i]);
      const t = continentalWeight(felsic[i]);
      const o = i * 3;
      for (let c = 0; c < 3; c++) out[o + c] = lut[k + c] + (AGE_CONTINENT[c] - lut[k + c]) * t;
    }
  }

  _crust(out) {
    const w = this.world;
    const { thick, felsic } = w;
    for (let i = 0; i < w.count; i++) {
      const f = felsic[i], th = thick[i];
      let id;
      if (f >= 0.5) {
        id = th > 50 ? 5 : f >= 0.75 ? 4 : 3;
      } else if (f >= 0.15) {
        id = 2;
      } else {
        id = th > 15 ? 1 : 0;
      }
      const rgb = CRUST_RGB[id];
      // Deeper orogenic roots read brighter.
      const s = id === 5 ? 0.8 + 0.25 * smoothstep(50, 72, th) : 1;
      const o = i * 3;
      out[o] = Math.min(1, rgb[0] * s); out[o + 1] = Math.min(1, rgb[1] * s); out[o + 2] = Math.min(1, rgb[2] * s);
    }
  }

  _magnetic(out) {
    const w = this.world;
    const { age, felsic } = w;
    const tl = this.polarity;
    const time = w.time;
    for (let i = 0; i < w.count; i++) {
      const t = continentalWeight(felsic[i]);
      const o = i * 3;
      const pol = tl ? tl.polarityAt(time - age[i]) : 1;
      const base = pol > 0 ? MAG_NORMAL : MAG_REVERSED;
      for (let c = 0; c < 3; c++) out[o + c] = base[c] + (MAG_CONTINENT[c] - base[c]) * t;
    }
  }

  _activity(out, emissive) {
    const w = this.world;
    const { elev, glow } = w;
    const sea = w.seaLevel;
    const V = w.count;
    for (let i = 0; i < V; i++) {
      const h = elev[i] - sea;
      const o = i * 3;
      if (h > 0) {
        const s = Math.min(1, h / 4);
        out[o] = 0.25 + 0.17 * s; out[o + 1] = 0.27 + 0.15 * s; out[o + 2] = 0.3 + 0.12 * s;
      } else {
        const s = Math.min(1, -h / 6);
        out[o] = 0.075 - 0.03 * s; out[o + 1] = 0.11 - 0.04 * s; out[o + 2] = 0.18 - 0.06 * s;
      }
    }
    for (let c = 0; c < glow.length; c++) {
      const g = glow[c];
      const rgb = ACTIVITY_RGB[c];
      const lr = toLinear(rgb[0]), lg = toLinear(rgb[1]), lb = toLinear(rgb[2]);
      for (let i = 0; i < V; i++) {
        const v = g[i];
        if (v <= 0) continue;
        const o = i * 3;
        const e = v * 1.1;
        emissive[o] += lr * e; emissive[o + 1] += lg * e; emissive[o + 2] += lb * e;
        out[o] += (rgb[0] - out[o]) * v * 0.6;
        out[o + 1] += (rgb[1] - out[o + 1]) * v * 0.6;
        out[o + 2] += (rgb[2] - out[o + 2]) * v * 0.6;
      }
    }
  }

  _speed(out) {
    const w = this.world;
    const { owner, felsic } = w;
    const pos = w.grid.pos;
    const omega = w.omegaTable;
    const lut = SPEED.lut;
    const R = 6371 / 10; // unit-sphere speed (rad/Myr) -> cm/yr
    for (let i = 0; i < w.count; i++) {
      const k = w.plateIndex(owner[i]);
      const o = i * 3;
      if (k < 0) { out[o] = DIM_GREY[0]; out[o + 1] = DIM_GREY[1]; out[o + 2] = DIM_GREY[2]; continue; }
      const x = pos[o], y = pos[o + 1], z = pos[o + 2];
      const wx = omega[k * 3], wy = omega[k * 3 + 1], wz = omega[k * 3 + 2];
      const vx = wy * z - wz * y, vy = wz * x - wx * z, vz = wx * y - wy * x;
      const v = Math.sqrt(vx * vx + vy * vy + vz * vz) * R;
      const j = SPEED.offset(v);
      const lift = 0.1 * continentalWeight(felsic[i]);
      out[o] = lut[j] + (1 - lut[j]) * lift;
      out[o + 1] = lut[j + 1] + (1 - lut[j + 1]) * lift;
      out[o + 2] = lut[j + 2] + (1 - lut[j + 2]) * lift;
    }
  }

  _dimOthers(out, emissive, plateId) {
    const owner = this.world.owner;
    for (let i = 0; i < this.world.count; i++) {
      const o = i * 3;
      if (owner[i] === plateId) {
        out[o] = Math.min(1, out[o] * 1.08 + 0.03);
        out[o + 1] = Math.min(1, out[o + 1] * 1.08 + 0.03);
        out[o + 2] = Math.min(1, out[o + 2] * 1.08 + 0.03);
        continue;
      }
      const l = 0.3 * out[o] + 0.59 * out[o + 1] + 0.11 * out[o + 2];
      out[o] = (out[o] * 0.35 + l * 0.65) * 0.45;
      out[o + 1] = (out[o + 1] * 0.35 + l * 0.65) * 0.45;
      out[o + 2] = (out[o + 2] * 0.35 + l * 0.65) * 0.5;
      emissive[o] *= 0.3; emissive[o + 1] *= 0.3; emissive[o + 2] *= 0.3;
    }
  }
}

/** Human-readable biome name for an id. */
export function biomeName(id) {
  return BIOMES[id]?.name ?? '';
}
