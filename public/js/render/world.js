// Render-side model of the latest simulation state.
//
// The worker transfers the typed arrays of every state snapshot (SPEC §4.3). `World.ingest`
// copies them into arrays owned by the main thread so that the transferred buffers can be
// recycled to the worker immediately, while the renderer, the inspector and the panels keep
// stable arrays that never get detached. The World also maintains the derived data the
// views need: per-cell latitude/longitude, a plate lookup by id, the distance to the coast
// (for the biome model), decaying "recent activity" intensities and boundary queries.

import { EARTH_RADIUS_KM, vecToLatLon } from '../sim/grid.js';
import { classifyBoundary, toEastNorth, KM_PER_MYR_PER_CM_PER_YR } from '../sim/kinematics.js';
import { plateColorHex, goldenHue } from './palette.js';

/** Activity bit flags, mirroring the simulation's ACTIVITY export (SPEC §3.2). */
export const ACTIVITY = Object.freeze({ SUBDUCTION_ARC: 1, TRENCH: 2, COLLISION: 4, RIFT: 8, HOTSPOT: 16 });

/** Display metadata for the activity flags, in channel order. */
export const ACTIVITY_CHANNELS = [
  { flag: ACTIVITY.SUBDUCTION_ARC, key: 'arc', label: 'Subduction arc', verb: 'arc magmatism', color: '#fb923c' },
  { flag: ACTIVITY.TRENCH, key: 'trench', label: 'Trench', verb: 'subduction trench', color: '#f43f5e' },
  { flag: ACTIVITY.COLLISION, key: 'collision', label: 'Collision / orogeny', verb: 'continental collision', color: '#e879f9' },
  { flag: ACTIVITY.RIFT, key: 'rift', label: 'Rift / new crust', verb: 'rifting, new crust', color: '#22d3ee' },
  { flag: ACTIVITY.HOTSPOT, key: 'hotspot', label: 'Hotspot volcanism', verb: 'hotspot volcanism', color: '#fde047' },
];

const MAX_PLATE_ID = 32768;
/** Per-applied-state decay of the activity glow ("recent activity" fades over a few states). */
const GLOW_DECAY = 0.72;
/** The coast distance is recomputed at most every this many states (SPEC §5.4). */
const COAST_INTERVAL = 10;

export class World {
  /** @param {ReturnType<import('../sim/grid.js').createGrid>} grid */
  constructor(grid) {
    this.grid = grid;
    const V = grid.count;
    this.count = V;
    this.level = grid.level;

    this.lat = new Float32Array(V);
    this.lon = new Float32Array(V);
    for (let i = 0; i < V; i++) {
      const ll = vecToLatLon(grid.pos[i * 3], grid.pos[i * 3 + 1], grid.pos[i * 3 + 2]);
      this.lat[i] = ll.lat;
      this.lon[i] = ll.lon;
    }

    this.owner = new Int16Array(V).fill(-1);
    this.elev = new Float32Array(V);
    this.thick = new Float32Array(V);
    this.felsic = new Float32Array(V);
    this.age = new Float32Array(V);
    this.boundary = new Uint8Array(V);
    this.activity = new Uint8Array(V);

    /** Decaying activity intensity per channel (ACTIVITY_CHANNELS order), 0..1. */
    this.glow = ACTIVITY_CHANNELS.map(() => new Float32Array(V));
    /** Distance from each land cell to the nearest ocean cell, km (0 for ocean). */
    this.coastKm = new Float32Array(V);
    /** Incremented whenever coastKm is recomputed. */
    this.coastVersion = 0;
    this._coastAge = Infinity;

    this.time = 0;
    this.step = 0;
    this.seaLevel = 0;
    this.plates = [];
    this.hotspots = [];
    this.stats = null;
    this.hasState = false;
    this.version = 0;
    /** Shallow snapshot-shaped object handed to the panels (arrays are the World's copies). */
    this.state = null;

    this._plateIndex = new Int16Array(MAX_PLATE_ID).fill(-1);
    this._indexedIds = [];
    this._omega = new Float64Array(0);
    this._plateInfo = new Map();
    this._plateSignature = '';

    // Scratch buffers for graph searches (no allocation per query).
    this._queue = new Int32Array(V);
    this._stamp = new Uint32Array(V);
    this._stampValue = 0;
    this._hops = new Int32Array(V);
  }

  /**
   * Copy a state snapshot into the World.
   * @param {object} s state snapshot (SPEC §4.3)
   * @param {Uint8Array|null} extraActivity activity flags of dropped (never rendered) states, OR-ed in
   */
  ingest(s, extraActivity = null) {
    if (s.count !== this.count) throw new Error(`state has ${s.count} cells, grid has ${this.count}`);
    this.owner.set(s.owner);
    this.elev.set(s.elev);
    this.thick.set(s.thick);
    this.felsic.set(s.felsic);
    this.age.set(s.age);
    this.boundary.set(s.boundary);
    this.activity.set(s.activity);
    if (extraActivity) {
      const a = this.activity;
      for (let i = 0; i < a.length; i++) a[i] |= extraActivity[i];
    }
    const seaLevelChanged = Math.abs((s.seaLevel || 0) - this.seaLevel) > 0.02;
    this.time = s.time;
    this.step = s.step;
    this.seaLevel = Number.isFinite(s.seaLevel) ? s.seaLevel : 0;
    this.plates = Array.isArray(s.plates) ? s.plates : [];
    this.hotspots = Array.isArray(s.hotspots) ? s.hotspots : [];
    this.stats = s.stats || null;
    this.level = s.level ?? this.level;

    this._indexPlates();
    this._updateGlow();
    this._coastAge++;
    if (!this.hasState || seaLevelChanged || this._coastAge >= COAST_INTERVAL) this._computeCoastDistance();

    this.hasState = true;
    this.version++;
    this.state = {
      time: this.time, step: this.step, level: this.level, count: this.count, seaLevel: this.seaLevel,
      owner: this.owner, elev: this.elev, thick: this.thick, felsic: this.felsic, age: this.age,
      boundary: this.boundary, activity: this.activity,
      plates: this.plates, hotspots: this.hotspots, stats: this.stats, events: [],
    };
  }

  /** Forget the activity history and force a coast recomputation (new world). */
  resetHistory() {
    for (const g of this.glow) g.fill(0);
    this._coastAge = Infinity;
    this.hasState = false;
  }

  // ------------------------------------------------------------------ plates

  _indexPlates() {
    for (const id of this._indexedIds) this._plateIndex[id] = -1;
    this._indexedIds.length = 0;
    const n = this.plates.length;
    if (this._omega.length < n * 3) this._omega = new Float64Array(Math.max(n, 32) * 3);
    let signature = '';
    for (let k = 0; k < n; k++) {
      const p = this.plates[k];
      const id = p.id | 0;
      if (id > 0 && id < MAX_PLATE_ID) {
        this._plateIndex[id] = k;
        this._indexedIds.push(id);
      }
      const w = p.omega || [0, 0, 0];
      this._omega[k * 3] = +w[0] || 0;
      this._omega[k * 3 + 1] = +w[1] || 0;
      this._omega[k * 3 + 2] = +w[2] || 0;
      signature += `${id}:${p.name}:${p.hue};`;
    }
    if (signature !== this._plateSignature) {
      this._plateSignature = signature;
      this._plateInfo = new Map();
      for (let k = 0; k < n; k++) {
        const p = this.plates[k];
        const hue = Number.isFinite(p.hue) ? p.hue : goldenHue(k);
        this._plateInfo.set(p.id, { name: p.name || `Plate ${p.id}`, color: plateColorHex(hue), hue });
      }
    }
  }

  /** Int16Array mapping plate id -> index in `plates` (-1 if absent), for hot loops. */
  get plateIndexTable() {
    return this._plateIndex;
  }

  /** Index of a plate id in `plates`, or -1. */
  plateIndex(id) {
    return id > 0 && id < MAX_PLATE_ID ? this._plateIndex[id] : -1;
  }

  /** Plate object for an id, or null. */
  plate(id) {
    const k = this.plateIndex(id);
    return k >= 0 ? this.plates[k] : null;
  }

  /** Plate hue (0..1) for an id. */
  plateHue(id) {
    const info = this._plateInfo.get(id);
    return info ? info.hue : 0;
  }

  /** Map<id, {name, color}> as expected by the cross-section panel (stable while plates are unchanged). */
  get plateInfo() {
    return this._plateInfo;
  }

  /** '#rrggbb' colour of a plate (palette shared with the globe). */
  plateColor(id) {
    const info = this._plateInfo.get(id);
    return info ? info.color : '#64748b';
  }

  /** Flat omega table (index k -> [k*3..k*3+2]) for hot loops. */
  get omegaTable() {
    return this._omega;
  }

  /**
   * Surface velocity of the plate that owns a cell.
   * @returns {{speedCmYr:number, azimuthDeg:number, east:number, north:number}|null}
   */
  cellVelocity(cell) {
    const k = this.plateIndex(this.owner[cell]);
    if (k < 0) return null;
    const p = this.grid.pos;
    const x = p[cell * 3], y = p[cell * 3 + 1], z = p[cell * 3 + 2];
    const w = this._omega;
    const R = EARTH_RADIUS_KM;
    const vx = (w[k * 3 + 1] * z - w[k * 3 + 2] * y) * R;
    const vy = (w[k * 3 + 2] * x - w[k * 3] * z) * R;
    const vz = (w[k * 3] * y - w[k * 3 + 1] * x) * R;
    const en = toEastNorth(vx, vy, vz, x, y, z);
    const speedCmYr = Math.hypot(vx, vy, vz) / KM_PER_MYR_PER_CM_PER_YR;
    let az = (Math.atan2(en.east, en.north) * 180) / Math.PI;
    if (az < 0) az += 360;
    return { speedCmYr, azimuthDeg: az, east: en.east, north: en.north };
  }

  // ------------------------------------------------------------------ derived fields

  _updateGlow() {
    const V = this.count;
    const act = this.activity;
    for (let c = 0; c < ACTIVITY_CHANNELS.length; c++) {
      const flag = ACTIVITY_CHANNELS[c].flag;
      const g = this.glow[c];
      for (let i = 0; i < V; i++) {
        if (act[i] & flag) g[i] = 1;
        else if (g[i] !== 0) g[i] = g[i] > 0.03 ? g[i] * GLOW_DECAY : 0;
      }
    }
  }

  _computeCoastDistance() {
    this._coastAge = 0;
    const { nbrOffset, nbrList, meanSpacingKm } = this.grid;
    const V = this.count;
    const elev = this.elev, sea = this.seaLevel;
    const hops = this._hops;
    const queue = this._queue;
    let head = 0, tail = 0;
    for (let i = 0; i < V; i++) {
      if (elev[i] <= sea) {
        hops[i] = 0;
        // Only ocean cells touching land seed the search.
        for (let k = nbrOffset[i]; k < nbrOffset[i + 1]; k++) {
          if (elev[nbrList[k]] > sea) { queue[tail++] = i; break; }
        }
      } else {
        hops[i] = -1;
      }
    }
    while (head < tail) {
      const i = queue[head++];
      const h = hops[i] + 1;
      for (let k = nbrOffset[i]; k < nbrOffset[i + 1]; k++) {
        const j = nbrList[k];
        if (hops[j] < 0) { hops[j] = h; queue[tail++] = j; }
      }
    }
    const coast = this.coastKm;
    // Land with no ocean anywhere (degenerate worlds) is treated as very far inland.
    for (let i = 0; i < V; i++) coast[i] = hops[i] < 0 ? 5000 : hops[i] * meanSpacingKm;
    this.coastVersion++;
  }

  // ------------------------------------------------------------------ queries

  _nextStamp() {
    this._stampValue++;
    if (this._stampValue >= 0xffffffff) {
      this._stamp.fill(0);
      this._stampValue = 1;
    }
    return this._stampValue;
  }

  /**
   * Nearest plate-boundary cell (breadth-first over the grid) and its classification.
   * @returns {null|{cell:number, other:number, distanceKm:number, type:number,
   *   normalRate:number, tangentialRate:number, relSpeed:number, plateA:number, plateB:number}}
   */
  nearestBoundary(cell, maxKm = 3000) {
    if (!this.hasState) return null;
    const { nbrOffset, nbrList, meanSpacingKm, pos } = this.grid;
    const owner = this.owner;
    const stamp = this._nextStamp();
    const seen = this._stamp, queue = this._queue, hops = this._hops;
    const maxHops = Math.max(2, Math.ceil(maxKm / meanSpacingKm));
    let head = 0, tail = 0;
    queue[tail++] = cell; seen[cell] = stamp; hops[cell] = 0;
    while (head < tail) {
      const i = queue[head++];
      const oi = owner[i];
      for (let k = nbrOffset[i]; k < nbrOffset[i + 1]; k++) {
        const j = nbrList[k];
        if (owner[j] !== oi && oi >= 0 && owner[j] >= 0) {
          const a = this.plateIndex(oi), b = this.plateIndex(owner[j]);
          if (a < 0 || b < 0) continue;
          const wa = this._omega.subarray(a * 3, a * 3 + 3);
          const wb = this._omega.subarray(b * 3, b * 3 + 3);
          const c = classifyBoundary(wa, wb, pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2], pos[j * 3], pos[j * 3 + 1], pos[j * 3 + 2]);
          return {
            cell: i, other: j, distanceKm: hops[i] * meanSpacingKm, type: c.type,
            normalRate: c.normalRate, tangentialRate: c.tangentialRate, relSpeed: c.relSpeed,
            plateA: oi, plateB: owner[j],
          };
        }
      }
      if (hops[i] >= maxHops) continue;
      for (let k = nbrOffset[i]; k < nbrOffset[i + 1]; k++) {
        const j = nbrList[k];
        if (seen[j] !== stamp) { seen[j] = stamp; hops[j] = hops[i] + 1; queue[tail++] = j; }
      }
    }
    return null;
  }

  /** Nearest hotspot to a unit vector within maxAngle radians, or null. */
  nearestHotspot(x, y, z, maxAngle = 0.2) {
    let best = null, bestDot = Math.cos(maxAngle);
    for (const h of this.hotspots) {
      const p = h.pos;
      if (!p) continue;
      const len = Math.hypot(p[0], p[1], p[2]) || 1;
      const d = (p[0] * x + p[1] * y + p[2] * z) / len;
      if (d > bestDot) { bestDot = d; best = h; }
    }
    return best;
  }
}
