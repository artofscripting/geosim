// Dev harness for the PANELS components (not part of the app). It synthesises a small but physically
// consistent world on a geodesic grid — plates with Euler poles, mid-ocean ridges with symmetric ages
// and transform offsets, an Andean margin, an intra-oceanic arc, a continental collision belt and
// hotspots — then animates it and feeds the cross-section, charts, event log and plate table the
// same way main.js does (including recycling the previous state's buffers).

import { createGrid, latLonToVec, vecToLatLon, EARTH_RADIUS_KM } from '../js/sim/grid.js';
import { omegaFromPole, poleFromOmega, surfaceSpeedCmYr, classifyBoundary } from '../js/sim/kinematics.js';
import { crustElevation } from '../js/sim/crust.js';
import { createRng } from '../js/sim/rng.js';
import { CrossSectionPanel } from '../js/ui/crossSection.js';
import { StatsCharts } from '../js/ui/charts.js';
import { EventLog } from '../js/ui/eventLog.js';
import { PlateTable } from '../js/ui/plateTable.js';

const DEG = Math.PI / 180;
const ACT = { ARC: 1, TRENCH: 2, COLLISION: 4, RIFT: 8, HOTSPOT: 16 };

const PLATES = [
  { id: 1, name: 'Kaimana', hue: 0.56, pole: [88, 0, -0.42] },
  { id: 2, name: 'Nazcara', hue: 0.07, pole: [80, -100, 0.55] },
  { id: 3, name: 'Andara', hue: 0.13, pole: [70, 20, -0.18] },
  { id: 4, name: 'Ostrava', hue: 0.33, pole: [75, 150, 0.22] },
  { id: 5, name: 'Tethyr', hue: 0.93, pole: [82, 60, -0.06] },
  { id: 6, name: 'Marivo', hue: 0.69, pole: [78, -160, -0.62] },
  { id: 7, name: 'Borealis', hue: 0.47, pole: [10, 40, 0.12] },
  { id: 8, name: 'Austral', hue: 0.8, pole: [-80, 10, 0.08] },
];
for (const p of PLATES) p.omega = omegaFromPole(p.pole[0], p.pole[1], p.pole[2]);

const HOTSPOTS = [
  { id: 1, name: 'Kilauea', lat: -1.5, lon: -158, strength: 1.3 },
  { id: 2, name: 'Islandia', lat: 1.5, lon: -7.5, strength: 1.1 },
  { id: 3, name: 'Tiber', lat: -1.5, lon: 96, strength: 0.9 },
  { id: 4, name: 'Verde', lat: 31, lon: -21, strength: 0.8 },
].map((h) => ({ ...h, pos: Array.from(latLonToVec(h.lat, h.lon)), radius: 0.035 }));

const PATHS = {
  ridge: { label: 'Pacific ridge → Andes', a: [-2, -172], b: [-4, -52] },
  atlantic: { label: 'Atlantic (ridge + plume)', a: [-1, -66], b: [1, 38] },
  collision: { label: 'Collision belt', a: [4, 36], b: [-3, 104] },
  mariana: { label: 'Intra-oceanic arc', a: [-2, 96], b: [3, 168] },
  long: { label: 'Half the globe', a: [0, -175], b: [0, 1] },
  antipodal: { label: 'Antipodal', a: [0, -90], b: [0, 90] },
};

function hueToHex(hue) {
  const h = ((hue % 1) + 1) % 1, s = 0.55, l = 0.55;
  const a = s * Math.min(l, 1 - l);
  const ch = (n) => {
    const k = (n + h * 12) % 12;
    return Math.round((l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255).toString(16).padStart(2, '0');
  };
  return `#${ch(0)}${ch(8)}${ch(4)}`;
}

const smooth = (t) => { const x = Math.min(1, Math.max(0, t)); return x * x * (3 - 2 * x); };
const bump = (d, centre, width) => Math.exp(-(((d - centre) / width) ** 2));
const wobble = (lat, lon, seed) => Math.sin(lat * 0.21 + seed) * Math.cos(lon * 0.17 + seed * 1.7)
  + 0.5 * Math.sin(lat * 0.53 + lon * 0.37 + seed * 2.3);

/** Plate-boundary longitudes (deg) at a latitude; ridges are offset by transform faults. */
function boundaryLons(lat, t) {
  const r = lat * DEG;
  return {
    ridge1: -140 + 2 * Math.sin(t / 60) + (Math.floor((lat + 90) / 14) % 2 ? 4 : 0),
    trench1: -82 + 6 * Math.sin(r * 2.2) - 0.004 * t,
    passive3: -36 + 4 * Math.sin(r * 2),
    ridge2: -8 + (Math.floor((lat + 90) / 10) % 2 ? 3 : 0) + 2 * Math.sin(r * 3),
    passive4: 22 + 3 * Math.sin(r * 2.6),
    collision: 68 + 4 * Math.sin(r * 2.5),
    backarc: 112 + 2 * Math.sin(r * 3.1),
    trench2: 128 + 5 * Math.sin(r * 3),
  };
}

function plateAt(lat, lon, B) {
  if (lat > 62 + 5 * Math.sin(lon * DEG * 2)) return 7;
  if (lat < -58 + 4 * Math.sin(lon * DEG * 3)) return 8;
  if (lon < B.ridge1) return 1;
  if (lon < B.trench1) return 2;
  if (lon < B.ridge2) return 3;
  if (lon < B.collision) return 4;
  if (lon < B.trench2) return 5;
  return 6;
}

/** Synthesise a full state snapshot (SPEC §4.3) for time t on the given grid. */
function buildState(grid, t, step, extraPlates, rng) {
  const V = grid.count;
  const owner = new Int16Array(V), elev = new Float32Array(V), thick = new Float32Array(V);
  const felsic = new Float32Array(V), age = new Float32Array(V), boundary = new Uint8Array(V);
  const activity = new Uint8Array(V);
  const seaLevel = 0.07 * Math.sin(t / 37) + 0.03 * Math.sin(t / 11);
  const collisionGrowth = Math.min(12, t * 0.03);
  const hot = HOTSPOTS.map((h) => ({ ...h, strength: h.strength * (0.85 + 0.15 * Math.sin(t / 9 + h.id)) }));

  for (let i = 0; i < V; i++) {
    const x = grid.pos[i * 3], y = grid.pos[i * 3 + 1], z = grid.pos[i * 3 + 2];
    const { lat, lon } = vecToLatLon(x, y, z);
    const B = boundaryLons(lat, t);
    const p = plateAt(lat, lon, B);
    const kmPerDeg = 111.2 * Math.max(0.05, Math.cos(lat * DEG));
    let th = 7, f = 0, ag = 60, trench = 0, flags = 0;
    const continent = (edgeDistDeg) => {
      const s = smooth(edgeDistDeg / 3);
      th = 24 + (12 + 3 * wobble(lat, lon, 1)) * s;
      f = 0.85 + 0.15 * s;
      ag = 1500 + 600 * wobble(lat, lon, 2);
    };
    switch (p) {
      case 1: ag = Math.min((B.ridge1 - lon) * kmPerDeg / 45, (lon + 180) * kmPerDeg / 35); break;
      case 2: {
        ag = (lon - B.ridge1) * kmPerDeg / 45;
        const d = B.trench1 - lon;
        trench = Math.exp(-((d / 1.1) ** 2));
        if (d < 1.4) flags |= ACT.TRENCH;
        break;
      }
      case 3: {
        if (lon < B.passive3) {
          const d = lon - B.trench1;
          continent(Math.min(B.passive3 - lon, 6));
          th = Math.max(th, 34) + 30 * bump(d, 4.2, 2.2) - 6 * bump(d, 0.4, 0.8);
          if (d > 1.5 && d < 6.5) flags |= ACT.ARC;
        } else ag = (B.ridge2 - lon) * kmPerDeg / 12;
        break;
      }
      case 4: {
        if (lon < B.passive4) ag = (lon - B.ridge2) * kmPerDeg / 12;
        else {
          continent(lon - B.passive4);
          const d = B.collision - lon;
          th += (30 + collisionGrowth) * bump(d, 0.8, 3);
          if (d < 2) flags |= ACT.COLLISION;
        }
        break;
      }
      case 5: {
        if (lon < B.backarc) {
          continent(B.backarc - lon);
          const d = lon - B.collision;
          th += (32 + collisionGrowth) * bump(d, 0.6, 2.6);
          if (d > 2 && d < 15) th = Math.max(th, 58 + 4 * wobble(lat, lon, 3));
          if (d < 2) flags |= ACT.COLLISION;
        } else {
          const d = B.trench2 - lon;
          ag = 8 + 18 * smooth((d - 2) / 12);
          const arc = bump(d, 3.6, 1.5);
          th = 7 + 16 * arc;
          f = 0.42 * arc;
          if (d > 1.5 && d < 6) flags |= ACT.ARC;
        }
        break;
      }
      case 6: {
        ag = (180 - lon) * kmPerDeg / 35;
        const d = lon - B.trench2;
        trench = Math.exp(-((d / 1.1) ** 2));
        if (d < 1.4) flags |= ACT.TRENCH;
        break;
      }
      case 7: if (lat > 74) continent(lat - 74); else ag = 70 + 40 * wobble(lat, lon, 4); break;
      default: continent((-62 - lat) * 0.8); th += 4;
    }
    // Hotspot swells, seamounts and islands.
    for (const h of hot) {
      const ang = Math.acos(Math.min(1, x * h.pos[0] + y * h.pos[1] + z * h.pos[2]));
      if (ang > h.radius * 3) continue;
      const fall = Math.exp(-((ang / h.radius) ** 2));
      th += (f < 0.5 ? 10 : 4) * h.strength * fall;
      if (ang < h.radius) flags |= ACT.HOTSPOT;
    }
    // Ridge axes produce new crust (flagged intermittently, like real states).
    const nearRidge = Math.min(Math.abs(lon - B.ridge1), Math.abs(lon - B.ridge2), 180 - Math.abs(lon));
    if (nearRidge < 1.2 && f < 0.5 && rng.next() < 0.6) flags |= ACT.RIFT;
    if (f < 0.5) ag = Math.min(200, Math.max(0, ag));
    owner[i] = p;
    thick[i] = th;
    felsic[i] = f;
    age[i] = ag;
    elev[i] = crustElevation(th, f, ag) - 2.8 * trench;
    activity[i] = flags;
  }

  // Strongest boundary type per cell (as the simulation does, from the plates' Euler vectors).
  const omegaOf = new Map(PLATES.map((p) => [p.id, p.omega]));
  for (let i = 0; i < V; i++) {
    let best = 0, bestRate = -1;
    for (let k = grid.nbrOffset[i]; k < grid.nbrOffset[i + 1]; k++) {
      const j = grid.nbrList[k];
      if (owner[j] === owner[i]) continue;
      const r = classifyBoundary(omegaOf.get(owner[i]), omegaOf.get(owner[j]),
        grid.pos[i * 3], grid.pos[i * 3 + 1], grid.pos[i * 3 + 2], grid.pos[j * 3], grid.pos[j * 3 + 1], grid.pos[j * 3 + 2]);
      if (r.relSpeed > bestRate) { bestRate = r.relSpeed; best = r.type; }
    }
    boundary[i] = best;
  }

  const plates = summarisePlates(grid, owner, felsic, extraPlates);
  return {
    time: t, step, level: grid.level, count: V, seaLevel,
    owner, elev, thick, felsic, age, boundary, activity,
    plates,
    hotspots: hot.map(({ id, name, pos, strength, radius }) => ({ id, name, pos, strength, radius })),
    stats: computeStats(grid, t, step, seaLevel, owner, elev, felsic, age, boundary, plates),
    events: [],
  };
}

function summarisePlates(grid, owner, felsic, extraPlates) {
  const acc = new Map(PLATES.map((p) => [p.id, { area: 0, cont: 0, cells: 0, cx: 0, cy: 0, cz: 0, v2: 0 }]));
  for (let i = 0; i < grid.count; i++) {
    const a = acc.get(owner[i]);
    const w = grid.cellArea[i];
    const x = grid.pos[i * 3], y = grid.pos[i * 3 + 1], z = grid.pos[i * 3 + 2];
    a.area += w; a.cells++;
    if (felsic[i] >= 0.5) a.cont += w;
    a.cx += x * w; a.cy += y * w; a.cz += z * w;
    const plate = PLATES[owner[i] - 1];
    a.v2 += w * surfaceSpeedCmYr(plate.omega, x, y, z) ** 2;
  }
  const list = PLATES.map((p) => {
    const a = acc.get(p.id);
    const cl = Math.hypot(a.cx, a.cy, a.cz) || 1;
    const contFrac = a.area > 0 ? a.cont / a.area : 0;
    return {
      id: p.id, name: p.name, hue: p.hue, omega: Array.from(p.omega), pole: poleFromOmega(p.omega),
      area: a.area / (4 * Math.PI), contArea: a.cont / (4 * Math.PI), cellCount: a.cells,
      speedCmYr: Math.sqrt(a.v2 / Math.max(a.area, 1e-9)), centroid: [a.cx / cl, a.cy / cl, a.cz / cl],
      born: 0, parentId: 0, kind: contFrac > 0.65 ? 'continental' : contFrac < 0.2 ? 'oceanic' : 'mixed',
    };
  });
  return list.concat(extraPlates.map((m) => ({ ...m, omega: [0, 0, 0], pole: { lat: 90, lon: 0, degPerMyr: 0 } })));
}

function computeStats(grid, t, step, seaLevel, owner, elev, felsic, age, boundary, plates) {
  let land = 0, cont = 0, oceanArea = 0, oceanAge = 0, maxE = -Infinity, minE = Infinity, km = [0, 0, 0, 0];
  for (let i = 0; i < grid.count; i++) {
    const w = grid.cellArea[i];
    const h = elev[i] - seaLevel;
    if (h > 0) land += w;
    if (felsic[i] >= 0.5) cont += w; else { oceanArea += w; oceanAge += w * age[i]; }
    if (h > maxE) maxE = h;
    if (h < minE) minE = h;
    km[boundary[i]] += grid.meanSpacingKm / 2;
  }
  // Largest connected continental landmass.
  const seen = new Uint8Array(grid.count);
  const stack = [];
  let largest = 0;
  for (let i = 0; i < grid.count; i++) {
    if (seen[i] || felsic[i] < 0.5) continue;
    let area = 0;
    stack.push(i);
    seen[i] = 1;
    while (stack.length) {
      const c = stack.pop();
      area += grid.cellArea[c];
      for (let k = grid.nbrOffset[c]; k < grid.nbrOffset[c + 1]; k++) {
        const j = grid.nbrList[k];
        if (!seen[j] && felsic[j] >= 0.5) { seen[j] = 1; stack.push(j); }
      }
    }
    largest = Math.max(largest, area);
  }
  const real = plates.filter((p) => p.cellCount > 0);
  const speed = Math.sqrt(real.reduce((s, p) => s + p.area * p.speedCmYr ** 2, 0) / real.reduce((s, p) => s + p.area, 0));
  return {
    time: t, step, plateCount: plates.length, seaLevel,
    landFraction: land / (4 * Math.PI), continentalFraction: cont / (4 * Math.PI),
    meanOceanAge: oceanAge / Math.max(oceanArea, 1e-9), maxElevation: maxE, minElevation: minE,
    largestLandmassFraction: cont > 0 ? largest / cont : 0, meanSpeedCmYr: speed,
    boundaryKm: { convergent: km[1], divergent: km[2], transform: km[3] }, stepMs: 6 + 3 * Math.random(),
  };
}

// ------------------------------------------------------------------------------------ app state

const $ = (id) => document.getElementById(id);
const statusEl = $('status');
const timeEl = $('time');

let grid = createGrid(5);
let rng = createRng(7);
let time = 0;
let step = 0;
let playing = false;
let stepsPerTick = 2;
let extraPlates = [];
let nextPlateId = 9;
let nextEventId = 1;
let nextHue = 0.2;
let previous = null;
let current = null;
let detachImmediately = false;
let selectedPlate = null;

const plateInfo = new Map();
const colorForPlate = (id) => (plateInfo.get(id) || {}).color || '#64748b';

function refreshPlateInfo(plates) {
  for (const p of plates) if (!plateInfo.has(p.id)) plateInfo.set(p.id, { name: p.name, color: hueToHex(p.hue) });
}

const section = new CrossSectionPanel($('cross-section-panel'), {
  grid,
  onHover: (p) => {
    if (!p) { statusEl.textContent = 'Cross-section hover: —'; return; }
    const { lat, lon } = vecToLatLon(p[0], p[1], p[2]);
    statusEl.textContent = `Cross-section hover: ${lat.toFixed(2)}°, ${lon.toFixed(2)}°`;
  },
});
const charts = new StatsCharts($('charts-panel'));
const log = new EventLog($('event-log'), {
  onSelect: (e) => { statusEl.textContent = `Fly to event #${e.id} (${e.kind}) at [${e.pos.map((v) => v.toFixed(3)).join(', ')}]`; },
});
const table = new PlateTable($('plate-table'), {
  onSelect: (id) => { selectedPlate = id; statusEl.textContent = `Selected plate ${id}`; },
  onHover: (id) => { $('hover').textContent = id == null ? 'Plate hover: —' : `Plate hover: ${id}`; },
});
Object.assign(window, { section, charts, log, table });   // handy for console experiments

function detach(state) {
  if (!state) return;
  for (const key of ['owner', 'elev', 'thick', 'felsic', 'age', 'boundary', 'activity']) {
    const buffer = state[key].buffer;
    if (buffer.byteLength) structuredClone(buffer, { transfer: [buffer] });
  }
}

// ------------------------------------------------------------------------------------ events

function randomCellOf(plateId) {
  for (let tries = 0; tries < 400; tries++) {
    const i = rng.int(0, grid.count - 1);
    if (current && current.owner[i] === plateId) return [grid.pos[i * 3], grid.pos[i * 3 + 1], grid.pos[i * 3 + 2]];
  }
  return Array.from(latLonToVec(0, 0));
}

function makeEvents(t) {
  const events = [];
  const push = (kind, message, pos, plates) => events.push({ id: nextEventId++, time: t, kind, message, pos, plates });
  const pick = () => PLATES[rng.int(0, 5)];
  if (rng.next() < 0.03 && extraPlates.length < 6) {
    const parent = pick();
    const roman = ['II', 'III', 'IV', 'V', 'VI', 'VII'][extraPlates.filter((m) => m.parentId === parent.id).length] || 'X';
    const id = nextPlateId++;
    nextHue = (nextHue + 0.618034) % 1;
    const micro = {
      id, name: `${parent.name} ${roman}`, hue: nextHue, area: rng.range(0.002, 0.012), contArea: 0, cellCount: 0,
      speedCmYr: rng.range(2, 9), centroid: randomCellOf(parent.id), born: t, parentId: parent.id,
      kind: rng.pick(['oceanic', 'oceanic', 'mixed', 'continental']),
    };
    extraPlates.push(micro);
    push('rift', `${parent.name} Plate rifted — ${micro.name} Plate formed`, micro.centroid, [parent.id, id]);
  }
  for (const m of extraPlates.slice()) {
    if (t - m.born > 90 && rng.next() < 0.02) {
      extraPlates = extraPlates.filter((x) => x !== m);
      const into = PLATES[m.parentId - 1];
      push('absorb', `${m.name} Plate was absorbed by ${into.name}`, m.centroid, [m.id, into.id]);
    }
  }
  if (rng.next() < 0.012) push('collision', `${PLATES[3].name} and ${PLATES[4].name} began colliding`, randomCellOf(4), [4, 5]);
  if (rng.next() < 0.006) push('suture', `${pick().name} terrane welded onto ${PLATES[2].name}`, randomCellOf(3), [3]);
  if (rng.next() < 0.008) push('hotspot', `Hotspot flare-up beneath ${pick().name} Plate`, HOTSPOTS[rng.int(0, 3)].pos, []);
  if (rng.next() < 0.003) push('supercontinent', 'Largest landmass now holds 76 % of continental crust', randomCellOf(5), []);
  if (rng.next() < 0.003) push('breakup', 'Supercontinent breakup: largest landmass below 55 %', randomCellOf(4), []);
  if (rng.next() < 0.004) push('plate-death', `${pick().name} fragment subducted completely`, randomCellOf(2), []);
  if (rng.next() < 0.01) push('info', `Sea level ${(current.seaLevel * 1000 >= 0 ? '+' : '')}${Math.round(current.seaLevel * 1000)} m relative to t = 0`);
  return events;
}

// ------------------------------------------------------------------------------------ loop

function deliver(state) {
  refreshPlateInfo(state.plates);
  section.update(state, plateInfo);
  charts.push(state.stats);
  log.add(state.events);
  table.update(state.plates, colorForPlate, state.time);
  if (detachImmediately) detach(state);
  else { detach(previous); previous = state; }
  timeEl.textContent = `t = ${state.time.toFixed(1)} Myr · ${state.plates.length} plates`;
}

function advance(n) {
  const events = [];
  for (let k = 0; k < n; k++) {
    time += 1;
    step += 1;
    if (current) events.push(...makeEvents(time));
  }
  current = buildState(grid, time, step, extraPlates, rng);
  current.events = events;
  deliver(current);
}

let lastTick = 0;
function frame(now) {
  if (playing && now - lastTick > 90) {
    lastTick = now;
    advance(stepsPerTick);
  }
  requestAnimationFrame(frame);
}

function setPath(key) {
  const p = PATHS[key];
  section.setPath(Array.from(latLonToVec(...p.a)), Array.from(latLonToVec(...p.b)));
  for (const b of document.querySelectorAll('[data-path]')) b.setAttribute('aria-pressed', String(b.dataset.path === key));
}

function resetWorld(level = grid.level) {
  if (level !== grid.level) grid = createGrid(level);
  rng = createRng(7);
  time = 0;
  step = 0;
  extraPlates = [];
  current = buildState(grid, time, step, extraPlates, rng);
  current.events = [{ id: nextEventId++, time: 0, kind: 'info', message: `World generated (${grid.count.toLocaleString('en-US')} cells)` }];
  deliver(current);
}

// ------------------------------------------------------------------------------------ controls

const pathBar = $('paths');
for (const [key, p] of Object.entries(PATHS)) {
  const b = document.createElement('button');
  b.type = 'button';
  b.dataset.path = key;
  b.textContent = p.label;
  b.addEventListener('click', () => setPath(key));
  pathBar.append(b);
}
$('clear-path').addEventListener('click', () => {
  section.setPath(null, null);
  for (const b of document.querySelectorAll('[data-path]')) b.setAttribute('aria-pressed', 'false');
});
$('play').addEventListener('click', () => {
  playing = !playing;
  $('play').textContent = playing ? 'Pause' : 'Play';
});
$('step').addEventListener('click', () => advance(1));
$('speed').addEventListener('input', (e) => { stepsPerTick = Number(e.target.value); });
$('reset').addEventListener('click', () => resetWorld());
$('level4').addEventListener('click', () => resetWorld(grid.level === 5 ? 4 : 5));
$('burst').addEventListener('click', () => {
  const events = [];
  for (let k = 0; k < 60; k++) {
    events.push({ id: nextEventId++, time, kind: ['rift', 'collision', 'suture', 'hotspot', 'absorb', 'info'][k % 6],
      message: `Burst event ${k + 1} of 60`, pos: k % 6 === 5 ? undefined : randomCellOf(1 + (k % 6)) });
  }
  log.add(events);
});
$('clear-log').addEventListener('click', () => log.clear());
$('detach').addEventListener('change', (e) => { detachImmediately = e.target.checked; });
$('show-xs').addEventListener('change', (e) => {
  $('xs-card').hidden = !e.target.checked;
  section.setVisible(e.target.checked);
});
$('show-charts').addEventListener('change', (e) => {
  $('charts-card').hidden = !e.target.checked;
  charts.setVisible(e.target.checked);
});
$('select-pacific').addEventListener('click', () => table.setSelected(selectedPlate === 1 ? null : (selectedPlate = 1)));
document.addEventListener('keydown', (e) => {
  if (e.key === ' ' && e.target === document.body) { e.preventDefault(); $('play').click(); }
});

resetWorld();
setPath('ridge');
requestAnimationFrame(frame);
console.info(`[panels harness] grid level ${grid.level}, ${grid.count} cells, ${EARTH_RADIUS_KM} km radius`);
