// Cell inspector (SPEC §5.6): a hover tooltip in the viewport and a pinned card in the right
// panel that refreshes with every applied state. Content: position, elevation relative to sea
// level, crust kind / thickness / age / felsic fraction, owning plate with its speed and
// direction, the nearest plate boundary with its type and rate, active processes, and the
// biome in Terrain mode.

import { crustKind } from '../sim/crust.js';
import { BOUNDARY } from '../sim/kinematics.js';
import { ACTIVITY_CHANNELS } from '../render/world.js';
import { biomeName } from '../render/colormaps.js';

const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
const TYPE_NAMES = { [BOUNDARY.CONVERGENT]: 'convergent', [BOUNDARY.DIVERGENT]: 'divergent', [BOUNDARY.TRANSFORM]: 'transform' };

const ICON_FLY = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="7.5"/><circle cx="12" cy="12" r="2"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3"/></svg>';
const ICON_CLOSE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg>';
const ICON_PIN = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="10.5" r="3"/><path d="M12 21s-6.5-5.6-6.5-10.5a6.5 6.5 0 0 1 13 0C18.5 15.4 12 21 12 21z"/></svg>';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function fmtLatLon(lat, lon) {
  const la = `${Math.abs(lat).toFixed(2)}° ${lat >= 0 ? 'N' : 'S'}`;
  const lo = `${Math.abs(lon).toFixed(2)}° ${lon >= 0 ? 'E' : 'W'}`;
  return `${la}, ${lo}`;
}

function fmtInt(n) {
  return Math.round(n).toLocaleString('en-US');
}

function fmtElevation(m) {
  const r = Math.round(m);
  if (r === 0) return '0 m';
  return `${r > 0 ? '+' : '−'}${fmtInt(Math.abs(r))} m`;
}

function fmtAge(age) {
  if (!Number.isFinite(age)) return '–';
  if (age >= 1000) return `${(age / 1000).toFixed(2)} Gyr`;
  return `${age < 10 ? age.toFixed(1) : fmtInt(age)} Myr`;
}

/**
 * Gather everything shown about a cell.
 * @param {import('../render/world.js').World} world
 * @param {number} cell
 * @param {{mode: string, colorizer?: import('../render/colormaps.js').Colorizer}} ctx
 */
export function describeCell(world, cell, ctx) {
  const lat = world.lat[cell], lon = world.lon[cell];
  const elevM = (world.elev[cell] - world.seaLevel) * 1000;
  const thick = world.thick[cell], felsic = world.felsic[cell], age = world.age[cell];
  const plateId = world.owner[cell];
  const plate = world.plate(plateId);
  const vel = world.cellVelocity(cell);
  const nb = world.nearestBoundary(cell);
  let boundary = null;
  if (nb) {
    const other = nb.plateA === plateId ? nb.plateB : nb.plateA;
    const type = TYPE_NAMES[nb.type] || 'transform';
    const rateCm = nb.type === BOUNDARY.TRANSFORM ? nb.tangentialRate / 10 : Math.abs(nb.normalRate) / 10;
    const verb = nb.type === BOUNDARY.CONVERGENT ? 'closing' : nb.type === BOUNDARY.DIVERGENT ? 'opening' : 'sliding';
    boundary = {
      type, rateCm, verb, distanceKm: nb.distanceKm,
      otherName: world.plate(other)?.name ?? null, otherColor: world.plateColor(other),
    };
  }
  const flags = world.activity[cell];
  const processes = [];
  ACTIVITY_CHANNELS.forEach((c, k) => {
    if (flags & c.flag || world.glow[k][cell] > 0.35) processes.push({ label: c.label, color: c.color });
  });
  const biome = ctx.mode === 'terrain' && ctx.colorizer ? biomeName(ctx.colorizer.biome[cell]) : null;
  return {
    cell, lat, lon, elevM, thick, felsic, age, kind: crustKind(thick, felsic),
    plate: plate ? { id: plate.id, name: plate.name, color: world.plateColor(plate.id) } : null,
    vel, boundary, processes, biome,
  };
}

function compass(az) {
  return COMPASS[Math.round(az / 22.5) % 16];
}

function plateLine(info) {
  if (!info.plate) return '<span class="dim">none</span>';
  return `<i class="swatch" style="background:${info.plate.color}"></i><span>${esc(info.plate.name)}</span>`;
}

function motionLine(info) {
  if (!info.vel) return '<span class="dim">–</span>';
  return `<span class="num">${info.vel.speedCmYr.toFixed(2)}</span><span class="dim">cm/yr toward</span><span>${compass(info.vel.azimuthDeg)}</span><span class="num dim">${Math.round(info.vel.azimuthDeg)}°</span>`;
}

function boundaryLine(info, long) {
  const b = info.boundary;
  if (!b) return '<span class="dim">none nearby</span>';
  const where = b.distanceKm < 1 ? 'here' : `${fmtInt(b.distanceKm)} km`;
  if (!long) {
    return `<span class="bnd-badge" data-type="${b.type}">${b.type}</span><span class="num">${b.rateCm.toFixed(1)}</span><span class="dim">cm/yr · ${where}</span>`;
  }
  const other = b.otherName ? `<i class="swatch" style="background:${b.otherColor}"></i><span>${esc(b.otherName)}</span>` : '';
  return `<span class="bnd-badge" data-type="${b.type}">${b.type}</span>${other}<span class="bnd-rate"><span class="num">${b.rateCm.toFixed(1)}</span> <span class="dim">cm/yr ${b.verb} · ${where}</span></span>`;
}

function processLine(info) {
  if (!info.processes.length) return '';
  return `<span class="proc-list">${info.processes.map((p) => `<span class="proc" style="--c:${p.color}"><i></i>${esc(p.label)}</span>`).join('')}</span>`;
}

export class Inspector {
  /**
   * @param {{tooltip: HTMLElement, card: HTMLElement, viewport: HTMLElement,
   *   onFlyTo?: (point:number[]) => void, onUnpin?: () => void}} opts
   */
  constructor({ tooltip, card, viewport, onFlyTo, onUnpin }) {
    this.tooltip = tooltip;
    this.card = card;
    this.viewport = viewport;
    this.onFlyTo = onFlyTo;
    this.onUnpin = onUnpin;
    this.world = null;
    this.ctx = { mode: 'terrain', colorizer: null };
    this.pinned = null;
    this._hover = null;
    this._hoverRaf = 0;
    this._renderEmpty();
  }

  /** World / colorizer / view mode used to describe cells. */
  setContext(world, colorizer, mode) {
    this.world = world;
    this.ctx = { mode, colorizer };
  }

  // ------------------------------------------------------------------ tooltip

  /** Show the tooltip for a cell at a client position (coalesced to one update per frame). */
  hover(cell, clientX, clientY) {
    this._hover = { cell, clientX, clientY };
    if (!this._hoverRaf) {
      this._hoverRaf = requestAnimationFrame(() => {
        this._hoverRaf = 0;
        if (this._hover) this._renderTooltip();
      });
    }
  }

  hideTooltip() {
    this._hover = null;
    this.tooltip.hidden = true;
  }

  _renderTooltip() {
    const { cell, clientX, clientY } = this._hover;
    const w = this.world;
    if (!w || !w.hasState || cell < 0 || cell >= w.count) { this.tooltip.hidden = true; return; }
    const info = describeCell(w, cell, this.ctx);
    const rows = [
      ['Crust', `<span>${esc(info.kind)}</span><span class="dim">·</span><span class="num">${Math.round(Math.min(1, Math.max(0, info.felsic)) * 100)}%</span><span class="dim">felsic</span>`],
      ['Thickness', `<span class="num">${info.thick.toFixed(1)}</span><span class="dim">km</span><span class="dim">· age</span><span class="num">${fmtAge(info.age)}</span>`],
      ['Plate', plateLine(info)],
      ['Motion', motionLine(info)],
      ['Boundary', boundaryLine(info, false)],
    ];
    if (info.biome) rows.push(['Biome', `<span>${esc(info.biome)}</span>`]);
    if (info.processes.length) rows.push(['Active', processLine(info)]);
    this.tooltip.innerHTML = `
      <div class="tt-head"><span class="tt-elev">${fmtElevation(info.elevM)}</span><span class="tt-coords">${fmtLatLon(info.lat, info.lon)}</span></div>
      <dl class="tt-grid">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>
      <div class="tt-foot">Click to pin</div>`;
    this.tooltip.hidden = false;
    this._placeTooltip(clientX, clientY);
  }

  _placeTooltip(clientX, clientY) {
    const vp = this.viewport.getBoundingClientRect();
    const tw = this.tooltip.offsetWidth, th = this.tooltip.offsetHeight;
    let x = clientX - vp.left + 18, y = clientY - vp.top + 18;
    if (x + tw > vp.width - 8) x = clientX - vp.left - tw - 18;
    if (y + th > vp.height - 8) y = clientY - vp.top - th - 18;
    x = Math.max(8, x); y = Math.max(8, y);
    this.tooltip.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  }

  // ------------------------------------------------------------------ pinned card

  /** Pin a cell (point = the clicked unit vector, kept for flying back). */
  pin(cell, point) {
    this.pinned = { cell, point: point ? [point[0], point[1], point[2]] : null };
    this._renderCardShell();
    this.refresh();
  }

  unpin() {
    this.pinned = null;
    this._renderEmpty();
  }

  /** Re-render the pinned card and the open tooltip for the latest state. */
  refresh() {
    if (this._hover && !this.tooltip.hidden) this._renderTooltip();
    if (!this.pinned || !this.world?.hasState) return;
    const { cell } = this.pinned;
    if (cell < 0 || cell >= this.world.count) { this.unpin(); return; }
    const info = describeCell(this.world, cell, this.ctx);
    const body = this.card.querySelector('.insp-dynamic');
    const coords = this.card.querySelector('.insp-coords');
    if (!body) return;
    const place = info.biome || (info.elevM >= 0 ? 'Land' : 'Ocean');
    coords.innerHTML = `<div class="insp-place">${esc(place)}</div><span title="Grid cell ${cell}">${fmtLatLon(info.lat, info.lon)}</span>`;
    const felsicPct = Math.min(1, Math.max(0, info.felsic)) * 100;
    const rows = [
      ['Plate', `${plateLine(info)}`],
      ['Motion', motionLine(info)],
      ['Boundary', boundaryLine(info, true)],
      ['Processes', info.processes.length ? processLine(info) : '<span class="dim">quiet</span>'],
    ];
    body.innerHTML = `
      <div class="insp-hero"><strong>${fmtElevation(info.elevM)}</strong><span>${info.elevM >= 0 ? 'above' : 'below'} sea level</span><span class="insp-kind">${esc(info.kind)}</span></div>
      <div class="insp-stats">
        <div><span>Thickness</span><b>${info.thick.toFixed(1)}<small>km</small></b></div>
        <div><span>Crust age</span><b>${fmtAge(info.age).replace(/ (Myr|Gyr)$/, '<small>$1</small>')}</b></div>
        <div><span>Felsic</span><b>${Math.round(felsicPct)}<small>%</small></b><i class="insp-felsic" title="Basaltic → felsic"><i style="left:${felsicPct.toFixed(1)}%"></i></i></div>
      </div>
      <dl class="insp-grid">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>`;
  }

  _renderCardShell() {
    this.card.innerHTML = `
      <div class="insp">
        <div class="insp-top">
          <div class="insp-coords"></div>
          <div class="insp-actions">
            <button type="button" class="icon-btn" data-act="fly" title="Fly to this location (F)">${ICON_FLY}<span class="sr-only">Fly to location</span></button>
            <button type="button" class="icon-btn" data-act="unpin" title="Unpin">${ICON_CLOSE}<span class="sr-only">Unpin</span></button>
          </div>
        </div>
        <div class="insp-dynamic"></div>
      </div>`;
    this.card.querySelector('[data-act="fly"]').addEventListener('click', () => {
      if (this.pinned?.point) this.onFlyTo?.(this.pinned.point);
    });
    this.card.querySelector('[data-act="unpin"]').addEventListener('click', () => {
      this.unpin();
      this.onUnpin?.();
    });
  }

  _renderEmpty() {
    this.card.innerHTML = `
      <div class="insp-empty">${ICON_PIN}<div><b>No location pinned.</b><br>Hover the globe for details; click with the Inspect tool <kbd>I</kbd> to pin a location here.</div></div>`;
  }
}
