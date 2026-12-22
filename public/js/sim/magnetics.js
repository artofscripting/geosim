// Geomagnetic polarity timeline used to paint magnetic "stripes" on oceanic crust.
// Deterministic for a given seed, so the worker and the UI agree without messaging.
//
// Times are absolute simulation times in Myr (t = 0 at simulation start; crust that
// already existed at the start has negative formation times). A cell's formation
// time is (simTime - age).

import { mulberry32 } from './rng.js';

const T_MIN = -4000;
const T_MAX = 20000;

/**
 * @param {number} seed
 * @param {number} meanChronMyr mean polarity-interval length. Stripes narrower than a
 *        grid cell are invisible, so the UI scales this with grid resolution.
 */
export function createPolarityTimeline(seed, meanChronMyr = 4) {
  const rnd = mulberry32((seed ^ 0x9e3779b9) >>> 0);
  const times = [];
  let t = T_MIN;
  while (t < T_MAX) {
    // Mix of short and long chrons; occasional "superchron" for variety.
    const u = rnd();
    let len = -Math.log(1 - rnd()) * meanChronMyr;
    if (u < 0.01) len *= 8;
    len = Math.max(0.15 * meanChronMyr, len);
    t += len;
    times.push(t);
  }
  const reversals = Float64Array.from(times);
  // Present-day (t = 0) is defined as normal polarity.
  let lo = 0, hi = reversals.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (reversals[mid] <= 0) lo = mid + 1; else hi = mid; }
  const parityAtZero = lo & 1;

  function polarityAt(time) {
    if (!(time > T_MIN)) time = T_MIN + 1e-6;
    let a = 0, b = reversals.length;
    while (a < b) { const m = (a + b) >> 1; if (reversals[m] <= time) a = m + 1; else b = m; }
    return ((a & 1) === parityAtZero) ? 1 : -1;
  }

  return { reversals, meanChronMyr, polarityAt };
}
