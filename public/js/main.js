// GeoSim front-end entry point (SPEC §5.8): boots the globe, the simulation worker (protocol of
// SPEC §4) and the panels (APIs of SPEC §5.7), and wires state snapshots through them.
//
// State pipeline: the worker transfers snapshot buffers; `onState` handles stats and events at
// once (cheap) and keeps only the newest snapshot pending (older ones are recycled straight
// back, their activity flags OR-ed in so no "recent activity" is lost). Once per animation
// frame the pending snapshot is copied into the render-side World, its buffers are recycled
// to the worker, and the globe, overlays, inspector, panels and top bar are refreshed.
//
// The panel modules are loaded with dynamic import() so that a failure in one of them is
// reported in a toast instead of taking the whole application down.

import { createGrid, vertexCountForLevel } from './sim/grid.js';
import { createPolarityTimeline } from './sim/magnetics.js';
import { Globe, WebGLUnavailableError } from './render/globe.js';
import { Overlays } from './render/overlays.js';
import { World } from './render/world.js';
import { Colorizer, VIEW_MODES, VIEW_MODE_IDS } from './render/colormaps.js';
import { Controls } from './ui/controls.js';
import { Tools, greatCircleSamples } from './ui/tools.js';
import { Inspector } from './ui/inspector.js';
import { Legend } from './ui/legend.js';
import {
  loadSettings, saveSettings, parseHash, writeHash, sanitizeConfig,
} from './ui/settings.js';

const $ = (id) => document.getElementById(id);
const STATE_ARRAYS = ['owner', 'elev', 'thick', 'felsic', 'age', 'boundary', 'activity'];

const app = {
  settings: null,
  grid: null,
  pendingGrid: null,
  world: null,
  colorizer: null,
  globe: null,
  overlays: null,
  controls: null,
  tools: null,
  inspector: null,
  legend: null,
  panels: { crossSection: null, charts: null, eventLog: null, plateTable: null },
  panelClasses: {},
  worker: null,
  meta: null,
  playing: false,
  generating: false,
  awaitingReady: false,
  awaitingFirstState: false,
  expectedCount: 0,
  pending: null,
  dropped: null,
  hasDropped: false,
  colorsDirty: false,
  surfaceDirty: false,
  highlightPlate: 0,
  selectedPlate: null,
  section: null,
  introDone: false,
  applyMs: 0,
};

// ====================================================================== utilities

let toastSeq = 0;
const recentToasts = new Map();

/**
 * Show a toast in the viewport.
 * @param {string} title
 * @param {string} [message]
 * @param {{tone?: 'info'|'ok'|'warn'|'error', timeout?: number}} [opts]
 * @returns {() => void} dismisses the toast
 */
function toast(title, message = '', { tone = 'info', timeout } = {}) {
  const key = `${tone}|${title}|${message}`;
  const now = performance.now();
  if (recentToasts.has(key) && now - recentToasts.get(key) < 3000) return () => {};
  recentToasts.set(key, now);
  const stack = $('toast');
  while (stack.children.length >= 4) stack.firstElementChild.remove();
  const el = document.createElement('div');
  el.className = 'toast';
  el.dataset.tone = tone;
  el.id = `toast-${++toastSeq}`;
  const icon = tone === 'error'
    ? '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5v5.5M12 16.4v.1"/></svg>'
    : tone === 'ok'
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M8.2 12.3l2.6 2.6 5-5.4"/></svg>'
      : tone === 'warn'
        ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4l9 15.5H3z"/><path d="M12 10v4.2M12 17v.1"/></svg>'
        : '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.5M12 7.6v.1"/></svg>';
  el.innerHTML = `${icon}<div class="toast-body"><div class="toast-title"></div><div class="toast-msg"></div></div>
    <button type="button" class="icon-btn" title="Dismiss"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg><span class="sr-only">Dismiss</span></button>`;
  el.querySelector('.toast-title').textContent = title;
  const msgEl = el.querySelector('.toast-msg');
  if (message) msgEl.textContent = message; else msgEl.remove();
  const remove = () => {
    if (!el.isConnected) return;
    el.classList.add('is-leaving');
    setTimeout(() => el.remove(), 230);
  };
  el.querySelector('button').addEventListener('click', remove);
  stack.appendChild(el);
  setTimeout(remove, timeout ?? (tone === 'error' ? 9000 : 4200));
  return remove;
}

const panelFailures = new Set();

/** Call into a panel, isolating the app from panel errors (reported once per panel). */
function safePanel(name, fn) {
  const panel = app.panels[name];
  if (!panel) return undefined;
  try {
    return fn(panel);
  } catch (err) {
    if (!panelFailures.has(name)) {
      panelFailures.add(name);
      console.error(`[GeoSim] ${name} panel error`, err);
      toast('Panel error', `The ${name} panel failed: ${err?.message || err}`, { tone: 'error' });
    }
    return undefined;
  }
}

function showLoading(phase, fraction = 0) {
  const el = $('loading');
  el.classList.remove('is-hidden');
  $('loading-phase').textContent = phase || 'Working…';
  const pct = Math.round(Math.min(1, Math.max(0, fraction)) * 100);
  $('loading-bar-fill').style.width = `${pct}%`;
  el.setAttribute('aria-valuenow', String(pct));
}

function hideLoading() {
  $('loading').classList.add('is-hidden');
}

function showFatal(title, text) {
  const el = $('fatal');
  el.innerHTML = `<div class="fatal-card">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4l9 15.5H3z"/><path d="M12 10v4.2M12 17v.1"/></svg>
    <h2></h2><p></p></div>`;
  el.querySelector('h2').textContent = title;
  el.querySelector('p').textContent = text;
  el.hidden = false;
}

function persist() {
  saveSettings(app.settings);
}

// ====================================================================== worker

function startWorker() {
  try {
    app.worker = new Worker(new URL('./sim/worker.js', import.meta.url), { type: 'module' });
  } catch (err) {
    workerFailed(err?.message || String(err));
    return false;
  }
  app.worker.onmessage = (e) => onWorkerMessage(e.data);
  app.worker.onerror = (e) => {
    e.preventDefault?.();
    // An uncaught error (or a failed module load) leaves the worker unusable: drop it so the
    // next "Generate" starts a fresh one.
    app.worker?.terminate();
    app.worker = null;
    workerFailed(e.message || 'The simulation worker could not be started.');
  };
  app.worker.onmessageerror = () => toast('Simulation message error', 'A message from the worker could not be decoded.', { tone: 'error' });
  return true;
}

function workerFailed(message) {
  hideLoading();
  app.generating = false;
  app.awaitingReady = false;
  app.awaitingFirstState = false;
  app.controls?.setGenerating(false);
  setPlaying(false);
  toast('Simulation worker failed', message, { tone: 'error', timeout: 15000 });
}

function post(msg, transfer) {
  if (!app.worker) return;
  try {
    app.worker.postMessage(msg, transfer || []);
  } catch (err) {
    toast('Could not reach the simulation', err?.message || String(err), { tone: 'error' });
  }
}

/** Hand a consumed snapshot's buffers back to the worker. */
function recycle(state) {
  if (!state || !app.worker) return;
  const buffers = new Set();
  for (const key of STATE_ARRAYS) {
    const a = state[key];
    if (a?.buffer instanceof ArrayBuffer && a.buffer.byteLength > 0) buffers.add(a.buffer);
  }
  if (buffers.size) {
    const list = [...buffers];
    post({ type: 'recycle', buffers: list }, list);
  }
}

function onWorkerMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  switch (msg.type) {
    case 'progress':
      if (app.generating) showLoading(msg.phase || 'Building world…', Number(msg.fraction) || 0);
      break;
    case 'ready':
      onReady(msg);
      break;
    case 'state':
      onState(msg.state);
      break;
    case 'params':
      app.controls.setParams(msg.params);
      break;
    case 'playing':
      setPlaying(!!msg.playing);
      break;
    case 'error':
      console.error('[GeoSim] worker error', msg.message, msg.stack || '');
      toast('Simulation error', msg.message || 'Unknown error', { tone: 'error' });
      if (app.generating) workerFailed(msg.message || 'World generation failed.');
      break;
    default:
      break;
  }
}

function onReady(msg) {
  app.meta = msg;
  app.awaitingReady = false;
  const level = Number(msg.level);
  const count = Number(msg.count) || vertexCountForLevel(level);
  app.expectedCount = count;
  const target = app.pendingGrid || app.grid;
  if (target.count !== count) {
    try {
      app.pendingGrid = createGrid(level);
    } catch (err) {
      toast('Grid error', err?.message || String(err), { tone: 'error' });
    }
  }
  app.polarity = createPolarityTimeline(Number(msg.magneticSeed) >>> 0, Number(msg.meanChronMyr) || 4);
  app.colorizer?.setPolarityTimeline(app.polarity);
  if (msg.params) app.controls.setParams(msg.params, true);
  $('help-attribution').textContent = msg.attribution ? `This world: ${msg.attribution}` : '';
  safePanel('charts', (p) => p.reset());
  safePanel('eventLog', (p) => p.clear());
  app.selectedPlate = null;
  safePanel('plateTable', (p) => p.setSelected(null));
  if (app.generating) showLoading('Preparing the view…', 1);
}

function onState(state) {
  if (!state || typeof state !== 'object') return;
  if (app.awaitingReady || state.count !== app.expectedCount) {
    recycle(state); // stale snapshot of the previous world
    return;
  }
  if (state.stats) safePanel('charts', (p) => p.push(state.stats));
  if (Array.isArray(state.events) && state.events.length) safePanel('eventLog', (p) => p.add(state.events));
  const prev = app.pending;
  if (prev) {
    if (prev.activity && prev.count === state.count) {
      if (!app.dropped || app.dropped.length !== prev.count) app.dropped = new Uint8Array(prev.count);
      const d = app.dropped, a = prev.activity;
      for (let i = 0; i < d.length; i++) d[i] |= a[i];
      app.hasDropped = true;
    }
    recycle(prev);
  }
  app.pending = state;
}

// ====================================================================== simulation commands

function generate(config) {
  const cfg = sanitizeConfig(config, app.settings.config);
  app.settings.config = cfg;
  persist();
  writeHash(cfg);
  app.generating = true;
  app.awaitingReady = true;
  app.awaitingFirstState = true;
  app.controls.setGenerating(true);
  setPlaying(false);
  showLoading('Preparing…', 0);
  if (app.pending) { recycle(app.pending); app.pending = null; }
  app.hasDropped = false;
  app.expectedCount = vertexCountForLevel(cfg.level);
  // Let the loading overlay paint before the (blocking) grid build.
  requestAnimationFrame(() => setTimeout(() => {
    if (cfg.level !== app.grid.level && (!app.pendingGrid || app.pendingGrid.level !== cfg.level)) {
      try {
        app.pendingGrid = createGrid(cfg.level);
      } catch (err) {
        workerFailed(err?.message || String(err));
        return;
      }
    }
    if (!app.worker && !startWorker()) return;
    post({ type: 'init', config: cfg, params: { ...app.settings.params } });
    post({ type: 'setSpeed', myrPerSecond: app.settings.speed });
  }, 0));
}

function setPlaying(playing) {
  app.playing = !!playing;
  app.controls?.setPlaying(app.playing);
}

function togglePlay() {
  if (!app.worker || app.generating) return;
  const play = !app.playing;
  post({ type: play ? 'play' : 'pause' });
  setPlaying(play);
}

function step(count = 1) {
  if (!app.worker || app.generating) return;
  if (app.playing) {
    post({ type: 'pause' });
    setPlaying(false);
  }
  post({ type: 'step', count });
}

function sendParams(partial) {
  post({ type: 'setParams', params: partial });
}

function command(cmd) {
  post({ type: 'command', ...cmd });
}

// ====================================================================== grid / world

function buildWorld(grid) {
  app.grid = grid;
  app.world = new World(grid);
  app.colorizer = new Colorizer(app.world);
  if (app.polarity) app.colorizer.setPolarityTimeline(app.polarity);
  app.dropped = new Uint8Array(grid.count);
  app.hasDropped = false;
  if (app.globe) {
    app.globe.setGrid(grid);
    app.overlays.setGrid(grid);
  }
  app.inspector?.setContext(app.world, app.colorizer, app.settings.view.mode);
}

function switchGrid(grid) {
  buildWorld(grid);
  app.pendingGrid = null;
  const pin = app.inspector.pinned;
  if (pin?.point) {
    const cell = grid.nearest(pin.point[0], pin.point[1], pin.point[2]);
    app.inspector.pin(cell, pin.point);
  }
  createCrossSection();
}

// ====================================================================== frame: apply state + view refresh

function frame() {
  const s = app.pending;
  if (s) {
    app.pending = null;
    applyState(s);
  } else if (app.world?.hasState && (app.surfaceDirty || app.colorsDirty)) {
    refreshView();
  }
}

function applyState(s) {
  if (s.count !== app.grid.count) {
    if (app.pendingGrid && app.pendingGrid.count === s.count) {
      switchGrid(app.pendingGrid);
    } else {
      recycle(s);
      return;
    }
  }
  const t0 = performance.now();
  const firstOfWorld = app.awaitingFirstState;
  if (firstOfWorld) app.world.resetHistory();
  try {
    app.world.ingest(s, app.hasDropped ? app.dropped : null);
  } catch (err) {
    recycle(s);
    toast('Invalid simulation state', err?.message || String(err), { tone: 'error' });
    return;
  }
  if (app.hasDropped) { app.dropped.fill(0); app.hasDropped = false; }
  recycle(s);

  app.surfaceDirty = true;
  app.colorsDirty = true;
  refreshView();
  updateReadouts();
  app.inspector.refresh();
  const world = app.world;
  safePanel('plateTable', (p) => p.update(world.plates, (id) => world.plateColor(id), world.time));
  safePanel('crossSection', (p) => p.update(world.state, world.plateInfo));
  $('plate-count').textContent = world.plates.length ? String(world.plates.length) : '';
  app.applyMs = app.applyMs ? app.applyMs * 0.9 + (performance.now() - t0) * 0.1 : performance.now() - t0;

  if (firstOfWorld) {
    app.awaitingFirstState = false;
    app.generating = false;
    app.controls.setGenerating(false);
    app.controls.setCurrentConfig(app.settings.config);
    hideLoading();
    if (!app.introDone) {
      app.introDone = true;
      if (!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) app.globe?.intro();
    }
  }
}

/** Re-displace and/or recolour after a state or a view setting changed. */
function refreshView() {
  const { globe, world } = app;
  if (!globe || !world?.hasState) return;
  if (app.surfaceDirty) {
    globe.updateSurface(world);
    app.overlays.update(world);
    app.surfaceDirty = false;
  }
  if (app.colorsDirty) {
    const mode = app.settings.view.mode;
    app.colorizer.colorize(mode, globe.colors, globe.emissive, { highlightPlate: app.highlightPlate });
    globe.colorsChanged();
    app.overlays.setPlateLabels(mode === 'plates' ? world.plates : null);
    app.colorsDirty = false;
  }
}

function updateReadouts() {
  const w = app.world;
  app.controls.setTime(w.time, w.step);
  app.controls.setStats(w.stats, w.plates.length);
}

// ====================================================================== view settings

function setViewMode(mode) {
  if (!VIEW_MODE_IDS.includes(mode)) return;
  app.settings.view.mode = mode;
  persist();
  app.controls.setViewMode(mode);
  app.inspector?.setContext(app.world, app.colorizer, mode);
  applyWater();
  renderLegend();
  app.colorsDirty = true;
  app.inspector?.refresh();
}

function applyWater() {
  const v = app.settings.view;
  const allowed = v.mode === 'terrain' || v.mode === 'elevation';
  if (app.globe) {
    const was = app.globe.waterVisible;
    app.globe.setWater({ enabled: v.overlays.water, allowed, seaIce: v.mode === 'terrain' });
    if (was !== app.globe.waterVisible) app.surfaceDirty = true; // overlays lift to the water surface
  }
  app.controls.setWaterControlsEnabled(v.overlays.water && allowed);
}

function setOverlay(name, on) {
  const v = app.settings.view;
  if (!(name in v.overlays)) return;
  v.overlays[name] = !!on;
  persist();
  app.controls.setOverlay(name, on);
  const g = app.globe;
  switch (name) {
    case 'water': applyWater(); break;
    case 'atmosphere': g?.setAtmosphere(on); break;
    case 'stars': g?.setStars(on); break;
    case 'autoRotate': g?.setAutoRotate(on); break;
    default: app.overlays?.setVisible(name, on); break;
  }
  renderLegend();
}

function renderLegend() {
  const o = app.settings.view.overlays;
  app.legend.render(app.settings.view.mode, {
    boundaries: o.boundaries,
    arrows: o.arrows,
    hotspots: o.hotspots || app.tools?.tool === 'hotspot',
  });
}

function applyViewSettings() {
  const v = app.settings.view;
  const g = app.globe;
  if (g) {
    g.setExaggeration(v.exaggeration);
    g.setWaterOpacity(v.waterOpacity);
    g.setAtmosphere(v.overlays.atmosphere);
    g.setStars(v.overlays.stars);
    g.setAutoRotate(v.overlays.autoRotate);
    for (const name of ['boundaries', 'arrows', 'hotspots', 'graticule']) app.overlays.setVisible(name, v.overlays[name]);
  }
  applyWater();
  renderLegend();
}

// ====================================================================== panels

async function loadPanels() {
  const specs = [
    ['crossSection', './ui/crossSection.js', 'CrossSectionPanel'],
    ['charts', './ui/charts.js', 'StatsCharts'],
    ['eventLog', './ui/eventLog.js', 'EventLog'],
    ['plateTable', './ui/plateTable.js', 'PlateTable'],
  ];
  const results = await Promise.allSettled(specs.map(([, url]) => import(url)));
  results.forEach((r, i) => {
    const [name, url, cls] = specs[i];
    if (r.status === 'fulfilled' && typeof r.value[cls] === 'function') {
      app.panelClasses[name] = r.value[cls];
    } else {
      const why = r.status === 'rejected' ? (r.reason?.message || String(r.reason)) : `${cls} is not exported`;
      console.error(`[GeoSim] could not load ${url}`, r.reason || why);
      toast('Panel unavailable', `${url.replace('./ui/', '')}: ${why}`, { tone: 'warn', timeout: 8000 });
    }
  });

  const construct = (name, fn) => {
    const Cls = app.panelClasses[name];
    if (!Cls) return;
    try {
      app.panels[name] = fn(Cls);
    } catch (err) {
      console.error(`[GeoSim] ${name} panel failed to start`, err);
      toast('Panel error', `The ${name} panel failed to start: ${err?.message || err}`, { tone: 'error' });
    }
  };
  construct('charts', (C) => new C($('charts-panel')));
  construct('eventLog', (C) => new C($('event-log'), { onSelect: onEventSelect }));
  construct('plateTable', (C) => new C($('plate-table'), { onSelect: onPlateSelect, onHover: onPlateHover }));
  createCrossSection();
  syncDrawerPanels();
}

function createCrossSection() {
  const Cls = app.panelClasses.crossSection;
  if (!Cls) return;
  safePanel('crossSection', (p) => p.destroy());
  app.panels.crossSection = null;
  try {
    app.panels.crossSection = new Cls($('cross-section-panel'), {
      grid: app.grid,
      onHover: (point) => app.overlays?.setHoverPoint(point || null),
    });
  } catch (err) {
    console.error('[GeoSim] cross-section panel failed to start', err);
    toast('Panel error', `The cross-section panel failed to start: ${err?.message || err}`, { tone: 'error' });
    return;
  }
  if (app.section) setSectionPath(app.section.a, app.section.b, false);
  if (app.world?.hasState) safePanel('crossSection', (p) => p.update(app.world.state, app.world.plateInfo));
  syncDrawerPanels();
}

function setSectionPath(a, b, open = true) {
  app.section = a && b ? { a: [...a], b: [...b] } : null;
  safePanel('crossSection', (p) => p.setPath(a && b ? [...a] : null, a && b ? [...b] : null));
  let points = safePanel('crossSection', (p) => p.getPathPoints());
  if (!points && a && b) points = greatCircleSamples(a, b, 256);
  app.overlays?.setPath(a && b ? points : null);
  if (app.world?.hasState) safePanel('crossSection', (p) => p.update(app.world.state, app.world.plateInfo));
  if (open && a && b) openDrawer('section');
}

let eventMarkerTimer = 0;

function onEventSelect(event) {
  if (!event?.pos || !app.globe) return;
  app.globe.flyTo(event.pos);
  app.overlays.markers.set('event', event.pos, { color: '#f59e0b', size: 26, kind: 'ring' });
  app.overlays.markers.refresh(app.globe);
  clearTimeout(eventMarkerTimer);
  eventMarkerTimer = setTimeout(() => {
    app.overlays.markers.set('event', null);
    app.overlays.markers.refresh(app.globe);
    app.globe.requestRender();
  }, 4000);
}

function onPlateSelect(plateId) {
  app.selectedPlate = plateId ?? null;
  safePanel('plateTable', (p) => p.setSelected(app.selectedPlate));
  const plate = plateId != null ? app.world?.plate(plateId) : null;
  if (plate?.centroid && app.globe) app.globe.flyTo(plate.centroid);
}

function onPlateHover(plateId) {
  const id = plateId ? Number(plateId) : 0;
  if (id === app.highlightPlate) return;
  app.highlightPlate = id;
  app.colorsDirty = true;
}

// ====================================================================== drawer & layout

function setupDrawer() {
  const drawer = $('bottom-drawer');
  const state = app.settings.ui.drawer;
  const tabs = [...drawer.querySelectorAll('[role="tab"]')];

  const apply = (animate) => {
    drawer.classList.toggle('is-animating', !!animate);
    drawer.classList.toggle('is-open', state.open);
    drawer.style.setProperty('--drawer-h', `${clampDrawerHeight(state.height)}px`);
    $('drawer-toggle').setAttribute('aria-expanded', String(state.open));
    $('drawer-toggle').title = state.open ? 'Collapse analysis drawer' : 'Expand analysis drawer';
    for (const t of tabs) {
      const on = t.dataset.tab === state.tab;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
    }
    $('cross-section-panel').hidden = state.tab !== 'section';
    $('charts-panel').hidden = state.tab !== 'charts';
    syncDrawerPanels();
    if (animate) setTimeout(() => drawer.classList.remove('is-animating'), 240);
  };
  app.applyDrawer = apply;

  for (const t of tabs) {
    t.addEventListener('click', () => {
      if (state.tab === t.dataset.tab && state.open) state.open = false;
      else { state.tab = t.dataset.tab; state.open = true; }
      apply(true);
      persist();
    });
    t.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      const step = e.key === 'ArrowRight' ? 1 : tabs.length - 1;
      const next = tabs[(tabs.indexOf(t) + step) % tabs.length];
      state.tab = next.dataset.tab;
      apply(false);
      next.focus();
      persist();
    });
  }
  $('drawer-toggle').addEventListener('click', () => {
    state.open = !state.open;
    apply(true);
    persist();
  });

  const handle = $('drawer-handle');
  let drag = null;
  handle.addEventListener('pointerdown', (e) => {
    drag = { y: e.clientY, h: clampDrawerHeight(state.height) };
    try {
      handle.setPointerCapture(e.pointerId);
    } catch {
      // the pointer may already be gone; dragging still works while it stays over the handle
    }
    drawer.classList.add('is-resizing');
  });
  handle.addEventListener('pointermove', (e) => {
    if (!drag) return;
    state.height = clampDrawerHeight(drag.h + (drag.y - e.clientY));
    drawer.style.setProperty('--drawer-h', `${state.height}px`);
  });
  const end = () => {
    if (!drag) return;
    drag = null;
    drawer.classList.remove('is-resizing');
    persist();
  };
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);
  handle.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    state.height = clampDrawerHeight(state.height + (e.key === 'ArrowUp' ? 24 : -24));
    apply(false);
    persist();
  });
  window.addEventListener('resize', () => drawer.style.setProperty('--drawer-h', `${clampDrawerHeight(state.height)}px`));
  apply(false);
}

function clampDrawerHeight(h) {
  const max = Math.max(160, Math.round(window.innerHeight * 0.62));
  return Math.round(Math.min(max, Math.max(140, Number(h) || 280)));
}

function openDrawer(tab) {
  const state = app.settings.ui.drawer;
  const changed = !state.open || state.tab !== tab;
  state.open = true;
  state.tab = tab;
  if (changed) { app.applyDrawer(true); persist(); }
}

function syncDrawerPanels() {
  const state = app.settings.ui.drawer;
  safePanel('crossSection', (p) => p.setVisible(state.open && state.tab === 'section'));
  safePanel('charts', (p) => p.setVisible(state.open && state.tab === 'charts'));
}

function setupSidePanels() {
  const root = $('app');
  const toggles = [
    ['btn-toggle-left', 'left-open', 'left-panel'],
    ['btn-toggle-right', 'right-open', 'right-panel'],
  ];
  for (const [btnId, cls] of toggles) {
    const btn = $(btnId);
    btn.addEventListener('click', () => {
      const open = !root.classList.contains(cls);
      for (const [otherId, otherCls] of toggles) {
        root.classList.remove(otherCls);
        $(otherId).setAttribute('aria-expanded', 'false');
      }
      root.classList.toggle(cls, open);
      btn.setAttribute('aria-expanded', String(open));
    });
  }
  $('viewport').addEventListener('pointerdown', () => {
    for (const [btnId, cls] of toggles) {
      if (root.classList.contains(cls)) {
        root.classList.remove(cls);
        $(btnId).setAttribute('aria-expanded', 'false');
      }
    }
  });
}

function setupHelp() {
  const dialog = $('help-dialog');
  $('btn-help').addEventListener('click', () => toggleHelp());
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close(); // click on the backdrop
  });
  dialog.addEventListener('keydown', (e) => {
    if (e.key === '?' || (e.key === '/' && e.shiftKey)) { e.preventDefault(); dialog.close(); }
  });
}

function toggleHelp() {
  const dialog = $('help-dialog');
  if (dialog.open) dialog.close();
  else if (typeof dialog.showModal === 'function') dialog.showModal();
}

async function takeScreenshot() {
  if (!app.globe) return;
  const w = app.world;
  const mode = VIEW_MODES.find((m) => m.id === app.settings.view.mode)?.label ?? '';
  const cfg = app.settings.config;
  const caption = `GeoSim · ${mode} · t = ${(w?.time ?? 0).toFixed(1)} Myr · ${cfg.preset} #${cfg.seed}`;
  try {
    const blob = await app.globe.screenshot({
      caption,
      decorate: (ctx, scale) => app.overlays.labels.draw(ctx, app.globe, scale),
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `geosim-${cfg.preset}-${cfg.seed}-t${Math.round(w?.time ?? 0)}-${app.settings.view.mode}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    toast('Screenshot saved', a.download, { tone: 'ok' });
  } catch (err) {
    toast('Screenshot failed', err?.message || String(err), { tone: 'error' });
  }
}

// ====================================================================== tools wiring

function toolActions() {
  return {
    onHover: (cell, point, clientX, clientY) => app.inspector.hover(cell, clientX, clientY),
    onHoverEnd: () => app.inspector?.hideTooltip(),
    onPin: (cell, point) => {
      app.inspector.pin(cell, point);
      app.overlays.setSelection(point);
    },
    onUnpin: () => {
      app.inspector.unpin();
      app.overlays.setSelection(null);
    },
    onSectionPreview: (a, b) => {
      if (a && b) app.overlays.setPath(greatCircleSamples(a, b, 160));
      else if (app.section) setSectionPath(app.section.a, app.section.b, false);
      else app.overlays.setPath(null);
    },
    onSection: (a, b) => setSectionPath(a, b, true),
    onRiftPreview: (a, b) => app.overlays.setRiftPreview(a, b),
    riftTarget: (a, b) => {
      const w = app.world;
      if (!w?.hasState) return null;
      let x = a[0] + b[0], y = a[1] + b[1], z = a[2] + b[2];
      const l = Math.hypot(x, y, z);
      if (l < 1e-6) return null;
      x /= l; y /= l; z /= l;
      const plate = w.plate(w.owner[w.grid.nearest(x, y, z)]);
      return plate ? { id: plate.id, name: plate.name } : null;
    },
    onRift: (a, b, plateId) => {
      const name = app.world.plate(plateId)?.name;
      command({ command: 'rift', a: [...a], b: [...b] });
      toast('Rift started', name ? `Splitting the ${name} plate.` : 'Splitting the plate.', { tone: 'ok' });
    },
    onAddHotspot: (point) => {
      command({ command: 'addHotspot', pos: [...point], strength: 1 });
      toast('Hotspot added', 'A new mantle plume will build volcanic crust here.', { tone: 'ok', timeout: 2600 });
    },
    onRemoveHotspot: (point) => {
      const h = app.world?.nearestHotspot(point[0], point[1], point[2], 0.2);
      if (!h) {
        app.tools.flashHint('No hotspot within ~1 300 km of that point');
        return;
      }
      command({ command: 'removeHotspot', id: h.id });
      toast('Hotspot removed', h.name ? h.name : '', { tone: 'ok', timeout: 2600 });
    },
    onToolChange: (tool) => {
      app.overlays.setHotspotsForced(tool === 'hotspot');
      renderLegend();
    },
    onTogglePlay: togglePlay,
    onStep: () => step(1),
    onViewMode: setViewMode,
    onFlyToSelection: () => {
      const p = app.inspector.pinned?.point;
      if (p) app.globe.flyTo(p);
      else app.tools.flashHint('Pin a location first (Inspect tool, click the globe)');
    },
    onHelp: toggleHelp,
  };
}

// ====================================================================== boot

async function boot() {
  const settings = loadSettings();
  const fromHash = parseHash(window.location.hash);
  if (fromHash) settings.config = sanitizeConfig({ ...settings.config, ...fromHash });
  app.settings = settings;

  app.controls = new Controls(settings, {
    onGenerate: (config) => generate(config),
    onParams: sendParams,
    onSpeed: (s) => post({ type: 'setSpeed', myrPerSecond: s }),
    onPlay: togglePlay,
    onStep: step,
    onViewMode: setViewMode,
    onOverlay: setOverlay,
    onExaggeration: (x) => {
      settings.view.exaggeration = x;
      app.globe?.setExaggeration(x);
      app.surfaceDirty = true;
      persist();
    },
    onWaterOpacity: (a) => {
      settings.view.waterOpacity = a;
      app.globe?.setWaterOpacity(a);
      persist();
    },
    onChange: persist,
  });
  app.legend = new Legend($('legend'));
  new ResizeObserver(([entry]) => {
    const { width, height } = entry.contentRect;
    app.legend.setAutoCollapsed(height < 560 || width < 520);
  }).observe($('viewport'));
  setupDrawer();
  setupSidePanels();
  setupHelp();
  $('btn-screenshot').addEventListener('click', takeScreenshot);

  try {
    let dismissLost = null;
    app.globe = new Globe($('globe-canvas'), {
      onContextLost: () => {
        dismissLost = toast('Graphics context lost', 'Trying to restore the 3D view…', { tone: 'warn', timeout: 60000 });
      },
      onContextRestored: () => {
        app.surfaceDirty = true;
        app.colorsDirty = true;
        dismissLost?.();
        toast('Graphics restored', '', { tone: 'ok' });
      },
    });
  } catch (err) {
    const noGl = err instanceof WebGLUnavailableError;
    showFatal(noGl ? 'WebGL is not available' : 'The 3D view could not start',
      noGl
        ? 'GeoSim draws the globe with WebGL 2. Enable hardware acceleration in your browser settings, or try a current version of Chrome, Edge, Firefox or Safari.'
        : String(err?.message || err));
    hideLoading();
    $('toolbar').hidden = true;
    $('legend').hidden = true;
    console.error('[GeoSim] globe initialisation failed', err);
    app.globe = null;
  }

  showLoading('Building the grid…', 0);
  await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
  if (app.globe) {
    app.overlays = new Overlays(app.globe, $('globe-labels'));
    app.globe.onBeforeRender = () => app.overlays.beforeRender();
    app.globe.onAfterRender = () => app.overlays.afterRender();
    app.globe.onFrame(frame);
  } else {
    const loop = () => { frame(); requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
  }
  app.inspector = new Inspector({
    tooltip: $('tooltip'),
    card: $('inspector-card'),
    viewport: $('viewport'),
    onFlyTo: (p) => app.globe?.flyTo(p),
    onUnpin: () => app.overlays?.setSelection(null),
  });
  buildWorld(createGrid(settings.config.level));
  if (app.globe) {
    app.tools = new Tools({
      globe: app.globe, viewport: $('viewport'), toolbar: $('toolbar'), hint: $('tool-hint'), actions: toolActions(),
    });
  }
  applyViewSettings();

  window.addEventListener('hashchange', () => {
    const h = parseHash(window.location.hash);
    if (!h) return;
    const next = sanitizeConfig({ ...app.settings.config, ...h });
    const cur = app.settings.config;
    if (next.preset === cur.preset && next.seed === cur.seed && next.level === cur.level) return;
    app.controls.setConfig(next);
    generate(next);
  });

  await loadPanels();
  if (startWorker()) generate(settings.config);
  console.info(`[GeoSim] front end ready (grid level ${app.grid.level}, ${app.grid.count} cells)`);
}

/** Small read-only debugging handle (inspect `geosim.app` in the console). */
window.geosim = { app };

boot().catch((err) => {
  console.error('[GeoSim] boot failed', err);
  hideLoading();
  showFatal('GeoSim failed to start', String(err?.message || err));
});
