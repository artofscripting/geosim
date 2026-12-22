// Left-panel controls (SPEC §5.5) and the top-bar transport (play / step / speed, time and
// stat readouts). The DOM lives in index.html; this module binds it to a settings object and
// reports user intent through handler callbacks. All values are persisted by the caller via
// `handlers.onChange()` (settings are mutated in place).

import {
  sanitizeConfig, randomSeed, speedFromSlider, sliderFromSpeed, formatSpeed, niceSpeed,
} from './settings.js';

const $ = (id) => document.getElementById(id);

const PRESET_NOTES = {
  earth: 'Relief from ETOPO1 and the 16 major PB2002 plates moving with NNR-MORVEL56 velocities.',
  pangaea: 'One supercontinent crossed by a few plate boundaries, plus small fragments, ready to break up.',
  continents: 'Scattered continents from fractal noise on randomly seeded plates.',
  archipelago: 'A young water world: small cratons and island arcs along convergent boundaries.',
};

/** Param toggles: input id -> params keys it controls. */
const PARAM_TOGGLES = {
  'param-erosion': ['erosion', 'sedimentation'],
  'param-hotspots': ['hotspots'],
  'param-rifting': ['rifting'],
  'param-suturing': ['suturing'],
  'param-dynamics': ['plateDynamics'],
  'param-eustasy': ['eustasy'],
};

/** Overlay toggles: input id -> overlay name. */
const OVERLAY_TOGGLES = {
  'ov-boundaries': 'boundaries',
  'ov-arrows': 'arrows',
  'ov-hotspots': 'hotspots',
  'ov-graticule': 'graticule',
  'ov-water': 'water',
  'ov-atmosphere': 'atmosphere',
  'ov-stars': 'stars',
  'ov-autorotate': 'autoRotate',
};

/** Keep the filled part of a range track in sync with its value. */
export function updateRangeFill(input) {
  const min = Number(input.min) || 0, max = Number(input.max) || 100;
  const pct = max > min ? ((Number(input.value) - min) / (max - min)) * 100 : 0;
  input.style.setProperty('--fill', `${pct.toFixed(2)}%`);
}

function fmtSigned(n, digits = 0) {
  const s = Math.abs(n).toFixed(digits);
  if (Number(s) === 0) return (0).toFixed(digits);
  return n > 0 ? `+${s}` : `−${s}`;
}

export class Controls {
  /**
   * @param {ReturnType<import('./settings.js').loadSettings>} settings mutated in place
   * @param {object} handlers
   */
  constructor(settings, handlers) {
    this.settings = settings;
    this.h = handlers;
    this.playing = false;
    this.generating = false;
    this.currentConfig = { ...settings.config };

    this._bindTransport();
    this._bindSections();
    this._bindWorld();
    this._bindSimulation();
    this._bindView();
    for (const input of document.querySelectorAll('#app input[type="range"]')) updateRangeFill(input);
  }

  // ------------------------------------------------------------------ transport (top bar + sim section)

  _bindTransport() {
    this.btnPlay = $('btn-play');
    this.btnStep = $('btn-step');
    this.simPlay = $('sim-play');
    this.speedSliders = [$('speed-slider'), $('sim-speed')];
    this.timeValue = document.querySelector('#time-readout .time-value');
    this.stepReadout = $('step-readout');
    this.statPlates = $('stat-plates');
    this.statLand = $('stat-land');
    this.statSea = $('stat-sea');

    this.btnPlay.addEventListener('click', () => this.h.onPlay());
    this.simPlay.addEventListener('click', () => this.h.onPlay());
    this.btnStep.addEventListener('click', () => this.h.onStep(1));
    $('sim-step').addEventListener('click', () => this.h.onStep(1));
    $('sim-step10').addEventListener('click', () => this.h.onStep(10));

    for (const slider of this.speedSliders) {
      slider.addEventListener('input', () => {
        const speed = niceSpeed(speedFromSlider(Number(slider.value)));
        this.settings.speed = speed;
        this._reflectSpeed(slider);
        this.h.onSpeed(speed);
        this.h.onChange();
      });
    }
    this._reflectSpeed(null);
  }

  _reflectSpeed(source) {
    const speed = this.settings.speed;
    const text = formatSpeed(speed);
    for (const slider of this.speedSliders) {
      if (slider !== source) slider.value = String(sliderFromSpeed(speed));
      slider.setAttribute('aria-valuetext', `${text.replace('Myr/s', 'million years per second')}`);
      updateRangeFill(slider);
    }
    $('speed-readout').textContent = text;
    $('sim-speed-value').textContent = text;
  }

  /** Reflect the play state on both play buttons. */
  setPlaying(playing) {
    this.playing = !!playing;
    for (const b of [this.btnPlay, this.simPlay]) b.setAttribute('aria-pressed', String(this.playing));
    const label = this.playing ? 'Pause' : 'Play';
    this.btnPlay.title = `${label} (Space)`;
    this.btnPlay.querySelector('.btn-play-label').textContent = label;
    this.simPlay.querySelector('.sim-play-label').textContent = label;
  }

  /** Top-bar time readout. */
  setTime(time, step) {
    const t = Number.isFinite(time) ? time : 0;
    this.timeValue.textContent = t >= 10000 ? t.toFixed(0) : t.toFixed(1);
    this.stepReadout.textContent = `step ${Number.isFinite(step) ? step : 0}`;
  }

  /** Top-bar stat chips. */
  setStats(stats, plateCount) {
    const n = stats?.plateCount ?? plateCount;
    this.statPlates.textContent = Number.isFinite(n) ? String(n) : '–';
    const land = stats?.landFraction;
    this.statLand.textContent = Number.isFinite(land) ? `${(land * 100).toFixed(1)}%` : '–';
    const sea = stats?.seaLevel;
    this.statSea.textContent = Number.isFinite(sea) ? `${fmtSigned(sea * 1000)} m` : '–';
  }

  // ------------------------------------------------------------------ collapsible sections

  _bindSections() {
    for (const section of document.querySelectorAll('#left-panel .panel-section')) {
      const key = section.dataset.section;
      const btn = section.querySelector('.section-toggle');
      const apply = (open) => {
        btn.setAttribute('aria-expanded', String(open));
        section.classList.toggle('is-collapsed', !open);
      };
      apply(this.settings.ui.sections[key] !== false);
      btn.addEventListener('click', () => {
        const open = btn.getAttribute('aria-expanded') !== 'true';
        apply(open);
        this.settings.ui.sections[key] = open;
        this.h.onChange();
      });
    }
  }

  // ------------------------------------------------------------------ world

  _bindWorld() {
    this.presetSelect = $('preset-select');
    this.seedInput = $('seed-input');
    this.platesInput = $('plates-input');
    this.contInput = $('cont-input');
    this.hotspotsInput = $('hotspots-input');
    this.btnGenerate = $('btn-generate');

    this.presetSelect.addEventListener('change', () => { this._syncPresetUi(); this._markDirty(); });
    this.seedInput.addEventListener('input', () => this._markDirty());
    this.seedInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); this._generate(); }
    });
    $('btn-seed-random').addEventListener('click', () => {
      this.seedInput.value = String(randomSeed());
      this._markDirty();
    });
    const bindRange = (input, out, fmt) => {
      const sync = () => { out.textContent = fmt(Number(input.value)); updateRangeFill(input); };
      input.addEventListener('input', () => { sync(); this._markDirty(); });
      return sync;
    };
    this._syncPlates = bindRange(this.platesInput, $('plates-value'), (v) => String(v));
    this._syncCont = bindRange(this.contInput, $('cont-value'), (v) => `${v} %`);
    this._syncHotspots = bindRange(this.hotspotsInput, $('hotspots-value'), (v) => String(v));
    for (const r of document.querySelectorAll('#level-group input')) r.addEventListener('change', () => this._markDirty());
    this.btnGenerate.addEventListener('click', () => this._generate());

    this.setConfig(this.settings.config);
  }

  /** Read the world inputs into a sanitized config. */
  readConfig() {
    const level = document.querySelector('#level-group input:checked')?.value;
    return sanitizeConfig({
      preset: this.presetSelect.value,
      seed: Number(this.seedInput.value),
      level: Number(level),
      plateCount: Number(this.platesInput.value),
      continentalFraction: Number(this.contInput.value) / 100,
      hotspotCount: Number(this.hotspotsInput.value),
    }, this.settings.config);
  }

  /** Show a config in the world inputs (does not generate). */
  setConfig(config) {
    this.presetSelect.value = config.preset;
    this.seedInput.value = String(config.seed);
    this.platesInput.value = String(config.plateCount);
    this.contInput.value = String(Math.round(config.continentalFraction * 100));
    this.hotspotsInput.value = String(config.hotspotCount);
    const radio = document.querySelector(`#level-group input[value="${config.level}"]`);
    if (radio) radio.checked = true;
    this._syncPlates(); this._syncCont(); this._syncHotspots();
    this._syncPresetUi();
    this._markDirty();
  }

  /** Remember the config of the world currently shown (for the "changed" hint). */
  setCurrentConfig(config) {
    this.currentConfig = { ...config };
    this._markDirty();
  }

  _syncPresetUi() {
    const preset = this.presetSelect.value;
    const procedural = preset !== 'earth';
    for (const field of document.querySelectorAll('#sec-world [data-procedural]')) {
      field.classList.toggle('is-disabled', !procedural);
      for (const input of field.querySelectorAll('input')) input.disabled = !procedural;
    }
    $('preset-note').textContent = PRESET_NOTES[preset] || '';
  }

  _markDirty() {
    const c = this.readConfig();
    const cur = this.currentConfig;
    const procedural = c.preset !== 'earth';
    const dirty = c.preset !== cur.preset || c.seed !== cur.seed || c.level !== cur.level ||
      c.hotspotCount !== cur.hotspotCount ||
      (procedural && (c.plateCount !== cur.plateCount || c.continentalFraction !== cur.continentalFraction));
    this.btnGenerate.classList.toggle('is-dirty', dirty);
    this.btnGenerate.querySelector('span').textContent = dirty ? 'Generate new world' : 'Regenerate world';
  }

  _generate() {
    if (this.generating) return;
    const config = this.readConfig();
    this.settings.config = config;
    this.h.onChange();
    this.h.onGenerate(config);
  }

  /** Disable the Generate button while a world is being built. */
  setGenerating(busy) {
    this.generating = !!busy;
    this.btnGenerate.disabled = this.generating;
  }

  // ------------------------------------------------------------------ simulation params

  _bindSimulation() {
    const p = this.settings.params;
    for (const r of document.querySelectorAll('#dt-group input')) {
      r.addEventListener('change', () => {
        if (!r.checked) return;
        this._sendParams({ dt: Number(r.value) });
      });
    }
    const scale = $('speedscale-input');
    const scaleOut = $('speedscale-value');
    scale.addEventListener('input', () => {
      scaleOut.textContent = `${Number(scale.value).toFixed(2)}×`;
      updateRangeFill(scale);
      this._sendParams({ speedScale: Number(scale.value) });
    });
    for (const [id, keys] of Object.entries(PARAM_TOGGLES)) {
      const input = $(id);
      input.addEventListener('change', () => {
        this._sendParams(Object.fromEntries(keys.map((k) => [k, input.checked])));
      });
    }
    const sea = $('sealevel-input');
    const seaOut = $('sealevel-value');
    sea.addEventListener('input', () => {
      seaOut.textContent = `${fmtSigned(Number(sea.value))} m`;
      updateRangeFill(sea);
      this._sendParams({ seaLevelOffsetKm: Number(sea.value) / 1000 });
    });
    this.setParams(p, true);
  }

  _sendParams(partial) {
    Object.assign(this.settings.params, partial);
    this.h.onParams(partial);
    this.h.onChange();
  }

  /**
   * Reflect simulation params (from settings or the worker). Inputs that currently have
   * focus are left alone so a reply never fights the user's drag.
   */
  setParams(params, force = false) {
    if (!params) return;
    const active = document.activeElement;
    const settable = (el) => force || el !== active;
    if (Number.isFinite(params.dt)) {
      const r = document.querySelector(`#dt-group input[value="${params.dt}"]`);
      if (r && settable(r)) r.checked = true;
    }
    const scale = $('speedscale-input');
    if (Number.isFinite(params.speedScale) && settable(scale)) {
      scale.value = String(params.speedScale);
      $('speedscale-value').textContent = `${Number(params.speedScale).toFixed(2)}×`;
      updateRangeFill(scale);
    }
    for (const [id, keys] of Object.entries(PARAM_TOGGLES)) {
      const input = $(id);
      const v = params[keys[0]];
      if (typeof v === 'boolean' && settable(input)) input.checked = v;
    }
    const sea = $('sealevel-input');
    if (Number.isFinite(params.seaLevelOffsetKm) && settable(sea)) {
      const m = Math.round(params.seaLevelOffsetKm * 1000);
      sea.value = String(m);
      $('sealevel-value').textContent = `${fmtSigned(m)} m`;
      updateRangeFill(sea);
    }
    for (const key of Object.keys(this.settings.params)) {
      if (params[key] !== undefined && typeof params[key] === typeof this.settings.params[key]) {
        this.settings.params[key] = params[key];
      }
    }
  }

  // ------------------------------------------------------------------ view

  _bindView() {
    const view = this.settings.view;
    this.modeButtons = [...document.querySelectorAll('#view-modes [data-mode]')];
    for (const btn of this.modeButtons) {
      btn.addEventListener('click', () => this.h.onViewMode(btn.dataset.mode));
      btn.addEventListener('keydown', (e) => {
        const i = this.modeButtons.indexOf(btn);
        let j = -1;
        if (e.key === 'ArrowRight' || e.key === 'ArrowDown') j = (i + 1) % this.modeButtons.length;
        else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') j = (i + this.modeButtons.length - 1) % this.modeButtons.length;
        if (j >= 0) {
          e.preventDefault();
          this.modeButtons[j].focus();
          this.h.onViewMode(this.modeButtons[j].dataset.mode);
        }
      });
    }
    this.setViewMode(view.mode);

    for (const [id, name] of Object.entries(OVERLAY_TOGGLES)) {
      const input = $(id);
      input.checked = !!view.overlays[name];
      input.addEventListener('change', () => this.h.onOverlay(name, input.checked));
    }

    const ex = $('exaggeration-input');
    const exOut = $('exaggeration-value');
    ex.value = String(view.exaggeration);
    exOut.textContent = `${view.exaggeration}×`;
    ex.addEventListener('input', () => {
      exOut.textContent = `${ex.value}×`;
      updateRangeFill(ex);
      this.h.onExaggeration(Number(ex.value));
    });

    const wo = $('water-opacity-input');
    const woOut = $('water-opacity-value');
    wo.value = String(Math.round(view.waterOpacity * 100));
    woOut.textContent = `${wo.value} %`;
    wo.addEventListener('input', () => {
      woOut.textContent = `${wo.value} %`;
      updateRangeFill(wo);
      this.h.onWaterOpacity(Number(wo.value) / 100);
    });
  }

  /** Reflect the active view mode. */
  setViewMode(mode) {
    for (const btn of this.modeButtons) {
      const on = btn.dataset.mode === mode;
      btn.setAttribute('aria-checked', String(on));
      btn.tabIndex = on ? 0 : -1;
    }
  }

  /** Reflect an overlay toggle changed elsewhere (e.g. keyboard). */
  setOverlay(name, on) {
    const id = Object.keys(OVERLAY_TOGGLES).find((k) => OVERLAY_TOGGLES[k] === name);
    if (id) $(id).checked = !!on;
  }

  /** Water opacity can only be adjusted while water is shown. */
  setWaterControlsEnabled(enabled) {
    const wo = $('water-opacity-input');
    wo.disabled = !enabled;
    wo.closest('.field')?.classList.toggle('is-disabled', !enabled);
  }
}
