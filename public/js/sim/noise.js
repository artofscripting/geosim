// Seeded 3D simplex noise with fractal helpers (fbm, ridged multifractal).
//
// Based on Stefan Gustavson's public-domain simplex noise; the permutation table is
// shuffled with the seeded mulberry32 generator so a given seed always yields the same
// field in every thread and in Node. Typical use samples unit-sphere positions scaled by
// a frequency, e.g. noise.fbm(x * 2, y * 2, z * 2, 5).
//
//   const noise = createNoise(seed);
//   noise.noise3(x, y, z)                         -> about [-1, 1]
//   noise.fbm(x, y, z, octaves, lacunarity, gain)  -> about [-1, 1] (normalised by total amplitude)
//   noise.ridged(x, y, z, octaves, lacunarity, gain) -> [0, 1], sharp ridges where noise3 crosses 0

import { mulberry32 } from './rng.js';

const F3 = 1 / 3;
const G3 = 1 / 6;
// 12 edge-midpoint gradients of a cube.
const GRAD3 = new Float64Array([
  1, 1, 0, -1, 1, 0, 1, -1, 0, -1, -1, 0,
  1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0, -1,
  0, 1, 1, 0, -1, 1, 0, 1, -1, 0, -1, -1,
]);
const MAX_OCTAVES = 12;

/**
 * Create a seeded noise generator.
 * @param {number} seed uint32 seed
 * @returns {{noise3: Function, fbm: Function, ridged: Function}}
 */
export function createNoise(seed) {
  const rnd = mulberry32((seed ^ 0x5bd1e995) >>> 0);
  const p = new Uint8Array(256);
  for (let i = 0; i < 256; i++) p[i] = i;
  for (let i = 255; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    const t = p[i]; p[i] = p[j]; p[j] = t;
  }
  const perm = new Uint8Array(512);
  const permMod12 = new Uint8Array(512);
  for (let i = 0; i < 512; i++) {
    perm[i] = p[i & 255];
    permMod12[i] = perm[i] % 12;
  }
  // Per-octave offsets decorrelate octaves (all octaves would otherwise share the origin).
  const offsets = new Float64Array(MAX_OCTAVES * 3);
  for (let i = 0; i < offsets.length; i++) offsets[i] = (rnd() - 0.5) * 512;

  /** Raw simplex noise, roughly in [-1, 1]. */
  function noise3(xin, yin, zin) {
    const s = (xin + yin + zin) * F3;
    const i = Math.floor(xin + s);
    const j = Math.floor(yin + s);
    const k = Math.floor(zin + s);
    const t = (i + j + k) * G3;
    const x0 = xin - (i - t);
    const y0 = yin - (j - t);
    const z0 = zin - (k - t);
    let i1, j1, k1, i2, j2, k2;
    if (x0 >= y0) {
      if (y0 >= z0) { i1 = 1; j1 = 0; k1 = 0; i2 = 1; j2 = 1; k2 = 0; }
      else if (x0 >= z0) { i1 = 1; j1 = 0; k1 = 0; i2 = 1; j2 = 0; k2 = 1; }
      else { i1 = 0; j1 = 0; k1 = 1; i2 = 1; j2 = 0; k2 = 1; }
    } else if (y0 < z0) { i1 = 0; j1 = 0; k1 = 1; i2 = 0; j2 = 1; k2 = 1; }
    else if (x0 < z0) { i1 = 0; j1 = 1; k1 = 0; i2 = 0; j2 = 1; k2 = 1; }
    else { i1 = 0; j1 = 1; k1 = 0; i2 = 1; j2 = 1; k2 = 0; }
    const x1 = x0 - i1 + G3, y1 = y0 - j1 + G3, z1 = z0 - k1 + G3;
    const x2 = x0 - i2 + 2 * G3, y2 = y0 - j2 + 2 * G3, z2 = z0 - k2 + 2 * G3;
    const x3 = x0 - 1 + 3 * G3, y3 = y0 - 1 + 3 * G3, z3 = z0 - 1 + 3 * G3;
    const ii = i & 255, jj = j & 255, kk = k & 255;
    let n = 0;
    let t0 = 0.6 - x0 * x0 - y0 * y0 - z0 * z0;
    if (t0 > 0) {
      const g = permMod12[ii + perm[jj + perm[kk]]] * 3;
      t0 *= t0;
      n += t0 * t0 * (GRAD3[g] * x0 + GRAD3[g + 1] * y0 + GRAD3[g + 2] * z0);
    }
    let t1 = 0.6 - x1 * x1 - y1 * y1 - z1 * z1;
    if (t1 > 0) {
      const g = permMod12[ii + i1 + perm[jj + j1 + perm[kk + k1]]] * 3;
      t1 *= t1;
      n += t1 * t1 * (GRAD3[g] * x1 + GRAD3[g + 1] * y1 + GRAD3[g + 2] * z1);
    }
    let t2 = 0.6 - x2 * x2 - y2 * y2 - z2 * z2;
    if (t2 > 0) {
      const g = permMod12[ii + i2 + perm[jj + j2 + perm[kk + k2]]] * 3;
      t2 *= t2;
      n += t2 * t2 * (GRAD3[g] * x2 + GRAD3[g + 1] * y2 + GRAD3[g + 2] * z2);
    }
    let t3 = 0.6 - x3 * x3 - y3 * y3 - z3 * z3;
    if (t3 > 0) {
      const g = permMod12[ii + 1 + perm[jj + 1 + perm[kk + 1]]] * 3;
      t3 *= t3;
      n += t3 * t3 * (GRAD3[g] * x3 + GRAD3[g + 1] * y3 + GRAD3[g + 2] * z3);
    }
    return 32 * n;
  }

  /** Fractal Brownian motion: sum of octaves normalised by total amplitude (about [-1, 1]). */
  function fbm(x, y, z, octaves = 5, lacunarity = 2, gain = 0.5) {
    const n = Math.min(MAX_OCTAVES, Math.max(1, octaves | 0));
    let amp = 1, freq = 1, sum = 0, norm = 0;
    for (let o = 0; o < n; o++) {
      sum += amp * noise3(x * freq + offsets[o * 3], y * freq + offsets[o * 3 + 1], z * freq + offsets[o * 3 + 2]);
      norm += amp;
      amp *= gain;
      freq *= lacunarity;
    }
    return sum / norm;
  }

  /**
   * Ridged multifractal in [0, 1]: sharp crests along the zero set of the noise, each
   * octave weighted by the previous one so ridges stay crisp (good for mountain belts).
   */
  function ridged(x, y, z, octaves = 5, lacunarity = 2, gain = 0.5) {
    const n = Math.min(MAX_OCTAVES, Math.max(1, octaves | 0));
    let amp = 1, freq = 1, sum = 0, norm = 0, weight = 1;
    for (let o = 0; o < n; o++) {
      let v = 1 - Math.abs(noise3(x * freq + offsets[o * 3], y * freq + offsets[o * 3 + 1], z * freq + offsets[o * 3 + 2]));
      v *= v;
      v *= weight;
      weight = Math.min(1, Math.max(0, v * 2));
      sum += v * amp;
      norm += amp;
      amp *= gain;
      freq *= lacunarity;
    }
    return sum / norm;
  }

  return { noise3, fbm, ridged };
}
