// Small deterministic random-number helpers shared by the worker and the UI.

/** mulberry32: fast 32-bit seeded PRNG returning floats in [0, 1). */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Hash an arbitrary string or number into a 32-bit unsigned seed. */
export function hashSeed(value) {
  const s = String(value);
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 13; h = Math.imul(h, 0x5bd1e995); h ^= h >>> 15;
  return h >>> 0;
}

/** Seeded RNG object with convenience methods. */
export function createRng(seed) {
  const next = mulberry32(typeof seed === 'number' ? seed >>> 0 : hashSeed(seed));
  let spare = null;
  const rng = {
    next,
    /** uniform float in [a, b) */
    range(a, b) { return a + (b - a) * next(); },
    /** integer in [a, b] inclusive */
    int(a, b) { return a + Math.floor(next() * (b - a + 1)); },
    /** standard normal deviate */
    gaussian() {
      if (spare !== null) { const s = spare; spare = null; return s; }
      let u = 0, v = 0, s = 0;
      do { u = next() * 2 - 1; v = next() * 2 - 1; s = u * u + v * v; } while (s >= 1 || s === 0);
      const m = Math.sqrt(-2 * Math.log(s) / s);
      spare = v * m;
      return u * m;
    },
    /** uniformly distributed unit vector */
    unitVector(out = new Float64Array(3)) {
      const z = next() * 2 - 1;
      const t = next() * Math.PI * 2;
      const r = Math.sqrt(1 - z * z);
      out[0] = r * Math.cos(t); out[1] = z; out[2] = r * Math.sin(t);
      return out;
    },
    /** pick a random element */
    pick(arr) { return arr[Math.floor(next() * arr.length)]; },
    /** exponential deviate with the given mean */
    exponential(mean) { return -Math.log(1 - next()) * mean; },
  };
  return rng;
}
