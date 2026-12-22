// Statistics charts (SPEC §5.7, owner PANELS): small multiples of eight world statistics over
// simulation time, with the current value per chart and a hover crosshair synced across charts.
//
// Notes:
//  * At most 2000 samples are kept. When the buffer is full every other sample is dropped (the newest
//    is always kept) and from then on samples closer than the resulting spacing replace the newest
//    one instead of being appended, so the history stays evenly spread over the whole run.
//  * A sample with the same time as the newest one (e.g. a state posted on pause or after a
//    parameter change) refreshes the newest sample; an earlier time resets the charts (new world).
//  * Each chart is a single series with its own y-range (no dual axes). Plate count is drawn as a
//    step line because it changes discretely.
//  * A "Table" toggle shows the same values as a table (24 evenly spaced times, newest first), so no
//    value is reachable only by hovering.

const CAPACITY = 2000;
const MIN_FRAME_MS = 1000 / 12;
const TABLE_ROWS = 24;
const MINUS = '−';

/** The eight series. `get` reads a value from a stats object (SPEC §4.3); minSpan keeps flat series calm. */
const SERIES = [
  { label: 'Land area', unit: '%', digits: 1, minSpan: 2, floor: 0,
    describe: 'Share of the surface above sea level', get: (s) => s.landFraction * 100 },
  { label: 'Continental crust', unit: '%', digits: 1, minSpan: 2, floor: 0,
    describe: 'Share of the surface underlain by continental crust', get: (s) => s.continentalFraction * 100 },
  { label: 'Sea level', unit: 'm', digits: 0, minSpan: 40, signed: true,
    describe: 'Eustatic sea level relative to the initial sea level', get: (s) => s.seaLevel * 1000 },
  { label: 'Mean seafloor age', unit: 'Myr', digits: 1, minSpan: 4, floor: 0,
    describe: 'Area-weighted mean age of oceanic crust', get: (s) => s.meanOceanAge },
  { label: 'Plate count', unit: '', digits: 0, minSpan: 4, floor: 0, integer: true, stepped: true,
    describe: 'Number of plates', get: (s) => s.plateCount },
  { label: 'Largest landmass', unit: '%', digits: 1, minSpan: 5, floor: 0,
    describe: 'Largest connected continent, % of all continental crust', get: (s) => s.largestLandmassFraction * 100 },
  { label: 'Highest elevation', unit: 'm', digits: 0, minSpan: 400,
    describe: 'Highest point above sea level', get: (s) => s.maxElevation * 1000 },
  { label: 'Mean plate speed', unit: 'cm/yr', digits: 2, minSpan: 0.8, floor: 0,
    describe: 'Area-weighted RMS plate speed', get: (s) => s.meanSpeedCmYr },
];

const THEME_VARS = {
  text: ['--text', '#e2e8f0'],
  textDim: ['--text-dim', '#94a3b8'],
  textFaint: ['--text-faint', '#64748b'],
  border: ['--border', 'rgba(148,163,184,.16)'],
  accent: ['--accent', '#38bdf8'],
  panelSolid: ['--panel-solid', '#0d1321'],
  fontMono: ['--font-mono', 'ui-monospace, Consolas, monospace'],
};

// Plot insets inside each chart canvas (CSS px): room for the end dot and the time labels. The
// left inset grows to fit the y tick labels.
const INSET_RIGHT = 6, INSET_TOP = 7, INSET_BOTTOM = 15, GUTTER_GAP = 6;

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function readTheme(node) {
  const cs = getComputedStyle(node);
  const theme = {};
  for (const key of Object.keys(THEME_VARS)) {
    const [name, fallback] = THEME_VARS[key];
    theme[key] = cs.getPropertyValue(name).trim() || fallback;
  }
  return theme;
}

function niceStep(raw) {
  if (!(raw > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(raw));
  const f = raw / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
}

function formatNumber(v, digits, signed = false) {
  if (!Number.isFinite(v)) return '—';
  const scale = 10 ** digits;
  let r = Math.round(v * scale) / scale;
  if (r === 0) r = 0; // drop negative zero
  const text = digits > 0
    ? Math.abs(r).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
    : Math.abs(r).toLocaleString('en-US');
  const sign = r < 0 ? MINUS : signed && r > 0 ? '+' : '';
  return sign + text;
}

function formatTime(t) {
  return formatNumber(t, Math.abs(t) < 10 ? 1 : 0);
}

/**
 * Small multiples of the world statistics over simulation time.
 */
export class StatsCharts {
  /** @param {HTMLElement} container element to render into; the charts fill it. */
  constructor(container) {
    if (!container || typeof container.appendChild !== 'function') {
      throw new TypeError('StatsCharts needs a container element');
    }
    this._container = container;
    this._visible = true;
    this._destroyed = false;
    this._t = new Float64Array(CAPACITY);
    this._v = SERIES.map(() => new Float32Array(CAPACITY));
    this._n = 0;
    this._minSpacing = 0;
    this._hover = -1;
    this._dpr = clamp(window.devicePixelRatio || 1, 1, 3);
    this._raf = 0;
    this._dirty = true;
    this._urgent = false;
    this._lastFrame = -Infinity;
    this._spanText = '';
    this._tableMode = false;

    this._onFrame = this._onFrame.bind(this);
    this._onToggle = this._onToggle.bind(this);
    this._onPointerMove = this._onPointerMove.bind(this);
    this._onPointerLeave = this._onPointerLeave.bind(this);
    this._onDprChange = this._onDprChange.bind(this);

    this._buildDom();
    this._readTheme();
    this._ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const chart = this._charts[Number(entry.target.dataset.index)];
        if (chart) this._sizeChart(chart, entry.contentRect.width, entry.contentRect.height);
      }
      this._readTheme();
      if (this._visible) this._draw();
    });
    for (const chart of this._charts) this._ro.observe(chart.plot);
    this._watchDpr();
    this._syncText();
  }

  // --------------------------------------------------------------------------- public API

  /**
   * Append a statistics sample (SPEC §4.3 `stats`). Same time as the newest sample refreshes it;
   * an earlier time resets the charts first.
   */
  push(stats) {
    if (this._destroyed || !stats || typeof stats !== 'object') return;
    const t = Number(stats.time);
    if (!Number.isFinite(t)) return;
    let n = this._n;
    if (n > 0) {
      const newest = this._t[n - 1];
      if (t < newest - 1e-9) {
        this.reset();
        n = 0;
      } else if (t <= newest + 1e-9) {
        this._write(n - 1, t, stats);
        this._invalidate(false);
        return;
      }
    }
    if (n >= 2 && t - this._t[n - 2] < this._minSpacing) {
      this._write(n - 1, t, stats);
    } else {
      if (n === CAPACITY) n = this._decimate();
      this._write(n, t, stats);
      this._n = n + 1;
    }
    this._invalidate(false);
  }

  /** Drop all samples. */
  reset() {
    if (this._destroyed) return;
    this._n = 0;
    this._minSpacing = 0;
    this._hover = -1;
    this._invalidate(true);
  }

  /** Skip drawing while hidden; samples are still recorded. */
  setVisible(visible) {
    if (this._destroyed) return;
    const v = !!visible;
    if (v === this._visible) return;
    this._visible = v;
    if (v) this._invalidate(true);
    else {
      cancelAnimationFrame(this._raf);
      this._raf = 0;
      this._hover = -1;
    }
  }

  /** Remove the charts from the container and release observers and listeners. */
  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    cancelAnimationFrame(this._raf);
    this._ro.disconnect();
    if (this._mq) this._mq.removeEventListener('change', this._onDprChange);
    this._grid.removeEventListener('pointermove', this._onPointerMove);
    this._grid.removeEventListener('pointerdown', this._onPointerMove);
    this._grid.removeEventListener('pointerleave', this._onPointerLeave);
    this._toggle.removeEventListener('click', this._onToggle);
    this._root.remove();
    this._charts = [];
  }

  // --------------------------------------------------------------------------- data

  _write(i, t, stats) {
    this._t[i] = t;
    for (let k = 0; k < SERIES.length; k++) {
      let v;
      try { v = Number(SERIES[k].get(stats)); } catch { v = NaN; }
      this._v[k][i] = Number.isFinite(v) ? v : NaN;
    }
  }

  _copy(from, to) {
    this._t[to] = this._t[from];
    for (let k = 0; k < SERIES.length; k++) this._v[k][to] = this._v[k][from];
  }

  /** Halve the history (keeping the newest sample) and double the minimum sample spacing. */
  _decimate() {
    const n = this._n;
    let j = 0;
    for (let i = 0; i < n - 1; i += 2) this._copy(i, j++);
    this._copy(n - 1, j++);
    this._n = j;
    this._minSpacing = Math.max(this._minSpacing * 2, (this._t[j - 1] - this._t[0]) / (CAPACITY / 2));
    if (this._hover >= 0) this._hover = this._hover >= n - 1 ? j - 1 : this._hover >> 1;
    return j;
  }

  /** Index of the sample nearest to time t (binary search). */
  _nearestIndex(t) {
    const ts = this._t;
    let lo = 0, hi = this._n - 1;
    if (hi < 0) return -1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ts[mid] < t) lo = mid + 1; else hi = mid;
    }
    if (lo > 0 && t - ts[lo - 1] < ts[lo] - t) lo--;
    return lo;
  }

  // --------------------------------------------------------------------------- DOM

  _buildDom() {
    const root = el('div', 'charts');
    const head = el('div', 'charts-head');
    head.append(el('span', null, 'Simulation time'));
    this._span = el('span', 'charts-span', '—');
    this._hint = el('span', 'charts-hint', 'Hover a chart to compare values');
    this._toggle = el('button', 'charts-toggle', 'Table');
    this._toggle.type = 'button';
    this._toggle.title = 'Show the values as a table';
    this._toggle.setAttribute('aria-pressed', 'false');
    head.append(this._span, this._hint, this._toggle);
    const grid = el('div', 'charts-grid');
    this._charts = SERIES.map((series, index) => {
      const card = el('div', 'charts-card');
      card.title = series.describe;
      const cardHead = el('div', 'charts-card-head');
      const reading = el('span', 'charts-reading');
      const value = el('span', 'charts-value', '—');
      reading.append(value);
      if (series.unit) reading.append(el('span', 'charts-unit', series.unit));
      cardHead.append(el('span', 'charts-label', series.label), reading);
      const plot = el('div', 'charts-plot');
      plot.dataset.index = String(index);
      const canvas = el('canvas');
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', series.label);
      plot.append(canvas);
      card.append(cardHead, plot);
      grid.append(card);
      return {
        series, index, plot, canvas, value,
        ctx: canvas.getContext('2d'),
        w: 0, h: 0, x0: 0, x1: 0, valueText: '—', aria: '',
      };
    });
    this._empty = el('div', 'charts-empty', 'No samples yet. The charts fill in as the simulation runs.');
    root.append(head, grid, this._buildTable(), this._empty);
    this._root = root;
    this._grid = grid;
    this._container.append(root);
    grid.addEventListener('pointermove', this._onPointerMove);
    grid.addEventListener('pointerdown', this._onPointerMove);
    grid.addEventListener('pointerleave', this._onPointerLeave);
    this._toggle.addEventListener('click', this._onToggle);
  }

  /** Table view: the same series at up to TABLE_ROWS evenly spaced times, newest first. */
  _buildTable() {
    const wrap = el('div', 'charts-table-wrap');
    wrap.hidden = true;
    const table = el('table', 'charts-table');
    const caption = el('caption', null, 'World statistics over simulation time, newest first');
    const headRow = el('tr');
    headRow.append(el('th', null, 'Time (Myr)'));
    for (const s of SERIES) headRow.append(el('th', null, s.unit ? `${s.label} (${s.unit})` : s.label));
    for (const th of headRow.children) th.scope = 'col';
    const thead = el('thead');
    thead.append(headRow);
    const tbody = el('tbody');
    this._tableRows = [];
    for (let r = 0; r < TABLE_ROWS; r++) {
      const tr = el('tr');
      const cells = [];
      for (let k = 0; k <= SERIES.length; k++) {
        const td = el('td');
        tr.append(td);
        cells.push({ td, text: '' });
      }
      tbody.append(tr);
      this._tableRows.push({ tr, cells, shown: true });
    }
    table.append(caption, thead, tbody);
    wrap.append(table);
    this._tableWrap = wrap;
    return wrap;
  }

  _fillTable() {
    const n = this._n, rows = this._tableRows;
    const count = Math.min(rows.length, n);
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      const show = r < count;
      if (show !== row.shown) { row.shown = show; row.tr.hidden = !show; }
      if (!show) continue;
      const i = count === 1 ? n - 1 : Math.round((n - 1) * (1 - r / (count - 1)));
      this._setCell(row.cells[0], formatTime(this._t[i]));
      for (let k = 0; k < SERIES.length; k++) {
        const s = SERIES[k];
        this._setCell(row.cells[k + 1], formatNumber(this._v[k][i], s.digits, s.signed));
      }
    }
  }

  _setCell(cell, text) {
    if (cell.text === text) return;
    cell.text = text;
    cell.td.textContent = text;
  }

  _onToggle() {
    this._tableMode = !this._tableMode;
    this._toggle.setAttribute('aria-pressed', String(this._tableMode));
    this._toggle.textContent = this._tableMode ? 'Charts' : 'Table';
    this._toggle.title = this._tableMode ? 'Show the charts' : 'Show the values as a table';
    this._grid.hidden = this._tableMode;
    this._tableWrap.hidden = !this._tableMode;
    this._hint.hidden = this._tableMode;
    this._hover = -1;
    this._invalidate(true);
  }

  _readTheme() {
    this._theme = readTheme(this._root);
    this._axisFont = `500 9.5px ${this._theme.fontMono}`;
  }

  _sizeChart(chart, width, height) {
    const w = Math.max(0, Math.floor(width)), h = Math.max(0, Math.floor(height));
    if (w === chart.w && h === chart.h && chart.canvas.width === Math.max(1, Math.round(w * this._dpr))) return;
    chart.w = w;
    chart.h = h;
    chart.canvas.width = Math.max(1, Math.round(w * this._dpr));
    chart.canvas.height = Math.max(1, Math.round(h * this._dpr));
  }

  _watchDpr() {
    if (this._mq) this._mq.removeEventListener('change', this._onDprChange);
    this._mq = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    this._mq.addEventListener('change', this._onDprChange);
  }

  _onDprChange() {
    if (this._destroyed) return;
    this._watchDpr();
    this._dpr = clamp(window.devicePixelRatio || 1, 1, 3);
    for (const chart of this._charts) {
      const { w, h } = chart;
      chart.w = -1;
      this._sizeChart(chart, w, h);
    }
    this._invalidate(true);
  }

  // --------------------------------------------------------------------------- drawing

  _invalidate(urgent) {
    this._dirty = true;
    if (urgent) this._urgent = true;
    if (!this._visible || this._raf || this._destroyed) return;
    this._raf = requestAnimationFrame(this._onFrame);
  }

  _onFrame(now) {
    this._raf = 0;
    if (!this._dirty || !this._visible || this._destroyed) return;
    if (!this._urgent && now - this._lastFrame < MIN_FRAME_MS) {
      this._raf = requestAnimationFrame(this._onFrame);
      return;
    }
    this._lastFrame = now;
    this._draw();
  }

  _draw() {
    this._dirty = false;
    this._urgent = false;
    if (this._tableMode) this._fillTable();
    else for (const chart of this._charts) this._drawChart(chart);
    this._syncText();
  }

  /** Header texts: time span (or hovered time), current/hovered value per chart, empty state. */
  _syncText() {
    const n = this._n;
    const hover = this._hover >= 0 && this._hover < n ? this._hover : -1;
    const i = hover >= 0 ? hover : n - 1;
    let span;
    if (n === 0) span = '—';
    else if (hover >= 0) span = `t = ${formatTime(this._t[hover])} Myr`;
    else span = `${formatTime(this._t[0])} – ${formatTime(this._t[n - 1])} Myr`;
    if (span !== this._spanText) {
      this._spanText = span;
      this._span.textContent = span;
      this._span.classList.toggle('is-hover', hover >= 0);
    }
    for (const chart of this._charts) {
      const s = chart.series;
      const text = i >= 0 ? formatNumber(this._v[chart.index][i], s.digits, s.signed) : '—';
      if (text !== chart.valueText) {
        chart.valueText = text;
        chart.value.textContent = text;
        const aria = `${s.label}: ${text}${s.unit ? ` ${s.unit}` : ''}`;
        if (aria !== chart.aria) {
          chart.aria = aria;
          chart.canvas.setAttribute('aria-label', aria);
        }
      }
    }
    this._empty.hidden = n > 0;
  }

  _drawChart(chart) {
    const ctx = chart.ctx, w = chart.w, h = chart.h;
    if (!ctx || w < 4 || h < 4) return;
    ctx.setTransform(this._dpr, 0, 0, this._dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const n = this._n;
    const y0 = INSET_TOP, y1 = h - INSET_BOTTOM;
    if (n === 0 || w < 40 || y1 - y0 < 12) return;
    const s = chart.series, vals = this._v[chart.index], ts = this._t, t = this._theme;

    // y domain: data range widened to the series' minimum span, then snapped to round ticks.
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < n; i++) {
      const v = vals[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    if (!(lo <= hi)) { lo = 0; hi = s.minSpan; }
    if (hi - lo < s.minSpan) {
      const mid = (hi + lo) / 2;
      lo = mid - s.minSpan / 2;
      hi = mid + s.minSpan / 2;
      if (s.floor != null && lo < s.floor && (hi + lo) / 2 >= s.floor) { hi += s.floor - lo; lo = s.floor; }
    }
    let step = niceStep((hi - lo) / 2.5);
    if (s.integer) step = Math.max(1, Math.round(step));
    const dLo = Math.floor(lo / step + 1e-9) * step;
    const dHi = Math.max(dLo + step, Math.ceil(hi / step - 1e-9) * step);
    const ticks = Math.min(12, Math.round((dHi - dLo) / step));
    const decimals = Math.max(0, Math.min(3, -Math.floor(Math.log10(step) + 1e-9)));

    // Left gutter sized to the widest tick label, so labels never sit on the data.
    ctx.font = this._axisFont;
    let gutter = 0;
    for (let k = 0; k <= ticks; k++) {
      gutter = Math.max(gutter, ctx.measureText(formatNumber(dLo + k * step, decimals, s.signed)).width);
    }
    const x0 = Math.ceil(gutter) + GUTTER_GAP, x1 = w - INSET_RIGHT;
    chart.x0 = x0;
    chart.x1 = x1;
    if (x1 - x0 < 12) return;
    const ky = (y1 - y0) / (dHi - dLo);
    const tA = ts[0], tB = n > 1 ? ts[n - 1] : tA + 1;
    const kx = (x1 - x0) / (tB - tA);
    const single = n === 1;

    // Hairline gridlines at round values, labelled in the gutter.
    ctx.lineWidth = 1;
    ctx.strokeStyle = t.border;
    ctx.fillStyle = t.textFaint;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let k = 0; k <= ticks; k++) {
      const v = dLo + k * step;
      const y = Math.round(y1 - (v - dLo) * ky) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x0, y);
      ctx.lineTo(x1, y);
      ctx.stroke();
      ctx.fillText(formatNumber(v, decimals, s.signed), x0 - GUTTER_GAP + 2, y);
    }

    // Line (step line for discrete series), with gaps at missing values.
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.lineWidth = 2;
    ctx.strokeStyle = t.accent;
    ctx.beginPath();
    let open = false, prevY = 0;
    for (let i = 0; i < n; i++) {
      const v = vals[i];
      if (!Number.isFinite(v)) { open = false; continue; }
      const x = single ? (x0 + x1) / 2 : x0 + (ts[i] - tA) * kx;
      const y = y1 - (v - dLo) * ky;
      if (!open) { ctx.moveTo(x, y); open = true; } else if (s.stepped) { ctx.lineTo(x, prevY); ctx.lineTo(x, y); } else ctx.lineTo(x, y);
      prevY = y;
    }
    ctx.stroke();

    // Time labels.
    ctx.fillStyle = t.textFaint;
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    ctx.fillText(formatTime(tA), x0, h - 3);
    ctx.textAlign = 'right';
    ctx.fillText(`${formatTime(single ? tA : tB)} Myr`, x1 + INSET_RIGHT - 1, h - 3);

    // Newest value marker, then the hover crosshair.
    const last = n - 1;
    if (Number.isFinite(vals[last])) {
      const x = single ? (x0 + x1) / 2 : x0 + (ts[last] - tA) * kx;
      this._dot(ctx, x, y1 - (vals[last] - dLo) * ky);
    }
    const hi2 = this._hover;
    if (hi2 >= 0 && hi2 < n) {
      const x = Math.round(single ? (x0 + x1) / 2 : x0 + (ts[hi2] - tA) * kx) + 0.5;
      ctx.strokeStyle = t.textDim;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, y0 - 2);
      ctx.lineTo(x, y1);
      ctx.stroke();
      if (Number.isFinite(vals[hi2])) this._dot(ctx, x, y1 - (vals[hi2] - dLo) * ky);
    }
  }

  /** Marker: series-coloured dot with a 2 px ring in the surface colour. */
  _dot(ctx, x, y) {
    ctx.beginPath();
    ctx.arc(x, y, 5.5, 0, Math.PI * 2);
    ctx.fillStyle = this._theme.panelSolid;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(x, y, 3.5, 0, Math.PI * 2);
    ctx.fillStyle = this._theme.accent;
    ctx.fill();
  }

  // --------------------------------------------------------------------------- hover

  _onPointerMove(e) {
    const plot = e.target instanceof Element ? e.target.closest('.charts-plot') : null;
    if (!plot || this._n === 0) return;   // between cards: keep the current crosshair
    const chart = this._charts[Number(plot.dataset.index)];
    if (!chart || chart.w < 4) return;
    const r = plot.getBoundingClientRect();
    const x0 = chart.x0, x1 = chart.x1 > x0 ? chart.x1 : chart.w - INSET_RIGHT;
    const n = this._n;
    const tA = this._t[0], tB = n > 1 ? this._t[n - 1] : tA;
    const f = clamp((e.clientX - r.left - x0) / Math.max(1, x1 - x0), 0, 1);
    const i = this._nearestIndex(tA + f * (tB - tA));
    if (i !== this._hover) {
      this._hover = i;
      this._invalidate(true);
    }
  }

  _onPointerLeave() {
    if (this._hover < 0) return;
    this._hover = -1;
    this._invalidate(true);
  }
}
