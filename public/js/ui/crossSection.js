// Cross-section panel (SPEC §5.7, owner PANELS): a vertical profile through the crust, the
// lithosphere and the upper mantle along the minor great-circle arc between two points A and B.
//
// Interpretation notes (SPEC §4.3 / §5.7):
//  * update() copies everything it needs out of the state synchronously: the host hands the state's
//    typed arrays back to the worker ("recycle") after use, so they are never read later. The last
//    state is also kept by reference so that setPath() can resample at once while the simulation is
//    paused; if its buffers were already recycled the panel waits for the next update().
//  * Activity flags are mirrored from SPEC §3.2 instead of importing the simulation module.
//  * If a state's cell count differs from the grid given to the constructor (the world was rebuilt
//    at another resolution without recreating the panel) the panel builds a matching grid itself.
//  * Layer colours (sky, sea, crust, mantle, slabs, plumes) are a fixed natural palette painted on the
//    canvas; all chrome (text, axes, boundary markers, readout) follows the theme variables (§5.2).
//  * Elevations are relative to state.seaLevel. Moho = surface − thick; the base of the lithosphere
//    (LAB) = surface − lithosphereThickness(felsic, age), never shallower than the Moho + 3 km.
//  * Plate boundaries on the path: owner changes closer than ~1.25 grid cells are one crossing (cell
//    outlines are jagged), and their type is a vote over the state's per-cell `boundary` codes (the
//    simulation's own classification, as on the globe), with classifyBoundary as the fallback.
//  * Slabs are drawn at convergent crossings of the path whose downgoing column is oceanic (or, for
//    continent–continent collision, as a short underthrust root). Polarity is judged over a ~300 km
//    margin zone on each side: TRENCH activity marks the subducting side; else a side carrying
//    continental crust overrides; else the simulation's rule applies (higher subductionScore of the
//    zone-averaged column sinks). The dip steepens from ~12° at the trench to 30–48° at depth (older
//    slabs dip more steeply) and is shown as an apparent dip when the path crosses the convergence
//    direction obliquely. On very long paths (strong vertical exaggeration) a slab keeps a minimum
//    on-screen width so its dip direction stays legible.
//  * The base of the lithosphere is smoothed over ±0.75 grid cells (it is a thermal transition).

import { EARTH_RADIUS_KM, createGrid, vecToLatLon } from '../sim/grid.js';
import { BOUNDARY, classifyBoundary } from '../sim/kinematics.js';
import { crustKind, lithosphereThickness, subductionScore } from '../sim/crust.js';

const N = 512;                    // samples along the arc
const LAST = N - 1;
const MIN_FRAME_MS = 1000 / 15;   // data-driven redraws are capped at 15 fps
const HOTSPOT_RANGE_KM = 250;     // plumes are drawn for hotspots this close to the path
const RIDGE_AGE_MYR = 4;          // oceanic crust younger than this marks a spreading axis
const MIN_UNDERTHRUST_KM_MYR = 15; // continental collisions slower than this get no underthrust root
const MAX_FEATURES = 96;          // boundary crossings / hotspots kept per profile
const SLAB_STEP_KM = 4;
const SLAB_MAX_PTS = 200;
const TAU = Math.PI * 2;
const RAD = Math.PI / 180;

// Activity flags (SPEC §3.2, ACTIVITY in tectonics.js).
const ACT_ARC = 1, ACT_TRENCH = 2, ACT_HOTSPOT = 16;

// Piecewise depth axis, km relative to sea level: +10…0 km takes 15 % of the plot height,
// 0…−15 km 25 %, −15…−80 km 30 % and −80…−250 km 30 %.
const BAND_EDGES = [10, 0, -15, -80, -250];
const BAND_SHARES = [0.15, 0.25, 0.30, 0.30];
const DEPTH_TICKS = [10, 5, 0, -5, -10, -15, -40, -80, -150, -250];
const MAJOR_TICKS = [10, 0, -15, -80, -250];

// Canvas layout (CSS px).
const PAD_LEFT = 48, PAD_RIGHT = 14, PAD_TOP = 27, PAD_BOTTOM = 22;
const STRIP_TOP = 3, STRIP_H = 16;

// Layers a drawn feature obstructs, for placing the layer names (see _placeLayerLabel).
const BLOCKS_LITHO = 1, BLOCKS_ASTHENO = 2, BLOCKS_BOTTOM = 4;

const NO_DASH = [];
const LAB_DASH = [3, 3];
const FAULT_DASH = [3, 2];
const BOUNDARY_DASH = [2, 3];

// ----------------------------------------------------------------------------- palette

const THEME_VARS = {
  text: ['--text', '#e2e8f0'],
  textDim: ['--text-dim', '#94a3b8'],
  textFaint: ['--text-faint', '#64748b'],
  border: ['--border', 'rgba(148,163,184,.16)'],
  accent: ['--accent', '#38bdf8'],
  bg: ['--bg', '#070b14'],
  panelSolid: ['--panel-solid', '#0d1321'],
  convergent: ['--convergent', '#f43f5e'],
  divergent: ['--divergent', '#22d3ee'],
  transform: ['--transform', '#a3e635'],
  fontUi: ['--font-ui', 'system-ui, sans-serif'],
  fontMono: ['--font-mono', 'ui-monospace, Consolas, monospace'],
};

// Natural colours of the section (geological data colours, not UI chrome).
const GEO = {
  sky: ['#060d1a', '#0b182b', '#163150'],
  water: ['rgba(40,116,172,0.94)', 'rgba(20,70,122,0.97)', 'rgb(9,34,70)'],
  mantle: ['rgb(66,31,22)', 'rgb(98,43,25)', 'rgb(128,52,24)', 'rgb(156,62,24)'],
  litho: ['rgb(88,102,80)', 'rgb(80,90,70)', 'rgb(94,80,62)'],
  slab: ['rgba(128,156,184,0.97)', 'rgba(106,132,160,0.95)', 'rgba(96,120,148,0.6)', 'rgba(96,120,148,0)'],
  slabCrust: ['rgb(64,90,98)', 'rgb(84,122,100)', 'rgba(84,122,100,0.55)', 'rgba(84,122,100,0)'],
  underthrust: ['rgba(110,108,90,0.95)', 'rgba(104,98,82,0.8)', 'rgba(104,98,82,0)'],
  surface: 'rgba(232,236,242,0.78)',
  moho: 'rgba(255,255,255,0.30)',
  lab: 'rgba(255,196,150,0.42)',
  seaSurface: 'rgba(125,211,252,0.85)',
  snow: 'rgba(244,247,250,0.92)',
  quake: 'rgba(253,230,138,0.88)',
  magma: 'rgb(251,146,60)',
  magmaGlow: 'rgba(251,146,60,0.35)',
  interface: 'rgba(214,228,242,0.55)',
  flow: 'rgba(255,224,190,0.5)',
  oceanicUpper: [62, 86, 96],
  oceanicLower: [44, 62, 72],
  continentalUpper: [198, 162, 118],
  continentalLower: [146, 111, 84],
};

const CRUST_LEVELS = 48;
const CRUST_UPPER = buildRamp(GEO.oceanicUpper, GEO.continentalUpper, CRUST_LEVELS);
const CRUST_LOWER = buildRamp(GEO.oceanicLower, GEO.continentalLower, CRUST_LEVELS);

const LEGEND = [
  ['Continental crust', rgbString(GEO.continentalUpper)],
  ['Oceanic crust', rgbString(GEO.oceanicUpper)],
  ['Lithospheric mantle', GEO.litho[0]],
  ['Asthenosphere', GEO.mantle[2]],
  ['Subducting slab', GEO.slab[0]],
  ['Plume / upwelling', GEO.magma],
];

const EMPTY_ICON = `<svg viewBox="0 0 120 52" fill="none" stroke="currentColor" stroke-width="1.5"
  stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M10 7h100" stroke-dasharray="2 4" opacity=".7"/>
  <circle cx="10" cy="7" r="4" fill="currentColor" stroke="none"/>
  <circle cx="110" cy="7" r="4" fill="currentColor" stroke="none"/>
  <path d="M4 24c10-4 18-8 28-5s14 9 24 9 16-10 28-11 20 4 32 2"/>
  <path d="M4 33c14-1 26 2 40 2s30-4 44-3 18 2 28 1" opacity=".55"/>
  <path d="M4 45c22 2 46-2 70 0s30 1 42-1" stroke-dasharray="3 4" opacity=".45"/>
</svg>`;

// ----------------------------------------------------------------------------- helpers

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const finiteOr = (v, fallback) => (Number.isFinite(v) ? v : fallback);
const smoothstep = (t) => { const x = clamp(t, 0, 1); return x * x * (3 - 2 * x); };
const MINUS = '−';

function rgbString(c) {
  return `rgb(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])})`;
}

function buildRamp(from, to, n) {
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    out[i] = rgbString([from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t, from[2] + (to[2] - from[2]) * t]);
  }
  return out;
}

const crustLevel = (felsic) => Math.round(clamp(felsic, 0, 1) * (CRUST_LEVELS - 1));

function fmtInt(v) {
  return Math.round(v).toLocaleString('en-US').replace('-', MINUS);
}

function fmtSignedInt(v) {
  const r = Math.round(v);
  if (r === 0) return '0';
  return (r > 0 ? '+' : MINUS) + Math.abs(r).toLocaleString('en-US');
}

function fmtLatLon(lat, lon) {
  return `${Math.abs(lat).toFixed(1)}°${lat >= 0 ? 'N' : 'S'} ${Math.abs(lon).toFixed(1)}°${lon >= 0 ? 'E' : 'W'}`;
}

function fmtAge(age) {
  if (age >= 1000) return `${(age / 1000).toFixed(2)} Gyr`;
  return `${age.toFixed(age >= 100 ? 0 : 1)} Myr`;
}

function fmtFactor(v) {
  if (!Number.isFinite(v) || v <= 0) return '—';
  if (v >= 10) return `×${Math.round(v)}`;
  if (v >= 1) return `×${v.toFixed(1)}`;
  return `×${v.toPrecision(2)}`;
}

function niceStep(raw) {
  const p = 10 ** Math.floor(Math.log10(raw));
  const f = raw / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
}

function hash01(n) {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return s - Math.floor(s);
}

const isVec3 = (v) => v != null && v.length >= 3 && Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]);

/** Typed array of exactly `n` elements (recycled/detached buffers have length 0), else null. */
const arrayOf = (a, n) => (a != null && a.length === n ? a : null);

function usableState(state, grid) {
  if (!state || !grid) return false;
  const n = grid.count;
  return !!(arrayOf(state.owner, n) && arrayOf(state.elev, n) && arrayOf(state.thick, n)
    && arrayOf(state.felsic, n) && arrayOf(state.age, n));
}

function det3(ax, ay, az, bx, by, bz, cx, cy, cz) {
  return ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
}

function hueToHex(hue) {
  const h = ((hue % 1) + 1) % 1, s = 0.55, l = 0.55;
  const a = s * Math.min(l, 1 - l);
  const channel = (n) => {
    const k = (n + h * 12) % 12;
    const v = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(v * 255).toString(16).padStart(2, '0');
  };
  return `#${channel(0)}${channel(8)}${channel(4)}`;
}

function isLightColor(color) {
  const m = /^#([0-9a-f]{6})$/i.exec(color);
  if (!m) return false;
  const v = parseInt(m[1], 16);
  return 0.2126 * ((v >> 16) & 255) + 0.7152 * ((v >> 8) & 255) + 0.0722 * (v & 255) > 150;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function readTheme(node) {
  const cs = getComputedStyle(node);
  const theme = {};
  for (const key of Object.keys(THEME_VARS)) {
    const [name, fallback] = THEME_VARS[key];
    theme[key] = cs.getPropertyValue(name).trim() || fallback;
  }
  return theme;
}

/** Path through the points (xs[i], ys[i]) for i in [i0, i1]. */
function polyline(ctx, xs, ys, i0 = 0, i1 = LAST) {
  ctx.beginPath();
  ctx.moveTo(xs[i0], ys[i0]);
  for (let i = i0 + 1; i <= i1; i++) ctx.lineTo(xs[i], ys[i]);
}

/** Closed band between the curves top[] and bottom[]. */
function band(ctx, xs, top, bottom) {
  ctx.beginPath();
  ctx.moveTo(xs[0], top[0]);
  for (let i = 1; i < N; i++) ctx.lineTo(xs[i], top[i]);
  for (let i = LAST; i >= 0; i--) ctx.lineTo(xs[i], bottom[i]);
  ctx.closePath();
}

function addCrustStops(gradient, felsic, ramp) {
  let prev = -1;
  for (let i = 0; i < N; i++) {
    const q = crustLevel(felsic[i]);
    const next = i < LAST ? crustLevel(felsic[i + 1]) : -1;
    if (q !== prev || q !== next) gradient.addColorStop(i / LAST, ramp[q]);
    prev = q;
  }
}

// ----------------------------------------------------------------------------- panel

/**
 * Crust / lithosphere / mantle profile along a great-circle path, with an interactive readout.
 */
export class CrossSectionPanel {
  /**
   * @param {HTMLElement} container element to render into; the panel fills it.
   * @param {{grid?: object, onHover?: (point: number[]|null) => void}} [options]
   *   grid: the world's geodesic grid (grid.js). onHover receives the unit vector under the cursor
   *   ([x, y, z]) whenever it moves to another sample, and null when the cursor leaves the profile.
   */
  constructor(container, { grid = null, onHover = null } = {}) {
    if (!container || typeof container.appendChild !== 'function') {
      throw new TypeError('CrossSectionPanel needs a container element');
    }
    this._container = container;
    this._grid = grid;
    this._onHover = typeof onHover === 'function' ? onHover : null;
    this._visible = true;
    this._destroyed = false;

    // Path geometry (fixed in world space).
    this._points = null;
    this._a = new Float64Array(3);
    this._b = new Float64Array(3);
    this._u = new Float64Array(3);   // unit tangent at A pointing along the arc
    this._n = new Float64Array(3);   // normal of the great circle (a × u)
    this._theta = 0;
    this._totalKm = 0;
    this._near = new Int32Array(N);
    this._triIdx = new Int32Array(N * 3);
    this._triW = new Float32Array(N * 3);
    this._sampledGrid = null;
    this._flagSpan = 1;
    this._labSmooth = 1;
    this._zoneSpan = 1;
    this._sideL = { thick: 0, felsic: 0, age: 0, maxFelsic: 0, trench: false };
    this._sideR = { thick: 0, felsic: 0, age: 0, maxFelsic: 0, trench: false };
    this._scratch = new Float32Array(N);

    // Profile copied out of the latest usable state.
    this._hasProfile = false;
    this._surf = new Float32Array(N);
    this._thick = new Float32Array(N);
    this._felsic = new Float32Array(N);
    this._age = new Float32Array(N);
    this._moho = new Float32Array(N);
    this._lab = new Float32Array(N);
    this._owner = new Int16Array(N);
    this._act = new Uint8Array(N);
    this._state = null;
    this._plateInfo = null;
    this._plates = new Map();
    this._hueColors = new Map();

    // Plate-boundary crossings along the path.
    this._nCross = 0;
    this._crossKm = new Float32Array(MAX_FEATURES);
    this._crossIdx = new Int32Array(MAX_FEATURES);
    this._crossType = new Uint8Array(MAX_FEATURES);
    this._crossRate = new Float32Array(MAX_FEATURES);   // relative plate speed, km/Myr
    this._slabDir = new Int8Array(MAX_FEATURES);        // +1 slab descends towards B, −1 towards A, 0 none
    this._slabKind = new Uint8Array(MAX_FEATURES);      // 1 oceanic subduction, 2 continental collision
    this._slabTopKm = new Float32Array(MAX_FEATURES);
    this._slabThick = new Float32Array(MAX_FEATURES);
    this._slabCrust = new Float32Array(MAX_FEATURES);
    this._slabDip = new Float32Array(MAX_FEATURES);
    this._slabStretch = new Float32Array(MAX_FEATURES);
    this._arcKm = new Float32Array(MAX_FEATURES);

    // Spreading axes (divergent crossings and zero-age oceanic crust).
    this._nRidge = 0;
    this._ridgeKm = new Float32Array(MAX_FEATURES);

    // Hotspots within range of the path.
    this._nHot = 0;
    this._hotKm = new Float32Array(MAX_FEATURES);
    this._hotDist = new Float32Array(MAX_FEATURES);
    this._hotStrength = new Float32Array(MAX_FEATURES);
    this._hotNames = [];

    // Scratch for slab tracing and per-draw screen coordinates.
    this._sx = new Float32Array(SLAB_MAX_PTS);
    this._sz = new Float32Array(SLAB_MAX_PTS);
    this._ssec = new Float32Array(SLAB_MAX_PTS);
    this._xs = new Float32Array(N);
    this._ySurf = new Float32Array(N);
    this._yMid = new Float32Array(N);
    this._yMoho = new Float32Array(N);
    this._yLab = new Float32Array(N);

    // Layout and drawing state.
    this._cssW = 0;
    this._cssH = 0;
    this._dpr = 1;
    this._plot = { x0: 0, y0: 0, x1: 0, y1: 0, w: 0, h: 0 };
    this._plotOk = false;
    this._bandY = new Float32Array(BAND_EDGES.length);
    this._grad = null;
    this._theme = null;
    this._fonts = null;
    this._textWidths = new Map();
    this._lightColors = new Map();
    this._featureSpans = new Float32Array(MAX_FEATURES * 9);   // (x0, x1, layer mask) triples
    this._nFeatureSpans = 0;
    this._raf = 0;
    this._overlayRaf = 0;
    this._dirty = true;
    this._urgent = false;
    this._lastFrame = -Infinity;
    this._hover = -1;
    this._emptyMode = '';

    this._onFrame = this._onFrame.bind(this);
    this._onOverlayFrame = this._onOverlayFrame.bind(this);
    this._onPointerMove = this._onPointerMove.bind(this);
    this._onPointerLeave = this._onPointerLeave.bind(this);
    this._onKeyDown = this._onKeyDown.bind(this);
    this._onFocus = this._onFocus.bind(this);
    this._onBlur = this._onBlur.bind(this);
    this._onDprChange = this._onDprChange.bind(this);

    this._buildDom();
    this._theme = readTheme(this._root);
    this._fonts = this._makeFonts();
    this._ro = new ResizeObserver((entries) => {
      const box = entries[entries.length - 1].contentRect;
      this._resize(box.width, box.height);
    });
    this._ro.observe(this._body);
    this._watchDpr();
    this._syncEmptyState();
  }

  // --------------------------------------------------------------------------- public API

  /**
   * Set the section path. Samples the minor great-circle arc from a to b (512 samples).
   * @param {number[]|null} a unit vector [x, y, z] of point A, or null to clear the path
   * @param {number[]|null} b unit vector [x, y, z] of point B
   */
  setPath(a, b) {
    if (this._destroyed) return;
    this._setHover(-1);
    this._hasProfile = false;
    this._sampledGrid = null;
    if (!this._computeArc(a, b)) this._points = null;
    this._updateHeader();
    const state = this._state;
    if (this._points && usableState(state, this._grid) && this._prepareSampling()) this._extract(state);
    this._invalidate(true);
  }

  /** @returns {Float32Array|null} the 512 sampled unit vectors (x, y, z interleaved), or null. Read-only. */
  getPathPoints() {
    return this._points;
  }

  /**
   * Feed a new simulation state. The profile is sampled immediately; redraws are capped at 15 fps.
   * @param {object} state worker state snapshot (SPEC §4.3)
   * @param {Map<number, {name: string, color: string}>} [plateInfo] display name and colour per plate id
   */
  update(state, plateInfo) {
    if (this._destroyed || !state || typeof state !== 'object') return;
    this._ensureGrid(state);
    if (!usableState(state, this._grid)) return;
    this._state = state;
    this._plateInfo = plateInfo || null;
    if (this._points && this._prepareSampling()) this._extract(state);
    this._invalidate(false);
  }

  /** Skip all drawing while hidden (data keeps being sampled so the panel is current when shown). */
  setVisible(visible) {
    if (this._destroyed) return;
    const v = !!visible;
    if (v === this._visible) return;
    this._visible = v;
    if (v) {
      this._invalidate(true);
    } else {
      cancelAnimationFrame(this._raf);
      this._raf = 0;
      this._setHover(-1);
    }
  }

  /** Remove the panel from its container and release observers and listeners. */
  destroy() {
    if (this._destroyed) return;
    if (this._hover >= 0 && this._onHover) this._onHover(null);
    this._destroyed = true;
    cancelAnimationFrame(this._raf);
    cancelAnimationFrame(this._overlayRaf);
    this._raf = 0;
    this._overlayRaf = 0;
    this._ro.disconnect();
    if (this._mq) this._mq.removeEventListener('change', this._onDprChange);
    const o = this._overlay;
    o.removeEventListener('pointermove', this._onPointerMove);
    o.removeEventListener('pointerdown', this._onPointerMove);
    o.removeEventListener('pointerleave', this._onPointerLeave);
    o.removeEventListener('keydown', this._onKeyDown);
    o.removeEventListener('focus', this._onFocus);
    o.removeEventListener('blur', this._onBlur);
    this._root.remove();
    this._state = null;
    this._plateInfo = null;
    this._plates.clear();
    this._points = null;
    this._grid = null;
    this._onHover = null;
  }

  // --------------------------------------------------------------------------- DOM

  _buildDom() {
    const root = el('div', 'xsec');
    const head = el('div', 'xsec-head');
    const route = el('div', 'xsec-route');
    this._coordA = el('span', 'xsec-coord');
    this._coordB = el('span', 'xsec-coord');
    this._len = el('span', 'xsec-len');
    this._ve = el('span', 'xsec-ve');
    this._veText = '';
    route.append(el('span', 'xsec-pin', 'A'), this._coordA, el('span', 'xsec-arrow', '→'),
      el('span', 'xsec-pin', 'B'), this._coordB, this._len, this._ve);
    const legend = el('ul', 'xsec-legend');
    legend.setAttribute('aria-label', 'Legend');
    for (const [label, color] of LEGEND) {
      const item = el('li');
      const swatch = el('i');
      swatch.style.background = color;
      item.append(swatch, label);
      legend.append(item);
    }
    head.append(route, legend);

    const body = el('div', 'xsec-body');
    this._canvas = el('canvas', 'xsec-canvas');
    this._canvas.setAttribute('aria-hidden', 'true');
    this._overlay = el('canvas', 'xsec-overlay');
    this._overlay.tabIndex = 0;
    this._overlay.setAttribute('role', 'img');
    this._overlay.setAttribute('aria-label', 'Cross-section (no path selected)');
    this._ctx = this._canvas.getContext('2d');
    this._octx = this._overlay.getContext('2d');

    const ro = el('div', 'xsec-readout');
    ro.hidden = true;
    this._roDist = el('div', 'xsec-ro-dist');
    const elev = el('div', 'xsec-ro-elev');
    this._roElev = el('strong');
    this._roElevNote = el('span');
    elev.append(this._roElev, this._roElevNote);
    const grid = el('dl', 'xsec-ro-grid');
    const row = (label) => {
      const dd = el('dd');
      grid.append(el('dt', null, label), dd);
      return dd;
    };
    this._roKind = row('Crust');
    this._roThick = row('Thickness');
    this._roLitho = row('Lithosphere');
    this._roAge = row('Age');
    const plateCell = row('Plate');
    this._roSwatch = el('i', 'xsec-swatch');
    this._roPlate = el('span');
    plateCell.append(this._roSwatch, this._roPlate);
    ro.append(this._roDist, elev, grid);
    this._readout = ro;

    const empty = el('div', 'xsec-empty');
    empty.innerHTML = EMPTY_ICON;   // static, trusted markup
    this._emptyTitle = el('p', 'xsec-empty-title');
    this._emptySub = el('p', 'xsec-empty-sub');
    empty.append(this._emptyTitle, this._emptySub);
    this._empty = empty;

    body.append(this._canvas, this._overlay, ro, empty);
    root.append(head, body);
    this._root = root;
    this._body = body;
    this._route = route;
    this._container.append(root);

    const o = this._overlay;
    o.addEventListener('pointermove', this._onPointerMove);
    o.addEventListener('pointerdown', this._onPointerMove);
    o.addEventListener('pointerleave', this._onPointerLeave);
    o.addEventListener('keydown', this._onKeyDown);
    o.addEventListener('focus', this._onFocus);
    o.addEventListener('blur', this._onBlur);
  }

  _syncEmptyState() {
    const mode = !this._points ? 'nopath' : this._hasProfile ? '' : 'waiting';
    if (mode === this._emptyMode) return;
    this._emptyMode = mode;
    this._empty.hidden = mode === '';
    this._route.hidden = !this._points;
    this._root.classList.toggle('is-empty', mode === 'nopath');
    if (mode === 'nopath') {
      this._emptyTitle.replaceChildren('Pick two points with the Cross-section tool (', el('kbd', null, 'C'), ')');
      this._emptySub.textContent = 'The profile shows crust, lithosphere and mantle along the great-circle path between them.';
    } else if (mode === 'waiting') {
      this._emptyTitle.textContent = 'Sampling the crust along A → B';
      this._emptySub.textContent = 'Waiting for the next simulation state…';
    }
  }

  _updateHeader() {
    if (!this._points) {
      this._overlay.setAttribute('aria-label', 'Cross-section (no path selected)');
      return;
    }
    const a = vecToLatLon(this._a[0], this._a[1], this._a[2]);
    const b = vecToLatLon(this._b[0], this._b[1], this._b[2]);
    this._coordA.textContent = fmtLatLon(a.lat, a.lon);
    this._coordB.textContent = fmtLatLon(b.lat, b.lon);
    this._len.textContent = `${fmtInt(this._totalKm)} km`;
    this._overlay.setAttribute('aria-label',
      `Cross-section from ${fmtLatLon(a.lat, a.lon)} to ${fmtLatLon(b.lat, b.lon)}, ${fmtInt(this._totalKm)} km. `
      + 'Use the arrow keys to inspect the profile.');
  }

  // --------------------------------------------------------------------------- sampling

  /** Compute the minor arc a → b. Returns false for invalid or coincident points. */
  _computeArc(a, b) {
    if (!isVec3(a) || !isVec3(b)) return false;
    const la = Math.hypot(a[0], a[1], a[2]);
    const lb = Math.hypot(b[0], b[1], b[2]);
    if (!(la > 1e-12) || !(lb > 1e-12)) return false;
    const A = this._a, B = this._b, U = this._u, Nn = this._n;
    for (let k = 0; k < 3; k++) { A[k] = a[k] / la; B[k] = b[k] / lb; }
    const dot = clamp(A[0] * B[0] + A[1] * B[1] + A[2] * B[2], -1, 1);
    const cx = A[1] * B[2] - A[2] * B[1], cy = A[2] * B[0] - A[0] * B[2], cz = A[0] * B[1] - A[1] * B[0];
    const theta = Math.atan2(Math.hypot(cx, cy, cz), dot);
    if (!(theta > 1e-6)) return false;
    // Unit tangent at A towards B. For (near-)antipodal points every great circle is a shortest
    // path; pick the deterministic one through the north pole (or through lon 0 at a pole).
    let ux = B[0] - dot * A[0], uy = B[1] - dot * A[1], uz = B[2] - dot * A[2];
    let ul = Math.hypot(ux, uy, uz);
    if (ul < 1e-9) {
      const polar = Math.abs(A[1]) > 0.99;
      const rx = polar ? 1 : 0, ry = polar ? 0 : 1;
      const d = rx * A[0] + ry * A[1];
      ux = rx - d * A[0]; uy = ry - d * A[1]; uz = -d * A[2];
      ul = Math.hypot(ux, uy, uz);
    }
    U[0] = ux / ul; U[1] = uy / ul; U[2] = uz / ul;
    Nn[0] = A[1] * U[2] - A[2] * U[1];
    Nn[1] = A[2] * U[0] - A[0] * U[2];
    Nn[2] = A[0] * U[1] - A[1] * U[0];
    this._theta = theta;
    this._totalKm = theta * EARTH_RADIUS_KM;
    const pts = new Float32Array(N * 3);
    for (let i = 0; i < N; i++) {
      const t = (i / LAST) * theta;
      const c = Math.cos(t), s = Math.sin(t);
      pts[i * 3] = c * A[0] + s * U[0];
      pts[i * 3 + 1] = c * A[1] + s * U[1];
      pts[i * 3 + 2] = c * A[2] + s * U[2];
    }
    this._points = pts;
    return true;
  }

  /** Make sure this._grid matches the state's resolution (builds a grid if the level changed). */
  _ensureGrid(state) {
    const count = state.count;
    if (!Number.isInteger(count) || (this._grid && this._grid.count === count)) return;
    let level = state.level;
    if (!Number.isInteger(level)) level = Math.round(Math.log((count - 2) / 10) / Math.log(4));
    if (!(level >= 0 && level <= 8)) return;
    const grid = createGrid(level);
    if (grid.count !== count) return;
    this._grid = grid;
    this._sampledGrid = null;
  }

  /** Nearest cell and interpolation triangle for every sample (once per path and grid). */
  _prepareSampling() {
    const g = this._grid;
    if (!g || !this._points) return false;
    if (this._sampledGrid === g) return true;
    const pts = this._points;
    let hint = -1;
    for (let i = 0; i < N; i++) {
      const x = pts[i * 3], y = pts[i * 3 + 1], z = pts[i * 3 + 2];
      const c = g.nearest(x, y, z, hint);
      hint = c;
      this._near[i] = c;
      this._fanWeights(i, c, x, y, z);
    }
    this._sampledGrid = g;
    // Activity flags are looked up within ~1.5 cells of a boundary crossing; the base of the
    // lithosphere is smoothed over ±0.75 cells.
    const cellsPerSample = Math.max(this._totalKm / LAST, 1e-6) / g.meanSpacingKm;
    this._flagSpan = clamp(Math.round(1.5 / cellsPerSample), 1, 48);
    this._labSmooth = clamp(Math.round(0.75 / cellsPerSample), 1, 40);
    const zoneCells = Math.max(1.5, 300 / g.meanSpacingKm);
    this._zoneSpan = clamp(Math.round(zoneCells / cellsPerSample), 1, 120);
    return true;
  }

  /**
   * Barycentric weights of sample point p in the triangle of cell c's fan that contains it
   * (gnomonic projection: weights are ratios of triple products), falling back to c alone.
   */
  _fanWeights(i, c, px, py, pz) {
    const g = this._grid, pos = g.pos, off = g.nbrOffset, list = g.nbrList;
    const T = this._triIdx, W = this._triW, o = i * 3;
    const cx = pos[c * 3], cy = pos[c * 3 + 1], cz = pos[c * 3 + 2];
    const k0 = off[c], deg = off[c + 1] - k0;
    for (let k = 0; k < deg; k++) {
      const j1 = list[k0 + k], j2 = list[k0 + ((k + 1) % deg)];
      const ax = pos[j1 * 3], ay = pos[j1 * 3 + 1], az = pos[j1 * 3 + 2];
      const bx = pos[j2 * 3], by = pos[j2 * 3 + 1], bz = pos[j2 * 3 + 2];
      const d = det3(cx, cy, cz, ax, ay, az, bx, by, bz);
      if (d === 0) continue;
      const wc = det3(px, py, pz, ax, ay, az, bx, by, bz) / d;
      const wa = det3(cx, cy, cz, px, py, pz, bx, by, bz) / d;
      const wb = det3(cx, cy, cz, ax, ay, az, px, py, pz) / d;
      if (wc >= -1e-6 && wa >= -1e-6 && wb >= -1e-6) {
        const sc = Math.max(0, wc), sa = Math.max(0, wa), sb = Math.max(0, wb);
        const s = sc + sa + sb;
        if (s > 0) {
          T[o] = c; T[o + 1] = j1; T[o + 2] = j2;
          W[o] = sc / s; W[o + 1] = sa / s; W[o + 2] = sb / s;
          return;
        }
      }
    }
    T[o] = c; T[o + 1] = c; T[o + 2] = c;
    W[o] = 1; W[o + 1] = 0; W[o + 2] = 0;
  }

  /** Copy the profile along the path out of the state (must run synchronously in update()). */
  _extract(state) {
    const n = this._grid.count;
    const { owner, elev, thick, felsic, age } = state;
    const activity = arrayOf(state.activity, n);
    const sea = finiteOr(state.seaLevel, 0);
    this._indexPlates(state.plates);
    const T = this._triIdx, W = this._triW;
    for (let i = 0; i < N; i++) {
      const o = i * 3;
      const c0 = T[o], c1 = T[o + 1], c2 = T[o + 2];
      const w0 = W[o], w1 = W[o + 1], w2 = W[o + 2];
      const surf = finiteOr(w0 * elev[c0] + w1 * elev[c1] + w2 * elev[c2], 0) - sea;
      const th = clamp(finiteOr(w0 * thick[c0] + w1 * thick[c1] + w2 * thick[c2], 0), 0, 120);
      const f = clamp(finiteOr(w0 * felsic[c0] + w1 * felsic[c1] + w2 * felsic[c2], 0), 0, 1);
      const ag = Math.max(0, finiteOr(w0 * age[c0] + w1 * age[c1] + w2 * age[c2], 0));
      this._surf[i] = surf;
      this._thick[i] = th;
      this._felsic[i] = f;
      this._age[i] = ag;
      this._moho[i] = surf - th;
      this._lab[i] = surf - Math.max(lithosphereThickness(f, ag), th + 3);
      const c = this._near[i];
      this._owner[i] = owner[c];
      this._act[i] = activity ? activity[c] : 0;
    }
    this._smoothLab();
    this._findCrossings(state, arrayOf(state.boundary, n));
    this._findRidges();
    this._findHotspots(state.hotspots);
    this._hasProfile = true;
  }

  /**
   * Spreading axes: divergent crossings plus the youngest point of every stretch of oceanic crust
   * younger than RIDGE_AGE_MYR (catches ridge segments met at a transform offset or within a plate).
   */
  _findRidges() {
    const R = this._ridgeKm, age = this._age, felsic = this._felsic;
    let n = 0;
    for (let k = 0; k < this._nCross && n < MAX_FEATURES; k++) {
      if (this._crossType[k] === BOUNDARY.DIVERGENT) R[n++] = this._crossKm[k];
    }
    const kmPerSample = this._totalKm / LAST;
    let i = 0;
    while (i < N && n < MAX_FEATURES) {
      if (!(felsic[i] < 0.5 && age[i] < RIDGE_AGE_MYR)) { i++; continue; }
      let best = i;
      while (i < N && felsic[i] < 0.5 && age[i] < RIDGE_AGE_MYR) {
        if (age[i] < age[best]) best = i;
        i++;
      }
      const km = best * kmPerSample;
      let duplicate = false;
      for (let k = 0; k < n && !duplicate; k++) duplicate = Math.abs(R[k] - km) < 300;
      if (!duplicate) R[n++] = km;
    }
    this._nRidge = n;
  }

  /**
   * The lithosphere–asthenosphere boundary is a gradual thermal transition, not a cell-sized step:
   * smooth it with a running mean over ±0.75 grid cells (never above the Moho + 3 km).
   */
  _smoothLab() {
    const w = this._labSmooth, lab = this._lab, out = this._scratch;
    let sum = 0;
    for (let j = -w; j <= w; j++) sum += lab[clamp(j, 0, LAST)];
    for (let i = 0; i < N; i++) {
      out[i] = sum / (2 * w + 1);
      sum += lab[Math.min(i + w + 1, LAST)] - lab[Math.max(i - w, 0)];
    }
    for (let i = 0; i < N; i++) lab[i] = Math.min(out[i], this._moho[i] - 3);
  }

  _indexPlates(plates) {
    this._plates.clear();
    if (!Array.isArray(plates)) return;
    for (const p of plates) if (p && Number.isFinite(p.id)) this._plates.set(p.id, p);
  }

  /**
   * Plate boundaries along the path, their type and (for convergent ones) the slab geometry.
   * Cell-level plate outlines are jagged, so owner changes closer than ~1.25 cells are merged into
   * one crossing, and a brief excursion into another plate (A → B → A) is not a boundary. The type
   * is a vote over the simulation's own per-cell classification (state.boundary, which the globe
   * overlay also shows) around the crossing; classifyBoundary is only the fallback.
   */
  _findCrossings(state, boundary) {
    const pos = this._grid.pos, own = this._owner, near = this._near;
    const cellSamples = this._grid.meanSpacingKm / Math.max(this._totalKm / LAST, 1e-6);
    const merge = Math.max(1, Math.round(1.25 * cellSamples));
    const vote = Math.max(1, Math.round(0.6 * cellSamples));
    let n = 0;
    let i = 1;
    while (i < N && n < MAX_FEATURES) {
      if (own[i] === own[i - 1]) { i++; continue; }
      const first = i;
      let last = i;
      for (let j = i + 1; j < N && j - last <= merge; j++) if (own[j] !== own[j - 1]) last = j;
      i = last + 1;
      const pa = own[first - 1], pb = own[last];
      if (pa === pb) continue;
      const ca = near[first - 1], cb = near[last];
      const A = this._plates.get(pa), B = this._plates.get(pb);
      let type = boundary ? this._voteBoundary(boundary, first - vote, last - 1 + vote) : BOUNDARY.NONE;
      let speed = 0;
      if (A && B && isVec3(A.omega) && isVec3(B.omega)) {
        const r = classifyBoundary(A.omega, B.omega,
          pos[ca * 3], pos[ca * 3 + 1], pos[ca * 3 + 2], pos[cb * 3], pos[cb * 3 + 1], pos[cb * 3 + 2]);
        if (type === BOUNDARY.NONE) type = r.type;
        speed = r.relSpeed;
      }
      const mid = (first + last) / 2;
      this._crossKm[n] = ((mid - 0.5) / LAST) * this._totalKm;
      this._crossIdx[n] = Math.round(mid);
      this._crossType[n] = type;
      this._crossRate[n] = speed;
      this._slabDir[n] = 0;
      this._slabKind[n] = 0;
      this._arcKm[n] = NaN;
      if (type === BOUNDARY.CONVERGENT) this._describeSlab(n, first, last, ca, cb, A, B, state);
      n++;
    }
    this._nCross = n;
  }

  /** Most frequent boundary code of the cells under samples j0…j1 (ties: C > D > T). */
  _voteBoundary(boundary, j0, j1) {
    let c = 0, d = 0, t = 0;
    for (let j = Math.max(0, j0); j <= Math.min(LAST, j1); j++) {
      const code = boundary[this._near[j]];
      if (code === BOUNDARY.CONVERGENT) c++;
      else if (code === BOUNDARY.DIVERGENT) d++;
      else if (code === BOUNDARY.TRANSFORM) t++;
    }
    if (c + d + t === 0) return BOUNDARY.NONE;
    if (c >= d && c >= t) return BOUNDARY.CONVERGENT;
    return d >= t ? BOUNDARY.DIVERGENT : BOUNDARY.TRANSFORM;
  }

  /**
   * Slab of a convergent crossing between samples `first` and `last` (cells ca | cb on either side;
   * plates A | B). Polarity is judged on the margin, not on the two boundary cells (a thin sliver
   * of young oceanic crust on a continental plate must not flip it): TRENCH activity on one side
   * marks the subducting plate; otherwise a side carrying continental crust within the margin
   * zone overrides the other; otherwise the higher subductionScore of the zone-averaged columns
   * sinks, as in the simulation. Zero-age crust on both sides is a spreading axis: no slab.
   */
  _describeSlab(k, first, last, ca, cb, A, B, state) {
    const { felsic, age } = state;
    const left = this._sideL, right = this._sideR;
    this._marginSide(first - 1, -1, state, left);
    this._marginSide(last, 1, state, right);
    let leftDown;
    let kind = 1;
    if (felsic[ca] >= 0.5 && felsic[cb] >= 0.5) {
      // Continent–continent collision (suture). Where convergence is substantial the thinner crust
      // is drawn underthrust beneath the thicker one.
      this._slabKind[k] = 2;
      if (this._crossRate[k] < MIN_UNDERTHRUST_KM_MYR) return;
      kind = 2;
      leftDown = left.thick <= right.thick;
    } else if (left.trench !== right.trench) {
      leftDown = left.trench;
    } else if ((left.maxFelsic >= 0.5) !== (right.maxFelsic >= 0.5)) {
      leftDown = right.maxFelsic >= 0.5;
    } else {
      if (age[ca] < 3 && age[cb] < 3) return;
      leftDown = subductionScore(left.thick, left.felsic, left.age) >= subductionScore(right.thick, right.felsic, right.age);
    }
    const down = leftDown ? left : right;
    this._slabDir[k] = leftDown ? 1 : -1;
    this._slabKind[k] = kind;
    this._slabTopKm[k] = this._surf[leftDown ? first - 1 : last];
    this._slabThick[k] = clamp(lithosphereThickness(down.felsic, down.age), 25, kind === 2 ? 130 : 100);
    this._slabCrust[k] = clamp(down.thick, 5, kind === 2 ? 40 : 14);
    this._slabDip[k] = (kind === 2 ? 26 : 30 + 18 * clamp(down.age / 160, 0, 1)) * RAD;
    this._slabStretch[k] = this._obliquity((first + last) / 2, leftDown ? A : B, leftDown ? B : A);
  }

  /**
   * Average crust (raw cell values) of one side of a boundary: samples from `from` stepping by
   * `step` while on the same plate, up to the margin zone (~300 km, at least 1.5 cells). Also
   * records the largest felsic fraction and whether TRENCH activity occurs there.
   */
  _marginSide(from, step, state, out) {
    const { thick, felsic, age } = state;
    const plate = this._owner[from];
    let n = 0, th = 0, f = 0, ag = 0, maxF = 0, trench = false;
    for (let k = 0, j = from; k < this._zoneSpan && j >= 0 && j < N && this._owner[j] === plate; k++, j += step) {
      const c = this._near[j];
      const cf = clamp(finiteOr(felsic[c], 0), 0, 1);
      th += finiteOr(thick[c], 7);
      f += cf;
      ag += Math.max(0, finiteOr(age[c], 0));
      if (cf > maxF) maxF = cf;
      if (k <= this._flagSpan && (this._act[j] & ACT_TRENCH)) trench = true;
      n++;
    }
    const inv = n ? 1 / n : 0;
    out.thick = n ? th * inv : 7;
    out.felsic = f * inv;
    out.age = ag * inv;
    out.maxFelsic = maxF;
    out.trench = trench;
  }

  /**
   * Horizontal stretch of a dipping slab in the section plane: 1 / cos(angle between the path and
   * the convergence direction, i.e. the downgoing plate's velocity relative to the overriding
   * plate), limited to 2 — the apparent dip of an obliquely cut slab.
   */
  _obliquity(i, down, over) {
    if (!down || !over || !isVec3(down.omega) || !isVec3(over.omega)) return 1;
    const A = this._a, U = this._u;
    const phi = ((i - 0.5) / LAST) * this._theta;
    const c = Math.cos(phi), s = Math.sin(phi);
    const px = c * A[0] + s * U[0], py = c * A[1] + s * U[1], pz = c * A[2] + s * U[2];
    const tx = -s * A[0] + c * U[0], ty = -s * A[1] + c * U[1], tz = -s * A[2] + c * U[2];
    const wx = down.omega[0] - over.omega[0], wy = down.omega[1] - over.omega[1], wz = down.omega[2] - over.omega[2];
    const vx = wy * pz - wz * py, vy = wz * px - wx * pz, vz = wx * py - wy * px;
    const len = Math.hypot(vx, vy, vz);
    if (!(len > 1e-12)) return 1;
    return 1 / Math.max(0.5, Math.abs(vx * tx + vy * ty + vz * tz) / len);
  }

  _findHotspots(hotspots) {
    this._nHot = 0;
    this._hotNames.length = 0;
    if (!Array.isArray(hotspots)) return;
    const A = this._a, B = this._b, U = this._u, Nn = this._n;
    for (const h of hotspots) {
      if (this._nHot >= MAX_FEATURES) break;
      const p = h && h.pos;
      if (!isVec3(p)) continue;
      const len = Math.hypot(p[0], p[1], p[2]);
      if (!(len > 0)) continue;
      const hx = p[0] / len, hy = p[1] / len, hz = p[2] / len;
      const ca = hx * A[0] + hy * A[1] + hz * A[2];
      const cu = hx * U[0] + hy * U[1] + hz * U[2];
      let phi = Math.atan2(cu, ca);
      let ang;
      if (phi >= 0 && phi <= this._theta) {
        ang = Math.asin(Math.min(1, Math.abs(hx * Nn[0] + hy * Nn[1] + hz * Nn[2])));
      } else {
        const dA = Math.acos(clamp(ca, -1, 1));
        const dB = Math.acos(clamp(hx * B[0] + hy * B[1] + hz * B[2], -1, 1));
        ang = Math.min(dA, dB);
        phi = dA <= dB ? 0 : this._theta;
      }
      const distKm = ang * EARTH_RADIUS_KM;
      if (distKm > HOTSPOT_RANGE_KM) continue;
      const k = this._nHot++;
      this._hotKm[k] = phi * EARTH_RADIUS_KM;
      this._hotDist[k] = distKm;
      this._hotStrength[k] = clamp(finiteOr(Number(h.strength), 1), 0.2, 2);
      this._hotNames.push(typeof h.name === 'string' ? h.name : '');
    }
  }

  // --------------------------------------------------------------------------- plates

  _plateInfoFor(id) {
    const info = this._plateInfo;
    if (!info) return null;
    return (typeof info.get === 'function' ? info.get(id) : info[id]) || null;
  }

  _plateColor(id) {
    const info = this._plateInfoFor(id);
    if (info && typeof info.color === 'string' && info.color) return info.color;
    const p = this._plates.get(id);
    if (p && Number.isFinite(p.hue)) {
      let c = this._hueColors.get(p.hue);
      if (!c) { c = hueToHex(p.hue); this._hueColors.set(p.hue, c); }
      return c;
    }
    return this._theme.textFaint;
  }

  _plateName(id) {
    const info = this._plateInfoFor(id);
    if (info && typeof info.name === 'string' && info.name) return info.name;
    const p = this._plates.get(id);
    if (p && typeof p.name === 'string' && p.name) return p.name;
    return id >= 0 ? `Plate ${id}` : 'No plate';
  }

  _isLight(color) {
    let v = this._lightColors.get(color);
    if (v === undefined) { v = isLightColor(color); this._lightColors.set(color, v); }
    return v;
  }

  // --------------------------------------------------------------------------- layout

  _watchDpr() {
    if (this._mq) this._mq.removeEventListener('change', this._onDprChange);
    this._mq = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    this._mq.addEventListener('change', this._onDprChange);
  }

  _onDprChange() {
    if (this._destroyed) return;
    this._watchDpr();
    this._resize(this._cssW, this._cssH, true);
  }

  _resize(width, height, force = false) {
    if (this._destroyed) return;
    // Compact chrome (no legend, smaller readout) for small panels. Decided on the root's size,
    // which does not change when the legend is hidden, so the toggle cannot oscillate.
    this._root.classList.toggle('is-compact', this._root.clientHeight < 250 || this._root.clientWidth < 600);
    const w = Math.max(0, Math.floor(width));
    const h = Math.max(0, Math.floor(height));
    const dpr = clamp(window.devicePixelRatio || 1, 1, 3);
    if (!force && w === this._cssW && h === this._cssH && dpr === this._dpr) return;
    this._cssW = w;
    this._cssH = h;
    this._dpr = dpr;
    const bw = Math.max(1, Math.round(w * dpr)), bh = Math.max(1, Math.round(h * dpr));
    this._canvas.width = bw; this._canvas.height = bh;
    this._overlay.width = bw; this._overlay.height = bh;
    this._theme = readTheme(this._root);
    this._fonts = this._makeFonts();
    this._textWidths.clear();
    this._layout();
    if (this._visible) {
      cancelAnimationFrame(this._raf);
      this._raf = 0;
      this._draw();
    }
  }

  _makeFonts() {
    const { fontUi, fontMono } = this._theme;
    return {
      axis: `500 10px ${fontMono}`,
      strip: `600 10px ${fontUi}`,
      marker: `700 9px ${fontUi}`,
      note: `500 10px ${fontUi}`,
      label: `italic 500 10px ${fontUi}`,
    };
  }

  _layout() {
    const P = this._plot;
    P.x0 = PAD_LEFT;
    P.y0 = PAD_TOP;
    P.x1 = Math.max(P.x0 + 1, this._cssW - PAD_RIGHT);
    P.y1 = Math.max(P.y0 + 1, this._cssH - PAD_BOTTOM);
    P.w = P.x1 - P.x0;
    P.h = P.y1 - P.y0;
    this._plotOk = P.w >= 80 && P.h >= 60;
    let y = P.y0;
    this._bandY[0] = y;
    for (let k = 0; k < BAND_SHARES.length; k++) {
      y += BAND_SHARES[k] * P.h;
      this._bandY[k + 1] = y;
    }
    for (let i = 0; i < N; i++) this._xs[i] = P.x0 + (i / LAST) * P.w;
    this._grad = this._plotOk ? this._makeGradients() : null;
  }

  /** Gradients that depend only on the layout (cached until the next resize). */
  _makeGradients() {
    const ctx = this._ctx, P = this._plot;
    const y = (z) => this._yOf(z);
    const vertical = (y0, y1, colors) => {
      const g = ctx.createLinearGradient(0, y0, 0, y1);
      colors.forEach((c, i) => g.addColorStop(i / (colors.length - 1), c));
      return g;
    };
    const radial = (stops) => {
      const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
      for (const [o, c] of stops) g.addColorStop(o, c);
      return g;
    };
    const column = ctx.createLinearGradient(-1, 0, 1, 0);
    column.addColorStop(0, 'rgba(255,150,60,0)');
    column.addColorStop(0.5, 'rgba(255,196,110,0.78)');
    column.addColorStop(1, 'rgba(255,150,60,0)');
    return {
      sky: vertical(P.y0, y(0), GEO.sky),
      mantle: vertical(y(-15), y(-250), GEO.mantle),
      water: vertical(y(0), y(-9), GEO.water),
      litho: vertical(y(-10), y(-200), GEO.litho),
      slab: vertical(y(-5), y(-262), GEO.slab),
      slabCrust: vertical(y(-5), y(-262), GEO.slabCrust),
      underthrust: vertical(y(-20), y(-200), GEO.underthrust),
      upwell: radial([[0, 'rgba(255,176,88,0.62)'], [0.45, 'rgba(248,124,52,0.26)'], [1, 'rgba(240,100,40,0)']]),
      plumeHead: radial([[0, 'rgba(255,206,120,0.85)'], [0.5, 'rgba(252,150,62,0.42)'], [1, 'rgba(240,110,40,0)']]),
      melt: radial([[0, 'rgba(255,190,100,0.75)'], [0.6, 'rgba(250,130,50,0.28)'], [1, 'rgba(240,110,40,0)']]),
      plumeColumn: column,
    };
  }

  /** Screen y (CSS px) of a depth z (km relative to sea level) on the piecewise axis. */
  _yOf(z) {
    const b = this._bandY;
    if (z >= 0) return z >= 10 ? b[0] : b[1] - (z / 10) * (b[1] - b[0]);
    if (z >= -15) return b[1] + (-z / 15) * (b[2] - b[1]);
    if (z >= -80) return b[2] + ((-15 - z) / 65) * (b[3] - b[2]);
    return b[3] + ((-80 - z) / 170) * (b[4] - b[3]);
  }

  _xOfKm(km) {
    return this._plot.x0 + (km / this._totalKm) * this._plot.w;
  }

  _sampleAtKm(km) {
    return clamp(Math.round((km / this._totalKm) * LAST), 0, LAST);
  }

  // --------------------------------------------------------------------------- scheduling

  _invalidate(urgent) {
    this._dirty = true;
    if (urgent) this._urgent = true;
    if (!this._visible || this._raf || this._destroyed) return;
    this._raf = requestAnimationFrame(this._onFrame);
  }

  _onFrame(now) {
    this._raf = 0;
    if (!this._dirty || !this._visible || this._destroyed) return;
    if (!this._urgent && now - this._lastFrame < MIN_FRAME_MS) {
      this._raf = requestAnimationFrame(this._onFrame);
      return;
    }
    this._lastFrame = now;
    this._draw();
  }

  // --------------------------------------------------------------------------- drawing

  _draw() {
    this._dirty = false;
    this._urgent = false;
    this._syncEmptyState();
    const ctx = this._ctx;
    if (!ctx || this._cssW < 2 || this._cssH < 2) return;
    ctx.setTransform(this._dpr, 0, 0, this._dpr, 0, 0);
    ctx.clearRect(0, 0, this._cssW, this._cssH);
    if (this._hasProfile && this._plotOk && this._totalKm > 0) {
      this._project();
      this._nFeatureSpans = 0;
      const P = this._plot;
      ctx.save();
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(P.x0, P.y0, P.w, P.h, 4);
      else ctx.rect(P.x0, P.y0, P.w, P.h);
      ctx.clip();
      this._paintBackground(ctx);
      this._paintUpwellings(ctx);
      this._paintPlumes(ctx);
      this._paintLithosphere(ctx);
      this._paintFlow(ctx);
      this._paintSlabs(ctx);
      this._paintCrust(ctx);
      this._paintWater(ctx);
      this._paintInterfaces(ctx);
      this._paintStructures(ctx);
      ctx.restore();
      this._paintStrip(ctx);
      this._paintAxes(ctx);
      this._paintNotes(ctx);
    }
    this._syncExaggeration();
    this._drawOverlay();
  }

  _project() {
    for (let i = 0; i < N; i++) {
      const s = this._surf[i];
      this._ySurf[i] = this._yOf(s);
      this._yMid[i] = this._yOf(s - this._thick[i] * (0.3 + 0.15 * this._felsic[i]));
      this._yMoho[i] = this._yOf(this._moho[i]);
      this._yLab[i] = this._yOf(this._lab[i]);
    }
  }

  _paintBackground(ctx) {
    const P = this._plot, y0 = this._bandY[1];
    ctx.fillStyle = this._grad.sky;
    ctx.fillRect(P.x0, P.y0, P.w, y0 - P.y0 + 1);
    ctx.fillStyle = this._grad.mantle;
    ctx.fillRect(P.x0, y0, P.w, P.y1 - y0);
  }

  /** Warm, rising asthenosphere beneath spreading axes (decompression melting). */
  _paintUpwellings(ctx) {
    const P = this._plot, pxPerKm = P.w / this._totalKm;
    const cy = this._yOf(-30), ry = P.y1 - cy + 30;
    const rx = clamp(320 * pxPerKm, 18, P.w * 0.22);
    for (let k = 0; k < this._nRidge; k++) {
      ctx.save();
      ctx.translate(this._xOfKm(this._ridgeKm[k]), cy);
      ctx.scale(rx, ry);
      ctx.fillStyle = this._grad.upwell;
      ctx.beginPath();
      ctx.arc(0, 0, 1, 0, TAU);
      ctx.fill();
      ctx.restore();
    }
  }

  /** Mantle plumes: a hot conduit from depth and a head flattening beneath the lithosphere. */
  _paintPlumes(ctx) {
    const P = this._plot, pxPerKm = P.w / this._totalKm;
    for (let k = 0; k < this._nHot; k++) {
      const x = this._xOfKm(this._hotKm[k]);
      const i = this._sampleAtKm(this._hotKm[k]);
      const yHead = this._yLab[i];
      const nearness = 1 - 0.55 * (this._hotDist[k] / HOTSPOT_RANGE_KM);
      ctx.save();
      ctx.globalAlpha = clamp((this._hotStrength[k] / 1.5) * nearness, 0.3, 1);
      ctx.save();
      ctx.translate(x, 0);
      ctx.scale(clamp(80 * pxPerKm, 4, 16), 1);
      ctx.fillStyle = this._grad.plumeColumn;
      ctx.fillRect(-1, yHead, 2, P.y1 - yHead);
      ctx.restore();
      const rx = clamp(520 * pxPerKm, 16, P.w * 0.2);
      const ry = clamp(this._yOf(this._lab[i] - 60) - yHead, 8, 44);
      ctx.translate(x, yHead + ry * 0.2);
      ctx.scale(rx, ry);
      ctx.fillStyle = this._grad.plumeHead;
      ctx.beginPath();
      ctx.arc(0, 0, 1, 0, TAU);
      ctx.fill();
      ctx.restore();
    }
  }

  /** Lithospheric mantle (filled from the surface down; the crust is painted over it). */
  _paintLithosphere(ctx) {
    band(ctx, this._xs, this._ySurf, this._yLab);
    ctx.fillStyle = this._grad.litho;
    ctx.fill();
  }

  /** Flow arrows beneath spreading axes: mantle rises and spreads under both plates. */
  _paintFlow(ctx) {
    const P = this._plot, pxPerKm = P.w / this._totalKm;
    const yBottom = this._yOf(-235), ySplit = this._yOf(-160), yEnd = this._yOf(-130);
    if (yBottom - ySplit < 12) return;
    const dx = clamp(420 * pxPerKm, 16, 56);
    ctx.save();
    ctx.strokeStyle = GEO.flow;
    ctx.fillStyle = GEO.flow;
    ctx.lineWidth = 1.25;
    ctx.lineCap = 'round';
    for (let k = 0; k < this._nRidge; k++) {
      const x = this._xOfKm(this._ridgeKm[k]);
      let crowded = false;
      for (let j = 0; j < k && !crowded; j++) crowded = Math.abs(this._xOfKm(this._ridgeKm[j]) - x) < 2 * dx + 12;
      if (crowded) continue;
      ctx.beginPath();
      ctx.moveTo(x, yBottom);
      ctx.lineTo(x, ySplit);
      ctx.quadraticCurveTo(x, yEnd, x - dx, yEnd);
      ctx.moveTo(x, ySplit);
      ctx.quadraticCurveTo(x, yEnd, x + dx, yEnd);
      ctx.stroke();
      ctx.beginPath();
      for (let side = -1; side <= 1; side += 2) {
        const tip = x + side * (dx + 4);
        ctx.moveTo(tip, yEnd);
        ctx.lineTo(tip - side * 5, yEnd - 3);
        ctx.lineTo(tip - side * 5, yEnd + 3);
        ctx.closePath();
      }
      ctx.fill();
    }
    ctx.restore();
  }

  _paintSlabs(ctx) {
    for (let k = 0; k < this._nCross; k++) {
      if (!this._slabDir[k]) continue;
      const n = this._traceSlab(k);
      if (n < 2) continue;
      const xa = this._xOfKm(this._sx[0]), xb = this._xOfKm(this._sx[n - 1]);
      this._pushFeature(Math.min(xa, xb) - 8, Math.max(xa, xb) + 8, BLOCKS_LITHO | BLOCKS_ASTHENO);
      const continental = this._slabKind[k] === 2;
      this._slabPath(ctx, n, this._slabThick[k]);
      ctx.fillStyle = continental ? this._grad.underthrust : this._grad.slab;
      ctx.fill();
      this._slabPath(ctx, n, this._slabCrust[k]);
      ctx.fillStyle = continental ? this._grad.underthrust : this._grad.slabCrust;
      ctx.fill();
      ctx.beginPath();
      for (let j = 0; j < n; j++) {
        const x = this._xOfKm(this._sx[j]), y = this._yOf(this._sz[j]);
        if (j) ctx.lineTo(x, y); else ctx.moveTo(x, y);
      }
      ctx.strokeStyle = GEO.interface;
      ctx.lineWidth = 1;
      ctx.stroke();
      if (!continental) {
        this._paintWedgeMelt(ctx, k, n);
        this._paintQuakes(ctx, k, n);
      }
    }
  }

  /**
   * Trace the upper surface of slab k in (km along path, km depth): the dip steepens from ~12° at the
   * trench to the slab's deep dip ~110 km lower. Fills _sx/_sz/_ssec; returns the point count.
   */
  _traceSlab(k) {
    const dir = this._slabDir[k], stretch = this._slabStretch[k];
    const deep = this._slabDip[k], shallow = Math.min(deep, 12 * RAD);
    const bottom = this._slabKind[k] === 2 ? -190 : -275;
    const z0 = this._slabTopKm[k];
    let x = this._crossKm[k], z = z0, n = 0;
    while (n < SLAB_MAX_PTS) {
      const dip = shallow + (deep - shallow) * smoothstep((z0 - z) / 110);
      this._sx[n] = x;
      this._sz[n] = z;
      this._ssec[n] = Math.min(2.5, 1 / Math.cos(dip));
      n++;
      if (z <= bottom) break;
      x += dir * Math.cos(dip) * SLAB_STEP_KM * stretch;
      z -= Math.sin(dip) * SLAB_STEP_KM;
    }
    // At extreme vertical exaggeration (long paths) a true-geometry slab is a near-vertical
    // sliver; give it a minimum on-screen horizontal extent so the dip direction stays legible.
    const P = this._plot;
    const spanPx = Math.abs(this._sx[n - 1] - this._sx[0]) * (P.w / this._totalKm);
    const minPx = clamp(P.w * 0.06, 36, 80);
    if (spanPx > 0 && spanPx < minPx) {
      const x0 = this._sx[0], s = minPx / spanPx;
      for (let j = 1; j < n; j++) this._sx[j] = x0 + (this._sx[j] - x0) * s;
    }
    return n;
  }

  /** Closed outline of a layer of the given (perpendicular) thickness below the traced slab top. */
  _slabPath(ctx, n, thickness) {
    const sx = this._sx, sz = this._sz, sec = this._ssec;
    ctx.beginPath();
    ctx.moveTo(this._xOfKm(sx[0]), this._yOf(sz[0]));
    for (let j = 1; j < n; j++) ctx.lineTo(this._xOfKm(sx[j]), this._yOf(sz[j]));
    for (let j = n - 1; j >= 0; j--) ctx.lineTo(this._xOfKm(sx[j]), this._yOf(sz[j] - thickness * sec[j]));
    ctx.closePath();
  }

  /** Melt rising from the mantle wedge where the slab reaches ~100 km (feeds the volcanic arc). */
  _paintWedgeMelt(ctx, k, n) {
    let j = 0;
    while (j < n && this._sz[j] > -100) j++;
    if (j >= n) return;
    const km = this._sx[j];
    if (km < 0 || km > this._totalKm) return;
    this._arcKm[k] = km;
    const i = this._sampleAtKm(km);
    const x = this._xOfKm(km), yTop = this._yMoho[i], yBottom = this._yOf(this._sz[j]);
    if (!(yBottom > yTop + 4)) return;
    const rx = clamp((this._plot.w / this._totalKm) * 70, 5, 12);
    ctx.save();
    ctx.translate(x, (yTop + yBottom) / 2);
    ctx.scale(rx, (yBottom - yTop) / 2 + 6);
    ctx.fillStyle = this._grad.melt;
    ctx.beginPath();
    ctx.arc(0, 0, 1, 0, TAU);
    ctx.fill();
    ctx.restore();
  }

  /** Wadati–Benioff zone: earthquake hypocentres in the upper part of the slab (stable pattern). */
  _paintQuakes(ctx, k, n) {
    const L = this._slabThick[k];
    const count = clamp(Math.round(10 + Math.abs(this._crossRate[k]) * 0.3), 10, 36);
    const seed = Math.round(this._crossKm[k]);
    ctx.beginPath();
    for (let q = 0; q < count; q++) {
      const r1 = hash01(seed * 0.013 + q * 1.731), r2 = hash01(seed * 0.007 + q * 2.917 + 0.5);
      const j = Math.min(n - 1, Math.floor(Math.pow(r1, 0.8) * (n - 1)));
      if (this._sz[j] > -6) continue;
      const z = this._sz[j] - (0.06 + 0.3 * r2) * L * this._ssec[j];
      if (z < -250) continue;
      const x = this._xOfKm(this._sx[j]), y = this._yOf(z);
      ctx.moveTo(x + 1.3, y);
      ctx.arc(x, y, 1.3, 0, TAU);
    }
    ctx.fillStyle = GEO.quake;
    ctx.fill();
  }

  /** Crust coloured continental ↔ oceanic by felsic fraction, upper and lower crust in two tones. */
  _paintCrust(ctx) {
    const P = this._plot;
    const lower = ctx.createLinearGradient(P.x0, 0, P.x1, 0);
    const upper = ctx.createLinearGradient(P.x0, 0, P.x1, 0);
    addCrustStops(lower, this._felsic, CRUST_LOWER);
    addCrustStops(upper, this._felsic, CRUST_UPPER);
    band(ctx, this._xs, this._ySurf, this._yMoho);
    ctx.fillStyle = lower;
    ctx.fill();
    band(ctx, this._xs, this._ySurf, this._yMid);
    ctx.fillStyle = upper;
    ctx.fill();
  }

  /** Sea water between sea level and the sea floor (coastlines interpolated between samples). */
  _paintWater(ctx) {
    const xs = this._xs, surf = this._surf, y0 = this._bandY[1];
    let open = false, any = false;
    ctx.beginPath();
    for (let i = 0; i < N; i++) {
      const wet = surf[i] < 0;
      if (i > 0 && wet !== surf[i - 1] < 0) {
        const t = surf[i - 1] / (surf[i - 1] - surf[i]);
        const xc = xs[i - 1] + t * (xs[i] - xs[i - 1]);
        if (wet) { ctx.moveTo(xc, y0); open = true; } else if (open) { ctx.lineTo(xc, y0); ctx.closePath(); open = false; }
      }
      if (wet) {
        if (!open) { ctx.moveTo(xs[i], y0); open = true; }
        ctx.lineTo(xs[i], this._ySurf[i]);
        any = true;
      }
    }
    if (!any) return;
    if (open) { ctx.lineTo(xs[LAST], y0); ctx.closePath(); }
    ctx.fillStyle = this._grad.water;
    ctx.fill();
    // Sea surface over the wet stretches.
    ctx.beginPath();
    let start = -1;
    for (let i = 0; i <= N; i++) {
      const wet = i < N && surf[i] < 0;
      if (wet && start < 0) start = i;
      if (!wet && start >= 0) {
        const xa = start > 0 ? xs[start - 1] + (surf[start - 1] / (surf[start - 1] - surf[start])) * (xs[start] - xs[start - 1]) : xs[0];
        const xb = i < N ? xs[i - 1] + (surf[i - 1] / (surf[i - 1] - surf[i])) * (xs[i] - xs[i - 1]) : xs[LAST];
        ctx.moveTo(xa, y0 + 0.5);
        ctx.lineTo(xb, y0 + 0.5);
        start = -1;
      }
    }
    ctx.strokeStyle = GEO.seaSurface;
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  /** Moho, base of the lithosphere, snow caps and the terrain outline. */
  _paintInterfaces(ctx) {
    const xs = this._xs;
    ctx.lineJoin = 'round';
    ctx.lineWidth = 1;
    polyline(ctx, xs, this._yLab);
    ctx.setLineDash(LAB_DASH);
    ctx.strokeStyle = GEO.lab;
    ctx.stroke();
    ctx.setLineDash(NO_DASH);
    polyline(ctx, xs, this._yMoho);
    ctx.strokeStyle = GEO.moho;
    ctx.stroke();
    const ySnow = this._yOf(4.5);
    let snowy = false;
    for (let i = 0; i < N && !snowy; i++) snowy = this._ySurf[i] < ySnow;
    if (snowy) {
      const P = this._plot;
      ctx.save();
      ctx.beginPath();
      ctx.rect(P.x0, P.y0, P.w, ySnow - P.y0);
      ctx.clip();
      polyline(ctx, xs, this._ySurf);
      ctx.lineWidth = 3;
      ctx.strokeStyle = GEO.snow;
      ctx.stroke();
      ctx.restore();
    }
    polyline(ctx, xs, this._ySurf);
    ctx.lineWidth = 1.25;
    ctx.strokeStyle = GEO.surface;
    ctx.stroke();
  }

  /** Faults, sutures, ridge magma lenses, magma conduits and volcanoes. */
  _paintStructures(ctx) {
    const t = this._theme;
    for (let k = 0; k < this._nCross; k++) {
      const type = this._crossType[k];
      const x = Math.round(this._xOfKm(this._crossKm[k])) + 0.5;
      const i = this._crossIdx[k];
      if (type === BOUNDARY.TRANSFORM) {
        this._vline(ctx, x, this._ySurf[i], this._yLab[i], t.transform, 0.75, FAULT_DASH);
      } else if (type === BOUNDARY.CONVERGENT && this._slabKind[k] === 2) {
        this._vline(ctx, x, this._ySurf[i], this._yMoho[i], t.convergent, 0.6, FAULT_DASH);
      }
    }
    // Axial magma lens in the crust beneath each spreading axis.
    for (let k = 0; k < this._nRidge; k++) {
      const i = this._sampleAtKm(this._ridgeKm[k]);
      const y = this._ySurf[i] + (this._yMoho[i] - this._ySurf[i]) * 0.55;
      this._glow(ctx, this._xs[i], y, 7, 5);
    }
    for (let k = 0; k < this._nHot; k++) {
      const i = this._sampleAtKm(this._hotKm[k]);
      const strength = clamp(1 - this._hotDist[k] / HOTSPOT_RANGE_KM, 0.2, 1);
      this._conduit(ctx, this._xs[i], this._yLab[i], this._ySurf[i], strength);
    }
    for (let k = 0; k < this._nCross; k++) {
      const km = this._arcKm[k];
      if (!Number.isFinite(km)) continue;
      const i = this._sampleAtKm(km);
      this._conduit(ctx, this._xs[i], this._yMoho[i], this._ySurf[i], 0.7);
    }
    this._paintVolcanoes(ctx);
  }

  _vline(ctx, x, y0, y1, color, alpha, dash) {
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.setLineDash(dash);
    ctx.beginPath();
    ctx.moveTo(x, y0);
    ctx.lineTo(x, y1);
    ctx.stroke();
    ctx.restore();
  }

  _glow(ctx, x, y, rx, ry) {
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(rx, ry);
    ctx.fillStyle = this._grad.melt;
    ctx.beginPath();
    ctx.arc(0, 0, 1, 0, TAU);
    ctx.fill();
    ctx.restore();
  }

  /** Magma conduit rising from y0 to the surface at y1. */
  _conduit(ctx, x, y0, y1, strength) {
    if (!(y0 > y1 + 2)) return;
    ctx.save();
    ctx.globalAlpha = strength;
    ctx.lineCap = 'round';
    ctx.strokeStyle = GEO.magmaGlow;
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(x, y0);
    ctx.lineTo(x, y1);
    ctx.stroke();
    ctx.strokeStyle = GEO.magma;
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.restore();
  }

  /** Volcano glyphs on the surface where the state reports arc or hotspot magmatism. */
  _paintVolcanoes(ctx) {
    const act = this._act, xs = this._xs, ys = this._ySurf;
    const spacing = 30;
    ctx.beginPath();
    let i = 0;
    while (i < N) {
      if (!(act[i] & (ACT_ARC | ACT_HOTSPOT))) { i++; continue; }
      // One volcano at the highest sample of every ~30 px window of a magmatic stretch.
      let best = i;
      const xEnd = xs[i] + spacing;
      let j = i;
      while (j < N && (act[j] & (ACT_ARC | ACT_HOTSPOT)) && xs[j] < xEnd) {
        if (ys[j] < ys[best]) best = j;
        j++;
      }
      const x = xs[best], y = ys[best];
      ctx.moveTo(x - 4, y + 0.5);
      ctx.lineTo(x, y - 6);
      ctx.lineTo(x + 4, y + 0.5);
      ctx.closePath();
      i = j;
    }
    ctx.fillStyle = GEO.magma;
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = this._theme.panelSolid;
    ctx.stroke();
  }

  /** Plate ownership strip with names and boundary markers (C / D / T). */
  _paintStrip(ctx) {
    const P = this._plot, xs = this._xs, own = this._owner, t = this._theme;
    ctx.save();
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(P.x0, STRIP_TOP, P.w, STRIP_H, 4);
    else ctx.rect(P.x0, STRIP_TOP, P.w, STRIP_H);
    ctx.clip();
    ctx.font = this._fonts.strip;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    let start = 0;
    for (let i = 1; i <= N; i++) {
      if (i < N && own[i] === own[start]) continue;
      const xa = start === 0 ? P.x0 : (xs[start - 1] + xs[start]) / 2;
      const xb = i === N ? P.x1 : (xs[i - 1] + xs[i]) / 2;
      const id = own[start];
      const color = this._plateColor(id);
      ctx.fillStyle = color;
      ctx.globalAlpha = 0.88;
      ctx.fillRect(xa, STRIP_TOP, xb - xa + 0.5, STRIP_H);
      ctx.globalAlpha = 1;
      const label = this._fitLabel(this._plateName(id), xb - xa - 20);
      if (label) {
        ctx.fillStyle = this._isLight(color) ? t.bg : t.text;
        ctx.fillText(label, (xa + xb) / 2, STRIP_TOP + STRIP_H / 2 + 0.5);
      }
      start = i;
    }
    ctx.restore();

    // Boundary markers with a hairline down to the surface.
    ctx.font = this._fonts.marker;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    let lastX = -Infinity;
    for (let k = 0; k < this._nCross; k++) {
      const type = this._crossType[k];
      const color = type === BOUNDARY.CONVERGENT ? t.convergent : type === BOUNDARY.DIVERGENT ? t.divergent
        : type === BOUNDARY.TRANSFORM ? t.transform : t.textFaint;
      const x = Math.round(this._xOfKm(this._crossKm[k])) + 0.5;
      const yMarker = STRIP_TOP + STRIP_H;
      const ySurface = this._ySurf[this._crossIdx[k]];
      if (ySurface > yMarker + 8) this._vline(ctx, x, yMarker + 6, ySurface - 2, color, 0.55, BOUNDARY_DASH);
      if (x - lastX < 15) continue;
      lastX = x;
      ctx.beginPath();
      ctx.arc(x, yMarker, 7, 0, TAU);
      ctx.fillStyle = t.panelSolid;
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x, yMarker, 5.75, 0, TAU);
      ctx.fillStyle = color;
      ctx.fill();
      const letter = type === BOUNDARY.CONVERGENT ? 'C' : type === BOUNDARY.DIVERGENT ? 'D' : type === BOUNDARY.TRANSFORM ? 'T' : '·';
      ctx.fillStyle = t.bg;
      ctx.fillText(letter, x, yMarker + 0.5);
    }
  }

  /** Name if it fits in maxWidth, else a 3-letter abbreviation, else null. */
  _fitLabel(name, maxWidth) {
    if (maxWidth < 14) return null;
    if (this._textWidth(name) <= maxWidth) return name;
    const short = name.length > 4 ? `${name.slice(0, 3)}.` : name;
    return this._textWidth(short) <= maxWidth ? short : null;
  }

  _textWidth(text) {
    let w = this._textWidths.get(text);
    if (w === undefined) {
      w = this._ctx.measureText(text).width;
      this._textWidths.set(text, w);
    }
    return w;
  }

  /** Piecewise depth axis (left) and distance axis (bottom). */
  _paintAxes(ctx) {
    const P = this._plot, t = this._theme;
    ctx.lineWidth = 1;
    ctx.strokeStyle = t.border;
    ctx.beginPath();
    ctx.moveTo(P.x0 - 0.5, P.y0);
    ctx.lineTo(P.x0 - 0.5, P.y1);
    ctx.moveTo(P.x0, P.y1 + 0.5);
    ctx.lineTo(P.x1, P.y1 + 0.5);
    ctx.stroke();

    ctx.font = this._fonts.axis;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    const placed = [];
    const tick = (z, major) => {
      const y = Math.round(this._yOf(z)) + 0.5;
      if (!major && placed.some((py) => Math.abs(py - y) < 12)) return;
      placed.push(y);
      ctx.strokeStyle = major ? t.textFaint : t.border;
      ctx.beginPath();
      ctx.moveTo(P.x0 - 4, y);
      ctx.lineTo(P.x0 - 0.5, y);
      ctx.stroke();
      ctx.fillStyle = major ? t.textDim : t.textFaint;
      const label = z > 0 ? `+${z}` : z < 0 ? `${MINUS}${-z}` : '0';
      ctx.fillText(z === 10 ? `${label} km` : label, P.x0 - 7, Math.min(Math.max(y, P.y0 + 4), P.y1 - 4));
    };
    for (const z of MAJOR_TICKS) tick(z, true);
    for (const z of DEPTH_TICKS) if (!MAJOR_TICKS.includes(z)) tick(z, false);

    // Scale breaks: the depth axis changes scale at −15 and −80 km.
    ctx.strokeStyle = t.textDim;
    ctx.lineWidth = 1;
    for (const z of [-15, -80]) {
      const y = this._yOf(z);
      ctx.beginPath();
      ctx.moveTo(P.x0 - 3, y + 4);
      ctx.lineTo(P.x0 + 2, y + 1);
      ctx.moveTo(P.x0 - 3, y - 1);
      ctx.lineTo(P.x0 + 2, y - 4);
      ctx.stroke();
    }

    // Distance axis: ticks at round distances, the unit after the last label, A and B at the ends.
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'center';
    ctx.strokeStyle = t.border;
    ctx.fillStyle = t.textFaint;
    const yText = P.y1 + 15;
    const step = niceStep(this._totalKm / Math.max(1, Math.floor(P.w / 90)));
    let lastX = NaN, lastD = 0;
    for (let d = step; d < this._totalKm; d += step) {
      const x = Math.round(this._xOfKm(d)) + 0.5;
      if (x - P.x0 < 24 || P.x1 - x < 46) continue;
      ctx.beginPath();
      ctx.moveTo(x, P.y1 + 1);
      ctx.lineTo(x, P.y1 + 4);
      ctx.stroke();
      ctx.fillText(fmtInt(d), x, yText);
      lastX = x;
      lastD = d;
    }
    if (Number.isFinite(lastX)) {
      ctx.textAlign = 'left';
      ctx.fillText('km', lastX + this._ctx.measureText(fmtInt(lastD)).width / 2 + 3, yText);
    }
    this._pin(ctx, P.x0, P.y1 + 11, 'A');
    this._pin(ctx, P.x1, P.y1 + 11, 'B');
  }

  _pin(ctx, x, y, letter) {
    const t = this._theme;
    ctx.beginPath();
    ctx.arc(x, y, 7, 0, TAU);
    ctx.fillStyle = t.accent;
    ctx.fill();
    ctx.font = this._fonts.marker;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = t.bg;
    ctx.fillText(letter, x, y + 0.5);
    ctx.font = this._fonts.axis;
    ctx.textBaseline = 'alphabetic';
  }

  /** Vertical exaggeration of the crust and mantle bands (shown in the header). */
  _syncExaggeration() {
    let text = '';
    let title = '';
    if (this._hasProfile && this._plotOk && this._totalKm > 0) {
      const P = this._plot, b = this._bandY;
      const kmPerPxX = this._totalKm / P.w;
      const crust = fmtFactor(kmPerPxX / (15 / (b[2] - b[1])));
      const mantle = fmtFactor(kmPerPxX / (170 / (b[4] - b[3])));
      text = `VE ${crust} crust · ${mantle} mantle`;
      title = `Vertical exaggeration: ${crust} between sea level and −15 km, ${mantle} between −80 and −250 km`;
    }
    if (text === this._veText) return;
    this._veText = text;
    this._ve.textContent = text;
    this._ve.title = title;
    this._ve.hidden = !text;
  }

  /** Hotspot names under their plumes; layer names at a plot edge that is clear of drawn features. */
  _paintNotes(ctx) {
    const P = this._plot, t = this._theme;
    const pxPerKm = P.w / this._totalKm;
    ctx.font = this._fonts.note;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillStyle = t.text;
    for (let k = 0; k < this._nHot; k++) {
      const name = this._hotNames[k];
      if (!name) continue;
      const text = `${name} plume`;
      const half = this._ctx.measureText(text).width / 2;
      const x = clamp(this._xOfKm(this._hotKm[k]), P.x0 + half + 4, P.x1 - half - 4);
      ctx.fillText(text, x, P.y1 - 4);
      this._pushFeature(x - half - 8, x + half + 8, BLOCKS_BOTTOM);
    }
    // Mantle features (slabs were registered while painting): ridge flow and plume columns.
    const flowHalf = clamp(420 * pxPerKm, 16, 56) + 12;
    for (let k = 0; k < this._nRidge; k++) {
      const x = this._xOfKm(this._ridgeKm[k]);
      this._pushFeature(x - flowHalf, x + flowHalf, BLOCKS_ASTHENO);
    }
    for (let k = 0; k < this._nHot; k++) {
      const x = this._xOfKm(this._hotKm[k]);
      this._pushFeature(x - 22, x + 22, BLOCKS_ASTHENO);
    }
    ctx.font = this._fonts.label;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.globalAlpha = 0.85;
    this._placeLayerLabel(ctx, 'crust', 0);
    this._placeLayerLabel(ctx, 'lithospheric mantle', 1);
    this._placeLayerLabel(ctx, 'asthenosphere', 2);
    ctx.globalAlpha = 1;
  }

  /**
   * Draw a layer name (0 crust, 1 lithospheric mantle, 2 asthenosphere) at the left or else the
   * right edge of the plot, wherever no feature drawn through that layer would collide with it.
   */
  _placeLayerLabel(ctx, text, layer) {
    const P = this._plot;
    const w = this._ctx.measureText(text).width;
    for (let side = 0; side < 2; side++) {
      const i = side === 0 ? 6 : LAST - 6;
      const x0 = side === 0 ? P.x0 + 6 : P.x1 - 6 - w;
      const ys = this._ySurf[i], ym = this._yMoho[i], yl = this._yLab[i];
      let y = NaN, mask = 0;
      if (layer === 0) {
        if (ym - ys > 18) y = (ys + ym) / 2;
      } else if (layer === 1) {
        if (yl - ym > 22) y = (ym + yl) / 2;
        mask = BLOCKS_LITHO;
      } else {
        const below = Math.min(yl + 14, P.y1 - 10);
        if (below > yl + 6) y = below;
        mask = BLOCKS_ASTHENO | (below > P.y1 - 24 ? BLOCKS_BOTTOM : 0);
      }
      if (Number.isFinite(y) && this._featureFree(x0, x0 + w, mask)) {
        ctx.fillText(text, x0, y);
        return;
      }
    }
  }

  /** Register a column [x0, x1] occupied by a drawn feature; `mask` = layers it obstructs. */
  _pushFeature(x0, x1, mask) {
    const s = this._featureSpans, n = this._nFeatureSpans;
    if (n * 3 + 2 >= s.length) return;
    s[n * 3] = x0;
    s[n * 3 + 1] = x1;
    s[n * 3 + 2] = mask;
    this._nFeatureSpans = n + 1;
  }

  /** True if no registered feature obstructing any layer in `mask` overlaps [x0, x1]. */
  _featureFree(x0, x1, mask) {
    const s = this._featureSpans;
    for (let k = 0; k < this._nFeatureSpans; k++) {
      if ((s[k * 3 + 2] & mask) && x1 > s[k * 3] && x0 < s[k * 3 + 1]) return false;
    }
    return true;
  }

  // --------------------------------------------------------------------------- hover

  _requestOverlay() {
    if (this._overlayRaf || this._destroyed) return;
    this._overlayRaf = requestAnimationFrame(this._onOverlayFrame);
  }

  _onOverlayFrame() {
    this._overlayRaf = 0;
    this._drawOverlay();
  }

  _drawOverlay() {
    const ctx = this._octx;
    if (!ctx || this._cssW < 2) return;
    ctx.setTransform(this._dpr, 0, 0, this._dpr, 0, 0);
    ctx.clearRect(0, 0, this._cssW, this._cssH);
    const i = this._hover;
    if (i < 0 || !this._hasProfile || !this._plotOk || !this._visible) {
      this._readout.hidden = true;
      return;
    }
    const P = this._plot, t = this._theme;
    const x = Math.round(this._xs[i]) + 0.5;
    ctx.strokeStyle = t.text;
    ctx.globalAlpha = 0.6;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, STRIP_TOP);
    ctx.lineTo(x, P.y1);
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.beginPath();
    ctx.moveTo(x - 4, this._yMoho[i]);
    ctx.lineTo(x + 4, this._yMoho[i]);
    ctx.moveTo(x - 4, this._yLab[i]);
    ctx.lineTo(x + 4, this._yLab[i]);
    ctx.stroke();
    const ys = this._ySurf[i];
    ctx.beginPath();
    ctx.arc(x, ys, 5.5, 0, TAU);
    ctx.fillStyle = t.panelSolid;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(x, ys, 3.5, 0, TAU);
    ctx.fillStyle = t.accent;
    ctx.fill();
    this._fillReadout(i);
    const ro = this._readout;
    ro.hidden = false;
    const w = ro.offsetWidth, h = ro.offsetHeight;
    let left = x + 14;
    if (left + w > this._cssW - 4) left = x - 14 - w;
    left = clamp(left, 4, Math.max(4, this._cssW - w - 4));
    const top = clamp(P.y0 + 4, 4, Math.max(4, this._cssH - h - 4));
    ro.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
  }

  _fillReadout(i) {
    const km = (i / LAST) * this._totalKm;
    const surfM = this._surf[i] * 1000;
    const th = this._thick[i], f = this._felsic[i];
    const id = this._owner[i];
    this._roDist.textContent = `${fmtInt(km)} km from A`;
    this._roElev.textContent = `${fmtSignedInt(surfM)} m`;
    this._roElevNote.textContent = surfM >= 0 ? 'above sea level' : 'below sea level';
    this._roKind.textContent = crustKind(th, f);
    this._roThick.textContent = `${th.toFixed(1)} km`;
    this._roLitho.textContent = `${Math.round(this._surf[i] - this._lab[i])} km`;
    this._roAge.textContent = fmtAge(this._age[i]);
    const name = this._plateName(id);
    this._roSwatch.style.background = this._plateColor(id);
    this._roPlate.textContent = id >= 0 && !/\bplate$/i.test(name) ? `${name} Plate` : name;
  }

  _setHover(i) {
    if (i === this._hover) return;
    this._hover = i;
    this._requestOverlay();
    if (!this._onHover) return;
    if (i < 0 || !this._points) this._onHover(null);
    else this._onHover([this._points[i * 3], this._points[i * 3 + 1], this._points[i * 3 + 2]]);
  }

  _onPointerMove(e) {
    if (!this._hasProfile || !this._plotOk) return;
    const r = this._overlay.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    const P = this._plot;
    if (x < P.x0 - 2 || x > P.x1 + 2 || y < 0 || y > P.y1 + 2) {
      this._setHover(-1);
      return;
    }
    this._setHover(Math.round(clamp((x - P.x0) / P.w, 0, 1) * LAST));
  }

  _onPointerLeave() {
    this._setHover(-1);
  }

  _onKeyDown(e) {
    if (!this._hasProfile) return;
    let i = this._hover < 0 ? Math.round(LAST / 2) : this._hover;
    const step = e.shiftKey ? 32 : 4;
    if (e.key === 'ArrowLeft') i -= step;
    else if (e.key === 'ArrowRight') i += step;
    else if (e.key === 'Home') i = 0;
    else if (e.key === 'End') i = LAST;
    else if (e.key === 'Escape') { this._setHover(-1); return; } else return;
    e.preventDefault();
    this._setHover(clamp(i, 0, LAST));
  }

  _onFocus() {
    if (this._hasProfile && this._hover < 0 && this._overlay.matches(':focus-visible')) this._setHover(Math.round(LAST / 2));
  }

  _onBlur() {
    this._setHover(-1);
  }
}
