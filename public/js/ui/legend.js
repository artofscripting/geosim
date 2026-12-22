// Viewport legend (SPEC §5.4): colour key of the active view mode plus the active overlays.
// Clicking the title collapses the legend to its header.

import { legendFor, VIEW_MODES } from '../render/colormaps.js';
import { BOUNDARY_COLORS } from '../render/overlays.js';
import { BOUNDARY } from '../sim/kinematics.js';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export class Legend {
  /** @param {HTMLElement} el the #legend container */
  constructor(el) {
    this.el = el;
    this.collapsed = false;
    this._auto = false;
    this._key = '';
    el.addEventListener('click', (e) => {
      if (e.target.closest('.lg-toggle')) this._setCollapsed(!this.collapsed);
    });
  }

  /**
   * Collapse when space becomes short and expand when it becomes available again. Only the
   * transitions act, so a manual toggle in between is respected.
   */
  setAutoCollapsed(on) {
    if (this._auto === !!on) return;
    this._auto = !!on;
    this._setCollapsed(this._auto);
  }

  _setCollapsed(collapsed) {
    this.collapsed = !!collapsed;
    this.el.classList.toggle('is-collapsed', this.collapsed);
    this.el.querySelector('.lg-toggle')?.setAttribute('aria-expanded', String(!this.collapsed));
  }

  /**
   * @param {string} mode view mode id
   * @param {{boundaries?: boolean, arrows?: boolean, hotspots?: boolean}} overlays visible overlays
   */
  render(mode, overlays = {}) {
    const key = `${mode}|${!!overlays.boundaries}|${!!overlays.arrows}|${!!overlays.hotspots}`;
    if (key === this._key) return;
    this._key = key;
    const lg = legendFor(mode);
    const meta = VIEW_MODES.find((m) => m.id === mode);
    const parts = [];
    parts.push(`<button type="button" class="lg-toggle" aria-expanded="${!this.collapsed}" title="Show or hide the legend">
      <span class="lg-title"><span>${esc(lg.title)}</span>${meta ? `<kbd>${meta.key}</kbd>` : ''}</span></button>`);
    parts.push('<div class="lg-body">');
    if (lg.subtitle) parts.push(`<div class="lg-sub">${esc(lg.subtitle)}</div>`);
    if (lg.items?.length) parts.push(this._items(lg.items, lg.singleColumn));
    if (lg.gradient) parts.push(this._gradient(lg.gradient));
    if (lg.note) parts.push(`<p class="lg-note">${esc(lg.note)}</p>`);
    const ov = [];
    if (overlays.boundaries) {
      ov.push({ label: 'Convergent', color: BOUNDARY_COLORS[BOUNDARY.CONVERGENT], line: true });
      ov.push({ label: 'Divergent', color: BOUNDARY_COLORS[BOUNDARY.DIVERGENT], line: true });
      ov.push({ label: 'Transform', color: BOUNDARY_COLORS[BOUNDARY.TRANSFORM], line: true });
    }
    if (overlays.arrows) ov.push({ label: 'Plate velocity', color: '#e2e8f0', arrow: true });
    if (overlays.hotspots) ov.push({ label: 'Hotspot', color: '#ff9a3c', glow: true });
    if (ov.length) parts.push(`<div class="lg-overlays">${this._items(ov)}</div>`);
    parts.push('</div>');
    this.el.innerHTML = parts.join('');
    this.el.classList.toggle('is-collapsed', this.collapsed);
  }

  _items(items, singleColumn = false) {
    return `<ul class="lg-items${singleColumn ? ' lg-items--single' : ''}">${items.map((it) => {
      let sw;
      if (it.line) sw = `<i class="lg-line" style="background:${it.color}"></i>`;
      else if (it.arrow) sw = '<svg class="lg-arrow" viewBox="0 0 16 10" aria-hidden="true"><path d="M1 5h10M8 1.5L12.5 5 8 8.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      else sw = `<i class="lg-sw${it.glow ? ' is-glow' : ''}" style="background:${it.color};color:${it.color}"></i>`;
      return `<li>${sw}<span>${esc(it.label)}</span></li>`;
    }).join('')}</ul>`;
  }

  _gradient(g) {
    const ticks = g.ticks.map((t) => `<span style="left:${(t.pos * 100).toFixed(2)}%">${esc(t.label)}</span>`).join('');
    return `<div class="lg-gradient"><div class="lg-bar" style="background:${g.css}"></div><div class="lg-ticks">${ticks}</div>${g.unit ? `<div class="lg-unit">${esc(g.unit)}</div>` : ''}</div>`;
  }
}
