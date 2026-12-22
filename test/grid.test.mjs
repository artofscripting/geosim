import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGrid, latLonToVec, vecToLatLon, vertexCountForLevel } from '../public/js/sim/grid.js';

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('vertex/triangle/edge counts and degrees', () => {
  for (let level = 0; level <= 5; level++) {
    const g = createGrid(level);
    assert.equal(g.count, vertexCountForLevel(level));
    assert.equal(g.triCount, 20 * 4 ** level);
    assert.equal(g.edgeCount, g.count + g.triCount - 2);
    let fives = 0;
    for (let i = 0; i < g.count; i++) {
      const d = g.nbrOffset[i + 1] - g.nbrOffset[i];
      if (d === 5) fives++;
      else assert.equal(d, 6, `vertex ${i} degree ${d}`);
    }
    assert.equal(fives, 12);
    for (let e = 0; e < g.edgeCount; e++) {
      assert.ok(g.edgeT0[e] >= 0 && g.edgeT1[e] >= 0, 'every edge has two triangles');
    }
  }
});

test('triangles are counter-clockwise viewed from outside', () => {
  const g = createGrid(4);
  const p = g.pos;
  for (let t = 0; t < g.triCount; t++) {
    const a = g.tris[t * 3], b = g.tris[t * 3 + 1], c = g.tris[t * 3 + 2];
    const ux = p[b * 3] - p[a * 3], uy = p[b * 3 + 1] - p[a * 3 + 1], uz = p[b * 3 + 2] - p[a * 3 + 2];
    const vx = p[c * 3] - p[a * 3], vy = p[c * 3 + 1] - p[a * 3 + 1], vz = p[c * 3 + 2] - p[a * 3 + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    assert.ok(nx * p[a * 3] + ny * p[a * 3 + 1] + nz * p[a * 3 + 2] > 0, `triangle ${t} faces inward`);
  }
});

test('cell areas sum to 4*pi', () => {
  const g = createGrid(5);
  let s = 0;
  for (const a of g.cellArea) s += a;
  assert.ok(Math.abs(s - 4 * Math.PI) < 1e-3, `area sum ${s}`);
});

test('neighbour lists are sorted counter-clockwise', () => {
  const g = createGrid(3);
  const p = g.pos;
  for (let i = 0; i < g.count; i++) {
    const s = g.nbrOffset[i], e = g.nbrOffset[i + 1];
    for (let k = s; k < e; k++) {
      const a = g.nbrList[k], b = g.nbrList[k + 1 < e ? k + 1 : s];
      // (a - i) x (b - i) should point outward
      const ax = p[a * 3] - p[i * 3], ay = p[a * 3 + 1] - p[i * 3 + 1], az = p[a * 3 + 2] - p[i * 3 + 2];
      const bx = p[b * 3] - p[i * 3], by = p[b * 3 + 1] - p[i * 3 + 1], bz = p[b * 3 + 2] - p[i * 3 + 2];
      const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
      assert.ok(nx * p[i * 3] + ny * p[i * 3 + 1] + nz * p[i * 3 + 2] > 0);
    }
  }
});

test('nearest() agrees with brute force', () => {
  for (const level of [3, 5, 6]) {
    const g = createGrid(level);
    const rnd = mulberry32(42 + level);
    let hint = -1;
    for (let q = 0; q < 3000; q++) {
      const z = rnd() * 2 - 1, th = rnd() * Math.PI * 2, r = Math.sqrt(1 - z * z);
      const x = r * Math.cos(th), y = r * Math.sin(th);
      let best = -1, bd = -2;
      for (let i = 0; i < g.count; i++) {
        const d = g.pos[i * 3] * x + g.pos[i * 3 + 1] * y + g.pos[i * 3 + 2] * z;
        if (d > bd) { bd = d; best = i; }
      }
      const got = g.nearest(x, y, z);
      const gd = g.pos[got * 3] * x + g.pos[got * 3 + 1] * y + g.pos[got * 3 + 2] * z;
      assert.ok(Math.abs(gd - bd) < 1e-6, `level ${level}: nearest ${got} (${gd}) vs brute ${best} (${bd})`);
      const withHint = g.nearest(x * 3, y * 3, z * 3, hint);
      const hd = g.pos[withHint * 3] * x + g.pos[withHint * 3 + 1] * y + g.pos[withHint * 3 + 2] * z;
      assert.ok(Math.abs(hd - bd) < 1e-6, 'hinted / unnormalised query');
      hint = got;
    }
  }
});

test('lat/lon round trip and axis convention', () => {
  const v = latLonToVec(0, 90);
  assert.ok(Math.abs(v[2] + 1) < 1e-12, 'lon +90 is -Z');
  const n = latLonToVec(90, 0);
  assert.ok(Math.abs(n[1] - 1) < 1e-12, 'north is +Y');
  for (const [la, lo] of [[10, 20], [-45, -170], [60, 179], [-89, 3]]) {
    const p = latLonToVec(la, lo);
    const r = vecToLatLon(p[0], p[1], p[2]);
    assert.ok(Math.abs(r.lat - la) < 1e-9 && Math.abs(r.lon - lo) < 1e-9);
  }
});

test('nearest() throughput', () => {
  const g = createGrid(6);
  const rnd = mulberry32(7);
  const N = 500000;
  const qs = new Float64Array(N * 3);
  for (let i = 0; i < N; i++) {
    const z = rnd() * 2 - 1, th = rnd() * Math.PI * 2, r = Math.sqrt(1 - z * z);
    qs[i * 3] = r * Math.cos(th); qs[i * 3 + 1] = r * Math.sin(th); qs[i * 3 + 2] = z;
  }
  const t0 = performance.now();
  let acc = 0;
  for (let i = 0; i < N; i++) acc += g.nearest(qs[i * 3], qs[i * 3 + 1], qs[i * 3 + 2]);
  const ms = performance.now() - t0;
  console.log(`level 6: ${N} random nearest() in ${ms.toFixed(1)} ms (${(ms * 1e6 / N).toFixed(0)} ns/query), lutRes ${g.lutRes}, spacing ${g.meanSpacingKm.toFixed(1)} km`);
  assert.ok(acc > 0);
});
