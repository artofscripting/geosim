import { test } from 'node:test';
import assert from 'node:assert/strict';
import { latLonToVec } from '../public/js/sim/grid.js';
import {
  quatFromAxisAngle, quatMultiply, quatToMatrix, matMulVec, matTMulVec, omegaFromPole, poleFromOmega,
  surfaceVelocity, surfaceSpeedCmYr, toEastNorth, classifyBoundary, BOUNDARY,
} from '../public/js/sim/kinematics.js';
import {
  crustElevation, oceanDepthFromAge, oceanAgeFromDepth, continentalThicknessForElevation,
  subductionScore, lithosphereThickness,
} from '../public/js/sim/crust.js';
import { createPolarityTimeline } from '../public/js/sim/magnetics.js';
import { createRng } from '../public/js/sim/rng.js';

const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg ?? ''} ${a} vs ${b}`);

test('positive rotation about north pole moves points east', () => {
  const q = quatFromAxisAngle(0, 1, 0, Math.PI / 2);
  const v = matMulVec(quatToMatrix(q), 1, 0, 0); // lon 0
  const e = latLonToVec(0, 90);
  near(v[0], e[0], 1e-12); near(v[1], e[1], 1e-12); near(v[2], e[2], 1e-12);
  const back = matTMulVec(quatToMatrix(q), v[0], v[1], v[2]);
  near(back[0], 1, 1e-12); near(back[2], 0, 1e-12);
});

test('quaternion composition', () => {
  const a = quatFromAxisAngle(1, 2, 3, 0.7);
  const b = quatFromAxisAngle(-2, 0.5, 1, 1.1);
  const ab = quatMultiply(a, b);
  const p = [0.3, -0.4, 0.866];
  const v1 = matMulVec(quatToMatrix(a), ...matMulVec(quatToMatrix(b), ...p));
  const v2 = matMulVec(quatToMatrix(ab), ...p);
  for (let i = 0; i < 3; i++) near(v1[i], v2[i], 1e-12);
});

test('Pacific plate at Hawaii moves ~7 cm/yr towards WNW (NNR-MORVEL56)', () => {
  const omega = omegaFromPole(-63.58, 114.70, 0.651);
  const r = latLonToVec(19.9, -155.6);
  const v = surfaceVelocity(omega, r[0], r[1], r[2]);
  const { east, north } = toEastNorth(v[0], v[1], v[2], r[0], r[1], r[2]);
  const speed = surfaceSpeedCmYr(omega, r[0], r[1], r[2]);
  assert.ok(speed > 6 && speed < 8.5, `speed ${speed}`);
  assert.ok(east < 0 && north > 0 && -east > north, `east ${east} north ${north}`);
  const pole = poleFromOmega(omega);
  near(pole.lat, -63.58, 1e-9); near(pole.lon, 114.70, 1e-9); near(pole.degPerMyr, 0.651, 1e-12);
});

test('boundary classification', () => {
  const a = latLonToVec(0, -0.5), b = latLonToVec(0, 0.5);
  // A rotates westward about the north pole, B eastward: they separate.
  const west = omegaFromPole(90, 0, -0.5), east = omegaFromPole(90, 0, 0.5);
  assert.equal(classifyBoundary(west, east, ...a, ...b).type, BOUNDARY.DIVERGENT);
  assert.equal(classifyBoundary(east, west, ...a, ...b).type, BOUNDARY.CONVERGENT);
  const north = omegaFromPole(0, -90, 0.5); // pole on the equator at lon -90 -> motion at lon 0 is northward
  const c = classifyBoundary(new Float64Array(3), north, ...a, ...b);
  assert.equal(c.type, BOUNDARY.TRANSFORM);
  assert.ok(c.tangentialRate > 40, `tangential ${c.tangentialRate}`);
});

test('crust elevation model', () => {
  near(crustElevation(35, 1, 1000), 0.45, 1e-9, 'reference continent');
  near(crustElevation(7, 0, 0), -2.6, 1e-9, 'ridge crest');
  near(crustElevation(7, 0, 100), -oceanDepthFromAge(100), 1e-9, 'old seafloor');
  assert.ok(crustElevation(65, 1, 500) > 4.5 && crustElevation(65, 1, 500) < 6.5, 'orogen');
  assert.ok(crustElevation(28, 1, 500) < 0, 'thinned margin is submerged');
  for (const d of [2.6, 3.0, 4.0, 4.5, 5.0, 5.4]) near(oceanDepthFromAge(oceanAgeFromDepth(d)), d, 1e-6, `depth ${d}`);
  for (const e of [-1.5, -0.2, 0.3, 2, 5]) near(crustElevation(continentalThicknessForElevation(e), 1, 100), e, 1e-9, `elev ${e}`);
  assert.ok(subductionScore(7, 0, 120) > subductionScore(7, 0, 10), 'old oceanic subducts under young');
  assert.ok(subductionScore(7, 0, 5) > subductionScore(35, 1, 1000), 'oceanic subducts under continental');
  assert.ok(lithosphereThickness(0, 100) > lithosphereThickness(0, 10));
});

test('magnetic polarity timeline', () => {
  const tl = createPolarityTimeline(1234, 4);
  assert.equal(tl.polarityAt(0), 1);
  const tl2 = createPolarityTimeline(1234, 4);
  let flips = 0, prev = tl.polarityAt(-200);
  for (let t = -200; t <= 200; t += 0.25) {
    const p = tl.polarityAt(t);
    assert.equal(p, tl2.polarityAt(t));
    if (p !== prev) flips++;
    prev = p;
  }
  assert.ok(flips > 40 && flips < 200, `flips ${flips}`);
});

test('rng determinism', () => {
  const a = createRng(99), b = createRng(99);
  for (let i = 0; i < 100; i++) assert.equal(a.next(), b.next());
  const c = createRng('earth');
  const v = c.unitVector();
  near(Math.hypot(v[0], v[1], v[2]), 1, 1e-12);
});
