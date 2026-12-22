// Persistent UI settings (localStorage) and shareable URL hash (#preset=…&seed=…&level=…).
//
// Everything is validated on load, so a corrupt or outdated stored value can never break boot.

const STORAGE_KEY = 'geosim.settings.v1';

export const PRESETS = ['earth', 'pangaea', 'continents', 'archipelago'];
export const LEVELS = [5, 6, 7];
export const SPEED_MIN = 0.25;
export const SPEED_MAX = 200;

/** Defaults: Present-day Earth at medium resolution, terrain view, boundaries and water on. */
export const DEFAULT_SETTINGS = Object.freeze({
  config: { preset: 'earth', seed: 20251211, level: 6, plateCount: 12, continentalFraction: 0.3, hotspotCount: 12 },
  params: {
    dt: 1, speedScale: 1, erosion: true, sedimentation: true, hotspots: true, rifting: true,
    suturing: true, plateDynamics: true, eustasy: true, seaLevelOffsetKm: 0,
  },
  speed: 8,
  view: {
    mode: 'terrain',
    overlays: {
      boundaries: true, arrows: false, hotspots: false, graticule: false,
      water: true, atmosphere: true, stars: true, autoRotate: false,
    },
    exaggeration: 20,
    waterOpacity: 0.85,
  },
  ui: {
    sections: { world: true, simulation: true, view: true },
    drawer: { open: false, tab: 'section', height: 280 },
  },
});

const VIEW_MODES = ['terrain', 'elevation', 'plates', 'age', 'crust', 'thickness', 'magnetic', 'activity', 'speed'];

function clamp(v, lo, hi, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, n));
}

function bool(v, fallback) {
  return typeof v === 'boolean' ? v : fallback;
}

/** Normalise a world config (clamped, integer where needed). */
export function sanitizeConfig(c = {}, base = DEFAULT_SETTINGS.config) {
  return {
    preset: PRESETS.includes(c.preset) ? c.preset : base.preset,
    seed: Math.floor(clamp(c.seed, 0, 4294967295, base.seed)),
    level: LEVELS.includes(Number(c.level)) ? Number(c.level) : base.level,
    plateCount: Math.round(clamp(c.plateCount, 4, 30, base.plateCount)),
    continentalFraction: Math.round(clamp(c.continentalFraction, 0.05, 0.7, base.continentalFraction) * 100) / 100,
    hotspotCount: Math.round(clamp(c.hotspotCount, 0, 30, base.hotspotCount)),
  };
}

function sanitizeParams(p = {}) {
  const d = DEFAULT_SETTINGS.params;
  return {
    dt: [0.5, 1, 2].includes(Number(p.dt)) ? Number(p.dt) : d.dt,
    speedScale: Math.round(clamp(p.speedScale, 0.25, 3, d.speedScale) * 100) / 100,
    erosion: bool(p.erosion, d.erosion),
    sedimentation: bool(p.sedimentation, d.sedimentation),
    hotspots: bool(p.hotspots, d.hotspots),
    rifting: bool(p.rifting, d.rifting),
    suturing: bool(p.suturing, d.suturing),
    plateDynamics: bool(p.plateDynamics, d.plateDynamics),
    eustasy: bool(p.eustasy, d.eustasy),
    seaLevelOffsetKm: clamp(p.seaLevelOffsetKm, -2, 2, d.seaLevelOffsetKm),
  };
}

function sanitize(raw) {
  const d = DEFAULT_SETTINGS;
  const s = raw && typeof raw === 'object' ? raw : {};
  const view = s.view || {};
  const ov = view.overlays || {};
  const ui = s.ui || {};
  const sections = ui.sections || {};
  const drawer = ui.drawer || {};
  return {
    config: sanitizeConfig(s.config),
    params: sanitizeParams(s.params),
    speed: clamp(s.speed, SPEED_MIN, SPEED_MAX, d.speed),
    view: {
      mode: VIEW_MODES.includes(view.mode) ? view.mode : d.view.mode,
      overlays: Object.fromEntries(Object.entries(d.view.overlays).map(([k, v]) => [k, bool(ov[k], v)])),
      exaggeration: Math.round(clamp(view.exaggeration, 0, 80, d.view.exaggeration)),
      waterOpacity: clamp(view.waterOpacity, 0, 1, d.view.waterOpacity),
    },
    ui: {
      sections: Object.fromEntries(Object.entries(d.ui.sections).map(([k, v]) => [k, bool(sections[k], v)])),
      drawer: {
        open: bool(drawer.open, d.ui.drawer.open),
        tab: drawer.tab === 'charts' ? 'charts' : 'section',
        height: Math.round(clamp(drawer.height, 140, 900, d.ui.drawer.height)),
      },
    },
  };
}

/** Load settings from localStorage (defaults when missing or invalid). */
export function loadSettings() {
  try {
    const text = window.localStorage.getItem(STORAGE_KEY);
    return sanitize(text ? JSON.parse(text) : null);
  } catch {
    return sanitize(null);
  }
}

let saveTimer = 0;

/** Save settings (debounced). */
export function saveSettings(settings) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch {
      // Storage may be unavailable (private mode, quota); settings then last for the session only.
    }
  }, 250);
}

/**
 * Parse `#preset=earth&seed=123&level=6` (any subset). Returns a partial config or null.
 * @param {string} hash location.hash
 */
export function parseHash(hash) {
  const text = String(hash || '').replace(/^#/, '');
  if (!text) return null;
  const q = new URLSearchParams(text);
  const out = {};
  if (q.has('preset') && PRESETS.includes(q.get('preset'))) out.preset = q.get('preset');
  if (q.has('seed') && /^\d+$/.test(q.get('seed'))) out.seed = Number(q.get('seed'));
  if (q.has('level') && LEVELS.includes(Number(q.get('level')))) out.level = Number(q.get('level'));
  return Object.keys(out).length ? out : null;
}

/** Hash string for a config. */
export function formatHash(config) {
  return `#preset=${encodeURIComponent(config.preset)}&seed=${config.seed >>> 0}&level=${config.level}`;
}

/** Replace the URL hash without adding a history entry. */
export function writeHash(config) {
  const h = formatHash(config);
  if (window.location.hash !== h) {
    try {
      window.history.replaceState(null, '', h);
    } catch {
      // file:// or sandboxed contexts may refuse; the hash is only a convenience.
    }
  }
}

/** Random 32-bit seed (never 0). */
export function randomSeed() {
  const a = new Uint32Array(1);
  (window.crypto || globalThis.crypto).getRandomValues(a);
  return a[0] % 4294967295 + 1;
}

/** Log-scale mapping between the 0..1000 speed slider and Myr/s (0.25..200). */
export function speedFromSlider(v) {
  const t = clamp(v, 0, 1000, 500) / 1000;
  return SPEED_MIN * Math.pow(SPEED_MAX / SPEED_MIN, t);
}

export function sliderFromSpeed(myrPerSecond) {
  const s = clamp(myrPerSecond, SPEED_MIN, SPEED_MAX, 8);
  return Math.round((Math.log(s / SPEED_MIN) / Math.log(SPEED_MAX / SPEED_MIN)) * 1000);
}

/** Round a speed to a friendly value for display and messaging. */
export function niceSpeed(myrPerSecond) {
  const s = myrPerSecond;
  if (s < 1) return Math.round(s * 20) / 20;
  if (s < 10) return Math.round(s * 4) / 4;
  if (s < 50) return Math.round(s);
  return Math.round(s / 5) * 5;
}

export function formatSpeed(myrPerSecond) {
  const s = niceSpeed(myrPerSecond);
  return `${s < 10 ? String(s) : s.toFixed(0)} Myr/s`;
}
