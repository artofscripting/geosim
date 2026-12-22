// GeoSim simulation worker (SPEC §4): a thin message shell over tectonics.js.
//
// Created with new Worker(new URL('./sim/worker.js', import.meta.url), { type: 'module' }).
// Every handler catches its errors and reports them as { type: 'error', message, stack }.
//
// Implementation notes:
//   - While playing, steps run in batches of at most ~40 ms of compute, then the worker yields
//     (setTimeout) so incoming messages are handled. Simulated time follows setSpeed (Myr per
//     wall-clock second) with a small catch-up budget; if the target is unreachable the worker simply
//     runs as fast as it can. At most 30 states per second are posted, and only after steps ran.
//   - 'step' with a large count also runs in yielding batches; a new 'init' cancels it.
//   - Until the first world is ready: 'play' / 'pause' answer { playing: false }, 'requestState' is
//     ignored, 'setParams' is remembered and applied by the next init, 'step' / 'command' report an error.
//   - The buffer pool is keyed by byte length: returned ArrayBuffers carry no role, and for one grid
//     size the byte length identifies the array kind (V bytes: Uint8, 2V: Int16, 4V: Float32), so this
//     is equivalent to keying by role + length. Buffers of another grid size are dropped.
//   - When paused, setParams and commands also post a fresh state so their effect is visible at once.

import { createGrid } from './grid.js';
import { createSimulation, DEFAULT_PARAMS } from './tectonics.js';
import { loadEarthData } from './earth.js';
import { normalizeConfig } from './presets.js';

const BATCH_BUDGET_MS = 40;
const MIN_STATE_INTERVAL_MS = 1000 / 30;
const MIN_SPEED = 0.25;
const MAX_SPEED = 500;
const MAX_STEP_COUNT = 10000;
const MAX_WAIT_MS = 200; // re-evaluate the speed budget at least this often while waiting
const POOL_LIMIT = 8; // spare buffers kept per byte length

const now = () => performance.now();

let sim = null;
let grid = null;
let earthDataPromise = null;
let pendingParams = {}; // setParams received before a world exists
let generation = 0; // bumped by every init; stale async work checks it and stops
let playing = false;
let myrPerSecond = 10;
let budgetMyr = 0;
let lastTick = 0;
let lastPost = -Infinity;
let stepsSincePost = 0;
let timer = null;
let stepJob = null; // { remaining, gen } for a batched 'step' request
const pool = new Map(); // byteLength -> ArrayBuffer[]

self.onmessage = (event) => {
  try {
    dispatch(event.data);
  } catch (err) {
    postError(err);
  }
};

function dispatch(msg) {
  if (!msg || typeof msg !== 'object') throw new Error('worker message must be an object');
  switch (msg.type) {
    case 'init': init(msg).catch(postError); break;
    case 'play': play(); break;
    case 'pause': pause(); break;
    case 'step': step(msg.count); break;
    case 'setSpeed': setSpeed(msg.myrPerSecond); break;
    case 'setParams': setParams(msg.params); break;
    case 'command': command(msg); break;
    case 'recycle': recycle(msg.buffers); break;
    case 'requestState': if (sim) postState(); break;
    default: throw new Error(`unknown message type '${msg.type}'`);
  }
}

function postError(err) {
  const e = err instanceof Error ? err : new Error(String(err));
  self.postMessage({ type: 'error', message: e.message, stack: e.stack || '' });
}

function requireSim(what) {
  if (!sim) throw new Error(`cannot ${what}: the world is still being built`);
}

// ------------------------------------------------------------------ init

async function init(msg) {
  const gen = ++generation;
  const wasPlaying = playing;
  stopLoop();
  stepJob = null;
  sim = null;
  if (wasPlaying) self.postMessage({ type: 'playing', playing: false });
  const config = msg.config || {};
  const level = Number.isInteger(config.level) && config.level >= 2 && config.level <= 7 ? config.level : 6;
  const cfg = normalizeConfig(config, level);
  const t0 = now();
  progress('Building grid', 0.02);
  if (!grid || grid.level !== level) {
    grid = createGrid(level);
    pool.clear();
  }
  let earthData;
  if (cfg.preset === 'earth') {
    progress('Loading Earth data', 0.12);
    earthDataPromise ??= loadEarthData();
    try {
      earthData = await earthDataPromise;
    } catch (err) {
      earthDataPromise = null;
      throw err;
    }
    if (gen !== generation) return; // superseded by a newer init
  }
  const params = { ...pendingParams, ...(msg.params || {}) };
  pendingParams = {};
  const created = createSimulation({
    grid,
    config: cfg,
    params,
    earthData,
    onProgress: (phase, fraction) => progress(phase, 0.2 + 0.78 * fraction),
  });
  if (gen !== generation) return;
  sim = created;
  budgetMyr = 0;
  stepsSincePost = 0;
  lastPost = -Infinity;
  progress('Ready', 1);
  console.info(`GeoSim: ${sim.preset} world, level ${level} (${grid.count} cells), ${sim.plates.length} plates, ` +
    `built in ${Math.round(now() - t0)} ms`);
  self.postMessage({
    type: 'ready',
    level,
    count: grid.count,
    preset: sim.preset,
    seed: sim.seed,
    magneticSeed: sim.magneticSeed,
    meanChronMyr: sim.meanChronMyr,
    params: sim.getParams(),
    attribution: sim.attribution,
  });
  postState();
}

function progress(phase, fraction) {
  self.postMessage({ type: 'progress', phase, fraction: Math.min(1, Math.max(0, fraction)) });
}

// ------------------------------------------------------------------ play loop

function play() {
  if (!sim) {
    self.postMessage({ type: 'playing', playing: false });
    return;
  }
  if (!playing) {
    playing = true;
    budgetMyr = 0;
    lastTick = now();
    schedule(0);
  }
  self.postMessage({ type: 'playing', playing: true });
}

function pause() {
  stopLoop();
  self.postMessage({ type: 'playing', playing: false });
  if (sim) postState();
}

function stopLoop() {
  playing = false;
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
}

function schedule(delayMs) {
  if (timer !== null) clearTimeout(timer);
  timer = setTimeout(tick, delayMs);
}

function tick() {
  timer = null;
  if (!playing || !sim) return;
  try {
    const t0 = now();
    const dt = sim.params.dt;
    // simulated-time budget, capped so a slow machine never builds up an endless backlog
    budgetMyr = Math.min(budgetMyr + ((t0 - lastTick) / 1000) * myrPerSecond, Math.max(dt, myrPerSecond * 0.25));
    lastTick = t0;
    while (budgetMyr >= dt - 1e-9 && now() - t0 < BATCH_BUDGET_MS) {
      sim.step();
      budgetMyr -= dt;
      stepsSincePost++;
    }
    if (stepsSincePost > 0 && now() - lastPost >= MIN_STATE_INTERVAL_MS) postState();
    const missing = dt - budgetMyr;
    schedule(missing <= 0 ? 0 : Math.min(MAX_WAIT_MS, (missing / myrPerSecond) * 1000));
  } catch (err) {
    stopLoop();
    self.postMessage({ type: 'playing', playing: false });
    postError(err);
  }
}

function setSpeed(value) {
  const v = Number(value);
  if (!Number.isFinite(v)) throw new Error('setSpeed needs a numeric myrPerSecond');
  myrPerSecond = Math.min(MAX_SPEED, Math.max(MIN_SPEED, v));
}

// ------------------------------------------------------------------ explicit steps

function step(count) {
  requireSim('step');
  const n = Math.min(MAX_STEP_COUNT, Math.max(1, Math.floor(Number(count) || 1)));
  if (stepJob) {
    stepJob.remaining = Math.min(MAX_STEP_COUNT, stepJob.remaining + n);
    return;
  }
  stepJob = { remaining: n, gen: generation };
  runStepJob();
}

function runStepJob() {
  const job = stepJob;
  if (!job || job.gen !== generation || !sim) {
    if (stepJob === job) stepJob = null;
    return;
  }
  try {
    const t0 = now();
    while (job.remaining > 0 && now() - t0 < BATCH_BUDGET_MS) {
      sim.step();
      job.remaining--;
      stepsSincePost++;
    }
    if (job.remaining > 0) {
      setTimeout(runStepJob, 0);
      return;
    }
    stepJob = null;
    postState();
  } catch (err) {
    stepJob = null;
    postError(err);
  }
}

// ------------------------------------------------------------------ params, commands

function setParams(params) {
  if (!params || typeof params !== 'object') throw new Error('setParams needs a params object');
  if (!sim) {
    pendingParams = { ...pendingParams, ...params };
    self.postMessage({ type: 'params', params: { ...DEFAULT_PARAMS, ...pendingParams } });
    return;
  }
  const full = sim.setParams(params);
  self.postMessage({ type: 'params', params: full });
  if (!playing && !stepJob) postState();
}

function command(msg) {
  requireSim('run a command');
  sim.command(msg); // { command, ... }; invalid user input is reported through an 'info' event in the next state
  if (!playing && !stepJob) postState();
}

// ------------------------------------------------------------------ state + buffer pool

function alloc(role, Ctor, length) {
  const list = pool.get(length * Ctor.BYTES_PER_ELEMENT);
  const buf = list && list.pop();
  return buf ? new Ctor(buf, 0, length) : new Ctor(length);
}

function recycle(buffers) {
  if (!grid || !Array.isArray(buffers)) return;
  const V = grid.count;
  for (const buf of buffers) {
    if (!(buf instanceof ArrayBuffer)) continue;
    const bytes = buf.byteLength;
    if (bytes !== V && bytes !== 2 * V && bytes !== 4 * V) continue;
    let list = pool.get(bytes);
    if (!list) { list = []; pool.set(bytes, list); }
    if (list.length < POOL_LIMIT && !list.includes(buf)) list.push(buf);
  }
}

function postState() {
  const state = sim.snapshot(alloc);
  const arrays = [state.owner, state.elev, state.thick, state.felsic, state.age, state.boundary, state.activity];
  const transfer = [...new Set(arrays.map((a) => a.buffer))];
  self.postMessage({ type: 'state', state }, transfer);
  lastPost = now();
  stepsSincePost = 0;
}
