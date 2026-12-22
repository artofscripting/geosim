// Rigid-plate kinematics on the unit sphere: quaternions, Euler poles, surface
// velocities and plate-boundary classification. Shared by the worker and the UI.
//
// Units: angular velocity vectors (omega) are in radians per Myr, expressed in the
// world frame (see grid.js for the axis convention). A surface velocity
// omega x r on the unit sphere times EARTH_RADIUS_KM gives km/Myr; 10 km/Myr = 1 cm/yr.

import { EARTH_RADIUS_KM, latLonToVec, vecToLatLon } from './grid.js';

export const KM_PER_MYR_PER_CM_PER_YR = 10;
const DEG = Math.PI / 180;

export const BOUNDARY = Object.freeze({ NONE: 0, CONVERGENT: 1, DIVERGENT: 2, TRANSFORM: 3 });
export const BOUNDARY_NAMES = ['none', 'convergent', 'divergent', 'transform'];

// ---------------------------------------------------------------- quaternions
// Stored as [x, y, z, w].

export function quatIdentity(out = new Float64Array(4)) {
  out[0] = 0; out[1] = 0; out[2] = 0; out[3] = 1;
  return out;
}

export function quatFromAxisAngle(ax, ay, az, angle, out = new Float64Array(4)) {
  const len = Math.hypot(ax, ay, az);
  if (len < 1e-15 || angle === 0) return quatIdentity(out);
  const s = Math.sin(angle / 2) / len;
  out[0] = ax * s; out[1] = ay * s; out[2] = az * s; out[3] = Math.cos(angle / 2);
  return out;
}

/** out = a * b (apply b first, then a). Safe when out aliases a or b. */
export function quatMultiply(a, b, out = new Float64Array(4)) {
  const ax = a[0], ay = a[1], az = a[2], aw = a[3];
  const bx = b[0], by = b[1], bz = b[2], bw = b[3];
  out[0] = aw * bx + ax * bw + ay * bz - az * by;
  out[1] = aw * by - ax * bz + ay * bw + az * bx;
  out[2] = aw * bz + ax * by - ay * bx + az * bw;
  out[3] = aw * bw - ax * bx - ay * by - az * bz;
  return out;
}

export function quatNormalize(q) {
  const l = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  q[0] /= l; q[1] /= l; q[2] /= l; q[3] /= l;
  return q;
}

export function quatConjugate(q, out = new Float64Array(4)) {
  out[0] = -q[0]; out[1] = -q[1]; out[2] = -q[2]; out[3] = q[3];
  return out;
}

/** Row-major 3x3 rotation matrix equivalent to rotating by q. */
export function quatToMatrix(q, out = new Float64Array(9)) {
  const x = q[0], y = q[1], z = q[2], w = q[3];
  const xx = x * x, yy = y * y, zz = z * z;
  const xy = x * y, xz = x * z, yz = y * z, wx = w * x, wy = w * y, wz = w * z;
  out[0] = 1 - 2 * (yy + zz); out[1] = 2 * (xy - wz);     out[2] = 2 * (xz + wy);
  out[3] = 2 * (xy + wz);     out[4] = 1 - 2 * (xx + zz); out[5] = 2 * (yz - wx);
  out[6] = 2 * (xz - wy);     out[7] = 2 * (yz + wx);     out[8] = 1 - 2 * (xx + yy);
  return out;
}

/** out = M v */
export function matMulVec(m, x, y, z, out = new Float64Array(3)) {
  out[0] = m[0] * x + m[1] * y + m[2] * z;
  out[1] = m[3] * x + m[4] * y + m[5] * z;
  out[2] = m[6] * x + m[7] * y + m[8] * z;
  return out;
}

/** out = M^T v (inverse rotation). */
export function matTMulVec(m, x, y, z, out = new Float64Array(3)) {
  out[0] = m[0] * x + m[3] * y + m[6] * z;
  out[1] = m[1] * x + m[4] * y + m[7] * z;
  out[2] = m[2] * x + m[5] * y + m[8] * z;
  return out;
}

export function rotateByQuat(q, x, y, z, out = new Float64Array(3)) {
  return matMulVec(quatToMatrix(q), x, y, z, out);
}

// ---------------------------------------------------------------- Euler poles

/** Angular velocity vector (rad/Myr, world frame) from an Euler pole and rate in deg/Myr. */
export function omegaFromPole(latDeg, lonDeg, degPerMyr, out = new Float64Array(3)) {
  const p = latLonToVec(latDeg, lonDeg);
  const w = degPerMyr * DEG;
  out[0] = p[0] * w; out[1] = p[1] * w; out[2] = p[2] * w;
  return out;
}

/** Inverse of omegaFromPole: { lat, lon, degPerMyr } with degPerMyr >= 0. */
export function poleFromOmega(omega) {
  const w = Math.hypot(omega[0], omega[1], omega[2]);
  if (w < 1e-15) return { lat: 90, lon: 0, degPerMyr: 0 };
  const { lat, lon } = vecToLatLon(omega[0], omega[1], omega[2]);
  return { lat, lon, degPerMyr: w / DEG };
}

/** Surface velocity omega x r at unit vector r, in km/Myr (world frame). */
export function surfaceVelocity(omega, x, y, z, out = new Float64Array(3)) {
  const R = EARTH_RADIUS_KM;
  out[0] = (omega[1] * z - omega[2] * y) * R;
  out[1] = (omega[2] * x - omega[0] * z) * R;
  out[2] = (omega[0] * y - omega[1] * x) * R;
  return out;
}

/** Surface speed in cm/yr at unit vector r. */
export function surfaceSpeedCmYr(omega, x, y, z) {
  const v = surfaceVelocity(omega, x, y, z);
  return Math.hypot(v[0], v[1], v[2]) / KM_PER_MYR_PER_CM_PER_YR;
}

/** East/north components (km/Myr) of a world-frame tangent vector at unit vector r. */
export function toEastNorth(vx, vy, vz, x, y, z) {
  // east = normalize(north_pole x r) = normalize((z, 0, -x)) for +Y north
  const h = Math.hypot(x, z);
  if (h < 1e-12) return { east: 0, north: 0 };
  const ex = z / h, ez = -x / h;
  // north = r x east
  const nx = y * ez - 0, ny = z * ex - x * ez, nz = 0 - y * ex;
  return { east: vx * ex + vz * ez, north: vx * nx + vy * ny + vz * nz };
}

/**
 * Classify the boundary between plate A (at unit vector a) and plate B (at unit vector b),
 * where a and b are adjacent cells. Velocities are evaluated at the boundary midpoint.
 * Returns { type, normalRate, tangentialRate, relSpeed } with rates in km/Myr;
 * normalRate > 0 means the plates converge.
 */
export function classifyBoundary(omegaA, omegaB, ax, ay, az, bx, by, bz) {
  let mx = ax + bx, my = ay + by, mz = az + bz;
  const ml = Math.hypot(mx, my, mz) || 1;
  mx /= ml; my /= ml; mz /= ml;
  // relative velocity of B with respect to A at the midpoint
  const wx = omegaB[0] - omegaA[0], wy = omegaB[1] - omegaA[1], wz = omegaB[2] - omegaA[2];
  const R = EARTH_RADIUS_KM;
  const rx = (wy * mz - wz * my) * R, ry = (wz * mx - wx * mz) * R, rz = (wx * my - wy * mx) * R;
  // unit tangent direction from A towards B
  let dx = bx - ax, dy = by - ay, dz = bz - az;
  const dm = dx * mx + dy * my + dz * mz;
  dx -= dm * mx; dy -= dm * my; dz -= dm * mz;
  const dl = Math.hypot(dx, dy, dz) || 1;
  dx /= dl; dy /= dl; dz /= dl;
  const along = rx * dx + ry * dy + rz * dz; // > 0: B moves away from A
  const tx = rx - along * dx, ty = ry - along * dy, tz = rz - along * dz;
  const tangential = Math.hypot(tx, ty, tz);
  const normalRate = -along;
  let type;
  if (Math.abs(along) >= 0.5 * tangential) type = normalRate > 0 ? BOUNDARY.CONVERGENT : BOUNDARY.DIVERGENT;
  else type = BOUNDARY.TRANSFORM;
  return { type, normalRate, tangentialRate: tangential, relSpeed: Math.hypot(rx, ry, rz) };
}
