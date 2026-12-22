// Colour utilities shared by the globe renderer and the UI.
//
// Plate colours are generated in OKLCH (perceptually uniform lightness/chroma), so every
// plate reads with the same visual weight whatever its hue. `plateColorHex` is the single
// palette function used for plate swatches (plate table, cross-section band, inspector)
// and, through `plateRgb`, for the Plates view mode and the velocity arrows on the globe.

/** sRGB transfer function (linear 0..1 -> encoded 0..1). */
export function linearToSrgb(x) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  return x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
}

/** Inverse sRGB transfer function (encoded 0..1 -> linear 0..1). */
export function srgbToLinear(x) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
}

// 4096-entry lookup table for fast sRGB -> linear conversion of computed colours.
const LIN_LUT_SIZE = 4096;
const LIN_LUT = new Float32Array(LIN_LUT_SIZE + 1);
for (let i = 0; i <= LIN_LUT_SIZE; i++) LIN_LUT[i] = srgbToLinear(i / LIN_LUT_SIZE);

/** Fast approximate sRGB -> linear (table lookup, input clamped to 0..1). */
export function toLinear(x) {
  if (!(x > 0)) return 0;
  if (x >= 1) return 1;
  return LIN_LUT[(x * LIN_LUT_SIZE + 0.5) | 0];
}

function oklabToLinearSrgb(L, a, b, out) {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ * l_ * l_, m = m_ * m_ * m_, s = s_ * s_ * s_;
  out[0] = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  out[1] = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  out[2] = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  return out;
}

const _lin = [0, 0, 0];

/**
 * OKLCH -> gamma-encoded sRGB (0..1). Out-of-gamut colours are brought into gamut by
 * reducing chroma (bisection), which keeps hue and lightness.
 * @param {number} L lightness 0..1
 * @param {number} C chroma (~0..0.37)
 * @param {number} hDeg hue angle in degrees
 */
export function oklchToSrgb(L, C, hDeg, out = [0, 0, 0]) {
  const h = (hDeg * Math.PI) / 180;
  const ch = Math.cos(h), sh = Math.sin(h);
  const inGamut = (c) => {
    oklabToLinearSrgb(L, c * ch, c * sh, _lin);
    return _lin[0] >= -1e-4 && _lin[0] <= 1.0001 && _lin[1] >= -1e-4 && _lin[1] <= 1.0001 && _lin[2] >= -1e-4 && _lin[2] <= 1.0001;
  };
  let c = C;
  if (!inGamut(c)) {
    let lo = 0, hi = C;
    for (let k = 0; k < 18; k++) {
      const mid = (lo + hi) / 2;
      if (inGamut(mid)) lo = mid; else hi = mid;
    }
    c = lo;
    inGamut(c);
  }
  out[0] = linearToSrgb(_lin[0]);
  out[1] = linearToSrgb(_lin[1]);
  out[2] = linearToSrgb(_lin[2]);
  return out;
}

/** '#rrggbb' from sRGB components 0..1. */
export function rgbToHex(r, g, b) {
  const to = (v) => {
    const n = Math.round(Math.min(1, Math.max(0, v)) * 255);
    return (n < 16 ? '0' : '') + n.toString(16);
  };
  return `#${to(r)}${to(g)}${to(b)}`;
}

/** sRGB components 0..1 from '#rgb' or '#rrggbb'. */
export function hexToRgb(hex, out = [0, 0, 0]) {
  let h = String(hex).trim().replace('#', '');
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  const n = Number.parseInt(h, 16) || 0;
  out[0] = ((n >> 16) & 255) / 255;
  out[1] = ((n >> 8) & 255) / 255;
  out[2] = (n & 255) / 255;
  return out;
}

/** Wrap a plate hue to 0..1 (robust to missing / out-of-range values). */
function wrapHue(hue) {
  const h = Number.isFinite(hue) ? hue % 1 : 0;
  return h < 0 ? h + 1 : h;
}

// Lightness/chroma of the three plate colour variants.
const PLATE_VARIANTS = {
  base: [0.74, 0.135],        // swatches, arrows, UI
  continental: [0.8, 0.11],   // continental crust in the Plates view
  oceanic: [0.53, 0.115],     // oceanic crust in the Plates view
};

/**
 * Plate colour as sRGB 0..1.
 * @param {number} hue plate hue 0..1 (from the simulation)
 * @param {'base'|'continental'|'oceanic'} [variant]
 */
export function plateRgb(hue, variant = 'base', out = [0, 0, 0]) {
  const [L, C] = PLATE_VARIANTS[variant] || PLATE_VARIANTS.base;
  // Offset the hue wheel slightly so hue 0 starts on a warm coral rather than pure pink.
  return oklchToSrgb(L, C, (wrapHue(hue) * 360 + 20) % 360, out);
}

const hexCache = new Map();

/** The palette function: '#rrggbb' base colour for a plate hue (cached). */
export function plateColorHex(hue) {
  const key = Math.round(wrapHue(hue) * 100000);
  let hex = hexCache.get(key);
  if (!hex) {
    const c = plateRgb(key / 100000, 'base');
    hex = rgbToHex(c[0], c[1], c[2]);
    if (hexCache.size > 512) hexCache.clear();
    hexCache.set(key, hex);
  }
  return hex;
}

/** Hue (0..1) of the n-th entry of a golden-ratio sequence, handy for fallbacks. */
export function goldenHue(n) {
  return wrapHue(0.12 + n * 0.6180339887498949);
}
