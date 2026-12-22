// Simulation tests (SPEC §3.9): presets, invariants over 200 steps, Earth checks, determinism,
// commands, snapshot layout, plus statistical checks of the spreading / gap-filling rules.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGrid, latLonToVec } from '../public/js/sim/grid.js';
import { BOUNDARY, surfaceVelocity, toEastNorth } from '../public/js/sim/kinematics.js';
import { createSimulation, DEFAULT_PARAMS, ACTIVITY } from '../public/js/sim/tectonics.js';
import { createNoise } from '../public/js/sim/noise.js';
import { normalizeConfig } from '../public/js/sim/presets.js';

const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'data');
const bytes = (file) => { const b = fs.readFileSync(path.join(DATA, file)); const u = new Uint8Array(b.byteLength); u.set(b); return u.buffer; };
const earthData = {
  meta: JSON.parse(fs.readFileSync(path.join(DATA, 'earth.json'), 'utf8')),
  elev: new Int16Array(bytes('earth-elev.bin')),
  plates: new Uint8Array(bytes('earth-plates.bin')),
};

const grids = new Map();
const gridFor = (level) => {
  if (!grids.has(level)) grids.set(level, createGrid(level));
  return grids.get(level);
};
const make = (preset, level = 5, extra = {}, params) => createSimulation({
  grid: gridFor(level),
  config: { preset, seed: 1234, plateCount: 12, continentalFraction: preset === 'archipelago' ? 0.08 : 0.35, hotspotCount: 8, ...extra },
  params,
  earthData,
});

const FOUR_PI = 4 * Math.PI;

function continentalArea(sim) {
  let a = 0;
  for (let i = 0; i < sim.count; i++) if (sim.felsic[i] >= 0.5) a += sim.grid.cellArea[i];
  return a / FOUR_PI;
}

/** Every cell owned by a live plate, every world array finite. */
function checkInvariants(sim, label) {
  const ids = new Set(sim.plates.map((p) => p.id));
  for (let i = 0; i < sim.count; i++) {
    if (!ids.has(sim.owner[i])) assert.fail(`${label}: cell ${i} owned by ${sim.owner[i]}`);
  }
  for (const key of ['elev', 'thick', 'felsic', 'age', 'trench']) {
    const a = sim[key];
    for (let i = 0; i < a.length; i++) if (!Number.isFinite(a[i])) assert.fail(`${label}: ${key}[${i}] = ${a[i]}`);
  }
  assert.ok(Number.isFinite(sim.seaLevel), `${label}: sea level finite`);
  for (const p of sim.plates) for (const w of p.omega) assert.ok(Number.isFinite(w), `${label}: omega finite`);
}

function cellsWithin(grid, start, rings) {
  const seen = new Set([start]);
  let frontier = [start];
  for (let r = 0; r < rings; r++) {
    const next = [];
    for (const c of frontier) {
      for (let n = grid.nbrOffset[c]; n < grid.nbrOffset[c + 1]; n++) {
        const j = grid.nbrList[n];
        if (!seen.has(j)) { seen.add(j); next.push(j); }
      }
    }
    frontier = next;
  }
  return [...seen];
}

function hashArrays(arrays) {
  let h = 2166136261 >>> 0;
  for (const a of arrays) {
    const u8 = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    for (let i = 0; i < u8.length; i++) { h ^= u8[i]; h = Math.imul(h, 16777619); }
  }
  return h >>> 0;
}

test('noise: seeded, deterministic and bounded', () => {
  const a = createNoise(7), b = createNoise(7), c = createNoise(8);
  let differs = false, maxAbs = 0;
  for (let i = 0; i < 2000; i++) {
    const x = Math.sin(i) * 3, y = Math.cos(i * 1.3) * 3, z = Math.sin(i * 0.7) * 3;
    const n = a.noise3(x, y, z);
    assert.equal(n, b.noise3(x, y, z));
    if (n !== c.noise3(x, y, z)) differs = true;
    maxAbs = Math.max(maxAbs, Math.abs(n));
    const f = a.fbm(x, y, z, 5);
    assert.ok(f >= -1.01 && f <= 1.01);
    const r = a.ridged(x, y, z, 4);
    assert.ok(r >= 0 && r <= 1);
  }
  assert.ok(differs, 'different seeds give different fields');
  assert.ok(maxAbs > 0.3 && maxAbs <= 1.01, `noise range ${maxAbs}`);
});

test('config normalisation', () => {
  const c = normalizeConfig({ preset: 'bogus', seed: -5.7, plateCount: 99, continentalFraction: 2, hotspotCount: -1 }, 5);
  assert.equal(c.preset, 'earth');
  assert.equal(c.seed, 5);
  assert.equal(c.plateCount, 30);
  assert.equal(c.continentalFraction, 0.7);
  assert.equal(c.hotspotCount, 0);
  assert.equal(normalizeConfig({ preset: 'archipelago' }, 5).continentalFraction, 0.08);
});

for (const preset of ['continents', 'pangaea', 'archipelago', 'earth']) {
  test(`preset '${preset}' initialises cleanly at level 5`, () => {
    const sim = make(preset, 5);
    checkInvariants(sim, preset);
    for (let i = 0; i < sim.count; i++) {
      assert.ok(sim.elev[i] >= -12 && sim.elev[i] <= 10, `elevation ${sim.elev[i]} at ${i}`);
      assert.ok(sim.thick[i] >= 4 && sim.thick[i] <= 80, `thickness ${sim.thick[i]}`);
      assert.ok(sim.felsic[i] >= 0 && sim.felsic[i] <= 1);
      assert.ok(sim.age[i] >= 0);
    }
    if (preset !== 'earth') {
      const target = preset === 'archipelago' ? 0.08 : 0.35;
      const cf = continentalArea(sim);
      assert.ok(Math.abs(cf - target) <= 0.05, `continental fraction ${cf} vs ${target}`);
      assert.equal(sim.plates.length, 12);
    }
    assert.equal(sim.stats.time, 0);
    assert.equal(sim.seaLevel, 0);
  });
}

test('continental fraction follows the requested target', () => {
  for (const f of [0.1, 0.5, 0.7]) {
    const sim = make('continents', 5, { continentalFraction: f, seed: 99 });
    assert.ok(Math.abs(continentalArea(sim) - f) <= 0.05, `target ${f}: got ${continentalArea(sim)}`);
  }
});

test('Earth preset (level 6): plates, motions, land fraction, ridge and trench', () => {
  const sim = make('earth', 6, { hotspotCount: 18 });
  checkInvariants(sim, 'earth L6');
  assert.equal(sim.plates.length, 16);
  assert.equal(sim.hotspots.length, 18);
  const pacific = sim.plates.find((p) => p.name === 'Pacific');
  const h = latLonToVec(19.4, -155.3);
  assert.equal(sim.owner[sim.grid.nearest(h[0], h[1], h[2])], pacific.id, 'Hawaii is on the Pacific plate');
  const v = surfaceVelocity(pacific.omega, h[0], h[1], h[2]);
  const { east, north } = toEastNorth(v[0], v[1], v[2], h[0], h[1], h[2]);
  assert.ok(east < 0 && north > 0 && -east > north, `Pacific moves WNW at Hawaii (east ${east}, north ${north})`);
  assert.ok(sim.stats.landFraction >= 0.25 && sim.stats.landFraction <= 0.33, `land fraction ${sim.stats.landFraction}`);
  const mar = latLonToVec(30, -42);
  const marCells = cellsWithin(sim.grid, sim.grid.nearest(mar[0], mar[1], mar[2]), 2);
  assert.ok(marCells.some((i) => sim.boundary[i] === BOUNDARY.DIVERGENT), 'Mid-Atlantic Ridge is divergent');
  const andes = latLonToVec(-20, -71);
  const andesCells = cellsWithin(sim.grid, sim.grid.nearest(andes[0], andes[1], andes[2]), 2);
  assert.ok(andesCells.some((i) => sim.boundary[i] === BOUNDARY.CONVERGENT), 'Andes margin is convergent');
});

/** Runs 200 steps checking SPEC §3.9 invariants after each step; returns collected statistics. */
function run200(preset) {
  const sim = make(preset, 5, { seed: 2024 });
  const cont0 = continentalArea(sim);
  let subduction = false, rift = false, riftCells = 0, riftNearDivergent = 0;
  const seenTypes = new Set();
  for (let k = 0; k < 200; k++) {
    sim.step();
    checkInvariants(sim, `${preset} step ${k + 1}`);
    assert.ok(sim.plates.length >= 2 && sim.plates.length <= sim.params.maxPlates, `plate count ${sim.plates.length}`);
    for (let i = 0; i < sim.count; i++) {
      const a = sim.activity[i];
      if (a & (ACTIVITY.TRENCH | ACTIVITY.SUBDUCTION_ARC)) subduction = true;
      if (a & ACTIVITY.RIFT) {
        rift = true;
        riftCells++;
        if (cellsWithin(sim.grid, i, 2).some((j) => sim.boundary[j] === BOUNDARY.DIVERGENT)) riftNearDivergent++;
      }
      if (sim.boundary[i]) seenTypes.add(sim.boundary[i]);
    }
  }
  return { sim, cont0, subduction, rift, riftCells, riftNearDivergent, seenTypes };
}

for (const preset of ['continents', 'earth']) {
  test(`200 steps of '${preset}' keep the world consistent and plausible`, () => {
    const r = run200(preset);
    const { sim } = r;
    const cont = continentalArea(sim);
    assert.ok(cont >= 0.6 * r.cont0 && cont <= 1.4 * r.cont0, `continental area ${cont} vs initial ${r.cont0}`);
    assert.ok(sim.stats.meanOceanAge >= 5 && sim.stats.meanOceanAge <= 150, `mean ocean age ${sim.stats.meanOceanAge}`);
    for (const t of [BOUNDARY.CONVERGENT, BOUNDARY.DIVERGENT, BOUNDARY.TRANSFORM]) assert.ok(r.seenTypes.has(t), `boundary type ${t} present`);
    assert.ok(sim.stats.boundaryKm.convergent > 0 && sim.stats.boundaryKm.divergent > 0 && sim.stats.boundaryKm.transform > 0);
    assert.ok(r.subduction, 'subduction seen');
    assert.ok(r.rift, 'rift-flagged cell seen');
    // new crust forms at spreading boundaries, not as speckles inside plates
    const frac = r.riftNearDivergent / r.riftCells;
    assert.ok(frac >= 0.9, `RIFT cells near divergent boundaries: ${(frac * 100).toFixed(1)}% of ${r.riftCells}`);
    // no runaway: sea level and relief stay within reasonable bounds
    assert.ok(Math.abs(sim.seaLevel) < 1.5, `sea level ${sim.seaLevel}`);
    assert.ok(sim.stats.maxElevation < 9 && sim.stats.minElevation > -12);
    assert.ok(sim.stats.meanSpeedCmYr > 0.5 && sim.stats.meanSpeedCmYr < 12, `mean speed ${sim.stats.meanSpeedCmYr}`);
  });
}

test('determinism: same config and seed give identical states', () => {
  const run = () => {
    const sim = make('continents', 5, { seed: 77 });
    for (let k = 0; k < 40; k++) sim.step();
    const s = sim.snapshot();
    return {
      hash: hashArrays([s.owner, s.elev, s.thick, s.felsic, s.age, s.boundary, s.activity]),
      plates: s.plates.map((p) => `${p.id}:${p.name}:${p.omega.join(',')}`).join('|'),
      sea: s.seaLevel,
      events: s.events.map((e) => `${e.kind}@${e.time}`).join(','),
    };
  };
  const a = run(), b = run();
  assert.deepEqual(a, b);
  const other = make('continents', 5, { seed: 78 });
  for (let k = 0; k < 40; k++) other.step();
  const s = other.snapshot();
  assert.notEqual(hashArrays([s.owner, s.elev, s.thick, s.felsic, s.age, s.boundary, s.activity]), a.hash, 'different seed differs');
});

test('rift command splits the plate under the midpoint (plate count + 1)', () => {
  const sim = make('earth', 5);
  const before = sim.plates.length;
  // across Africa: a great circle from (0N, 10E) to (0N, 35E) — midpoint on the Nubian plate
  const a = latLonToVec(0, 15), b = latLonToVec(0, 30);
  const mid = latLonToVec(0, 22.5);
  const target = sim.owner[sim.grid.nearest(mid[0], mid[1], mid[2])];
  const res = sim.command({ command: 'rift', a: [...a], b: [...b] });
  assert.ok(res.ok, res.message);
  assert.equal(sim.plates.length, before + 1);
  const child = sim.plates.find((p) => p.id === res.plateId);
  assert.equal(child.parentId, target);
  checkInvariants(sim, 'after rift');
  const s = sim.snapshot();
  assert.ok(s.events.some((e) => e.kind === 'rift' && e.plates.includes(child.id)));
  // the halves separate: the new boundary is divergent somewhere
  for (let k = 0; k < 5; k++) sim.step();
  checkInvariants(sim, 'after rift + steps');
  // invalid input is reported, not thrown
  const bad = sim.command({ command: 'rift', a: [0, 0, 0], b: [1, 0, 0] });
  assert.equal(bad.ok, false);
  assert.throws(() => sim.command({ command: 'explode' }), /unknown command/);
});

test('hotspot commands', () => {
  const sim = make('continents', 5);
  const n = sim.hotspots.length;
  const res = sim.command({ command: 'addHotspot', pos: [0, 1, 0] });
  assert.ok(res.ok);
  assert.equal(sim.hotspots.length, n + 1);
  const h = sim.hotspots.find((x) => x.id === res.hotspotId);
  assert.equal(h.strength, 1);
  assert.ok(h.radius > 0 && h.cells.length > 0);
  assert.ok(sim.command({ command: 'removeHotspot', id: h.id }).ok);
  assert.equal(sim.hotspots.length, n);
  assert.equal(sim.command({ command: 'removeHotspot', id: 9999 }).ok, false);
});

test('setParams merges, validates and clamps', () => {
  const sim = make('continents', 5);
  const p = sim.setParams({ dt: 2, erosion: 0, maxPlates: 12.6, erosionRate: -3, unknown: 5, seaLevelOffsetKm: 0.5 });
  assert.equal(p.dt, 2);
  assert.equal(p.erosion, false);
  assert.equal(p.maxPlates, 13);
  assert.equal(p.erosionRate, 0);
  assert.ok(!('unknown' in p));
  assert.equal(sim.seaLevel, 0.5, 'sea-level offset applies immediately');
  assert.deepEqual(Object.keys(p).sort(), Object.keys(DEFAULT_PARAMS).sort());
  sim.step();
  assert.equal(sim.time, 2);
  checkInvariants(sim, 'dt=2');
});

test('snapshot layout (SPEC §4.3), activity accumulation and pooled allocation', () => {
  const sim = make('earth', 5);
  const s0 = sim.snapshot();
  assert.ok(s0.events.some((e) => e.kind === 'info'), 'world-generated event');
  for (let k = 0; k < 3; k++) sim.step();
  const used = [];
  const alloc = (role, Ctor, length) => { used.push(role); return new Ctor(length); };
  const s = sim.snapshot(alloc);
  assert.deepEqual(used.sort(), ['activity', 'age', 'boundary', 'elev', 'felsic', 'owner', 'thick']);
  for (const k of ['time', 'step', 'level', 'count', 'seaLevel']) assert.equal(typeof s[k], 'number');
  assert.equal(s.step, 3);
  assert.ok(s.owner instanceof Int16Array && s.boundary instanceof Uint8Array && s.activity instanceof Uint8Array);
  for (const k of ['elev', 'thick', 'felsic', 'age']) assert.ok(s[k] instanceof Float32Array && s[k].length === s.count);
  const p = s.plates[0];
  for (const k of ['id', 'name', 'hue', 'omega', 'pole', 'area', 'contArea', 'cellCount', 'speedCmYr', 'centroid', 'born', 'parentId', 'kind']) {
    assert.ok(k in p, `plate field ${k}`);
  }
  assert.ok(['oceanic', 'continental', 'mixed'].includes(p.kind));
  assert.ok(Math.abs(s.plates.reduce((acc, q) => acc + q.area, 0) - 1) < 1e-6, 'plate areas sum to 1');
  const h = s.hotspots[0];
  for (const k of ['id', 'name', 'pos', 'strength', 'radius']) assert.ok(k in h);
  for (const k of ['time', 'step', 'plateCount', 'seaLevel', 'landFraction', 'continentalFraction', 'meanOceanAge',
    'maxElevation', 'minElevation', 'largestLandmassFraction', 'meanSpeedCmYr', 'boundaryKm', 'stepMs']) assert.ok(k in s.stats, `stats.${k}`);
  // activity accumulated over the three steps; snapshot without new steps repeats it
  let any = 0;
  for (const v of s.activity) any |= v;
  assert.ok(any & ACTIVITY.TRENCH, 'trench activity present');
  const again = sim.snapshot();
  assert.deepEqual(again.activity, s.activity);
  assert.equal(again.events.length, 0, 'events are handed over only once');
});

test('dt = 0.5 and speedScale > 1 stay stable', () => {
  const sim = make('pangaea', 5, { seed: 5 }, { dt: 0.5, speedScale: 2.5 });
  for (let k = 0; k < 60; k++) sim.step();
  checkInvariants(sim, 'dt 0.5 / speed 2.5');
  assert.equal(sim.time, 30);
});
