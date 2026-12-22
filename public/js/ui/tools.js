// Viewport tools and keyboard shortcuts (SPEC §5.6).
//
//   Inspect [I]        hover tooltip, click pins a cell
//   Cross-section [C]  click A then B
//   Rift [R]           click A then B, confirm, then the plate under the midpoint splits
//   Hotspot [H]        click adds a hotspot, Shift+click removes the nearest one
//   Esc cancels, Space play/pause, "." single step, 1-9 view modes, F fly to the pinned cell,
//   ? help.
//
// Clicks are told apart from orbit drags by distance and duration, so rotating the globe never
// triggers a tool action.

import { VIEW_MODES } from '../render/colormaps.js';

export const TOOL_IDS = ['inspect', 'section', 'rift', 'hotspot'];

const CLICK_MAX_MOVE = 5; // px
const CLICK_MAX_MS = 650;
const MIN_SEPARATION = 0.012; // rad (~75 km): A and B must differ

/**
 * Sample the minor great-circle arc from a to b (unit vectors) into n points.
 * @returns {Float32Array} n*3 unit vectors
 */
export function greatCircleSamples(a, b, n = 256) {
  const out = new Float32Array(n * 3);
  const dot = Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]));
  const omega = Math.acos(dot);
  const s = Math.sin(omega);
  for (let i = 0; i < n; i++) {
    const t = n > 1 ? i / (n - 1) : 0;
    let wa, wb;
    if (s < 1e-6) { wa = 1 - t; wb = t; } else { wa = Math.sin((1 - t) * omega) / s; wb = Math.sin(t * omega) / s; }
    let x = a[0] * wa + b[0] * wb, y = a[1] * wa + b[1] * wb, z = a[2] * wa + b[2] * wb;
    const l = Math.hypot(x, y, z) || 1;
    out[i * 3] = x / l; out[i * 3 + 1] = y / l; out[i * 3 + 2] = z / l;
  }
  return out;
}

function angleBetween(a, b) {
  return Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2])));
}

function isTypingTarget(el) {
  if (!el || el === document.body) return false;
  const tag = el.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable) return true;
  if (tag === 'INPUT') {
    const type = (el.type || '').toLowerCase();
    return !['checkbox', 'radio', 'range', 'button', 'submit'].includes(type);
  }
  return false;
}

function isActivatable(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY' || (tag === 'INPUT' && ['checkbox', 'radio', 'button', 'submit'].includes((el.type || '').toLowerCase())) ||
    el.getAttribute?.('role') === 'tab' || el.getAttribute?.('role') === 'radio';
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export class Tools {
  /**
   * @param {object} opts
   * @param {import('../render/globe.js').Globe} opts.globe
   * @param {HTMLElement} opts.viewport
   * @param {HTMLElement} opts.toolbar
   * @param {HTMLElement} opts.hint
   * @param {object} opts.actions callbacks, see main.js
   */
  constructor({ globe, viewport, toolbar, hint, actions }) {
    this.globe = globe;
    this.viewport = viewport;
    this.toolbar = toolbar;
    this.hint = hint;
    this.a = actions;
    this.tool = 'inspect';
    this.pointA = null;
    this.pendingRift = null;
    this._down = null;
    this._lastMove = null;
    this._hintTimer = 0;

    for (const btn of toolbar.querySelectorAll('[data-tool]')) {
      btn.addEventListener('click', () => this.setTool(btn.dataset.tool));
    }
    for (const btn of toolbar.querySelectorAll('[data-action]')) {
      btn.addEventListener('click', () => {
        const act = btn.dataset.action;
        if (act === 'zoom-in') globe.zoomBy(0.72);
        else if (act === 'zoom-out') globe.zoomBy(1.38);
        else if (act === 'reset-view') globe.resetView();
      });
    }
    toolbar.addEventListener('keydown', (e) => this._toolbarKeys(e));

    const canvas = globe.canvas;
    canvas.addEventListener('pointerdown', (e) => this._onDown(e));
    canvas.addEventListener('pointermove', (e) => this._onMove(e));
    canvas.addEventListener('pointerup', (e) => this._onUp(e));
    canvas.addEventListener('pointercancel', () => { this._down = null; });
    canvas.addEventListener('pointerleave', () => this._onLeave());
    canvas.addEventListener('wheel', () => this.a.onHoverEnd(), { passive: true });
    window.addEventListener('keydown', (e) => this._onKey(e));
    this._applyToolUi();
  }

  // ------------------------------------------------------------------ tool state

  /** Activate a tool ('inspect' | 'section' | 'rift' | 'hotspot'). */
  setTool(name) {
    if (!TOOL_IDS.includes(name)) return;
    if (name === this.tool) {
      if (name !== 'inspect') this._resetPicks();
      this._applyToolUi();
      return;
    }
    this._resetPicks();
    this.tool = name;
    this.a.onHoverEnd();
    this._applyToolUi();
    this.a.onToolChange?.(name);
  }

  /** Esc: abort the current multi-click action, or return to Inspect. */
  cancel() {
    if (this.pendingRift || this.pointA) {
      this._resetPicks();
      this._applyToolUi();
    } else if (this.tool !== 'inspect') {
      this.setTool('inspect');
    } else {
      this.a.onUnpin?.();
    }
  }

  _resetPicks() {
    if (this.tool === 'section' && this.pointA) this.a.onSectionPreview(null, null);
    if (this.tool === 'rift' || this.pendingRift) this.a.onRiftPreview(null, null);
    this.pointA = null;
    this.pendingRift = null;
  }

  _applyToolUi() {
    for (const btn of this.toolbar.querySelectorAll('[data-tool]')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.tool === this.tool));
    }
    this.viewport.dataset.tool = this.tool;
    this._renderHint();
  }

  _renderHint() {
    clearTimeout(this._hintTimer);
    const h = this.hint;
    let html = '';
    let tone = this.tool;
    if (this.tool === 'section') {
      html = this.pointA
        ? 'Click point <b>B</b> to draw the cross-section · <kbd>Esc</kbd> cancels'
        : '<b>Cross-section</b> · click point <b>A</b> on the globe';
    } else if (this.tool === 'rift') {
      if (this.pendingRift) {
        const name = this.pendingRift.plateName ? `the <b>${esc(this.pendingRift.plateName)}</b> plate` : 'this plate';
        html = `Split ${name} along this line?`;
        h.innerHTML = `<span class="hint-dot"></span><span class="hint-text">${html}</span>
          <span class="hint-actions"><button type="button" class="btn btn--small btn--warn" data-hint="confirm">Split plate <kbd>↵</kbd></button>
          <button type="button" class="btn btn--small btn--ghost" data-hint="cancel">Cancel</button></span>`;
        h.dataset.tone = 'rift';
        h.hidden = false;
        h.querySelector('[data-hint="confirm"]').addEventListener('click', () => this._confirmRift());
        h.querySelector('[data-hint="cancel"]').addEventListener('click', () => this.cancel());
        return;
      }
      html = this.pointA
        ? 'Click the second point · the plate under the midpoint splits along the great circle · <kbd>Esc</kbd> cancels'
        : '<b>Rift</b> · click the first point of the cut';
    } else if (this.tool === 'hotspot') {
      html = '<b>Hotspot</b> · click to add a mantle plume · <kbd>Shift</kbd>+click removes the nearest';
    } else {
      tone = 'inspect';
    }
    if (!html) {
      h.hidden = true;
      h.innerHTML = '';
      return;
    }
    h.innerHTML = `<span class="hint-dot"></span><span class="hint-text">${html}</span>`;
    h.dataset.tone = tone;
    h.hidden = false;
  }

  /** Briefly show a message in the hint pill (e.g. validation feedback). */
  flashHint(html, ms = 2600) {
    const h = this.hint;
    h.innerHTML = `<span class="hint-dot"></span><span class="hint-text">${html}</span>`;
    h.hidden = false;
    clearTimeout(this._hintTimer);
    this._hintTimer = setTimeout(() => this._renderHint(), ms);
  }

  // ------------------------------------------------------------------ pointer

  _onDown(e) {
    if (e.button !== 0 && e.pointerType === 'mouse') { this._down = null; return; }
    this._down = { x: e.clientX, y: e.clientY, t: performance.now(), shift: e.shiftKey, id: e.pointerId };
    this.a.onHoverEnd();
  }

  _onMove(e) {
    this._lastMove = e;
    if (this._down && e.pointerId === this._down.id) {
      const moved = Math.hypot(e.clientX - this._down.x, e.clientY - this._down.y);
      if (moved > CLICK_MAX_MOVE) this.a.onHoverEnd();
      return;
    }
    if (e.buttons) return;
    const hit = this.globe.pick(e.clientX, e.clientY);
    if (this.tool === 'inspect') {
      if (hit && e.pointerType !== 'touch') this.a.onHover(hit.cell, hit.point, e.clientX, e.clientY);
      else this.a.onHoverEnd();
      return;
    }
    if (this.pendingRift) return;
    if (this.tool === 'section' && this.pointA) {
      if (hit) this.a.onSectionPreview(this.pointA, hit.point);
    } else if (this.tool === 'rift' && this.pointA) {
      if (hit) this.a.onRiftPreview(this.pointA, hit.point);
    }
  }

  _onUp(e) {
    const d = this._down;
    this._down = null;
    if (!d || e.pointerId !== d.id) return;
    const moved = Math.hypot(e.clientX - d.x, e.clientY - d.y);
    if (moved > CLICK_MAX_MOVE || performance.now() - d.t > CLICK_MAX_MS) return;
    const hit = this.globe.pick(e.clientX, e.clientY);
    if (!hit) return;
    this._click(hit, e.shiftKey || d.shift, e);
  }

  _onLeave() {
    this.a.onHoverEnd();
  }

  _click(hit, shift, e) {
    switch (this.tool) {
      case 'inspect':
        this.a.onPin(hit.cell, hit.point);
        if (e.pointerType !== 'touch') this.a.onHover(hit.cell, hit.point, e.clientX, e.clientY);
        break;
      case 'section':
        if (!this.pointA) {
          this.pointA = hit.point;
          this.a.onSectionPreview(this.pointA, this.pointA);
        } else if (angleBetween(this.pointA, hit.point) < MIN_SEPARATION) {
          this.flashHint('Pick point <b>B</b> a little farther from A');
          return;
        } else {
          const a = this.pointA;
          this.pointA = null;
          this.a.onSection(a, hit.point);
        }
        this._renderHint();
        break;
      case 'rift':
        if (this.pendingRift) return;
        if (!this.pointA) {
          this.pointA = hit.point;
          this.a.onRiftPreview(this.pointA, this.pointA);
        } else if (angleBetween(this.pointA, hit.point) < MIN_SEPARATION * 2) {
          this.flashHint('Pick the second point farther away');
          return;
        } else {
          const a = this.pointA, b = hit.point;
          const info = this.a.riftTarget(a, b);
          if (!info) {
            this.flashHint('No plate under the midpoint of this line');
            return;
          }
          this.pendingRift = { a, b, plateId: info.id, plateName: info.name };
          this.a.onRiftPreview(a, b);
        }
        this._renderHint();
        break;
      case 'hotspot':
        if (shift) this.a.onRemoveHotspot(hit.point);
        else this.a.onAddHotspot(hit.point);
        break;
      default:
        break;
    }
  }

  _confirmRift() {
    const r = this.pendingRift;
    if (!r) return;
    this.pendingRift = null;
    this.pointA = null;
    this.a.onRiftPreview(null, null);
    this.a.onRift(r.a, r.b, r.plateId);
    this.setTool('inspect');
  }

  // ------------------------------------------------------------------ keyboard

  _toolbarKeys(e) {
    if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return;
    const btns = [...this.toolbar.querySelectorAll('button')];
    const i = btns.indexOf(document.activeElement);
    if (i < 0) return;
    e.preventDefault();
    btns[(i + (e.key === 'ArrowDown' ? 1 : btns.length - 1)) % btns.length].focus();
  }

  _onKey(e) {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    if (document.querySelector('dialog[open]')) return; // the help dialog handles its own keys
    const target = e.target;
    if (e.key === 'Escape') {
      if (isTypingTarget(target)) { target.blur(); return; }
      this.cancel();
      return;
    }
    if (isTypingTarget(target)) return;
    if (e.key === 'Enter' && this.pendingRift && !isActivatable(target)) {
      e.preventDefault();
      this._confirmRift();
      return;
    }
    if (e.key === ' ' || e.code === 'Space') {
      if (isActivatable(target)) return; // let the focused control handle Space natively
      e.preventDefault();
      this.a.onTogglePlay();
      return;
    }
    if (target === this.globe.canvas) {
      // keyboard navigation of the focused globe: arrows rotate, +/- zoom
      const step = e.shiftKey ? 30 : 10;
      const nav = { ArrowLeft: [0, -step], ArrowRight: [0, step], ArrowUp: [step, 0], ArrowDown: [-step, 0] }[e.key];
      if (nav) { e.preventDefault(); this.globe.nudge(nav[0], nav[1]); return; }
      if (e.key === '+' || e.key === '=') { e.preventDefault(); this.globe.zoomBy(0.8); return; }
      if (e.key === '-' || e.key === '_') { e.preventDefault(); this.globe.zoomBy(1.25); return; }
    }
    if (e.repeat && e.key !== '.') return;
    // '?' is Shift+'/' on most layouts; some synthetic events report the unshifted key.
    const k = e.key === '/' && e.shiftKey ? '?' : e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (k >= '1' && k <= '9') {
      const mode = VIEW_MODES[Number(k) - 1];
      if (mode) { e.preventDefault(); this.a.onViewMode(mode.id); }
      return;
    }
    switch (k) {
      case 'i': this.setTool('inspect'); break;
      case 'c': this.setTool('section'); break;
      case 'r': this.setTool('rift'); break;
      case 'h': this.setTool('hotspot'); break;
      case '.': e.preventDefault(); this.a.onStep(); break;
      case 'f': this.a.onFlyToSelection(); break;
      case '?': e.preventDefault(); this.a.onHelp(); break;
      default: return;
    }
  }
}
