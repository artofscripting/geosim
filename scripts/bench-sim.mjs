#!/usr/bin/env node
// Simulation benchmark: grid build, world init and average step time (ms) at levels 5 / 6 / 7 for
// the 'earth' and 'continents' presets (SPEC §3.8 targets: init <= 1.5 s at level 6, step <= 20 ms
// at level 6 and <= 120 ms at level 7 on 'earth').
//
// Usage: node scripts/bench-sim.mjs [--steps 40] [--levels 5,6,7] [--presets earth,continents]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGrid } from '../public/js/sim/grid.js';
import { createSimulation } from '../public/js/sim/tectonics.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function option(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function loadEarthData() {
  const dir = path.join(ROOT, 'public', 'data');
  const bytes = (f) => { const b = fs.readFileSync(path.join(dir, f)); const u = new Uint8Array(b.byteLength); u.set(b); return u.buffer; };
  return {
    meta: JSON.parse(fs.readFileSync(path.join(dir, 'earth.json'), 'utf8')),
    elev: new Int16Array(bytes('earth-elev.bin')),
    plates: new Uint8Array(bytes('earth-plates.bin')),
  };
}

const steps = Number(option('steps', '40'));
const levels = option('levels', '5,6,7').split(',').map(Number);
const presets = option('presets', 'earth,continents').split(',');
const TARGET = { 6: { init: 1500, step: 20 }, 7: { step: 120 } };
const earthData = loadEarthData();

console.log(`GeoSim simulation benchmark (Node ${process.version}), ${steps} timed steps after 5 warm-up steps\n`);
console.log('preset      level   cells    grid ms   init ms   ms/step   min    max   substeps  plates');
let ok = true;
for (const level of levels) {
  const g0 = performance.now();
  const grid = createGrid(level);
  const gridMs = performance.now() - g0;
  for (const preset of presets) {
    const t0 = performance.now();
    const sim = createSimulation({ grid, config: { preset, seed: 42 }, earthData });
    const initMs = performance.now() - t0;
    for (let k = 0; k < 5; k++) sim.step();
    let sum = 0, min = Infinity, max = 0, sub = 0;
    for (let k = 0; k < steps; k++) {
      sub += sim._substepCount(sim.params.dt);
      const s0 = performance.now();
      sim.step();
      const ms = performance.now() - s0;
      sum += ms; min = Math.min(min, ms); max = Math.max(max, ms);
    }
    const avg = sum / steps;
    const target = preset === 'earth' ? TARGET[level] : undefined;
    let verdict = '';
    if (target) {
      const pass = (!target.step || avg <= target.step) && (!target.init || gridMs + initMs <= target.init);
      ok &&= pass;
      verdict = pass ? '  ok' : '  OVER TARGET';
    }
    console.log(`${preset.padEnd(11)} ${String(level).padStart(5)} ${String(grid.count).padStart(7)} ${gridMs.toFixed(0).padStart(10)} ${initMs.toFixed(0).padStart(9)} ` +
      `${avg.toFixed(1).padStart(9)} ${min.toFixed(1).padStart(6)} ${max.toFixed(1).padStart(6)} ${(sub / steps).toFixed(1).padStart(10)} ${String(sim.plates.length).padStart(7)}${verdict}`);
  }
}
console.log(`\nTargets (earth): level 6 grid+init <= 1500 ms and <= 20 ms/step; level 7 <= 120 ms/step -> ${ok ? 'all met' : 'NOT met'}`);
