// Geodesic icosphere grid shared by the simulation worker and the renderer.
//
// Coordinate convention (used everywhere in GeoSim):
//   unit sphere, right-handed, +Y = north pole,
//   x = cos(lat) cos(lon), y = sin(lat), z = -cos(lat) sin(lon)
//   so lon 0 is +X and lon +90 (east) is -Z. A positive rotation about an axis
//   (right-hand rule) is counter-clockwise when viewed from outside above that axis,
//   which matches the Euler-pole convention used for plate motions.
//
// The grid is deterministic: createGrid(level) returns identical data on every call
// and in every thread, so the main thread and the worker can each build their own copy.

export const EARTH_RADIUS_KM = 6371;
const DEG = Math.PI / 180;

export function latLonToVec(latDeg, lonDeg, out = new Float64Array(3)) {
  const lat = latDeg * DEG;
  const lon = lonDeg * DEG;
  const c = Math.cos(lat);
  out[0] = c * Math.cos(lon);
  out[1] = Math.sin(lat);
  out[2] = -c * Math.sin(lon);
  return out;
}

export function vecToLatLon(x, y, z) {
  const r = Math.hypot(x, y, z) || 1;
  const lat = Math.asin(Math.max(-1, Math.min(1, y / r))) / DEG;
  const lon = Math.atan2(-z, x) / DEG;
  return { lat, lon };
}

// Number of vertices for an icosphere subdivision level: 10 * 4^level + 2.
export function vertexCountForLevel(level) {
  return 10 * 4 ** level + 2;
}

const ICO_T = (1 + Math.sqrt(5)) / 2;
const ICO_VERTS = [
  -1, ICO_T, 0, 1, ICO_T, 0, -1, -ICO_T, 0, 1, -ICO_T, 0,
  0, -1, ICO_T, 0, 1, ICO_T, 0, -1, -ICO_T, 0, 1, -ICO_T,
  ICO_T, 0, -1, ICO_T, 0, 1, -ICO_T, 0, -1, -ICO_T, 0, 1,
];
// Counter-clockwise when viewed from outside.
const ICO_FACES = [
  0, 11, 5, 0, 5, 1, 0, 1, 7, 0, 7, 10, 0, 10, 11,
  1, 5, 9, 5, 11, 4, 11, 10, 2, 10, 7, 6, 7, 1, 8,
  3, 9, 4, 3, 4, 2, 3, 2, 6, 3, 6, 8, 3, 8, 9,
  4, 9, 5, 2, 4, 11, 6, 2, 10, 8, 6, 7, 9, 8, 1,
];

function sphericalTriangleArea(ax, ay, az, bx, by, bz, cx, cy, cz) {
  // Van Oosterom & Strackee: tan(E/2) = |a.(b x c)| / (1 + a.b + b.c + c.a)
  const triple = ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
  const denom = 1 + (ax * bx + ay * by + az * bz) + (bx * cx + by * cy + bz * cz) + (cx * ax + cy * ay + cz * az);
  let e = 2 * Math.atan2(Math.abs(triple), denom);
  if (e < 0) e += 2 * Math.PI;
  return e;
}

/**
 * Build a geodesic grid.
 * @param {number} level icosphere subdivision level (0..8). 5 -> 10242 cells, 6 -> 40962, 7 -> 163842.
 */
export function createGrid(level) {
  if (!Number.isInteger(level) || level < 0 || level > 8) throw new Error(`invalid grid level ${level}`);
  const V = vertexCountForLevel(level);
  const T = 20 * 4 ** level;
  const pos64 = new Float64Array(V * 3);
  let nv = 12;
  for (let i = 0; i < 12; i++) {
    const x = ICO_VERTS[i * 3], y = ICO_VERTS[i * 3 + 1], z = ICO_VERTS[i * 3 + 2];
    const r = Math.hypot(x, y, z);
    pos64[i * 3] = x / r; pos64[i * 3 + 1] = y / r; pos64[i * 3 + 2] = z / r;
  }
  let faces = Uint32Array.from(ICO_FACES);
  for (let l = 0; l < level; l++) {
    const nf = faces.length / 3;
    const next = new Uint32Array(nf * 4 * 3);
    const mid = new Map();
    const midpoint = (a, b) => {
      const key = a < b ? a * 1048576 + b : b * 1048576 + a;
      let m = mid.get(key);
      if (m !== undefined) return m;
      const x = pos64[a * 3] + pos64[b * 3];
      const y = pos64[a * 3 + 1] + pos64[b * 3 + 1];
      const z = pos64[a * 3 + 2] + pos64[b * 3 + 2];
      const r = Math.hypot(x, y, z);
      m = nv++;
      pos64[m * 3] = x / r; pos64[m * 3 + 1] = y / r; pos64[m * 3 + 2] = z / r;
      mid.set(key, m);
      return m;
    };
    for (let f = 0; f < nf; f++) {
      const a = faces[f * 3], b = faces[f * 3 + 1], c = faces[f * 3 + 2];
      const ab = midpoint(a, b), bc = midpoint(b, c), ca = midpoint(c, a);
      next.set([a, ab, ca, ab, b, bc, ca, bc, c, ab, bc, ca], f * 12);
    }
    faces = next;
  }
  if (nv !== V || faces.length !== T * 3) throw new Error('icosphere construction mismatch');

  const pos = new Float32Array(pos64);

  // Edges (unique, a < b) with their two adjacent triangles.
  const E = (V + T) - 2; // Euler: V - E + T = 2
  const edgeA = new Int32Array(E);
  const edgeB = new Int32Array(E);
  const edgeT0 = new Int32Array(E).fill(-1);
  const edgeT1 = new Int32Array(E).fill(-1);
  const edgeMap = new Map();
  let ne = 0;
  const degree = new Int32Array(V);
  for (let t = 0; t < T; t++) {
    for (let k = 0; k < 3; k++) {
      const a = faces[t * 3 + k];
      const b = faces[t * 3 + ((k + 1) % 3)];
      const lo = a < b ? a : b;
      const hi = a < b ? b : a;
      const key = lo * 1048576 + hi;
      let e = edgeMap.get(key);
      if (e === undefined) {
        e = ne++;
        edgeMap.set(key, e);
        edgeA[e] = lo; edgeB[e] = hi; edgeT0[e] = t;
        degree[lo]++; degree[hi]++;
      } else {
        edgeT1[e] = t;
      }
    }
  }
  if (ne !== E) throw new Error(`edge count mismatch ${ne} != ${E}`);

  // CSR neighbour lists sorted counter-clockwise (viewed from outside).
  const nbrOffset = new Int32Array(V + 1);
  for (let i = 0; i < V; i++) nbrOffset[i + 1] = nbrOffset[i] + degree[i];
  const nbrList = new Int32Array(nbrOffset[V]);
  const fill = nbrOffset.slice(0, V);
  for (let e = 0; e < E; e++) {
    nbrList[fill[edgeA[e]]++] = edgeB[e];
    nbrList[fill[edgeB[e]]++] = edgeA[e];
  }
  const tmpIdx = [];
  const tmpAng = [];
  for (let i = 0; i < V; i++) {
    const nx = pos64[i * 3], ny = pos64[i * 3 + 1], nz = pos64[i * 3 + 2];
    // tangent basis e1 (perpendicular to n), e2 = n x e1
    let ux = 0, uy = 1, uz = 0;
    if (Math.abs(ny) > 0.9) { ux = 1; uy = 0; uz = 0; }
    const d0 = ux * nx + uy * ny + uz * nz;
    let e1x = ux - d0 * nx, e1y = uy - d0 * ny, e1z = uz - d0 * nz;
    const l1 = Math.hypot(e1x, e1y, e1z);
    e1x /= l1; e1y /= l1; e1z /= l1;
    const e2x = ny * e1z - nz * e1y, e2y = nz * e1x - nx * e1z, e2z = nx * e1y - ny * e1x;
    tmpIdx.length = 0; tmpAng.length = 0;
    for (let k = nbrOffset[i]; k < nbrOffset[i + 1]; k++) {
      const j = nbrList[k];
      const dx = pos64[j * 3] - nx, dy = pos64[j * 3 + 1] - ny, dz = pos64[j * 3 + 2] - nz;
      tmpIdx.push(j);
      tmpAng.push(Math.atan2(dx * e2x + dy * e2y + dz * e2z, dx * e1x + dy * e1y + dz * e1z));
    }
    const order = tmpIdx.map((_, k) => k).sort((p, q) => tmpAng[p] - tmpAng[q]);
    for (let k = 0; k < order.length; k++) nbrList[nbrOffset[i] + k] = tmpIdx[order[k]];
  }

  // Triangle centres (normalised centroids) = approximate Voronoi vertices.
  const triCenter = new Float32Array(T * 3);
  const cellArea = new Float32Array(V);
  for (let t = 0; t < T; t++) {
    const a = faces[t * 3], b = faces[t * 3 + 1], c = faces[t * 3 + 2];
    const ax = pos64[a * 3], ay = pos64[a * 3 + 1], az = pos64[a * 3 + 2];
    const bx = pos64[b * 3], by = pos64[b * 3 + 1], bz = pos64[b * 3 + 2];
    const cx = pos64[c * 3], cy = pos64[c * 3 + 1], cz = pos64[c * 3 + 2];
    const sx = ax + bx + cx, sy = ay + by + cy, sz = az + bz + cz;
    const r = Math.hypot(sx, sy, sz);
    triCenter[t * 3] = sx / r; triCenter[t * 3 + 1] = sy / r; triCenter[t * 3 + 2] = sz / r;
    const area = sphericalTriangleArea(ax, ay, az, bx, by, bz, cx, cy, cz) / 3;
    cellArea[a] += area; cellArea[b] += area; cellArea[c] += area;
  }

  // Spacing statistics (great-circle angle between neighbours, radians).
  let sum = 0, minS = Infinity, maxS = 0;
  for (let e = 0; e < E; e++) {
    const a = edgeA[e], b = edgeB[e];
    const d = pos64[a * 3] * pos64[b * 3] + pos64[a * 3 + 1] * pos64[b * 3 + 1] + pos64[a * 3 + 2] * pos64[b * 3 + 2];
    const ang = Math.acos(Math.max(-1, Math.min(1, d)));
    sum += ang;
    if (ang < minS) minS = ang;
    if (ang > maxS) maxS = ang;
  }
  const meanSpacing = sum / E;

  // Cube-map lookup table for nearest-cell queries.
  const lutRes = Math.max(8, Math.ceil(3.2 / meanSpacing));
  const lut = new Int32Array(6 * lutRes * lutRes);

  const grid = {
    level,
    count: V,
    triCount: T,
    edgeCount: E,
    pos,
    tris: faces,
    nbrOffset,
    nbrList,
    edgeA,
    edgeB,
    edgeT0,
    edgeT1,
    triCenter,
    cellArea,
    meanSpacing,
    minSpacing: minS,
    maxSpacing: maxS,
    meanSpacingKm: meanSpacing * EARTH_RADIUS_KM,
    lutRes,
    lut,
    nearest: null,
  };

  // Greedy walk: move to whichever neighbour is closer to the query direction until none is.
  function walk(start, x, y, z) {
    let cur = start;
    let best = pos[cur * 3] * x + pos[cur * 3 + 1] * y + pos[cur * 3 + 2] * z;
    for (;;) {
      let next = -1;
      for (let k = nbrOffset[cur], end = nbrOffset[cur + 1]; k < end; k++) {
        const j = nbrList[k];
        const d = pos[j * 3] * x + pos[j * 3 + 1] * y + pos[j * 3 + 2] * z;
        if (d > best) { best = d; next = j; }
      }
      if (next < 0) return cur;
      cur = next;
    }
  }

  function texelIndex(x, y, z) {
    const axv = Math.abs(x), ayv = Math.abs(y), azv = Math.abs(z);
    let face, u, v, m;
    if (axv >= ayv && axv >= azv) { m = axv; face = x > 0 ? 0 : 1; u = y; v = z; }
    else if (ayv >= azv) { m = ayv; face = y > 0 ? 2 : 3; u = x; v = z; }
    else { m = azv; face = z > 0 ? 4 : 5; u = x; v = y; }
    let iu = Math.floor(((u / m) + 1) * 0.5 * lutRes);
    let iv = Math.floor(((v / m) + 1) * 0.5 * lutRes);
    if (iu >= lutRes) iu = lutRes - 1; else if (iu < 0) iu = 0;
    if (iv >= lutRes) iv = lutRes - 1; else if (iv < 0) iv = 0;
    return (face * lutRes + iv) * lutRes + iu;
  }

  // Fill the LUT face by face, seeding each walk from the previous texel's answer.
  let seed = 0;
  for (let face = 0; face < 6; face++) {
    for (let iv = 0; iv < lutRes; iv++) {
      for (let iu = 0; iu < lutRes; iu++) {
        const u = ((iu + 0.5) / lutRes) * 2 - 1;
        const v = ((iv + 0.5) / lutRes) * 2 - 1;
        let x, y, z;
        const s = face % 2 === 0 ? 1 : -1;
        if (face < 2) { x = s; y = u; z = v; }
        else if (face < 4) { y = s; x = u; z = v; }
        else { z = s; x = u; y = v; }
        const r = Math.hypot(x, y, z);
        seed = walk(seed, x / r, y / r, z / r);
        lut[(face * lutRes + iv) * lutRes + iu] = seed;
      }
      seed = lut[(face * lutRes + iv) * lutRes];
    }
  }

  /**
   * Index of the grid cell nearest to direction (x, y, z). The vector need not be unit length.
   * @param {number} [hint] optional starting cell (e.g. the previous answer) for coherent queries.
   */
  grid.nearest = function nearest(x, y, z, hint = -1) {
    const start = hint >= 0 ? hint : lut[texelIndex(x, y, z)];
    return walk(start, x, y, z);
  };

  return grid;
}
