#!/usr/bin/env node
// Headless visual check of the simulation: runs a preset and writes equirectangular PNG
// panels (terrain / crust age / plates / boundaries + activity) at several times.
//
// Usage:
//   node scripts/render-snapshots.mjs [--preset earth] [--level 6] [--seed 42] [--times 0,50,200,500,1000]
//                                     [--plates 12] [--cont 0.35] [--hotspots 10] [--width 720] [--out DIR]
//                                     [--lon0 -180 --lon1 180 --lat0 -90 --lat1 90]   (crop)
// DIR defaults to <os tmpdir>/geosim-snapshots.
// Output: DIR/<preset>-L<level>-s<seed>-t<time>.png (2x2 panels) and a stats line per snapshot.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createGrid } from '../public/js/sim/grid.js';
import { createSimulation, ACTIVITY } from '../public/js/sim/tectonics.js';
import { BOUNDARY } from '../public/js/sim/kinematics.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function args() {
  const out = {
    preset: 'earth', level: 6, seed: 42, times: '0,50,200,500,1000', plates: 12, cont: 0.35, hotspots: 10, width: 720,
    out: path.join(os.tmpdir(), 'geosim-snapshots'), lon0: -180, lon1: 180, lat0: -90, lat1: 90,
  };
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i += 2) {
    const key = a[i].replace(/^--/, '');
    if (!(key in out)) throw new Error(`unknown option ${a[i]}`);
    out[key] = typeof out[key] === 'number' ? Number(a[i + 1]) : a[i + 1];
  }
  return out;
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

// Minimal PNG writer (same as scripts/prepare-earth-data.mjs).
function writePng(file, width, height, rgb) {
  const crcTable = new Int32Array(256).map((_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c;
  });
  const crc32 = (buf) => {
    let c = -1;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0;
    rgb.copy(raw, y * (width * 3 + 1) + 1, y * width * 3, (y + 1) * width * 3);
  }
  fs.writeFileSync(file, Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]));
}

const lerp = (a, b, t) => a + (b - a) * t;
function ramp(stops, t) {
  const x = Math.min(1, Math.max(0, t)) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(x));
  const f = x - i;
  return [0, 1, 2].map((k) => lerp(stops[i][k], stops[i + 1][k], f));
}
function hsl(h, s, l) {
  const f = (n) => { const k = (n + h * 12) % 12; return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)); };
  return [f(0) * 255, f(8) * 255, f(4) * 255];
}
const OCEAN = [[8, 20, 60], [20, 50, 120], [40, 100, 170], [90, 160, 210], [150, 205, 230]];
const LAND = [[60, 120, 60], [120, 150, 80], [170, 150, 100], [140, 110, 90], [220, 220, 220], [255, 255, 255]];
const AGE = [[220, 40, 40], [240, 200, 40], [60, 180, 80], [40, 100, 200], [120, 60, 170]];

function terrainColor(h) {
  if (h < 0) return ramp(OCEAN, 1 + h / 6.5);
  return ramp(LAND, h / 6);
}

function render(sim, grid, opt, file) {
  const width = opt.width;
  const height = Math.round((width * (opt.lat1 - opt.lat0)) / (opt.lon1 - opt.lon0));
  const W = width * 2, H = height * 2;
  const rgb = Buffer.alloc(W * H * 3);
  const s = sim.snapshot();
  const plateHue = new Map(s.plates.map((p) => [p.id, p.hue]));
  const sea = s.seaLevel;
  let hint = -1;
  for (let y = 0; y < height; y++) {
    const lat = opt.lat1 - (y + 0.5) * ((opt.lat1 - opt.lat0) / height);
    for (let x = 0; x < width; x++) {
      const lon = opt.lon0 + (x + 0.5) * ((opt.lon1 - opt.lon0) / width);
      const la = (lat * Math.PI) / 180, lo = (lon * Math.PI) / 180;
      const i = grid.nearest(Math.cos(la) * Math.cos(lo), Math.sin(la), -Math.cos(la) * Math.sin(lo), hint);
      hint = i;
      const h = s.elev[i] - sea;
      const cont = s.felsic[i] >= 0.5;
      const put = (px, py, c) => { const o = (py * W + px) * 3; rgb[o] = c[0]; rgb[o + 1] = c[1]; rgb[o + 2] = c[2]; };
      put(x, y, terrainColor(h));
      // age
      put(x + width, y, cont ? (s.felsic[i] >= 0.75 ? [150, 150, 150] : [190, 170, 150]) : ramp(AGE, s.age[i] / 200));
      // plates
      const hue = plateHue.get(s.owner[i]) ?? 0;
      put(x, y + height, hsl(hue, 0.55, cont ? 0.62 : 0.38));
      // boundaries + activity on dark relief
      const g = Math.max(10, Math.min(90, 45 + h * 9));
      let c = [g, g, g + 8];
      const b = s.boundary[i];
      if (b === BOUNDARY.CONVERGENT) c = [244, 63, 94];
      else if (b === BOUNDARY.DIVERGENT) c = [34, 211, 238];
      else if (b === BOUNDARY.TRANSFORM) c = [163, 230, 53];
      const a = sim.activity[i]; // last step only (the snapshot accumulates since the previous post)
      if (a & ACTIVITY.SUBDUCTION_ARC) c = [255, 150, 30];
      if (a & ACTIVITY.COLLISION) c = [255, 240, 60];
      if (a & ACTIVITY.RIFT) c = [255, 255, 255];
      if (a & ACTIVITY.HOTSPOT) c = [255, 80, 255];
      put(x + width, y + height, c);
    }
  }
  writePng(file, W, H, rgb);
  return s;
}

function main() {
  const opt = args();
  fs.mkdirSync(opt.out, { recursive: true });
  const grid = createGrid(opt.level);
  const earthData = opt.preset === 'earth' ? loadEarthData() : undefined;
  const sim = createSimulation({
    grid,
    config: { preset: opt.preset, seed: opt.seed, plateCount: opt.plates, continentalFraction: opt.cont, hotspotCount: opt.hotspots },
    earthData,
  });
  const times = String(opt.times).split(',').map(Number).sort((a, b) => a - b);
  const t0 = performance.now();
  for (const t of times) {
    while (sim.time < t - 1e-9) sim.step();
    const file = path.join(opt.out, `${opt.preset}-L${opt.level}-s${opt.seed}-t${String(t).padStart(4, '0')}.png`);
    const s = render(sim, grid, opt, file);
    const st = s.stats;
    console.log(`t=${st.time} plates=${st.plateCount} land=${(st.landFraction * 100).toFixed(1)}% cont=${(st.continentalFraction * 100).toFixed(1)}% ` +
      `sea=${(st.seaLevel * 1000).toFixed(0)}m oceanAge=${st.meanOceanAge.toFixed(1)} maxE=${st.maxElevation.toFixed(2)} minE=${st.minElevation.toFixed(2)} ` +
      `largest=${(st.largestLandmassFraction * 100).toFixed(0)}% speed=${st.meanSpeedCmYr.toFixed(2)} ` +
      `bnd(c/d/t)=${Math.round(st.boundaryKm.convergent)}/${Math.round(st.boundaryKm.divergent)}/${Math.round(st.boundaryKm.transform)} ` +
      `events=${s.events.map((e) => e.kind).join(',') || '-'} -> ${file}`);
  }
  console.log(`total ${((performance.now() - t0) / 1000).toFixed(1)} s`);
}

main();
