// World-generation helpers shared by the procedural presets (presets.js), the Earth
// preset (earth.js) and the simulation (hotspot footprints): a typed-array min-heap,
// static boundary classification, ridge-distance ocean ages, ring distances, connected
// components and hotspot footprints.

import { EARTH_RADIUS_KM } from './grid.js';
import { BOUNDARY } from './kinematics.js';

const R_KM = EARTH_RADIUS_KM;

/** Binary min-heap of (key: float, value: int) pairs backed by typed arrays. */
export class MinHeap {
  constructor(capacity = 1024) {
    this.keys = new Float64Array(capacity);
    this.vals = new Int32Array(capacity);
    this.size = 0;
    this.lastKey = 0;
  }

  push(key, val) {
    if (this.size === this.keys.length) {
      const k = new Float64Array(this.keys.length * 2); k.set(this.keys); this.keys = k;
      const v = new Int32Array(this.vals.length * 2); v.set(this.vals); this.vals = v;
    }
    const keys = this.keys, vals = this.vals;
    let n = this.size++;
    while (n > 0) {
      const parent = (n - 1) >> 1;
      if (keys[parent] <= key) break;
      keys[n] = keys[parent]; vals[n] = vals[parent];
      n = parent;
    }
    keys[n] = key; vals[n] = val;
  }

  /** Remove and return the value with the smallest key (its key is left in `lastKey`). */
  pop() {
    const keys = this.keys, vals = this.vals;
    const topVal = vals[0];
    this.lastKey = keys[0];
    const last = --this.size;
    if (last > 0) {
      const key = keys[last], val = vals[last];
      let n = 0;
      for (;;) {
        let c = 2 * n + 1;
        if (c >= last) break;
        if (c + 1 < last && keys[c + 1] < keys[c]) c++;
        if (keys[c] >= key) break;
        keys[n] = keys[c]; vals[n] = vals[c];
        n = c;
      }
      keys[n] = key; vals[n] = val;
    }
    return topVal;
  }
}

/** Great-circle distance in km between grid cells a and b. */
export function cellDistanceKm(grid, a, b) {
  const p = grid.pos;
  const d = p[a * 3] * p[b * 3] + p[a * 3 + 1] * p[b * 3 + 1] + p[a * 3 + 2] * p[b * 3 + 2];
  return Math.acos(Math.max(-1, Math.min(1, d))) * R_KM;
}

/**
 * Classify the boundary between plates on a static ownership map. For each cell keeps the
 * neighbour with the largest |normal rate| (same maths as kinematics.classifyBoundary).
 * @param {object} grid
 * @param {Int16Array} owner plate id per cell
 * @param {(id:number) => ArrayLike<number>} omegaOf angular velocity (rad/Myr) of a plate
 * @returns {{type: Uint8Array, normalRate: Float32Array}} normalRate in km/Myr, > 0 converging
 */
export function classifyStaticBoundaries(grid, owner, omegaOf) {
  const V = grid.count, pos = grid.pos;
  const type = new Uint8Array(V);
  const normalRate = new Float32Array(V);
  const best = new Float32Array(V).fill(-1);
  for (let e = 0; e < grid.edgeCount; e++) {
    const a = grid.edgeA[e], b = grid.edgeB[e];
    if (owner[a] === owner[b]) continue;
    const wa = omegaOf(owner[a]), wb = omegaOf(owner[b]);
    const ax = pos[a * 3], ay = pos[a * 3 + 1], az = pos[a * 3 + 2];
    const bx = pos[b * 3], by = pos[b * 3 + 1], bz = pos[b * 3 + 2];
    let mx = ax + bx, my = ay + by, mz = az + bz;
    const ml = Math.hypot(mx, my, mz) || 1;
    mx /= ml; my /= ml; mz /= ml;
    const wx = wb[0] - wa[0], wy = wb[1] - wa[1], wz = wb[2] - wa[2];
    const rx = (wy * mz - wz * my) * R_KM, ry = (wz * mx - wx * mz) * R_KM, rz = (wx * my - wy * mx) * R_KM;
    let dx = bx - ax, dy = by - ay, dz = bz - az;
    const dm = dx * mx + dy * my + dz * mz;
    dx -= dm * mx; dy -= dm * my; dz -= dm * mz;
    const dl = Math.hypot(dx, dy, dz) || 1;
    dx /= dl; dy /= dl; dz /= dl;
    const along = rx * dx + ry * dy + rz * dz;
    const tangential = Math.hypot(rx - along * dx, ry - along * dy, rz - along * dz);
    const nr = -along;
    let t;
    if (Math.abs(along) >= 0.5 * tangential) t = nr > 0 ? BOUNDARY.CONVERGENT : BOUNDARY.DIVERGENT;
    else t = BOUNDARY.TRANSFORM;
    const key = Math.abs(nr);
    if (key > best[a]) { best[a] = key; type[a] = t; normalRate[a] = nr; }
    if (key > best[b]) { best[b] = key; type[b] = t; normalRate[b] = nr; }
  }
  return { type, normalRate };
}

/**
 * Ocean-floor ages from the nearest divergent boundary, measured through oceanic cells of the
 * same plate: the earliest arrival time distance / halfRate over all ridge cells, where each ridge
 * cell spreads at halfRate = clamp(spreading rate / 2). Keying the search by time (not distance)
 * keeps the field continuous where crust from fast and slow ridges meets.
 * @param {object} grid
 * @param {Int16Array} owner
 * @param {Float32Array} felsic oceanic where < 0.5
 * @param {{type: Uint8Array, normalRate: Float32Array}} boundaries from classifyStaticBoundaries
 * @param {object} [opts] { minHalfRate=10, maxHalfRate=80, maxAge=200 }
 * @returns {Float32Array} age per cell (NaN where no ridge is reachable or the cell is continental)
 */
export function ridgeDistanceAges(grid, owner, felsic, boundaries, opts = {}) {
  const { minHalfRate = 10, maxHalfRate = 80, maxAge = 200 } = opts;
  const V = grid.count;
  const time = new Float64Array(V).fill(Infinity);
  const rate = new Float32Array(V);
  const heap = new MinHeap(V * 2);
  for (let i = 0; i < V; i++) {
    if (felsic[i] >= 0.5 || boundaries.type[i] !== BOUNDARY.DIVERGENT) continue;
    time[i] = 0;
    rate[i] = Math.min(maxHalfRate, Math.max(minHalfRate, -boundaries.normalRate[i] / 2));
    heap.push(0, i);
  }
  const { nbrOffset, nbrList } = grid;
  while (heap.size > 0) {
    const c = heap.pop();
    const t = heap.lastKey;
    if (t > time[c]) continue;
    for (let n = nbrOffset[c]; n < nbrOffset[c + 1]; n++) {
      const j = nbrList[n];
      if (owner[j] !== owner[c] || felsic[j] >= 0.5) continue;
      const nt = t + cellDistanceKm(grid, c, j) / rate[c];
      if (nt < time[j]) { time[j] = nt; rate[j] = rate[c]; heap.push(nt, j); }
    }
  }
  const age = new Float32Array(V).fill(NaN);
  for (let i = 0; i < V; i++) {
    if (time[i] < Infinity) age[i] = Math.min(maxAge, time[i]);
  }
  return age;
}

/**
 * Breadth-first ring distance from every cell where `isSource(i)` is true, limited to
 * `maxRings` (cells farther away get maxRings + 1).
 */
export function ringDistance(grid, isSource, maxRings) {
  const V = grid.count;
  const ring = new Int32Array(V).fill(maxRings + 1);
  let frontier = [];
  for (let i = 0; i < V; i++) if (isSource(i)) { ring[i] = 0; frontier.push(i); }
  const { nbrOffset, nbrList } = grid;
  for (let r = 1; r <= maxRings && frontier.length; r++) {
    const next = [];
    for (const c of frontier) {
      for (let n = nbrOffset[c]; n < nbrOffset[c + 1]; n++) {
        const j = nbrList[n];
        if (ring[j] > r) { ring[j] = r; next.push(j); }
      }
    }
    frontier = next;
  }
  return ring;
}

/**
 * Connected components of the cells where `inSet(i)` is true.
 * @returns {{label: Int32Array, areas: number[]}} label -1 outside the set; areas in steradians
 */
export function connectedComponents(grid, inSet) {
  const V = grid.count;
  const label = new Int32Array(V).fill(-1);
  const areas = [];
  const stack = new Int32Array(V);
  const { nbrOffset, nbrList, cellArea } = grid;
  for (let s = 0; s < V; s++) {
    if (label[s] >= 0 || !inSet(s)) continue;
    const id = areas.length;
    let area = 0, top = 0;
    stack[top++] = s; label[s] = id;
    while (top > 0) {
      const c = stack[--top];
      area += cellArea[c];
      for (let n = nbrOffset[c]; n < nbrOffset[c + 1]; n++) {
        const j = nbrList[n];
        if (label[j] < 0 && inSet(j)) { label[j] = id; stack[top++] = j; }
      }
    }
    areas.push(area);
  }
  return { label, areas };
}

/** Hotspot radius (radians): about max(1.5 cells, 150 km). */
export function hotspotRadiusRad(grid) {
  return Math.max(1.5 * grid.meanSpacing, 150 / R_KM);
}

/**
 * Cells within `radiusRad` of the unit vector `pos`, with smooth weights (1 - (d/r)^2)^2.
 * @returns {{cells: Int32Array, weights: Float32Array}}
 */
export function hotspotFootprint(grid, pos, radiusRad) {
  const p = grid.pos;
  const len = Math.hypot(pos[0], pos[1], pos[2]) || 1;
  const x = pos[0] / len, y = pos[1] / len, z = pos[2] / len;
  const start = grid.nearest(x, y, z);
  const cosR = Math.cos(radiusRad);
  const seen = new Set([start]);
  const queue = [start];
  const cells = [], weights = [];
  for (let q = 0; q < queue.length; q++) {
    const c = queue[q];
    const d = p[c * 3] * x + p[c * 3 + 1] * y + p[c * 3 + 2] * z;
    if (d < cosR && c !== start) continue;
    const ang = Math.acos(Math.max(-1, Math.min(1, d)));
    const u = Math.min(1, ang / radiusRad);
    cells.push(c);
    weights.push((1 - u * u) * (1 - u * u));
    for (let n = grid.nbrOffset[c]; n < grid.nbrOffset[c + 1]; n++) {
      const j = grid.nbrList[n];
      if (!seen.has(j)) { seen.add(j); queue.push(j); }
    }
  }
  return { cells: Int32Array.from(cells), weights: Float32Array.from(weights) };
}

/** Smoothstep on [e0, e1]. */
export function smoothstep(e0, e1, x) {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}
