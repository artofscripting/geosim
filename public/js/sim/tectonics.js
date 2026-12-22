// GeoSim plate-tectonics engine (SPEC §3). Runs in the simulation worker and under Node.
//
// PUBLIC API
// ----------
//   import { createSimulation, DEFAULT_PARAMS, ACTIVITY } from './tectonics.js';
//
//   const sim = createSimulation({ grid, config, params, earthData, onProgress });
//     grid        createGrid(level) (its level is the simulation level)
//     config      { preset: 'earth'|'continents'|'pangaea'|'archipelago', seed, plateCount,
//                   continentalFraction, hotspotCount } (normalised by presets.normalizeConfig)
//     params      optional partial parameters, merged over DEFAULT_PARAMS (validated, clamped)
//     earthData   { meta, elev: Int16Array, plates: Uint8Array } — required for preset 'earth'
//     onProgress  optional (phase: string, fraction: 0..1) => void, called during construction
//
//   sim.step()               advance one step of params.dt Myr
//   sim.snapshot(alloc?)     state object exactly as SPEC §4.3. `alloc(role, Ctor, length)` may supply
//                            (pooled) typed arrays for the roles owner/elev/thick/felsic/age/boundary/
//                            activity; by default new arrays are allocated. Takes the pending events.
//   sim.setParams(partial)   merge + validate parameters; returns a copy of the full set
//   sim.getParams()          copy of the full parameter set
//   sim.command(cmd)         { command:'rift', a:[x,y,z], b:[x,y,z] }
//                            { command:'addHotspot', pos:[x,y,z], strength? }
//                            { command:'removeHotspot', id }
//                            -> { ok: boolean, message: string, plateId?, hotspotId? }
//   read-only fields: time, stepCount, level, count, preset, seed, magneticSeed, meanChronMyr,
//   attribution, seaLevel, stats, plates (sorted by id), hotspots, and the world arrays owner,
//   localIdx, elev, thick, felsic, age, trench, boundary, activity (activity of the last step).
//
// MODEL NOTES / INTERPRETATIONS OF THE SPEC (deviations from the letter of SPEC §3.4 marked *)
// The composite world (SPEC §3.1) is sampled from rotated plate-local grids; that sampling is not a
// bijection, so plate edges are staircases that open sub-cell gaps and overlaps as plates move.
// Most rules below keep those artefacts from turning into fake geology.
//   Ownership (per substep)
//   - Substeps limit the fastest plate to 0.5·minSpacing. Interior cells (whole 1-ring held by one
//     plate) cannot change owner within a substep, so they are re-sampled only on the last one.
//   - An incumbent that holds none of a cell's ring cells (a one-cell speck) is not a candidate.
//   * Overlaps consume crust only where the plates converge at the cell (closing > 0.5 km/Myr and
//     mostly head-on); other overlaps keep the incumbent and merely hide the other column. A column
//     still sampled by a neighbouring cell of its plate is not consumed (it would reappear as a gap).
//   * Continental crust is consumed only while the collision closes faster than 3 km/Myr; slower
//     (locked) contacts still count as contact for coupling and the suture clock.
//   * Terrane accretion: subducted columns with felsic >= 0.2 (arcs, transitional crust) under a
//     continental winner add their whole thickness to it, like a collision.
//   * Gaps: a gap whose owned neighbours all belong to one plate (>= 5 of them, or 4 when the
//     plates do not diverge there) is a local hole and gets the neighbour average written into that
//     plate. Other gaps become new oceanic crust (RIFT) only where adjacent plates diverge; at
//     convergent / transform contacts they display the adjacent column without writing any crust
//     (re-created crust would otherwise be consumed again and inflate continents).
//   * New crust goes to the flank whose adjacent crust is OLDEST (not always prevOwner), so strips
//     alternate between the flanks: spreading stays symmetric (ridges migrate at the mean velocity)
//     and age / magnetic stripes are symmetric even when one plate is nearly stationary.
//   Per-step processes
//   * Collision thickening is spread over the winner's cells within ~300 km of the contact (cells
//     thinner than 68 km preferred, its adjacent ocean floor at half weight with felsic mixed by
//     volume) instead of piling onto one cell; the winner column's felsic is still raised toward 1.
//   * Arc magmatism applies once per arc cell per step with a distance profile peaking ~150 km
//     behind the trench (not once per site, which would scale with grid resolution).
//   * Lateral flow of thick continental crust is scaled by (120 km / spacing)² and is much faster
//     above 56 km (gravitational collapse); collapsing crust may also spread onto the same plate's
//     adjacent ocean floor (felsic mixed by volume), widening margins. Volume is conserved.
//   * Oceanic columns receive sediment only up to OCEANIC_CRUST_KM + 6 km.
//   * Eustatic sea level ignores trench dynamic topography (sub-cell features whose volume would
//     scale with the cell width).
//   Plate dynamics
//   * Slab pull uses the active trench length (boundary edges whose subducting-side cell carries a
//     fresh trench), normalised by sqrt(plate area) so the pull tracks the fraction of the perimeter
//     attached to slabs (Forsyth & Uyeda) and is resolution independent.
//   * Collision coupling: contact area = continental convergent front length × sqrt(area_small)
//     (× COUPLING_GAIN); it damps the part of the relative rotation that moves the contact point,
//     and the spin about it too unless a spreading ridge separates the pair.
//   * An extra governor scales all omegas down when the RMS plate speed exceeds 9 cm/yr.
//   Plate events
//   * Sutures also require that less than 25 % of the shared boundary is spreading.
//   - Absorption only after 10 Myr of existence, so freshly loaded small plates (Juan de Fuca) survive.
//   * Subduction initiation (Wilson cycle, keeps ocean ages and sea level from drifting): mixed plates
//     with old passive margins may shed their ocean floor as a new plate converging on the continent
//     ('info' event), and plates with old ocean floor may break along a line through their oldest
//     crust with converging halves ('info' event).
//   * Contiguity: every few steps, detached regions of a plate become plates of their own (if large,
//     'rift' event) or join the neighbour they share the longest border with; splits that would cut
//     the remaining parent in two are rejected.
//   - Local cells that no world cell samples and that are 2+ cells from any sampled one (remnants
//     of hidden / subducted crust) are swept every 8 steps.
//   - Activity: flags accumulated over the steps since the previous snapshot; if no step ran since
//     then the previous flags are repeated (a paused view keeps showing recent activity).
//   - Long runs: the ocean floor settles at a mean age of ~90-150 Myr (today ~55-60 Myr), so eustatic
//     sea level settles 0.3-1.1 km below the initial datum within the first ~200 Myr, then holds.

import { EARTH_RADIUS_KM } from './grid.js';
import { BOUNDARY, quatFromAxisAngle, quatMultiply, quatNormalize, quatToMatrix, poleFromOmega } from './kinematics.js';
import {
  OCEANIC_CRUST_KM, MAX_CRUST_KM, MIN_CRUST_KM, CONTINENTAL_GAIN, OCEANIC_GAIN,
  continentalWeight, crustElevation, subductionScore,
} from './crust.js';
import { createRng, hashSeed } from './rng.js';
import { createNoise } from './noise.js';
import { baseName, toRoman, nextHue } from './names.js';
import { buildWorld, normalizeConfig } from './presets.js';
import { hotspotFootprint, hotspotRadiusRad } from './worldgen.js';

export const ACTIVITY = Object.freeze({ SUBDUCTION_ARC: 1, TRENCH: 2, COLLISION: 4, RIFT: 8, HOTSPOT: 16 });

export const DEFAULT_PARAMS = Object.freeze({
  dt: 1,
  speedScale: 1,
  erosion: true,
  erosionRate: 0.06,
  sedimentation: true,
  crustDiffusion: 0.03,
  hotspots: true,
  hotspotRate: 1.5,
  arcRate: 0.35,
  arcFelsicRate: 0.004,
  collisionTransfer: 0.75,
  trenchDepth: 2.8,
  rifting: true,
  riftInterval: 80,
  suturing: true,
  sutureTime: 25,
  plateDynamics: true,
  slabPull: 0.6,
  collisionCoupling: 0.8,
  basalDrag: 0.002,
  eustasy: true,
  seaLevelOffsetKm: 0,
  maxPlates: 30,
  minPlateArea: 0.002,
  maxSpeedCmYr: 20,
});

// Valid ranges for numeric parameters (values are clamped into them).
const PARAM_RANGES = {
  dt: [0.05, 10], speedScale: [0, 10], erosionRate: [0, 1], crustDiffusion: [0, 1],
  hotspotRate: [0, 20], arcRate: [0, 5], arcFelsicRate: [0, 0.1], collisionTransfer: [0, 1],
  trenchDepth: [0, 10], riftInterval: [1, 1e5], sutureTime: [0, 1e4], slabPull: [0, 20],
  collisionCoupling: [0, 20], basalDrag: [0, 0.2], seaLevelOffsetKm: [-6, 6], maxPlates: [2, 100],
  minPlateArea: [0, 0.1], maxSpeedCmYr: [0.5, 100],
};
const INTEGER_PARAMS = new Set(['maxPlates']);

const R_KM = EARTH_RADIUS_KM;
const FOUR_PI = 4 * Math.PI;
const SPHERE_KM2 = FOUR_PI * R_KM * R_KM;
const MAX_PLATE_ID = 32767;
const CONT = 0.5; // felsic threshold of continental crust
const KMMYR_PER_CMYR = 10;

const OCEANIC_SEDIMENT_CAP_KM = 6;
const HOTSPOT_CAP_OCEANIC_KM = 30;
const HOTSPOT_CAP_CONTINENTAL_KM = 60;
const TRENCH_DECAY_MYR = 6;
const ARC_PEAK_KM = 150;
const ARC_MIN_SIGMA_KM = 80;
const ARC_MAX_THICK_KM = 70;
const COLLISION_SPREAD_KM = 300;
const COUPLING_GAIN = 3; // per-step coupling f = gain·collisionCoupling·dt·front/sqrt(area_small): a front 1/10 of the plate size halves the closing in ~3 Myr
const SLAB_PULL_SCALE = 0.45; // km/Myr²: an aligned trench as long as sqrt(area) tends to ~13 cm/yr against basal drag (typical plates 3-8)
const RIFT_MIN_SIDE = 0.15;
const RIFT_COOLDOWN_MYR = 20;
const RIFT_TRIES = 6;
const RIFT_HALF_RATE_MIN = 20; // km/Myr = 2 cm/yr of each half relative to the parent motion
const RIFT_HALF_RATE_MAX = 30;
const RIFT_WIGGLE = 0.09;
const COMMAND_RIFT_MIN_SIDE = 0.03;
const MARGIN_AGE_MYR = 130; // passive margins older than this may start subducting (ramps over 40 Myr)
const MARGIN_MIN_PART = 0.01; // both the continental and the oceanic part >= 1 % of the sphere
const MARGIN_MIN_SIDE = 0.1;
const MARGIN_CAP_RAD = (30 * Math.PI) / 180; // fallback: ocean within 30° of the oldest margin crust
const MARGIN_RATE_MIN = 20; // km/Myr of convergence given to the new oceanic plate
const MARGIN_RATE_MAX = 40;
const MARGIN_CHECK_INTERVAL = 4; // steps between margin checks (probability scaled accordingly)
const OLD_OCEAN_AGE_MYR = 85; // plates whose ocean floor is older than this on average may start intra-oceanic subduction
const OLD_OCEAN_MIN_AREA = 0.03; // ... if they hold at least 3 % of the sphere of ocean floor
const DEATH_STEPS = 3;
const FRAGMENT_SPLIT_AREA = 0.008; // detached plate regions at least this large become plates of their own
const FRAGMENT_INTERVAL = 4; // steps between contiguity passes
const ABSORB_GRACE_MYR = 10;
const SUPER_ON = 0.75;
const SUPER_OFF = 0.55;
const MIN_RMS_CMYR = 2;
const MAX_RMS_CMYR = 9;
const SPEED_GOVERNOR_RATE = 0.02; // fraction per Myr
const RANDOM_WALK = 0.02; // fraction of |omega| per Myr
const SUTURE_REL_SPEED_KMMYR = 10;
const MIN_CLOSING_KMMYR = 0.5; // overlaps closing slower than this are sampling artefacts (column hidden)
const MIN_COLLISION_CLOSING_KMMYR = 3; // continental crust is consumed only while collisions close faster
const SUTURE_MAX_DIVERGENT = 0.25; // fraction of the shared boundary that may still be spreading
const CONTACT_FORGET_MYR = 10;
const GHOST_SWEEP_INTERVAL = 8;
const REF_SPACING_KM = 120;
const COLLAPSE_START_KM = 56; // crust thicker than this flows laterally much faster
const COLLAPSE_RANGE_KM = 16;
const COLLAPSE_GAIN = 8;
const MAX_DIFFUSION_COEF = 0.15; // explicit-scheme stability limit per edge
const COLLISION_MAX_KM = 68; // collision thickening goes to cells thinner than this ...
const COLLISION_TAPER_KM = 14; // ... tapering from COLLISION_MAX_KM - 14 km
const OCEANIC_GAIN_SHARE = 0.5; // relative weight of the winner's oceanic cells when spreading collision / accretion volume
const ACCRETE_FELSIC = 0.2; // subducted columns at least this felsic (arcs, transitional crust) accrete to continents
const EVENT_BACKLOG = 400;
const MAX_SUBSTEPS = 64;

// gap-cell fill modes
const GAP_RIFT = 0;
const GAP_HOLE = 1;
const GAP_DISPLAY = 2;

const now = () => (globalThis.performance ? globalThis.performance.now() : Date.now());
const defaultAlloc = (_role, Ctor, length) => new Ctor(length);
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/**
 * Build a simulation (see the header for the API).
 * @param {{grid: object, config?: object, params?: object, earthData?: object, onProgress?: Function}} options
 * @returns {Simulation}
 */
export function createSimulation(options) {
  return new Simulation(options);
}

export class Simulation {
  constructor({ grid, config, params, earthData, onProgress } = {}) {
    if (!grid || !(grid.count > 0)) throw new Error('createSimulation: a grid from createGrid(level) is required');
    const progress = typeof onProgress === 'function' ? onProgress : () => {};
    this.grid = grid;
    this.level = grid.level;
    this.count = grid.count;
    this.config = normalizeConfig(config, grid.level);
    this.params = { ...DEFAULT_PARAMS };
    if (params) this._mergeParams(params);

    const world = buildWorld(grid, this.config, earthData, (phase, f) => progress(phase, 0.85 * f));
    progress('Initialising simulation', 0.88);

    this.preset = world.preset;
    this.attribution = world.attribution || '';
    this.seed = this.config.seed;
    const tag = `${this.seed}:${this.preset}`;
    this.rng = createRng(hashSeed(`${tag}:sim`));
    this.riftNoise = createNoise(hashSeed(`${tag}:rift`));
    this.magneticSeed = hashSeed(`${tag}:magnetics`);
    this.meanChronMyr = clamp(8 * 2 ** (5 - this.level), 1, 16);
    this.time = 0;
    this.stepCount = 0;
    this.events = [];
    this._eventId = 0;

    this._allocateArrays();
    this._initGeometry();
    this._initPlates(world);
    this._initHotspots(world.hotspots || []);

    this.contacts = new Map(); // pairKey -> contact record
    this.pairStats = new Map(); // pairKey -> { a, b, len, contConvLen, divLen } in km (refreshed by _boundaries)
    this.riftCounters = new Map(); // base name -> next roman numeral
    this.boundaryKm = { convergent: 0, divergent: 0, transform: 0 };
    this._superActive = false;
    this._largest = { fraction: 0, centroid: [0, 1, 0], contArea: 0 };
    this._stepsSinceSnapshot = 0;
    this._lastStepMs = 0;
    this._seaBase = 0;

    this._refreshWorldColumns();
    this._computeElevation();
    this.oceanVolume0 = this._oceanVolumeAt(0);
    this._updateSeaLevel();
    this._bookkeeping();
    this._boundaries();
    this._speeds();
    this._detectSupercontinent(true);
    this._computeStats();
    this._emit('info', `World generated: ${describePreset(this.preset)} — ${this.plates.length} plates, ` +
      `${this.hotspots.length} hotspots`);
    progress('Ready', 1);
  }

  // ------------------------------------------------------------------ setup

  _allocateArrays() {
    const V = this.count;
    this.owner = new Int16Array(V);
    this.prevOwner = new Int16Array(V);
    this.localIdx = new Int32Array(V);
    this.elev = new Float32Array(V);
    this.thick = new Float32Array(V);
    this.felsic = new Float32Array(V);
    this.age = new Float32Array(V);
    this.trench = new Float32Array(V);
    this.boundary = new Uint8Array(V);
    this.activity = new Uint8Array(V);
    this.activityAccum = new Uint8Array(V);
    this.lastActivity = new Uint8Array(V);
    // per-step scratch (never reallocated)
    this._gaps = new Int32Array(V);
    this._deferred = new Int32Array(V);
    this._sites = new Int32Array(V);
    this._siteW = new Int16Array(V);
    this._siteL = new Int16Array(V);
    this._siteStamp = new Int32Array(V);
    this._collCells = new Int32Array(V);
    this._collGain = new Float32Array(V);
    this._collPlate = new Int16Array(V);
    this._trenchPlate = new Int16Array(V).fill(-1);
    this._stamp = new Int32Array(V);
    this._stampTag = 0;
    this._queue = new Int32Array(V);
    this._src = new Int32Array(V);
    this._dThick = new Float32Array(V);
    this._dFelsic = new Float32Array(V);
    this._boundaryKey = new Float32Array(V);
    this._mark = new Uint8Array(V);
    this._order = new Int32Array(V);
    this._compLabel = new Int32Array(V);
    this._writeStamp = new Int32Array(V);
    this._writeTag = 0;
    // small candidate buffers for the ownership pass
    this._candId = new Int32Array(16);
    this._candHint = new Int32Array(16);
    this._coverId = new Int32Array(16);
    this._coverK = new Int32Array(16);
    this._tId = new Int32Array(16);
    this._tCount = new Int32Array(16);
    this._tAge = new Float64Array(16);
    this._sId = new Int32Array(16);
    this._sPos = new Float64Array(48);
    this._dq = new Float64Array(4);
    // per-plate-id accumulators
    const P = MAX_PLATE_ID + 1;
    this._accA = new Float64Array(P);
    this._accC = new Float64Array(P);
    this._accN = new Int32Array(P);
    this._accX = new Float64Array(P);
    this._accY = new Float64Array(P);
    this._accZ = new Float64Array(P);
    this._accV2 = new Float64Array(P);
    this._accMax = new Float64Array(P);
    this._omX = new Float64Array(P);
    this._omY = new Float64Array(P);
    this._omZ = new Float64Array(P);
    this._bucketStart = new Int32Array(P);
    this._bucketCursor = new Int32Array(P);
  }

  _initGeometry() {
    const g = this.grid;
    this.spacingKm = g.meanSpacingKm;
    this.minSpacingKm = g.minSpacing * R_KM;
    this.edgeLenKm = new Float32Array(g.edgeCount);
    const tc = g.triCenter;
    for (let e = 0; e < g.edgeCount; e++) {
      const t0 = g.edgeT0[e] * 3, t1 = g.edgeT1[e] * 3;
      const d = tc[t0] * tc[t1] + tc[t0 + 1] * tc[t1 + 1] + tc[t0 + 2] * tc[t1 + 2];
      this.edgeLenKm[e] = Math.acos(clamp(d, -1, 1)) * R_KM;
    }
    const arcSigma = Math.max(ARC_MIN_SIGMA_KM, 0.7 * this.spacingKm);
    this._arcSigmaKm = arcSigma;
    this._arcMaxKm = ARC_PEAK_KM + 2 * arcSigma;
    this._arcMinKm = 0.4 * this.spacingKm;
    this._collisionRadiusKm = Math.max(COLLISION_SPREAD_KM, 1.6 * this.spacingKm);
    this._diffusionScale = (REF_SPACING_KM / this.spacingKm) ** 2;
  }

  _newPlate(id, name, hue, born, parentId) {
    const V = this.count;
    return {
      id, name, hue,
      q: new Float64Array([0, 0, 0, 1]),
      m: new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]),
      omega: new Float64Array(3),
      present: new Uint8Array(V),
      thick: new Float32Array(V),
      felsic: new Float32Array(V),
      age: new Float32Array(V),
      born, parentId,
      lastRift: -Infinity,
      area: 0, contArea: 0, cellCount: 0,
      centroid: new Float64Array(3),
      speedRms: 0, maxSpeed: 0, speedOmega: 0,
      emptySteps: 0,
      slabTorque: new Float64Array(3),
    };
  }

  _initPlates(world) {
    const V = this.count;
    this.byId = new Array(MAX_PLATE_ID + 1).fill(null);
    this.plates = [];
    let maxId = 0;
    let lastHue = 0;
    const sorted = [...world.plates].sort((a, b) => a.id - b.id);
    for (const wp of sorted) {
      if (!(Number.isInteger(wp.id) && wp.id >= 1 && wp.id <= MAX_PLATE_ID) || this.byId[wp.id]) {
        throw new Error(`invalid plate id ${wp.id}`);
      }
      const p = this._newPlate(wp.id, wp.name, wp.hue, 0, 0);
      p.omega[0] = wp.omega[0]; p.omega[1] = wp.omega[1]; p.omega[2] = wp.omega[2];
      this.byId[p.id] = p;
      this.plates.push(p);
      maxId = Math.max(maxId, p.id);
      lastHue = wp.hue;
    }
    this.nextPlateId = maxId + 1;
    this.lastHue = lastHue;
    for (let i = 0; i < V; i++) {
      const id = world.owner[i];
      const p = this.byId[id];
      if (!p) throw new Error(`cell ${i} references unknown plate ${id}`);
      p.present[i] = 1;
      p.thick[i] = world.thick[i];
      p.felsic[i] = world.felsic[i];
      p.age[i] = world.age[i];
      this.owner[i] = id;
      this.prevOwner[i] = id;
      this.localIdx[i] = i;
    }
  }

  _initHotspots(list) {
    this.hotspots = [];
    this._nextHotspotId = 1;
    for (const h of list) this._createHotspot(h.pos, h.strength ?? 1, h.name);
  }

  _createHotspot(pos, strength, name) {
    const len = Math.hypot(pos[0], pos[1], pos[2]);
    const p = [pos[0] / len, pos[1] / len, pos[2] / len];
    const radius = hotspotRadiusRad(this.grid);
    const { cells, weights } = hotspotFootprint(this.grid, p, radius);
    const id = this._nextHotspotId++;
    const h = { id, name: name || `Hotspot ${id}`, pos: p, strength: clamp(strength, 0.05, 5), radius, cells, weights };
    this.hotspots.push(h);
    return h;
  }

  // ------------------------------------------------------------------ public API

  /** Copy of the full parameter set. */
  getParams() {
    return { ...this.params };
  }

  /** Merge (validated) partial parameters; returns the full set. */
  setParams(partial) {
    const before = this.params.seaLevelOffsetKm;
    const eustasyBefore = this.params.eustasy;
    this._mergeParams(partial);
    if (this.params.seaLevelOffsetKm !== before || this.params.eustasy !== eustasyBefore) {
      this._updateSeaLevel();
      this._computeStats();
    }
    return this.getParams();
  }

  _mergeParams(partial) {
    if (!partial || typeof partial !== 'object') return;
    for (const [key, value] of Object.entries(partial)) {
      if (!(key in DEFAULT_PARAMS)) continue;
      const def = DEFAULT_PARAMS[key];
      if (typeof def === 'boolean') {
        this.params[key] = Boolean(value);
      } else {
        const v = Number(value);
        if (!Number.isFinite(v)) continue;
        const [lo, hi] = PARAM_RANGES[key];
        this.params[key] = INTEGER_PARAMS.has(key) ? Math.round(clamp(v, lo, hi)) : clamp(v, lo, hi);
      }
    }
  }

  /** Execute a user command (see header). Never throws for invalid user input; returns {ok, message}. */
  command(cmd) {
    if (!cmd || typeof cmd !== 'object') throw new Error('command must be an object');
    switch (cmd.command) {
      case 'rift': return this._commandRift(cmd.a, cmd.b);
      case 'addHotspot': return this._commandAddHotspot(cmd.pos, cmd.strength);
      case 'removeHotspot': return this._commandRemoveHotspot(cmd.id);
      default: throw new Error(`unknown command '${cmd.command}'`);
    }
  }

  /** Advance the simulation by params.dt Myr. */
  step() {
    const t0 = now();
    const params = this.params;
    const dt = params.dt;
    this._stampTag++;
    this._siteTag = this._stampTag;
    this.activity.fill(0);
    this._siteCount = 0;
    this._collCount = 0;
    for (const c of this.contacts.values()) { c.area = 0; c.sx = 0; c.sy = 0; c.sz = 0; }

    const n = this._substepCount(dt);
    const h = dt / n;
    for (let s = 0; s < n; s++) this._substep(h, s === n - 1);

    this.time = Math.round((this.time + dt) * 1e6) / 1e6;
    this.stepCount++;

    this._refreshWorldColumns();
    this._applyCollisionGain();
    this._arcsAndTrenches(dt);
    if (params.hotspots) this._applyHotspots(dt);
    this._computeElevation();
    this._surfaceProcesses(dt);
    this._ageing(dt);
    this._computeElevation();
    this._updateSeaLevel();
    this._bookkeeping();
    this._boundaries();
    if (params.plateDynamics) this._plateDynamics(dt);
    let changed = this._plateEvents(dt);
    if (changed || this.stepCount % FRAGMENT_INTERVAL === 0) changed = this._cleanupFragments() || changed;
    if (changed) {
      this._refreshWorldColumns();
      this._computeElevation();
      this._bookkeeping();
      this._boundaries();
    }
    if (this.stepCount % GHOST_SWEEP_INTERVAL === 0) this._sweepGhosts();
    this._speeds();
    this._detectSupercontinent(false);

    const acc = this.activityAccum, act = this.activity;
    for (let i = 0; i < act.length; i++) acc[i] |= act[i];
    this._stepsSinceSnapshot++;
    this._lastStepMs = now() - t0;
    this._computeStats();
  }

  /**
   * State snapshot (SPEC §4.3). Typed arrays come from `alloc(role, Ctor, length)`.
   * Pending events are handed over and cleared.
   */
  snapshot(alloc = defaultAlloc) {
    const V = this.count;
    const take = (role, Ctor) => {
      const a = alloc(role, Ctor, V);
      if (!(a instanceof Ctor) || a.length !== V) throw new Error(`snapshot allocator returned a bad array for ${role}`);
      return a;
    };
    const owner = take('owner', Int16Array); owner.set(this.owner);
    const elev = take('elev', Float32Array); elev.set(this.elev);
    const thick = take('thick', Float32Array); thick.set(this.thick);
    const felsic = take('felsic', Float32Array); felsic.set(this.felsic);
    const age = take('age', Float32Array); age.set(this.age);
    const boundary = take('boundary', Uint8Array); boundary.set(this.boundary);
    const activity = take('activity', Uint8Array);
    if (this._stepsSinceSnapshot > 0) {
      this.lastActivity.set(this.activityAccum);
      this.activityAccum.fill(0);
      this._stepsSinceSnapshot = 0;
    }
    activity.set(this.lastActivity);
    const events = this.events;
    this.events = [];
    return {
      time: this.time,
      step: this.stepCount,
      level: this.level,
      count: V,
      seaLevel: this.seaLevel,
      owner, elev, thick, felsic, age, boundary, activity,
      plates: this.plates.map((p) => this._plateSummary(p)),
      hotspots: this.hotspots.map((h) => ({ id: h.id, name: h.name, pos: [...h.pos], strength: h.strength, radius: h.radius })),
      stats: { ...this.stats, boundaryKm: { ...this.stats.boundaryKm } },
      events,
    };
  }

  _plateSummary(p) {
    const contFrac = p.area > 0 ? p.contArea / p.area : 0;
    return {
      id: p.id,
      name: p.name,
      hue: p.hue,
      omega: [p.omega[0], p.omega[1], p.omega[2]],
      pole: poleFromOmega(p.omega),
      area: p.area,
      contArea: p.contArea,
      cellCount: p.cellCount,
      speedCmYr: p.speedRms,
      centroid: [p.centroid[0], p.centroid[1], p.centroid[2]],
      born: p.born,
      parentId: p.parentId,
      kind: contFrac < 0.15 ? 'oceanic' : contFrac > 0.65 ? 'continental' : 'mixed',
    };
  }

  // ------------------------------------------------------------------ motion + ownership

  _substepCount(dt) {
    let maxV = 0;
    for (const p of this.plates) if (p.maxSpeed > maxV) maxV = p.maxSpeed;
    const disp = maxV * 1.15 * this.params.speedScale * dt;
    return clamp(Math.ceil(disp / (0.5 * this.minSpacingKm)), 1, MAX_SUBSTEPS);
  }

  _substep(h, full) {
    const grid = this.grid;
    const V = this.count;
    const pos = grid.pos, nbrOffset = grid.nbrOffset, nbrList = grid.nbrList, nearest = grid.nearest;
    const owner = this.owner, prevOwner = this.prevOwner, localIdx = this.localIdx, byId = this.byId;
    const spd = this.params.speedScale;
    const dq = this._dq;
    for (const p of this.plates) {
      const w = Math.hypot(p.omega[0], p.omega[1], p.omega[2]);
      if (w * h * spd === 0) continue;
      quatFromAxisAngle(p.omega[0], p.omega[1], p.omega[2], w * h * spd, dq);
      quatMultiply(dq, p.q, p.q);
      quatNormalize(p.q);
      quatToMatrix(p.q, p.m);
    }

    const candId = this._candId, candHint = this._candHint, coverId = this._coverId, coverK = this._coverK;
    const gaps = this._gaps;
    let gapCount = 0;
    for (let i = 0; i < V; i++) {
      const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
      const po = prevOwner[i];
      const s = nbrOffset[i], e = nbrOffset[i + 1];
      let uniform = po >= 0;
      if (uniform) {
        for (let n = s; n < e; n++) if (prevOwner[nbrList[n]] !== po) { uniform = false; break; }
      }
      if (uniform) {
        // Interior cell: no other plate can reach it within one substep (motion <= 0.5 cell), so
        // only the last substep of a step re-samples it (and finds local holes, if any).
        if (!full) continue;
        const p = byId[po], m = p.m;
        const k = nearest(m[0] * x + m[3] * y + m[6] * z, m[1] * x + m[4] * y + m[7] * z, m[2] * x + m[5] * y + m[8] * z, localIdx[i]);
        if (p.present[k] === 1) { owner[i] = po; localIdx[i] = k; } else { owner[i] = -1; gaps[gapCount++] = i; }
        continue;
      }
      // An incumbent that holds none of the ring cells is a one-cell speck inside another plate
      // (e.g. a remnant column that resurfaced); it is not a candidate, so the speck heals.
      let nc = 0;
      if (po >= 0) {
        let supported = false;
        for (let n = s; n < e; n++) if (prevOwner[nbrList[n]] === po) { supported = true; break; }
        if (supported) { candId[0] = po; candHint[0] = localIdx[i]; nc = 1; }
      }
      for (let n = s; n < e; n++) {
        const j = nbrList[n];
        const o = prevOwner[j];
        if (o < 0) continue;
        let dup = false;
        for (let c = 0; c < nc; c++) if (candId[c] === o) { dup = true; break; }
        if (dup) continue;
        candId[nc] = o;
        // localIdx[j] is in o's frame unless j was already re-assigned to another plate this pass
        candHint[nc] = (j < i && owner[j] >= 0 && owner[j] !== o) ? -1 : localIdx[j];
        nc++;
      }
      let ncov = 0;
      for (let c = 0; c < nc; c++) {
        const p = byId[candId[c]], m = p.m;
        const k = nearest(m[0] * x + m[3] * y + m[6] * z, m[1] * x + m[4] * y + m[7] * z, m[2] * x + m[5] * y + m[8] * z, candHint[c]);
        if (p.present[k] === 1) { coverId[ncov] = candId[c]; coverK[ncov] = k; ncov++; }
      }
      if (ncov === 0) { owner[i] = -1; gaps[gapCount++] = i; }
      else if (ncov === 1) { owner[i] = coverId[0]; localIdx[i] = coverK[0]; }
      else this._resolveOverlap(i, po, ncov);
    }
    this._fillGaps(gapCount);
    prevOwner.set(owner);
  }

  /** Several plates cover cell i: pick the winner, subduct or collide the others (SPEC §3.4 step 3). */
  _resolveOverlap(i, incumbent, ncov) {
    const byId = this.byId, coverId = this._coverId, coverK = this._coverK;
    let w = -1;
    let wCont = false;
    for (let c = 0; c < ncov; c++) {
      const p = byId[coverId[c]], k = coverK[c];
      if (p.felsic[k] < CONT) continue;
      if (!wCont) { w = c; wCont = true; continue; }
      if (coverId[w] === incumbent) continue;
      if (coverId[c] === incumbent || p.thick[k] > byId[coverId[w]].thick[coverK[w]]) w = c;
    }
    if (!wCont) {
      let best = Infinity;
      for (let c = 0; c < ncov; c++) {
        const p = byId[coverId[c]], k = coverK[c];
        const score = subductionScore(p.thick[k], p.felsic[k], p.age[k]);
        if (score < best - 1e-9) { best = score; w = c; }
        else if (score <= best + 1e-9) {
          const pw = byId[coverId[w]];
          if (coverId[c] === incumbent || (coverId[w] !== incumbent && p.thick[k] > pw.thick[coverK[w]])) w = c;
        }
      }
    }
    // Overlaps where the two plates do not converge (transform / divergent contacts) are sampling
    // artefacts of the staircase plate edges sliding past each other: the incumbent keeps the
    // cell and the other column is only hidden, never consumed.
    if (coverId[w] !== incumbent) {
      for (let c = 0; c < ncov; c++) {
        if (coverId[c] === incumbent && !this._converging(i, coverId[w], incumbent)) { w = c; break; }
      }
    }
    const W = byId[coverId[w]];
    const kW = coverK[w];
    this.owner[i] = W.id;
    this.localIdx[i] = kW;
    for (let c = 0; c < ncov; c++) {
      if (c === w) continue;
      const L = byId[coverId[c]];
      const kL = coverK[c];
      // A column is consumed only when it converges and no neighbouring cell of L still samples
      // it (otherwise that cell would turn into a gap, be refilled and consumed again).
      const closing = this._closingRate(i, W.id, L.id);
      if (!(closing > MIN_CLOSING_KMMYR)) continue;
      if (L.felsic[kL] < CONT) {
        if (this._sampledByNeighbour(i, L, kL)) continue;
        L.present[kL] = 0;
        this._recordSite(i, W.id, L.id);
        // terrane accretion: buoyant arc / transitional crust arriving at a continental margin is
        // scraped off onto the overriding continent (its whole volume) instead of being lost
        if (W.felsic[kW] >= CONT && L.felsic[kL] >= ACCRETE_FELSIC) this._addCollisionGain(i, W.id, L.thick[kL]);
        continue;
      }
      // continental contact: recorded (coupling, suture clock) even when locked; crust is only
      // consumed while the collision still closes faster than MIN_COLLISION_CLOSING_KMMYR
      this.activity[i] |= ACTIVITY.COLLISION;
      this._addContact(W.id, L.id, i);
      if (!(closing > MIN_COLLISION_CLOSING_KMMYR) || this._sampledByNeighbour(i, L, kL)) continue;
      this._addCollisionGain(i, W.id, this.params.collisionTransfer * L.thick[kL]);
      W.felsic[kW] += (1 - W.felsic[kW]) * 0.5;
      L.present[kL] = 0;
    }
  }

  /** Queue thickening (km at cell i) for the winner plate W; spread once per step by _applyCollisionGain. */
  _addCollisionGain(i, W, km) {
    if (this._collGain[i] === 0) this._collCells[this._collCount++] = i;
    this._collGain[i] += km;
    this._collPlate[i] = W;
  }

  /** True if plates a and b converge at cell i (see _closingRate). */
  _converging(i, a, b) {
    return this._closingRate(i, a, b) > MIN_CLOSING_KMMYR;
  }

  /**
   * Rate (km/Myr) at which plate b closes on plate a at cell i; -Infinity when the relative motion
   * is mostly sideways (closing <= 0.3·|v|), +Infinity when the direction cannot be determined.
   * The a->b direction comes from the 1-ring cells each plate held in the previous substep.
   */
  _closingRate(i, a, b) {
    const { pos, nbrOffset, nbrList } = this.grid;
    const prevOwner = this.prevOwner;
    let ax = 0, ay = 0, az = 0, na = 0, bx = 0, by = 0, bz = 0, nb = 0;
    for (let n = nbrOffset[i] - 1; n < nbrOffset[i + 1]; n++) {
      const c = n < nbrOffset[i] ? i : nbrList[n];
      const o = prevOwner[c];
      if (o === a) { ax += pos[c * 3]; ay += pos[c * 3 + 1]; az += pos[c * 3 + 2]; na++; }
      else if (o === b) { bx += pos[c * 3]; by += pos[c * 3 + 1]; bz += pos[c * 3 + 2]; nb++; }
    }
    if (na === 0 || nb === 0) return Infinity;
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    let dx = bx / nb - ax / na, dy = by / nb - ay / na, dz = bz / nb - az / na;
    const dr = dx * x + dy * y + dz * z;
    dx -= dr * x; dy -= dr * y; dz -= dr * z;
    const dl = Math.hypot(dx, dy, dz);
    if (dl < 1e-12) return Infinity;
    const wa = this.byId[a].omega, wb = this.byId[b].omega;
    const wx = wb[0] - wa[0], wy = wb[1] - wa[1], wz = wb[2] - wa[2];
    const vx = wy * z - wz * y, vy = wz * x - wx * z, vz = wx * y - wy * x;
    const closing = -(vx * dx + vy * dy + vz * dz) / dl;
    return closing > 0.3 * Math.hypot(vx, vy, vz) ? closing * R_KM : -Infinity;
  }

  /** True if a 1-ring cell of i that plate L covered in the previous substep still samples L's local cell k. */
  _sampledByNeighbour(i, L, k) {
    const { pos, nbrOffset, nbrList, nearest } = this.grid;
    const prevOwner = this.prevOwner, localIdx = this.localIdx, m = L.m;
    for (let n = nbrOffset[i]; n < nbrOffset[i + 1]; n++) {
      const j = nbrList[n];
      if (prevOwner[j] !== L.id) continue;
      const x = pos[j * 3], y = pos[j * 3 + 1], z = pos[j * 3 + 2];
      const hint = j < i && this.owner[j] !== L.id && this.owner[j] >= 0 ? k : localIdx[j];
      if (nearest(m[0] * x + m[3] * y + m[6] * z, m[1] * x + m[4] * y + m[7] * z, m[2] * x + m[5] * y + m[8] * z, hint) === k) return true;
    }
    return false;
  }

  _recordSite(i, w, l) {
    if (this._siteStamp[i] !== this._siteTag) {
      this._siteStamp[i] = this._siteTag;
      this._sites[this._siteCount++] = i;
    }
    this._siteW[i] = w;
    this._siteL[i] = l;
  }

  _addContact(a, b, i) {
    const lo = Math.min(a, b), hi = Math.max(a, b);
    const key = lo * 32768 + hi;
    let c = this.contacts.get(key);
    if (!c) {
      c = { a: lo, b: hi, area: 0, sx: 0, sy: 0, sz: 0, time: 0, active: false, lastActive: -Infinity, pos: [0, 0, 0] };
      this.contacts.set(key, c);
    }
    const ar = this.grid.cellArea[i], pos = this.grid.pos;
    c.area += ar;
    c.sx += pos[i * 3] * ar; c.sy += pos[i * 3 + 1] * ar; c.sz += pos[i * 3 + 2] * ar;
  }

  /** Assign every gap cell (SPEC §3.4 step 4), deferring cells without owned neighbours. */
  _fillGaps(gapCount) {
    const gaps = this._gaps, deferred = this._deferred;
    let pending = 0;
    for (let g = 0; g < gapCount; g++) {
      const i = gaps[g];
      if (!this._fillGap(i, false)) deferred[pending++] = i;
    }
    while (pending > 0) {
      let next = 0;
      for (let g = 0; g < pending; g++) {
        const i = deferred[g];
        if (!this._fillGap(i, false)) deferred[next++] = i;
      }
      if (next === pending) {
        for (let g = 0; g < next; g++) this._fillGap(deferred[g], true);
        break;
      }
      pending = next;
    }
  }

  /** Returns false (cell left unassigned) when no neighbour is owned yet and force is false. */
  _fillGap(i, force) {
    const owner = this.owner, localIdx = this.localIdx, byId = this.byId, prevOwner = this.prevOwner;
    const { nbrOffset, nbrList } = this.grid;
    const tId = this._tId, tCount = this._tCount, tAge = this._tAge;
    let nt = 0;
    for (let n = nbrOffset[i]; n < nbrOffset[i + 1]; n++) {
      const j = nbrList[n];
      const o = owner[j];
      if (o < 0) continue;
      let t = 0;
      while (t < nt && tId[t] !== o) t++;
      if (t === nt) { tId[nt] = o; tCount[nt] = 0; tAge[nt] = 0; nt++; }
      tCount[t]++;
      tAge[t] += byId[o].age[localIdx[j]];
    }
    const po = prevOwner[i];
    if (nt === 0) {
      if (!force) return false;
      const pid = po >= 0 && byId[po] ? po : this._nearestCentroidPlate(i);
      this._writeGapCell(i, pid, GAP_RIFT);
      return true;
    }
    // most common neighbour owner (ties: prevOwner, then the smaller id)
    let best = 0;
    for (let t = 1; t < nt; t++) {
      if (tCount[t] > tCount[best] || (tCount[t] === tCount[best] && preferPlate(tId[t], tId[best], po))) best = t;
    }
    // Interior local-frame hole (every owned neighbour belongs to one plate): heal it with the
    // neighbour average. A gap with exactly 4 such neighbours may also be the edge notch of a plate
    // receding from a ridge, so it only counts as a hole when the plates do not diverge there.
    const spreading = this._isSpreading(i);
    if (nt === 1 && (tCount[0] >= 5 || (tCount[0] === 4 && !spreading))) {
      this._writeGapCell(i, tId[0], GAP_HOLE);
      return true;
    }
    if (spreading) {
      // the flank with the oldest adjacent crust receives the new strip (symmetric spreading)
      let r = 0;
      for (let t = 1; t < nt; t++) {
        const ma = tAge[t] / tCount[t], mr = tAge[r] / tCount[r];
        if (ma > mr + 1e-6 || (Math.abs(ma - mr) <= 1e-6 && preferPlate(tId[t], tId[r], po))) r = t;
      }
      this._writeGapCell(i, tId[r], GAP_RIFT);
    } else {
      // boundary gap at a converging / transform contact: a sampling artefact of the staircase
      // plate edges. The cell shows the adjacent column of the best plate but no crust is written,
      // so consumed crust is never re-created (which would also duplicate collision thickening).
      this._writeGapCell(i, tId[best], GAP_DISPLAY);
    }
    return true;
  }

  /** True when two plates adjacent to (or recently covering) gap cell i move apart there. */
  _isSpreading(i) {
    const owner = this.owner, prevOwner = this.prevOwner, byId = this.byId;
    const { pos, nbrOffset, nbrList } = this.grid;
    const sId = this._sId, sPos = this._sPos;
    // side plates: prevOwner of i, and owner (or prevOwner if still a gap) of each neighbour,
    // each with the summed positions of the cells it holds
    let ns = 0;
    const start = nbrOffset[i], end = nbrOffset[i + 1];
    for (let n = start - 1; n < end; n++) {
      const c = n < start ? i : nbrList[n];
      const o = n < start ? prevOwner[i] : (owner[c] >= 0 ? owner[c] : prevOwner[c]);
      if (o < 0) continue;
      let t = 0;
      while (t < ns && sId[t] !== o) t++;
      if (t === ns) { sId[ns] = o; sPos[ns * 3] = 0; sPos[ns * 3 + 1] = 0; sPos[ns * 3 + 2] = 0; ns++; }
      sPos[t * 3] += pos[c * 3]; sPos[t * 3 + 1] += pos[c * 3 + 1]; sPos[t * 3 + 2] += pos[c * 3 + 2];
    }
    if (ns < 2) return false;
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    for (let a = 0; a < ns; a++) {
      const wa = byId[sId[a]].omega;
      const la = Math.hypot(sPos[a * 3], sPos[a * 3 + 1], sPos[a * 3 + 2]) || 1;
      for (let b = a + 1; b < ns; b++) {
        const wb = byId[sId[b]].omega;
        // direction from side a to side b (normalised side centroids), projected on the tangent plane
        const lb = Math.hypot(sPos[b * 3], sPos[b * 3 + 1], sPos[b * 3 + 2]) || 1;
        let dx = sPos[b * 3] / lb - sPos[a * 3] / la;
        let dy = sPos[b * 3 + 1] / lb - sPos[a * 3 + 1] / la;
        let dz = sPos[b * 3 + 2] / lb - sPos[a * 3 + 2] / la;
        const dr = dx * x + dy * y + dz * z;
        dx -= dr * x; dy -= dr * y; dz -= dr * z;
        const dl = Math.hypot(dx, dy, dz);
        if (dl < 1e-9) continue;
        const wx = wb[0] - wa[0], wy = wb[1] - wa[1], wz = wb[2] - wa[2];
        const vx = wy * z - wz * y, vy = wz * x - wx * z, vz = wx * y - wy * x;
        const vl = Math.hypot(vx, vy, vz);
        const opening = (vx * dx + vy * dy + vz * dz) / dl;
        if (opening * R_KM > 0.5 && opening > 0.3 * vl) return true;
      }
    }
    return false;
  }

  /**
   * Give gap cell i to plate pid. GAP_RIFT writes new oceanic crust, GAP_HOLE the neighbour average;
   * GAP_DISPLAY writes nothing and samples the adjacent present column of pid instead.
   */
  _writeGapCell(i, pid, mode) {
    const owner = this.owner, localIdx = this.localIdx;
    const { pos, nbrOffset, nbrList, nearest } = this.grid;
    const p = this.byId[pid], m = p.m;
    let hint = -1;
    for (let n = nbrOffset[i]; n < nbrOffset[i + 1]; n++) {
      const j = nbrList[n];
      if (owner[j] === pid && p.present[localIdx[j]] === 1) { hint = localIdx[j]; break; }
    }
    if (hint < 0 && this.prevOwner[i] === pid) hint = localIdx[i];
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    const k = nearest(m[0] * x + m[3] * y + m[6] * z, m[1] * x + m[4] * y + m[7] * z, m[2] * x + m[5] * y + m[8] * z, hint);
    owner[i] = pid;
    localIdx[i] = k;
    if (p.present[k] === 1) return;
    if (mode === GAP_DISPLAY && hint >= 0 && p.present[hint] === 1) {
      localIdx[i] = hint;
      return;
    }
    p.present[k] = 1;
    if (mode !== GAP_RIFT) {
      let cnt = 0, st = 0, sf = 0, sa = 0;
      for (let n = nbrOffset[i]; n < nbrOffset[i + 1]; n++) {
        const j = nbrList[n];
        if (owner[j] !== pid) continue;
        const kj = localIdx[j];
        st += p.thick[kj]; sf += p.felsic[kj]; sa += p.age[kj]; cnt++;
      }
      if (cnt > 0) {
        p.thick[k] = st / cnt; p.felsic[k] = sf / cnt; p.age[k] = sa / cnt;
        return;
      }
    }
    p.thick[k] = OCEANIC_CRUST_KM;
    p.felsic[k] = 0;
    p.age[k] = 0;
    this.activity[i] |= ACTIVITY.RIFT;
  }

  _nearestCentroidPlate(i) {
    const pos = this.grid.pos;
    let best = this.plates[0].id, bd = -Infinity;
    for (const p of this.plates) {
      const d = p.centroid[0] * pos[i * 3] + p.centroid[1] * pos[i * 3 + 1] + p.centroid[2] * pos[i * 3 + 2];
      if (d > bd) { bd = d; best = p.id; }
    }
    return best;
  }

  // ------------------------------------------------------------------ per-step processes

  _refreshWorldColumns() {
    const owner = this.owner, localIdx = this.localIdx, byId = this.byId;
    const thick = this.thick, felsic = this.felsic, age = this.age;
    for (let i = 0; i < this.count; i++) {
      const p = byId[owner[i]], k = localIdx[i];
      thick[i] = p.thick[k];
      felsic[i] = p.felsic[k];
      age[i] = p.age[k];
    }
  }

  /** Write a world column back to its owner's local cell. */
  _writeBack(i) {
    const p = this.byId[this.owner[i]], k = this.localIdx[i];
    p.thick[k] = this.thick[i];
    p.felsic[k] = this.felsic[i];
    p.age[k] = this.age[i];
  }

  /**
   * Spread collision thickening (volume) over the winner's cells near the contact, favouring
   * cells that are not yet over-thickened; the radius doubles once if everything nearby is full.
   * Volume that finds no room is lost (delamination of the over-thickened root).
   */
  _applyCollisionGain() {
    if (this._collCount === 0) return;
    for (let c = 0; c < this._collCount; c++) {
      const src = this._collCells[c];
      const gain = this._collGain[src];
      this._collGain[src] = 0;
      const W = this._collPlate[src];
      if (!this.byId[W] || gain <= 0) continue;
      const vol = gain * this.grid.cellArea[src];
      if (!this._spreadCollisionVolume(src, W, vol, this._collisionRadiusKm)) {
        this._spreadCollisionVolume(src, W, vol, 2 * this._collisionRadiusKm);
      }
    }
  }

  _spreadCollisionVolume(src, W, vol, radiusKm) {
    const { pos, cellArea, nbrOffset, nbrList } = this.grid;
    const owner = this.owner, thick = this.thick, felsic = this.felsic;
    const queue = this._queue, stamp = this._stamp;
    const cosR = Math.cos(radiusKm / R_KM);
    const r2 = (radiusKm / R_KM) ** 2;
    const tag = ++this._stampTag;
    const sx = pos[src * 3], sy = pos[src * 3 + 1], sz = pos[src * 3 + 2];
    let head = 0, tail = 0;
    queue[tail++] = src; stamp[src] = tag;
    while (head < tail) {
      const cell = queue[head++];
      for (let n = nbrOffset[cell]; n < nbrOffset[cell + 1]; n++) {
        const j = nbrList[n];
        if (stamp[j] === tag || owner[j] !== W) continue;
        if (pos[j * 3] * sx + pos[j * 3 + 1] * sy + pos[j * 3 + 2] * sz < cosR) continue;
        stamp[j] = tag;
        queue[tail++] = j;
      }
    }
    // continental cells take most of the material; the winner's adjacent ocean floor takes a share
    // too (thrust sheets / accreted terranes widen the margin; felsic mixes by volume below)
    const weight = (j) => {
      const ang = Math.acos(clamp(pos[j * 3] * sx + pos[j * 3 + 1] * sy + pos[j * 3 + 2] * sz, -1, 1));
      const room = clamp((COLLISION_MAX_KM - thick[j]) / COLLISION_TAPER_KM, 0, 1);
      return Math.max(0.05, 1 - (ang * ang) / r2) * room * (felsic[j] >= CONT ? 1 : OCEANIC_GAIN_SHARE);
    };
    let wsum = 0;
    for (let q = 0; q < tail; q++) {
      const j = queue[q];
      if (owner[j] === W) wsum += weight(j) * cellArea[j];
    }
    if (wsum < 0.25 * cellArea[src]) return false;
    for (let q = 0; q < tail; q++) {
      const j = queue[q];
      if (owner[j] !== W) continue;
      const w = weight(j);
      if (w <= 0) continue;
      const t = thick[j];
      const nt = Math.min(MAX_CRUST_KM, t + (vol * w) / wsum);
      felsic[j] = Math.min(1, (felsic[j] * t + (nt - t)) / nt);
      thick[j] = nt;
      this._writeBack(j);
    }
    return true;
  }

  /** Arc magmatism behind trenches and trench flags (SPEC §3.4 step 6). */
  _arcsAndTrenches(dt) {
    const { pos, nbrOffset, nbrList } = this.grid;
    const V = this.count;
    const owner = this.owner, trench = this.trench, activity = this.activity;
    const decay = Math.exp(-dt / TRENCH_DECAY_MYR);
    for (let i = 0; i < V; i++) if (trench[i] !== 0) trench[i] = trench[i] < 1e-3 ? 0 : trench[i] * decay;

    // trench: cells of the subducting plate next to this step's subduction sites
    const sites = this._sites, siteW = this._siteW, siteL = this._siteL, trenchPlate = this._trenchPlate;
    for (let s = 0; s < this._siteCount; s++) {
      const i = sites[s];
      const L = siteL[i];
      for (let n = nbrOffset[i]; n < nbrOffset[i + 1]; n++) {
        const j = nbrList[n];
        if (owner[j] !== L) continue;
        trench[j] = 1;
        trenchPlate[j] = L;
        activity[j] |= ACTIVITY.TRENCH;
      }
    }

    if (this._siteCount === 0 || this.params.arcRate <= 0) return;
    // multi-source BFS from the sites through cells of the overriding plate
    const queue = this._queue, src = this._src, stamp = this._stamp;
    const tag = ++this._stampTag;
    let head = 0, tail = 0;
    for (let s = 0; s < this._siteCount; s++) {
      const i = sites[s];
      if (owner[i] !== siteW[i] || stamp[i] === tag) continue;
      stamp[i] = tag; src[i] = i; queue[tail++] = i;
    }
    const cosMax = Math.cos(this._arcMaxKm / R_KM);
    while (head < tail) {
      const c = queue[head++];
      const sc = src[c];
      const W = siteW[sc];
      const sx = pos[sc * 3], sy = pos[sc * 3 + 1], sz = pos[sc * 3 + 2];
      for (let n = nbrOffset[c]; n < nbrOffset[c + 1]; n++) {
        const j = nbrList[n];
        if (stamp[j] === tag || owner[j] !== W) continue;
        if (pos[j * 3] * sx + pos[j * 3 + 1] * sy + pos[j * 3 + 2] * sz < cosMax) continue;
        stamp[j] = tag; src[j] = sc; queue[tail++] = j;
      }
    }
    const { arcRate, arcFelsicRate } = this.params;
    const sig = this._arcSigmaKm, minKm = this._arcMinKm;
    const thick = this.thick, felsic = this.felsic;
    for (let q = 0; q < tail; q++) {
      const j = queue[q];
      const sc = src[j];
      const d = Math.acos(clamp(pos[j * 3] * pos[sc * 3] + pos[j * 3 + 1] * pos[sc * 3 + 1] + pos[j * 3 + 2] * pos[sc * 3 + 2], -1, 1)) * R_KM;
      if (d < minKm) continue;
      const u = (d - ARC_PEAK_KM) / sig;
      const w = Math.exp(-u * u);
      if (w < 0.02) continue;
      if (thick[j] < ARC_MAX_THICK_KM) thick[j] = Math.min(ARC_MAX_THICK_KM, thick[j] + arcRate * dt * w);
      felsic[j] = Math.min(1, felsic[j] + arcFelsicRate * dt * w);
      activity[j] |= ACTIVITY.SUBDUCTION_ARC;
      this._writeBack(j);
    }
  }

  _applyHotspots(dt) {
    const rate = this.params.hotspotRate;
    const thick = this.thick, felsic = this.felsic, activity = this.activity;
    for (const h of this.hotspots) {
      const { cells, weights } = h;
      for (let c = 0; c < cells.length; c++) {
        const i = cells[c], w = weights[c];
        if (w > 0.25) activity[i] |= ACTIVITY.HOTSPOT;
        const cap = felsic[i] >= CONT ? HOTSPOT_CAP_CONTINENTAL_KM : HOTSPOT_CAP_OCEANIC_KM;
        if (thick[i] >= cap) continue;
        thick[i] = Math.min(cap, thick[i] + rate * h.strength * dt * w);
        this._writeBack(i);
      }
    }
  }

  _computeElevation() {
    const thick = this.thick, felsic = this.felsic, age = this.age, trench = this.trench, elev = this.elev;
    const td = this.params.trenchDepth;
    for (let i = 0; i < this.count; i++) {
      elev[i] = crustElevation(thick[i], felsic[i], age[i]) - td * trench[i];
    }
  }

  /** Erosion, sedimentation and lateral flow of thick continental crust (SPEC §3.4 step 8). */
  _surfaceProcesses(dt) {
    const params = this.params;
    const { cellArea, nbrOffset, nbrList, edgeA, edgeB, edgeCount } = this.grid;
    const V = this.count;
    const elev = this.elev, thick = this.thick, felsic = this.felsic;
    const dT = this._dThick, dF = this._dFelsic;
    dT.fill(0); dF.fill(0);
    let touched = false;
    const sea = this.seaLevel;
    if (params.erosion && params.erosionRate > 0) {
      const sedCap = OCEANIC_CRUST_KM + OCEANIC_SEDIMENT_CAP_KM;
      for (let i = 0; i < V; i++) {
        const h = elev[i] - sea;
        if (h <= 0) continue;
        const gain = OCEANIC_GAIN + (CONTINENTAL_GAIN - OCEANIC_GAIN) * continentalWeight(felsic[i]);
        let e = Math.min(params.erosionRate * h * dt, h / gain, thick[i] + dT[i] - MIN_CRUST_KM);
        if (e <= 0) continue;
        touched = true;
        if (!params.sedimentation) { dT[i] -= e; continue; }
        // receivers: lower neighbours, submerged ones preferred; oceanic columns capped
        const ei = elev[i];
        let wsum = 0;
        for (let n = nbrOffset[i]; n < nbrOffset[i + 1]; n++) {
          const j = nbrList[n];
          if (elev[j] >= ei) continue;
          if (felsic[j] < CONT && thick[j] + dT[j] >= sedCap) continue;
          wsum += (ei - elev[j]) * (elev[j] < sea ? 3 : 1);
        }
        if (wsum <= 0) continue;
        const vol = e * cellArea[i];
        let placed = 0;
        for (let n = nbrOffset[i]; n < nbrOffset[i + 1]; n++) {
          const j = nbrList[n];
          if (elev[j] >= ei) continue;
          const oceanic = felsic[j] < CONT;
          if (oceanic && thick[j] + dT[j] >= sedCap) continue;
          const w = (ei - elev[j]) * (elev[j] < sea ? 3 : 1);
          let dep = (vol * w) / wsum / cellArea[j];
          if (oceanic) {
            dep = Math.min(dep, sedCap - thick[j] - dT[j]);
            dF[j] += 0.01 * dep;
          }
          dT[j] += dep;
          placed += dep * cellArea[j];
        }
        dT[i] -= placed / cellArea[i];
      }
    }
    if (params.crustDiffusion > 0) {
      // lateral flow of thick continental crust; much faster above ~55 km (gravitational collapse
      // of over-thickened crust keeps orogenic plateaus near 5 km instead of piling up)
      const c = params.crustDiffusion * dt * this._diffusionScale;
      const owner = this.owner;
      for (let e = 0; e < edgeCount; e++) {
        const a = edgeA[e], b = edgeB[e];
        const ta = thick[a], tb = thick[b];
        let hi = a, lo = b, th = ta, tl = tb;
        if (tb > ta) { hi = b; lo = a; th = tb; tl = ta; }
        if (th <= 40 || th - tl < 0.01 || felsic[hi] < CONT) continue;
        const collapse = th <= COLLAPSE_START_KM ? 0 : Math.min(1, (th - COLLAPSE_START_KM) / COLLAPSE_RANGE_KM);
        const oceanicLow = felsic[lo] < CONT;
        // collapsing orogens may also spread onto the adjacent ocean floor of their own plate,
        // widening the continental margin (restores area lost to collisions; volume conserved)
        if (oceanicLow && (collapse <= 0 || owner[lo] !== owner[hi])) continue;
        const ref = Math.min(cellArea[a], cellArea[b]);
        const ce = Math.min(MAX_DIFFUSION_COEF, c * (1 + COLLAPSE_GAIN * collapse));
        const flux = ce * (th - tl) * ref;
        dT[hi] -= flux / cellArea[hi];
        const add = flux / cellArea[lo];
        if (oceanicLow) dF[lo] += ((1 - felsic[lo]) * add) / (tl + dT[lo] + add);
        dT[lo] += add;
        touched = true;
      }
    }
    if (!touched) return;
    for (let i = 0; i < V; i++) {
      if (dT[i] === 0 && dF[i] === 0) continue;
      thick[i] = clamp(thick[i] + dT[i], MIN_CRUST_KM, MAX_CRUST_KM);
      felsic[i] = clamp(felsic[i] + dF[i], 0, 1);
      this._writeBack(i);
    }
  }

  _ageing(dt) {
    for (const p of this.plates) {
      const a = p.age;
      for (let k = 0; k < a.length; k++) a[k] += dt;
    }
    const age = this.age;
    for (let i = 0; i < age.length; i++) age[i] += dt;
  }

  _oceanVolumeAt(s) {
    const elev = this.elev, area = this.grid.cellArea;
    let vol = 0;
    for (let i = 0; i < this.count; i++) {
      const d = s - elev[i];
      if (d > 0) vol += area[i] * d;
    }
    return vol;
  }

  /** Eustatic sea level: Newton iteration on the conserved ocean volume (SPEC §3.4 step 11). */
  _updateSeaLevel() {
    const offset = this.params.seaLevelOffsetKm;
    if (!this.params.eustasy) {
      this.seaLevel = offset;
      return;
    }
    // Trench dynamic topography is excluded: trenches are sub-cell features whose volume would
    // otherwise scale with the cell width and shift sea level with the grid resolution.
    const elev = this.elev, trench = this.trench, area = this.grid.cellArea, V = this.count;
    const td = this.params.trenchDepth;
    const W0 = this.oceanVolume0;
    let s = this._seaBase;
    for (let iter = 0; iter < 40; iter++) {
      let f = -W0, fp = 0;
      for (let i = 0; i < V; i++) {
        const d = s - elev[i] - td * trench[i];
        if (d > 0) { f += area[i] * d; fp += area[i]; }
      }
      if (Math.abs(f) <= 1e-12 * W0) break;
      if (fp <= 0) { s += 1; continue; }
      const ds = f / fp;
      s -= ds;
      if (Math.abs(ds) < 1e-7) break;
    }
    this._seaBase = Number.isFinite(s) ? s : 0;
    this.seaLevel = this._seaBase + offset;
  }

  /** Per-plate area, continental area, cell count and centroid. */
  _bookkeeping() {
    const { pos, cellArea } = this.grid;
    const owner = this.owner, felsic = this.felsic;
    const A = this._accA, C = this._accC, N = this._accN, X = this._accX, Y = this._accY, Z = this._accZ;
    for (const p of this.plates) { const id = p.id; A[id] = 0; C[id] = 0; N[id] = 0; X[id] = 0; Y[id] = 0; Z[id] = 0; }
    for (let i = 0; i < this.count; i++) {
      const id = owner[i];
      const a = cellArea[i];
      A[id] += a;
      if (felsic[i] >= CONT) C[id] += a;
      N[id]++;
      X[id] += pos[i * 3] * a; Y[id] += pos[i * 3 + 1] * a; Z[id] += pos[i * 3 + 2] * a;
    }
    for (const p of this.plates) {
      const id = p.id;
      p.area = A[id] / FOUR_PI;
      p.contArea = C[id] / FOUR_PI;
      p.cellCount = N[id];
      const l = Math.hypot(X[id], Y[id], Z[id]);
      if (l > 0) { p.centroid[0] = X[id] / l; p.centroid[1] = Y[id] / l; p.centroid[2] = Z[id] / l; }
    }
  }

  /**
   * Boundary type per cell, boundary lengths per type and per plate pair (SPEC §3.4 step 12), and
   * the slab-pull torque of every plate from its active trench length (boundary edges whose cell on
   * that plate's side carries a fresh trench of that plate), which is independent of the cell size.
   */
  _boundaries() {
    const { pos, edgeA, edgeB, edgeCount } = this.grid;
    const owner = this.owner, felsic = this.felsic, boundary = this.boundary, key = this._boundaryKey, byId = this.byId;
    const trench = this.trench, trenchPlate = this._trenchPlate;
    boundary.fill(0);
    key.fill(-1);
    let conv = 0, div = 0, trans = 0;
    const pairs = this.pairStats;
    for (const ps of pairs.values()) { ps.len = 0; ps.contConvLen = 0; ps.divLen = 0; }
    for (const p of this.plates) { p.slabTorque[0] = 0; p.slabTorque[1] = 0; p.slabTorque[2] = 0; }
    for (let e = 0; e < edgeCount; e++) {
      const a = edgeA[e], b = edgeB[e];
      const oa = owner[a], ob = owner[b];
      if (oa === ob) continue;
      const wa = byId[oa].omega, wb = byId[ob].omega;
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
      const normalRate = -along;
      let type;
      if (Math.abs(along) >= 0.5 * tangential) type = normalRate > 0 ? BOUNDARY.CONVERGENT : BOUNDARY.DIVERGENT;
      else type = BOUNDARY.TRANSFORM;
      const len = this.edgeLenKm[e];
      if (type === BOUNDARY.CONVERGENT) conv += len;
      else if (type === BOUNDARY.DIVERGENT) div += len;
      else trans += len;
      // slab pull: torque (midpoint × direction toward the overriding plate) × trench length
      if (trench[a] >= 0.5 && trenchPlate[a] === oa) {
        const t = byId[oa].slabTorque, w = len * trench[a];
        t[0] += (my * dz - mz * dy) * w; t[1] += (mz * dx - mx * dz) * w; t[2] += (mx * dy - my * dx) * w;
      }
      if (trench[b] >= 0.5 && trenchPlate[b] === ob) {
        const t = byId[ob].slabTorque, w = len * trench[b];
        t[0] -= (my * dz - mz * dy) * w; t[1] -= (mz * dx - mx * dz) * w; t[2] -= (mx * dy - my * dx) * w;
      }
      const k = Math.abs(normalRate);
      if (k > key[a]) { key[a] = k; boundary[a] = type; }
      if (k > key[b]) { key[b] = k; boundary[b] = type; }
      const lo = oa < ob ? oa : ob, hi = oa < ob ? ob : oa;
      const pk = lo * 32768 + hi;
      let ps = pairs.get(pk);
      if (!ps) { ps = { a: lo, b: hi, len: 0, contConvLen: 0, divLen: 0 }; pairs.set(pk, ps); }
      ps.len += len;
      if (type === BOUNDARY.DIVERGENT) ps.divLen += len;
      else if (type === BOUNDARY.CONVERGENT && felsic[a] >= CONT && felsic[b] >= CONT) ps.contConvLen += len;
    }
    for (const [pk, ps] of pairs) if (ps.len === 0) pairs.delete(pk);
    this.boundaryKm = { convergent: conv, divergent: div, transform: trans };
  }

  /** Per-plate RMS / max surface speed and the global speed measures. */
  _speeds() {
    const { pos, cellArea } = this.grid;
    const owner = this.owner;
    const oX = this._omX, oY = this._omY, oZ = this._omZ, A = this._accA, V2 = this._accV2, MX = this._accMax;
    for (const p of this.plates) {
      const id = p.id;
      oX[id] = p.omega[0]; oY[id] = p.omega[1]; oZ[id] = p.omega[2];
      A[id] = 0; V2[id] = 0; MX[id] = 0;
    }
    let sumV = 0, sumV2 = 0;
    const R2 = R_KM * R_KM;
    for (let i = 0; i < this.count; i++) {
      const id = owner[i];
      const wx = oX[id], wy = oY[id], wz = oZ[id];
      const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
      const cx = wy * z - wz * y, cy = wz * x - wx * z, cz = wx * y - wy * x;
      const v2 = (cx * cx + cy * cy + cz * cz) * R2;
      const a = cellArea[i];
      A[id] += a;
      V2[id] += v2 * a;
      if (v2 > MX[id]) MX[id] = v2;
      sumV += Math.sqrt(v2) * a;
      sumV2 += v2 * a;
    }
    for (const p of this.plates) {
      const id = p.id;
      p.speedOmega = Math.hypot(p.omega[0], p.omega[1], p.omega[2]);
      p.speedRms = A[id] > 0 ? Math.sqrt(V2[id] / A[id]) / KMMYR_PER_CMYR : 0;
      p.maxSpeed = A[id] > 0 ? Math.sqrt(MX[id]) : p.speedOmega * R_KM;
    }
    this._meanSpeedCmYr = sumV / FOUR_PI / KMMYR_PER_CMYR;
    this._rmsSpeedCmYr = Math.sqrt(sumV2 / FOUR_PI) / KMMYR_PER_CMYR;
  }

  /** Slab pull, collision coupling, basal drag, random walk and speed governors (SPEC §3.4 step 13). */
  _plateDynamics(dt) {
    const params = this.params;
    const rng = this.rng;
    // slab pull
    if (params.slabPull > 0) {
      for (const p of this.plates) {
        const t = p.slabTorque;
        if (t[0] === 0 && t[1] === 0 && t[2] === 0) continue;
        // torque t (km of active trench × unit rotation axis), normalised by the plate's linear size
        // sqrt(area) so the pull tracks the fraction of the perimeter attached to slabs
        const sizeKm = Math.sqrt(Math.max(p.area * SPHERE_KM2, 2e5));
        const k = (params.slabPull * SLAB_PULL_SCALE * dt) / (sizeKm * R_KM);
        p.omega[0] += k * t[0]; p.omega[1] += k * t[1]; p.omega[2] += k * t[2];
      }
    }
    // collision coupling: the smaller plate of a colliding pair relaxes toward the larger. Only the
    // part of the relative rotation that moves the contact point (Ω⊥) is damped, so the pair gets
    // pinned at the collision but may still rotate about it (and keep spreading elsewhere).
    if (params.collisionCoupling > 0) {
      for (const c of this.contacts.values()) {
        if (c.area <= 0) continue;
        const A = this.byId[c.a], B = this.byId[c.b];
        if (!A || !B) continue;
        const l = Math.hypot(c.sx, c.sy, c.sz);
        if (l <= 0) continue;
        const cx = c.sx / l, cy = c.sy / l, cz = c.sz / l;
        const small = A.area <= B.area ? A : B, large = small === A ? B : A;
        const ps = this.pairStats.get(c.a * 32768 + c.b);
        const contLen = ps && ps.contConvLen > 0 ? ps.contConvLen : (c.area * R_KM * R_KM) / this.spacingKm;
        // contact area = front length × the smaller plate's linear size, so contactArea / area_small
        // = front length / sqrt(area_small): a front spanning the plate locks it within a few Myr
        const sizeSmall = Math.sqrt(Math.max(small.area * SPHERE_KM2, 1e4));
        const f = Math.min(1, (COUPLING_GAIN * params.collisionCoupling * dt * contLen) / sizeSmall);
        // the spin about the contact is damped too unless a spreading ridge separates the pair
        const spin = ps && ps.divLen > SUTURE_MAX_DIVERGENT * ps.len ? 0 : f;
        const wx = small.omega[0] - large.omega[0], wy = small.omega[1] - large.omega[1], wz = small.omega[2] - large.omega[2];
        const wc = wx * cx + wy * cy + wz * cz;
        small.omega[0] -= f * (wx - wc * cx) + spin * wc * cx;
        small.omega[1] -= f * (wy - wc * cy) + spin * wc * cy;
        small.omega[2] -= f * (wz - wc * cz) + spin * wc * cz;
      }
    }
    // basal drag, random walk, per-plate speed limit
    const sd = Math.sqrt(dt / 3) * RANDOM_WALK;
    const limit = params.maxSpeedCmYr * KMMYR_PER_CMYR;
    for (const p of this.plates) {
      const cf = p.area > 0 ? p.contArea / p.area : 0;
      const drag = Math.max(0, 1 - params.basalDrag * dt * (1 + 2 * cf));
      const g0 = rng.gaussian(), g1 = rng.gaussian(), g2 = rng.gaussian();
      for (let k = 0; k < 3; k++) p.omega[k] *= drag;
      const w = Math.hypot(p.omega[0], p.omega[1], p.omega[2]);
      p.omega[0] += g0 * sd * w; p.omega[1] += g1 * sd * w; p.omega[2] += g2 * sd * w;
      // maximum surface speed over the plate scales with |omega| (pole position barely moves)
      const after = Math.hypot(p.omega[0], p.omega[1], p.omega[2]);
      const predictedMax = p.speedOmega > 0 ? p.maxSpeed * (after / p.speedOmega) : after * R_KM;
      if (predictedMax > limit) {
        const s = limit / predictedMax;
        for (let k = 0; k < 3; k++) p.omega[k] *= s;
      }
    }
    // global governors (stand-in for mantle convection)
    const rms = this._rmsSpeedCmYr;
    let scale = 1;
    if (rms < MIN_RMS_CMYR) scale = 1 + SPEED_GOVERNOR_RATE * dt;
    else if (rms > MAX_RMS_CMYR) scale = 1 - SPEED_GOVERNOR_RATE * dt;
    if (scale !== 1) for (const p of this.plates) for (let k = 0; k < 3; k++) p.omega[k] *= scale;
  }

  // ------------------------------------------------------------------ plate events

  /**
   * Collisions, sutures, absorption, plate death, rifting and subduction initiation (SPEC §3.4
   * step 14). Returns true if ownership changed.
   */
  _plateEvents(dt) {
    const params = this.params;
    let changed = false;

    // collision bookkeeping and "new collision" events
    for (const [key, c] of this.contacts) {
      if (!this.byId[c.a] || !this.byId[c.b]) { this.contacts.delete(key); continue; }
      if (c.area > 0) {
        c.time += dt;
        const l = Math.hypot(c.sx, c.sy, c.sz);
        if (l > 0) c.pos = [c.sx / l, c.sy / l, c.sz / l];
        if (!c.active) {
          c.active = true;
          const A = this.byId[c.a], B = this.byId[c.b];
          this._emit('collision', `Continental collision: ${A.name} and ${B.name} plates`, c.pos, [c.a, c.b]);
        }
        c.lastActive = this.time;
      } else if (c.active && this.time - c.lastActive > CONTACT_FORGET_MYR) {
        c.active = false;
      }
      if (!this.pairStats.has(key) && this.time - c.lastActive > 5 * CONTACT_FORGET_MYR) this.contacts.delete(key);
    }

    // sutures: sustained collision, the pair locked at the contact, and no active ridge between them
    if (params.suturing) {
      for (const [key, c] of [...this.contacts]) {
        const A = this.byId[c.a], B = this.byId[c.b];
        const ps = this.pairStats.get(key);
        if (!A || !B || c.time < params.sutureTime || !ps || ps.divLen > SUTURE_MAX_DIVERGENT * ps.len) continue;
        const [x, y, z] = c.pos;
        const wx = A.omega[0] - B.omega[0], wy = A.omega[1] - B.omega[1], wz = A.omega[2] - B.omega[2];
        const rel = Math.hypot(wy * z - wz * y, wz * x - wx * z, wx * y - wy * x) * R_KM;
        if (rel >= SUTURE_REL_SPEED_KMMYR) continue;
        const small = A.area <= B.area ? A : B, large = small === A ? B : A;
        this._emit('suture', `${small.name} sutured onto ${large.name} — the plates are welded into one`, c.pos, [large.id, small.id]);
        this._mergePlates(small, large);
        changed = true;
      }
    }

    // microplate absorption (one per step keeps the stale boundary statistics valid)
    if (params.minPlateArea > 0) {
      for (const p of this.plates) {
        if (p.cellCount === 0 || p.area >= params.minPlateArea || this.time - p.born < ABSORB_GRACE_MYR) continue;
        let best = null, bestLen = 0;
        for (const ps of this.pairStats.values()) {
          if (ps.a !== p.id && ps.b !== p.id) continue;
          const other = this.byId[ps.a === p.id ? ps.b : ps.a];
          if (other && ps.len > bestLen) { bestLen = ps.len; best = other; }
        }
        if (!best) continue;
        this._emit('absorb', `Microplate ${p.name} absorbed by the ${best.name} plate`, [...p.centroid], [best.id, p.id]);
        this._mergePlates(p, best);
        changed = true;
        break;
      }
    }

    // plate death
    for (const p of [...this.plates]) {
      if (p.cellCount > 0) { p.emptySteps = 0; continue; }
      if (++p.emptySteps >= DEATH_STEPS) {
        this._emit('plate-death', `${p.name} plate has been entirely consumed`, [...p.centroid], [p.id]);
        this._removePlate(p);
      }
    }

    // spontaneous rifting
    if (params.rifting) {
      for (const p of [...this.plates]) {
        if (this.plates.length >= params.maxPlates || this.nextPlateId > MAX_PLATE_ID) break;
        if (!this.byId[p.id] || this.time - p.lastRift < RIFT_COOLDOWN_MYR || p.cellCount === 0) continue;
        const sizeFactor = clamp((p.area - 0.06) / 0.15, 0, 1);
        if (sizeFactor <= 0) continue;
        const cf = p.area > 0 ? p.contArea / p.area : 0;
        const prob = (dt / params.riftInterval) * sizeFactor * (1 + 2 * cf);
        if (this.rng.next() >= prob) continue;
        if (this._spontaneousRift(p)) changed = true;
      }
      if (this.stepCount % MARGIN_CHECK_INTERVAL === 0) {
        if (this._passiveMarginCollapse(dt)) changed = true;
        if (this._oldOceanInitiation(dt)) changed = true;
      }
    }
    return changed;
  }

  _spontaneousRift(p) {
    const rng = this.rng;
    const pos = this.grid.pos;
    const cells = [];
    for (let i = 0; i < this.count; i++) if (this.owner[i] === p.id) cells.push(i);
    if (cells.length < 8) return false;
    const hotspotCenters = this.hotspots.filter((h) => this.owner[h.cells[0]] === p.id);
    for (let attempt = 0; attempt < RIFT_TRIES; attempt++) {
      let center;
      if (hotspotCenters.length && attempt < 3) {
        center = [...rng.pick(hotspotCenters).pos];
      } else {
        let best = cells[0], bd = -Infinity;
        for (let s = 0; s < 6; s++) {
          const c = cells[rng.int(0, cells.length - 1)];
          const d = pos[c * 3] * p.centroid[0] + pos[c * 3 + 1] * p.centroid[1] + pos[c * 3 + 2] * p.centroid[2];
          if (d > bd) { bd = d; best = c; }
        }
        center = [pos[best * 3], pos[best * 3 + 1], pos[best * 3 + 2]];
      }
      const azimuth = rng.range(0, Math.PI * 2);
      const normal = greatCircleNormal(center, azimuth);
      if (this._riftAlong(p, normal, center, RIFT_WIGGLE, RIFT_MIN_SIDE, 'rift')) return true;
    }
    return false;
  }

  /**
   * Split plate p along the great circle with unit normal n (wiggled by noise): the side n·x > 0
   * becomes a new plate. mode 'rift' / 'command' gives the halves diverging motions about a pole
   * on the line (90° from the centre); mode 'subduction' makes them converge instead.
   */
  _riftAlong(p, n, center, wiggle, minSide, mode) {
    const noise = this.riftNoise;
    const classify = (k, wx, wy, wz) => {
      let s = n[0] * wx + n[1] * wy + n[2] * wz;
      if (wiggle > 0) s += wiggle * noise.fbm(wx * 2.5, wy * 2.5, wz * 2.5, 3);
      return s > 0;
    };
    const child = this._splitPlate(p, classify, minSide, mode === 'command');
    if (!child) return null;
    // relative rotation about a pole on the line, 90° from the centre (scissor opening / closing)
    let cx = center[0], cy = center[1], cz = center[2];
    const cn = cx * n[0] + cy * n[1] + cz * n[2];
    cx -= cn * n[0]; cy -= cn * n[1]; cz -= cn * n[2];
    const cl = Math.hypot(cx, cy, cz) || 1;
    cx /= cl; cy /= cl; cz /= cl;
    const ex = cy * n[2] - cz * n[1], ey = cz * n[0] - cx * n[2], ez = cx * n[1] - cy * n[0];
    const sign = mode === 'subduction' ? -1 : 1;
    const delta = (sign * this.rng.range(RIFT_HALF_RATE_MIN, RIFT_HALF_RATE_MAX)) / R_KM;
    child.omega[0] = p.omega[0] + delta * ex; child.omega[1] = p.omega[1] + delta * ey; child.omega[2] = p.omega[2] + delta * ez;
    p.omega[0] -= delta * ex; p.omega[1] -= delta * ey; p.omega[2] -= delta * ez;
    if (mode === 'command') this._emit('rift', `Rift opened across the ${p.name} plate — new ${child.name} plate`, [cx, cy, cz], [p.id, child.id]);
    else if (mode === 'rift') this._emit('rift', `${p.name} plate is rifting apart — new ${child.name} plate`, [cx, cy, cz], [p.id, child.id]);
    return child;
  }

  /**
   * Intra-oceanic subduction initiation: a plate whose ocean floor is old on average may break
   * along a line through its oldest crust, the two parts converging so the old floor subducts
   * (keeps the ocean-age distribution Earth-like over long runs).
   */
  _oldOceanInitiation(dt) {
    const V = this.count;
    const { cellArea, pos } = this.grid;
    const owner = this.owner, felsic = this.felsic, age = this.age;
    const A = this._accA, S = this._accV2, oldest = this._accN, oldAge = this._accMax;
    for (const p of this.plates) { A[p.id] = 0; S[p.id] = 0; oldest[p.id] = -1; oldAge[p.id] = -1; }
    for (let i = 0; i < V; i++) {
      if (felsic[i] >= CONT) continue;
      const id = owner[i];
      A[id] += cellArea[i];
      S[id] += age[i] * cellArea[i];
      if (age[i] > oldAge[id]) { oldAge[id] = age[i]; oldest[id] = i; }
    }
    let changed = false;
    for (const p of [...this.plates]) {
      if (this.plates.length >= this.params.maxPlates || this.nextPlateId > MAX_PLATE_ID) break;
      const oceanArea = A[p.id] / FOUR_PI;
      if (oceanArea < OLD_OCEAN_MIN_AREA || oldest[p.id] < 0 || this.time - p.lastRift < RIFT_COOLDOWN_MYR) continue;
      const meanAge = S[p.id] / A[p.id];
      const prob = (dt * MARGIN_CHECK_INTERVAL / this.params.riftInterval) * clamp((meanAge - OLD_OCEAN_AGE_MYR) / 40, 0, 1);
      if (prob <= 0 || this.rng.next() >= prob) continue;
      const c = oldest[p.id];
      const center = [pos[c * 3], pos[c * 3 + 1], pos[c * 3 + 2]];
      for (let attempt = 0; attempt < 3; attempt++) {
        const child = this._riftAlong(p, greatCircleNormal(center, this.rng.range(0, Math.PI * 2)), center, RIFT_WIGGLE, RIFT_MIN_SIDE, 'subduction');
        if (!child) continue;
        this._emit('info', `Subduction begins in the old ocean floor of the ${p.name} plate ` +
          `(${Math.round(meanAge)} Myr on average) — new ${child.name} plate`, center, [p.id, child.id]);
        changed = true;
        break;
      }
    }
    return changed;
  }

  /**
   * Subduction initiation at an old passive margin (Wilson cycle): mixed plates whose oceanic
   * crust along the continental margin is very old may break along that margin; the oceanic part
   * becomes a new plate that converges on the continent, so the old ocean starts to subduct.
   */
  _passiveMarginCollapse(dt) {
    const V = this.count;
    const { cellArea, nbrOffset, nbrList, pos } = this.grid;
    const owner = this.owner, felsic = this.felsic, age = this.age;
    const A = this._accA, N = this._accV2, oldest = this._accN, oldAge = this._accMax;
    for (const p of this.plates) { A[p.id] = 0; N[p.id] = 0; oldest[p.id] = -1; oldAge[p.id] = -1; }
    for (let i = 0; i < V; i++) {
      if (felsic[i] >= CONT) continue;
      const id = owner[i];
      for (let n = nbrOffset[i]; n < nbrOffset[i + 1]; n++) {
        const j = nbrList[n];
        if (owner[j] === id && felsic[j] >= CONT) {
          A[id] += cellArea[i]; N[id] += age[i] * cellArea[i];
          if (age[i] > oldAge[id]) { oldAge[id] = age[i]; oldest[id] = i; }
          break;
        }
      }
    }
    let changed = false;
    for (const p of [...this.plates]) {
      if (this.plates.length >= this.params.maxPlates || this.nextPlateId > MAX_PLATE_ID) break;
      if (A[p.id] <= 0 || this.time - p.lastRift < RIFT_COOLDOWN_MYR) continue;
      const oceanFrac = (p.area - p.contArea), contFrac = p.contArea;
      if (oceanFrac < MARGIN_MIN_PART || contFrac < MARGIN_MIN_PART) continue;
      const marginAge = N[p.id] / A[p.id];
      const prob = (dt * MARGIN_CHECK_INTERVAL / this.params.riftInterval) * clamp((marginAge - MARGIN_AGE_MYR) / 40, 0, 1);
      if (prob <= 0 || this.rng.next() >= prob) continue;
      const parentFelsic = p.felsic;
      let child = this._splitPlate(p, (k) => parentFelsic[k] < CONT, MARGIN_MIN_SIDE, false);
      if (!child && oldest[p.id] >= 0) {
        // the whole ocean would cut the plate apart (several continents): break away only the
        // ocean floor within MARGIN_CAP_RAD of the oldest margin crust
        const c = oldest[p.id];
        const cx = pos[c * 3], cy = pos[c * 3 + 1], cz = pos[c * 3 + 2];
        const cosCap = Math.cos(MARGIN_CAP_RAD);
        child = this._splitPlate(p, (k, wx, wy, wz) => parentFelsic[k] < CONT && wx * cx + wy * cy + wz * cz > cosCap, 0.04, false);
      }
      if (!child) continue;
      // the ocean converges on the continent: rotate about (c_ocean × c_continent)
      const cOcean = this._ownedCentroid(child.id), cCont = this._ownedCentroid(p.id);
      let ex = cOcean[1] * cCont[2] - cOcean[2] * cCont[1];
      let ey = cOcean[2] * cCont[0] - cOcean[0] * cCont[2];
      let ez = cOcean[0] * cCont[1] - cOcean[1] * cCont[0];
      const el = Math.hypot(ex, ey, ez);
      if (el > 1e-9) {
        const delta = this.rng.range(MARGIN_RATE_MIN, MARGIN_RATE_MAX) / R_KM / el;
        child.omega[0] += delta * ex; child.omega[1] += delta * ey; child.omega[2] += delta * ez;
      }
      // event position: a margin cell between the two parts
      let mpos = cOcean;
      for (let i = 0; i < V; i++) {
        if (owner[i] !== child.id) continue;
        let margin = false;
        for (let n = nbrOffset[i]; n < nbrOffset[i + 1] && !margin; n++) margin = owner[nbrList[n]] === p.id;
        if (margin) { mpos = [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]]; break; }
      }
      this._emit('info', `Subduction begins along the old margin of the ${p.name} plate — its ocean floor ` +
        `(${Math.round(marginAge)} Myr old) breaks away as the ${child.name} plate`, mpos, [p.id, child.id]);
      changed = true;
    }
    return changed;
  }

  _ownedCentroid(id) {
    const pos = this.grid.pos, owner = this.owner;
    let x = 0, y = 0, z = 0;
    for (let i = 0; i < this.count; i++) {
      if (owner[i] !== id) continue;
      x += pos[i * 3]; y += pos[i * 3 + 1]; z += pos[i * 3 + 2];
    }
    const l = Math.hypot(x, y, z) || 1;
    return [x / l, y / l, z / l];
  }

  /**
   * Split plate p: the largest connected group of its present local cells for which
   * classify(k, wx, wy, wz) is true (w = world position M_p·g_k) becomes a new plate that
   * inherits q unchanged (no resampling). Returns the new plate (motion = parent's) or null when
   * either part would hold less than minSide of the plate's area (or < 0.4 % of the sphere unless
   * allowSmall).
   */
  _splitPlate(p, classify, minSide, allowSmall) {
    const V = this.count;
    const { pos, cellArea, nbrOffset, nbrList } = this.grid;
    const m = p.m;
    const side = this._mark; // 0 = absent, 1 = stays, 2 = new side
    for (let k = 0; k < V; k++) {
      if (p.present[k] !== 1) { side[k] = 0; continue; }
      const gx = pos[k * 3], gy = pos[k * 3 + 1], gz = pos[k * 3 + 2];
      side[k] = classify(k, m[0] * gx + m[1] * gy + m[2] * gz, m[3] * gx + m[4] * gy + m[5] * gz, m[6] * gx + m[7] * gy + m[8] * gz) ? 2 : 1;
    }
    // connected components of the new side (local adjacency); labels are fresh stamp tags. The
    // largest one becomes the new plate together with any small pieces (< 10 % of it), so no
    // fragments of the parent are left behind on the child's side.
    const comp = this._stamp, queue = this._queue;
    const compBase = this._stampTag + 1;
    const compAreas = [];
    let bestTag = -1, bestArea = 0;
    for (let k = 0; k < V; k++) {
      if (side[k] !== 2 || comp[k] >= compBase) continue;
      const tag = ++this._stampTag;
      let head = 0, tail = 0, area = 0;
      comp[k] = tag; queue[tail++] = k;
      while (head < tail) {
        const c = queue[head++];
        area += cellArea[c];
        for (let q = nbrOffset[c]; q < nbrOffset[c + 1]; q++) {
          const j = nbrList[q];
          if (side[j] === 2 && comp[j] < compBase) { comp[j] = tag; queue[tail++] = j; }
        }
      }
      compAreas.push(tag, area);
      if (area > bestArea) { bestArea = area; bestTag = tag; }
    }
    if (bestTag < 0) return null;
    // components that stay with the parent are marked side 1 again
    const keep = new Set();
    for (let c = 0; c < compAreas.length; c += 2) if (compAreas[c] === bestTag || compAreas[c + 1] < 0.1 * bestArea) keep.add(compAreas[c]);
    for (let k = 0; k < V; k++) if (side[k] === 2 && !keep.has(comp[k])) side[k] = 1;
    // the parent must stay in one piece (no second remainder >= 10 % of the largest)
    if (!this._sideConnected(side, 1, 0.1)) return null;
    // visible areas of both parts
    let areaNew = 0, areaAll = 0;
    for (let i = 0; i < V; i++) {
      if (this.owner[i] !== p.id) continue;
      const a = cellArea[i];
      areaAll += a;
      if (side[this.localIdx[i]] === 2) areaNew += a;
    }
    if (areaAll <= 0 || areaNew < minSide * areaAll || areaAll - areaNew < minSide * areaAll) return null;
    if (!allowSmall && (areaNew / FOUR_PI < 0.004 || (areaAll - areaNew) / FOUR_PI < 0.004)) return null;

    const child = this._newPlate(this.nextPlateId++, this._childName(p.name), (this.lastHue = nextHue(this.lastHue)), this.time, p.id);
    child.q.set(p.q);
    child.m.set(p.m);
    child.omega.set(p.omega);
    for (let k = 0; k < V; k++) {
      if (side[k] !== 2) continue;
      child.present[k] = 1;
      child.thick[k] = p.thick[k];
      child.felsic[k] = p.felsic[k];
      child.age[k] = p.age[k];
      p.present[k] = 0;
    }
    for (let i = 0; i < V; i++) {
      if (this.owner[i] === p.id && child.present[this.localIdx[i]] === 1) {
        this.owner[i] = child.id;
        this.prevOwner[i] = child.id;
      }
    }
    p.lastRift = this.time;
    child.lastRift = this.time;
    this.byId[child.id] = child;
    this.plates.push(child);
    return child;
  }

  /** True if the local cells with side[k] === s form one piece (other pieces < tolerance × largest). */
  _sideConnected(side, s, tolerance) {
    const V = this.count;
    const { cellArea, nbrOffset, nbrList } = this.grid;
    const comp = this._writeStamp, queue = this._queue;
    const base = this._writeTag + 1;
    let largest = 0, second = 0;
    for (let k = 0; k < V; k++) {
      if (side[k] !== s || comp[k] >= base) continue;
      const tag = ++this._writeTag;
      let head = 0, tail = 0, area = 0;
      comp[k] = tag; queue[tail++] = k;
      while (head < tail) {
        const c = queue[head++];
        area += cellArea[c];
        for (let q = nbrOffset[c]; q < nbrOffset[c + 1]; q++) {
          const j = nbrList[q];
          if (side[j] === s && comp[j] < base) { comp[j] = tag; queue[tail++] = j; }
        }
      }
      if (area > largest) { second = largest; largest = area; } else if (area > second) second = area;
    }
    return second < tolerance * largest;
  }

  _childName(parentName) {
    const base = baseName(parentName);
    const next = this.riftCounters.get(base) ?? 2;
    this.riftCounters.set(base, next + 1);
    return `${base} ${toRoman(next)}`;
  }

  /** Merge plate S into plate L (suture / absorption): resample S's visible cells into L's frame. */
  _mergePlates(S, L) {
    const aS = Math.max(S.area, 1e-9), aL = Math.max(L.area, 1e-9);
    this._transferCells(S, L, -1);
    for (let k = 0; k < 3; k++) L.omega[k] = (L.omega[k] * aL + S.omega[k] * aS) / (aL + aS);
    L.area += S.area;
    L.contArea += S.contArea;
    L.cellCount += S.cellCount;
    S.cellCount = 0;
    this._removePlate(S);
  }

  /**
   * Move world cells of plate S into plate L: every cell of S (onlyTag < 0) or the cells whose
   * _compLabel equals onlyTag. Columns are resampled into L's frame (k' = nearest(M_Lᵀ x)); on
   * conflict the thicker column is kept. S's local cells are cleared and local holes next to the
   * written cells of L are filled with the neighbour average.
   */
  _transferCells(S, L, onlyTag) {
    const V = this.count;
    const { pos, nbrOffset, nbrList, nearest } = this.grid;
    const owner = this.owner, prevOwner = this.prevOwner, localIdx = this.localIdx, label = this._compLabel;
    const m = L.m;
    const written = this._writeStamp;
    const wtag = ++this._writeTag;
    const list = this._queue;
    let nw = 0, hint = -1;
    for (let i = 0; i < V; i++) {
      if (owner[i] !== S.id || (onlyTag >= 0 && label[i] !== onlyTag)) continue;
      const kS = localIdx[i];
      const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
      const k = nearest(m[0] * x + m[3] * y + m[6] * z, m[1] * x + m[4] * y + m[7] * z, m[2] * x + m[5] * y + m[8] * z, hint);
      hint = k;
      // conflict (L already has crust there, or two S cells map to k): keep the thicker column
      if (L.present[k] !== 1 || S.thick[kS] >= L.thick[k]) {
        L.thick[k] = S.thick[kS]; L.felsic[k] = S.felsic[kS]; L.age[k] = S.age[kS];
      }
      if (written[k] !== wtag) { written[k] = wtag; list[nw++] = k; }
      L.present[k] = 1;
      S.present[kS] = 0;
      owner[i] = L.id; prevOwner[i] = L.id; localIdx[i] = k;
    }
    // fill local holes next to the written region
    for (let w = 0; w < nw; w++) {
      const k = list[w];
      for (let q = nbrOffset[k]; q < nbrOffset[k + 1]; q++) {
        const h = nbrList[q];
        if (L.present[h] === 1) continue;
        let cnt = 0, st = 0, sf = 0, sa = 0;
        for (let r = nbrOffset[h]; r < nbrOffset[h + 1]; r++) {
          const j = nbrList[r];
          if (L.present[j] !== 1) continue;
          cnt++; st += L.thick[j]; sf += L.felsic[j]; sa += L.age[j];
        }
        if (cnt >= 4) {
          L.present[h] = 1; L.thick[h] = st / cnt; L.felsic[h] = sf / cnt; L.age[h] = sa / cnt;
        }
      }
    }
    return nw;
  }

  /**
   * Keep plates contiguous: every connected region of a plate other than its largest one is
   * either split off as a new plate (if it is at least FRAGMENT_SPLIT_AREA of the sphere) or
   * handed to the neighbouring plate it shares the longest border with. Returns true if ownership changed.
   */
  _cleanupFragments() {
    const V = this.count;
    const { cellArea, nbrOffset, nbrList } = this.grid;
    const owner = this.owner, label = this._compLabel, cells = this._order;
    label.fill(-1);
    const comps = []; // [plate, start, size, area]
    let top = 0;
    for (let s = 0; s < V; s++) {
      if (label[s] >= 0) continue;
      const id = comps.length / 4;
      const start = top;
      let area = 0;
      label[s] = id; cells[top++] = s;
      for (let q = start; q < top; q++) {
        const c = cells[q];
        area += cellArea[c];
        for (let n = nbrOffset[c]; n < nbrOffset[c + 1]; n++) {
          const j = nbrList[n];
          if (label[j] < 0 && owner[j] === owner[s]) { label[j] = id; cells[top++] = j; }
        }
      }
      comps.push(owner[s], start, top - start, area);
    }
    if (comps.length / 4 === this.plates.length) return false;
    const mainArea = new Map();
    for (let c = 0; c < comps.length; c += 4) {
      if (comps[c + 3] > (mainArea.get(comps[c]) ?? -1)) mainArea.set(comps[c], comps[c + 3]);
    }
    const mainTaken = new Set();
    let changed = false;
    for (let c = 0; c < comps.length; c += 4) {
      const pid = comps[c], start = comps[c + 1], size = comps[c + 2], area = comps[c + 3];
      if (area === mainArea.get(pid) && !mainTaken.has(pid)) { mainTaken.add(pid); continue; }
      const P = this.byId[pid];
      if (area / FOUR_PI >= FRAGMENT_SPLIT_AREA && this.plates.length < this.params.maxPlates && this.nextPlateId <= MAX_PLATE_ID) {
        this._detachFragment(P, start, size);
        changed = true;
        continue;
      }
      // neighbour sharing the longest border
      const tally = new Map();
      for (let q = start; q < start + size; q++) {
        const i = cells[q];
        for (let n = nbrOffset[i]; n < nbrOffset[i + 1]; n++) {
          const o = owner[nbrList[n]];
          if (o !== pid) tally.set(o, (tally.get(o) ?? 0) + 1);
        }
      }
      let best = -1, bestN = 0;
      for (const [o, cnt] of tally) if (cnt > bestN || (cnt === bestN && o < best)) { best = o; bestN = cnt; }
      if (best < 0 || !this.byId[best]) continue;
      this._transferCells(P, this.byId[best], c / 4);
      changed = true;
    }
    return changed;
  }

  /** Split a detached region (cells[start .. start+size)) of plate P off as a new plate with P's motion. */
  _detachFragment(P, start, size) {
    const cells = this._order, owner = this.owner, prevOwner = this.prevOwner, localIdx = this.localIdx;
    const child = this._newPlate(this.nextPlateId++, this._childName(P.name), (this.lastHue = nextHue(this.lastHue)), this.time, P.id);
    child.q.set(P.q);
    child.m.set(P.m);
    child.omega.set(P.omega);
    child.lastRift = this.time;
    const pos = this.grid.pos;
    let x = 0, y = 0, z = 0;
    for (let q = start; q < start + size; q++) {
      const i = cells[q], k = localIdx[i];
      child.present[k] = 1;
      child.thick[k] = P.thick[k]; child.felsic[k] = P.felsic[k]; child.age[k] = P.age[k];
      P.present[k] = 0;
      owner[i] = child.id; prevOwner[i] = child.id;
      x += pos[i * 3]; y += pos[i * 3 + 1]; z += pos[i * 3 + 2];
    }
    this.byId[child.id] = child;
    this.plates.push(child);
    const l = Math.hypot(x, y, z) || 1;
    this._emit('rift', `The ${P.name} plate has been torn in two — its detached part becomes the ${child.name} plate`,
      [x / l, y / l, z / l], [P.id, child.id]);
  }

  _removePlate(p) {
    const idx = this.plates.indexOf(p);
    if (idx >= 0) this.plates.splice(idx, 1);
    this.byId[p.id] = null;
    for (const [key, c] of this.contacts) if (c.a === p.id || c.b === p.id) this.contacts.delete(key);
    for (const [key, ps] of this.pairStats) if (ps.a === p.id || ps.b === p.id) this.pairStats.delete(key);
  }

  /** Remove present local cells that no world cell samples and that are 2+ cells from any sampled cell. */
  _sweepGhosts() {
    const V = this.count;
    const owner = this.owner, localIdx = this.localIdx;
    const { nbrOffset, nbrList } = this.grid;
    const start = this._bucketStart, cursor = this._bucketCursor, counts = this._accN;
    const order = this._order, vis = this._stamp;
    // bucket world cells by owner id (counting sort)
    for (const p of this.plates) counts[p.id] = 0;
    for (let i = 0; i < V; i++) counts[owner[i]]++;
    let off = 0;
    for (const p of this.plates) { start[p.id] = off; cursor[p.id] = off; off += counts[p.id]; }
    for (let i = 0; i < V; i++) order[cursor[owner[i]]++] = i;
    for (const p of this.plates) {
      const tag = ++this._stampTag;
      const s = start[p.id], e = s + counts[p.id];
      for (let q = s; q < e; q++) vis[localIdx[order[q]]] = tag;
      const pr = p.present;
      for (let k = 0; k < V; k++) {
        if (pr[k] !== 1 || vis[k] === tag) continue;
        let near = false;
        for (let q = nbrOffset[k]; q < nbrOffset[k + 1]; q++) if (vis[nbrList[q]] === tag) { near = true; break; }
        if (!near) pr[k] = 0;
      }
    }
  }

  /** Largest connected continental landmass and supercontinent / breakup events. */
  _detectSupercontinent(initial) {
    const V = this.count;
    const { pos, cellArea, nbrOffset, nbrList } = this.grid;
    const felsic = this.felsic, stamp = this._stamp, queue = this._queue;
    const base = this._stampTag + 1;
    let total = 0, best = 0, bx = 0, by = 0, bz = 0;
    for (let s = 0; s < V; s++) {
      if (felsic[s] < CONT || stamp[s] >= base) continue;
      const tag = ++this._stampTag;
      let head = 0, tail = 0, area = 0, sx = 0, sy = 0, sz = 0;
      stamp[s] = tag; queue[tail++] = s;
      while (head < tail) {
        const c = queue[head++];
        const a = cellArea[c];
        area += a; sx += pos[c * 3] * a; sy += pos[c * 3 + 1] * a; sz += pos[c * 3 + 2] * a;
        for (let n = nbrOffset[c]; n < nbrOffset[c + 1]; n++) {
          const j = nbrList[n];
          if (felsic[j] >= CONT && stamp[j] < base) { stamp[j] = tag; queue[tail++] = j; }
        }
      }
      total += area;
      if (area > best) { best = area; bx = sx; by = sy; bz = sz; }
    }
    const l = Math.hypot(bx, by, bz) || 1;
    const fraction = total > 0 ? best / total : 0;
    this._largest = { fraction, centroid: [bx / l, by / l, bz / l], contArea: total };
    const pct = Math.round(fraction * 100);
    if (initial) {
      // the initial configuration only sets the hysteresis state (present-day Earth is ~80% connected)
      this._superActive = fraction >= SUPER_ON;
    } else if (!this._superActive && fraction >= SUPER_ON) {
      this._superActive = true;
      this._emit('supercontinent', `Supercontinent assembled — ${pct}% of continental crust in one landmass`, this._largest.centroid);
    } else if (this._superActive && fraction < SUPER_OFF) {
      this._superActive = false;
      this._emit('breakup', `Supercontinent breakup — the largest landmass now holds ${pct}% of continental crust`, this._largest.centroid);
    }
  }

  // ------------------------------------------------------------------ commands

  _commandRift(a, b) {
    const va = toUnitVector(a), vb = toUnitVector(b);
    if (!va || !vb) return this._commandResult(false, 'Rift needs two valid points');
    let nx = va[1] * vb[2] - va[2] * vb[1], ny = va[2] * vb[0] - va[0] * vb[2], nz = va[0] * vb[1] - va[1] * vb[0];
    const nl = Math.hypot(nx, ny, nz);
    if (nl < 1e-6) return this._commandResult(false, 'Rift endpoints are too close together (or antipodal)');
    nx /= nl; ny /= nl; nz /= nl;
    let mx = va[0] + vb[0], my = va[1] + vb[1], mz = va[2] + vb[2];
    const ml = Math.hypot(mx, my, mz) || 1;
    mx /= ml; my /= ml; mz /= ml;
    const cell = this.grid.nearest(mx, my, mz);
    const p = this.byId[this.owner[cell]];
    if (!p) return this._commandResult(false, 'No plate under the rift line');
    if (this.plates.length >= this.params.maxPlates) {
      return this._commandResult(false, `Plate limit reached (${this.params.maxPlates}); raise maxPlates to rift further`);
    }
    if (this.nextPlateId > MAX_PLATE_ID) return this._commandResult(false, 'Plate id space exhausted');
    const child = this._riftAlong(p, [nx, ny, nz], [mx, my, mz], 0, COMMAND_RIFT_MIN_SIDE, 'command');
    if (!child) return this._commandResult(false, `The line does not divide the ${p.name} plate into two sizeable parts`);
    this._refreshDerived();
    return { ok: true, message: `Rifted the ${p.name} plate: new ${child.name} plate`, plateId: child.id };
  }

  _commandAddHotspot(pos, strength) {
    const v = toUnitVector(pos);
    if (!v) return this._commandResult(false, 'Hotspot needs a valid position');
    const s = strength === undefined ? 1 : Number(strength);
    if (!Number.isFinite(s) || s <= 0) return this._commandResult(false, 'Hotspot strength must be a positive number');
    if (this.hotspots.length >= 64) return this._commandResult(false, 'Too many hotspots (64 max)');
    const h = this._createHotspot(v, s, null);
    h.name = `Hotspot ${h.id}`;
    this._emit('hotspot', `New hotspot ${h.name} (strength ${h.strength.toFixed(2)})`, [...h.pos]);
    return { ok: true, message: `Added ${h.name}`, hotspotId: h.id };
  }

  _commandRemoveHotspot(id) {
    const idx = this.hotspots.findIndex((h) => h.id === id);
    if (idx < 0) return this._commandResult(false, `No hotspot with id ${id}`);
    const [h] = this.hotspots.splice(idx, 1);
    this._emit('hotspot', `Hotspot ${h.name} removed`, [...h.pos]);
    return { ok: true, message: `Removed ${h.name}`, hotspotId: h.id };
  }

  _commandResult(ok, message) {
    if (!ok) this._emit('info', message);
    return { ok, message };
  }

  /** Recompute everything derived from ownership after an out-of-step change (commands). */
  _refreshDerived() {
    this._bookkeeping();
    this._boundaries();
    this._speeds();
    this._computeStats();
  }

  // ------------------------------------------------------------------ stats and events

  _computeStats() {
    const { cellArea } = this.grid;
    const elev = this.elev, felsic = this.felsic, age = this.age;
    const sea = this.seaLevel;
    let land = 0, cont = 0, oceanArea = 0, oceanAge = 0, maxE = -Infinity, minE = Infinity;
    for (let i = 0; i < this.count; i++) {
      const a = cellArea[i];
      const e = elev[i];
      if (e > sea) land += a;
      if (felsic[i] >= CONT) cont += a;
      else { oceanArea += a; oceanAge += age[i] * a; }
      if (e > maxE) maxE = e;
      if (e < minE) minE = e;
    }
    this.stats = {
      time: this.time,
      step: this.stepCount,
      plateCount: this.plates.length,
      seaLevel: sea,
      landFraction: land / FOUR_PI,
      continentalFraction: cont / FOUR_PI,
      meanOceanAge: oceanArea > 0 ? oceanAge / oceanArea : 0,
      maxElevation: maxE - sea,
      minElevation: minE - sea,
      largestLandmassFraction: this._largest.fraction,
      meanSpeedCmYr: this._meanSpeedCmYr,
      boundaryKm: { ...this.boundaryKm },
      stepMs: this._lastStepMs,
    };
  }

  _emit(kind, message, pos, plates) {
    const ev = { id: ++this._eventId, time: this.time, kind, message };
    if (pos) ev.pos = [pos[0], pos[1], pos[2]];
    if (plates) ev.plates = [...plates];
    this.events.push(ev);
    if (this.events.length > EVENT_BACKLOG) this.events.splice(0, this.events.length - EVENT_BACKLOG);
  }
}

// ------------------------------------------------------------------ helpers

/** Tie-break between two plate ids: the incumbent (prevOwner) first, then the smaller id. */
function preferPlate(a, b, incumbent) {
  if (a === incumbent) return true;
  if (b === incumbent) return false;
  return a < b;
}

function describePreset(preset) {
  return {
    earth: 'present-day Earth',
    continents: 'scattered continents',
    pangaea: 'Pangaea-style supercontinent',
    archipelago: 'young water world',
  }[preset] || preset;
}

function toUnitVector(v) {
  if (!v || v.length !== 3) return null;
  const x = Number(v[0]), y = Number(v[1]), z = Number(v[2]);
  const l = Math.hypot(x, y, z);
  if (!Number.isFinite(l) || l < 1e-9) return null;
  return [x / l, y / l, z / l];
}

/** Unit normal of the great circle through unit vector c heading at `azimuth` (radians from north). */
function greatCircleNormal(c, azimuth) {
  // local east/north basis at c (+Y is north)
  let ex = c[2], ey = 0, ez = -c[0];
  let el = Math.hypot(ex, ey, ez);
  if (el < 1e-9) { ex = 1; ey = 0; ez = 0; el = 1; }
  ex /= el; ey /= el; ez /= el;
  const nx = c[1] * ez - c[2] * ey, ny = c[2] * ex - c[0] * ez, nz = c[0] * ey - c[1] * ex; // north = c × east
  const tx = Math.sin(azimuth) * ex + Math.cos(azimuth) * nx;
  const ty = Math.sin(azimuth) * ey + Math.cos(azimuth) * ny;
  const tz = Math.sin(azimuth) * ez + Math.cos(azimuth) * nz;
  // normal = c × t
  const ox = c[1] * tz - c[2] * ty, oy = c[2] * tx - c[0] * tz, oz = c[0] * ty - c[1] * tx;
  const ol = Math.hypot(ox, oy, oz) || 1;
  return [ox / ol, oy / ol, oz / ol];
}
