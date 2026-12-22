// Plate table (SPEC §5.7, owner PANELS): one row per plate with colour swatch, name, kind badge,
// area, speed and age; sortable columns, selection highlight and hover callbacks.
//
// Notes:
//  * update() is cheap to call per state: rendering happens at most 4 times per second (trailing
//    updates are never lost), rows are keyed by plate id and patched in place, and the scroll
//    position is kept.
//  * Plate age is "Myr since `born`". The plate list alone does not carry the simulation time, so
//    update() accepts it as an optional third argument (pass state.time). Without it the column
//    shows the birth time instead ("Born"). Initial plates (born at or before t = 0) show "—".
//  * The plates array is never mutated (sorting uses an internal list).

const MIN_RENDER_MS = 250;

const COLUMNS = [
  { key: 'swatch', label: '', title: '' },
  { key: 'name', label: 'Plate', title: 'Plate name' },
  { key: 'kind', label: 'Kind', title: 'O oceanic · C continental · M mixed' },
  { key: 'area', label: 'Area %', title: 'Share of the Earth’s surface', numeric: true },
  { key: 'speed', label: 'cm/yr', title: 'Area-weighted RMS surface speed', numeric: true },
  { key: 'age', label: 'Age', title: 'Million years since the plate formed (— for initial plates)', numeric: true },
];

const KINDS = {
  oceanic: { letter: 'O', name: 'Oceanic', order: 2 },
  continental: { letter: 'C', name: 'Continental', order: 0 },
  mixed: { letter: 'M', name: 'Mixed', order: 1 },
};

const SORT_ARROW = '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M5 7.5 1.5 3h7z" fill="currentColor"/></svg>';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

const finite = (v) => (Number.isFinite(v) ? v : NaN);

function hueToHex(hue) {
  const h = ((hue % 1) + 1) % 1, s = 0.55, l = 0.55;
  const a = s * Math.min(l, 1 - l);
  const channel = (n) => {
    const k = (n + h * 12) % 12;
    const v = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(v * 255).toString(16).padStart(2, '0');
  };
  return `#${channel(0)}${channel(8)}${channel(4)}`;
}

/**
 * Sortable table of the current plates.
 */
export class PlateTable {
  /**
   * @param {HTMLElement} container element to render into; the table fills it and scrolls.
   * @param {{onSelect?: (plateId: number) => void, onHover?: (plateId: number|null) => void}} [options]
   */
  constructor(container, { onSelect = null, onHover = null } = {}) {
    if (!container || typeof container.appendChild !== 'function') {
      throw new TypeError('PlateTable needs a container element');
    }
    this._container = container;
    this._onSelect = typeof onSelect === 'function' ? onSelect : null;
    this._onHover = typeof onHover === 'function' ? onHover : null;
    this._destroyed = false;
    this._plates = [];
    this._colorFor = null;
    this._time = NaN;
    this._rows = new Map();     // id -> row record
    this._order = [];
    this._seen = new Set();
    this._selected = null;
    this._hoverId = null;
    this._sortKey = 'area';
    this._sortDir = -1;
    this._timer = 0;
    this._lastRender = -Infinity;
    this._ageMode = '';

    this._compare = this._compare.bind(this);
    this._render = this._render.bind(this);
    this._onClick = this._onClick.bind(this);
    this._onKeyDown = this._onKeyDown.bind(this);
    this._onOver = this._onOver.bind(this);
    this._onLeave = this._onLeave.bind(this);
    this._onSort = this._onSort.bind(this);

    this._buildDom();
    this._syncHeader();
    this._render();
    this._lastRender = -Infinity;   // the first real update renders at once
  }

  /**
   * Show the current plates (re-rendered at most 4 times per second).
   * @param {object[]} plates state.plates (SPEC §4.3)
   * @param {(id: number) => string} colorForPlate swatch colour per plate id ('#rrggbb')
   * @param {number} [time] current simulation time (Myr), used for the Age column
   */
  update(plates, colorForPlate, time) {
    if (this._destroyed) return;
    this._plates = Array.isArray(plates) ? plates : [];
    this._colorFor = typeof colorForPlate === 'function' ? colorForPlate : null;
    this._time = Number.isFinite(time) ? time : NaN;
    if (this._timer) return;
    const wait = MIN_RENDER_MS - (performance.now() - this._lastRender);
    if (wait <= 0) this._render();
    else this._timer = setTimeout(this._render, wait);
  }

  /** Highlight a plate's row (null clears the selection). */
  setSelected(plateId) {
    if (this._destroyed) return;
    this._selected = plateId == null ? null : plateId;
    for (const [id, row] of this._rows) this._paintSelection(row, id === this._selected);
    this._syncTabStop();
  }

  /** Remove the table from its container and release timers and listeners. */
  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    clearTimeout(this._timer);
    this._timer = 0;
    if (this._hoverId != null && this._onHover) this._onHover(null);
    this._tbody.removeEventListener('click', this._onClick);
    this._tbody.removeEventListener('keydown', this._onKeyDown);
    this._tbody.removeEventListener('mouseover', this._onOver);
    this._tbody.removeEventListener('mouseleave', this._onLeave);
    this._thead.removeEventListener('click', this._onSort);
    this._root.remove();
    this._rows.clear();
    this._plates = [];
    this._onSelect = null;
    this._onHover = null;
  }

  // --------------------------------------------------------------------------- DOM

  _buildDom() {
    const root = el('div', 'ptable');
    const scroll = el('div', 'ptable-scroll');
    const table = el('table', 'ptable-table');
    const thead = el('thead');
    const headRow = el('tr');
    this._headers = {};
    for (const col of COLUMNS) {
      const th = el('th');
      th.scope = 'col';
      if (col.numeric) th.classList.add('is-num');
      if (col.key === 'swatch') {
        th.setAttribute('aria-label', 'Colour');
      } else {
        const button = el('button', 'ptable-sort');
        button.type = 'button';
        button.dataset.key = col.key;
        button.title = `${col.title}. Click to sort.`;
        const label = el('span', null, col.label);
        button.append(label);
        button.insertAdjacentHTML('beforeend', SORT_ARROW);   // static markup
        th.append(button);
        this._headers[col.key] = { th, label };
      }
      headRow.append(th);
    }
    thead.append(headRow);
    const tbody = el('tbody');
    table.append(thead, tbody);
    scroll.append(table);
    this._empty = el('p', 'ptable-empty', 'No plates yet.');
    root.append(scroll, this._empty);
    this._root = root;
    this._scroll = scroll;
    this._thead = thead;
    this._tbody = tbody;
    this._container.append(root);
    tbody.addEventListener('click', this._onClick);
    tbody.addEventListener('keydown', this._onKeyDown);
    tbody.addEventListener('mouseover', this._onOver);
    tbody.addEventListener('mouseleave', this._onLeave);
    thead.addEventListener('click', this._onSort);
  }

  _makeRow(id) {
    const tr = el('tr');
    tr.dataset.id = String(id);
    tr.tabIndex = -1;
    const swatchCell = el('td', 'is-swatch');
    const swatch = el('span', 'ptable-swatch');
    swatchCell.append(swatch);
    const name = el('td', 'is-name');
    const kindCell = el('td');
    const kind = el('span', 'ptable-kind');
    kindCell.append(kind);
    const area = el('td', 'is-num');
    const speed = el('td', 'is-num');
    const age = el('td', 'is-num');
    tr.append(swatchCell, name, kindCell, area, speed, age);
    return {
      id, tr, swatch, name, kind, area, speed, age, plate: null,
      text: { color: '', name: '', kind: '', area: '', speed: '', age: '' },
      selected: false,
    };
  }

  _syncHeader() {
    for (const col of COLUMNS) {
      const header = this._headers[col.key];
      if (!header) continue;
      if (col.key === this._sortKey) header.th.setAttribute('aria-sort', this._sortDir > 0 ? 'ascending' : 'descending');
      else header.th.removeAttribute('aria-sort');
    }
    const mode = Number.isFinite(this._time) ? 'age' : 'born';
    if (mode !== this._ageMode) {
      this._ageMode = mode;
      const age = this._headers.age;
      age.label.textContent = mode === 'age' ? 'Age' : 'Born';
      age.th.querySelector('button').title = mode === 'age'
        ? 'Million years since the plate formed (— for initial plates). Click to sort.'
        : 'Simulation time (Myr) when the plate formed (— for initial plates). Click to sort.';
    }
  }

  // --------------------------------------------------------------------------- rendering

  _render() {
    clearTimeout(this._timer);
    this._timer = 0;
    if (this._destroyed) return;
    this._lastRender = performance.now();
    const scrollTop = this._scroll.scrollTop;
    const seen = this._seen, order = this._order;
    seen.clear();
    order.length = 0;
    for (const plate of this._plates) {
      if (!plate || !Number.isFinite(plate.id) || seen.has(plate.id)) continue;
      let row = this._rows.get(plate.id);
      if (!row) {
        row = this._makeRow(plate.id);
        this._rows.set(plate.id, row);
      }
      row.plate = plate;
      this._fillRow(row, plate);
      seen.add(plate.id);
      order.push(row);
    }
    for (const [id, row] of this._rows) {
      if (seen.has(id)) continue;
      row.tr.remove();
      this._rows.delete(id);
      if (this._hoverId === id) {
        this._hoverId = null;
        if (this._onHover) this._onHover(null);
      }
    }
    order.sort(this._compare);
    let node = this._tbody.firstElementChild;
    for (const row of order) {
      if (row.tr !== node) this._tbody.insertBefore(row.tr, node);
      else node = node.nextElementSibling;
    }
    this._syncHeader();
    this._syncTabStop();
    this._empty.hidden = order.length > 0;
    this._scroll.scrollTop = scrollTop;
  }

  _fillRow(row, plate) {
    const t = row.text;
    let color = '';
    if (this._colorFor) {
      try { color = this._colorFor(plate.id) || ''; } catch { color = ''; }
    }
    if (!color && Number.isFinite(plate.hue)) color = hueToHex(plate.hue);
    if (color !== t.color) { t.color = color; row.swatch.style.background = color || 'transparent'; }

    const name = typeof plate.name === 'string' && plate.name ? plate.name : `Plate ${plate.id}`;
    if (name !== t.name) { t.name = name; row.name.textContent = name; row.name.title = name; }

    const kind = KINDS[plate.kind] ? plate.kind : '';
    if (kind !== t.kind) {
      t.kind = kind;
      row.kind.textContent = kind ? KINDS[kind].letter : '?';
      row.kind.dataset.kind = kind || 'mixed';
      row.kind.title = kind ? KINDS[kind].name : 'Unknown';
    }

    const areaPct = finite(plate.area) * 100;
    const area = Number.isFinite(areaPct) ? areaPct.toFixed(areaPct < 0.1 ? 2 : 1) : '—';
    if (area !== t.area) { t.area = area; row.area.textContent = area; }

    const speedValue = finite(plate.speedCmYr);
    const speed = Number.isFinite(speedValue) ? speedValue.toFixed(1) : '—';
    if (speed !== t.speed) { t.speed = speed; row.speed.textContent = speed; }

    const value = this._ageValue(plate);
    const age = Number.isFinite(value) ? value.toFixed(value < 10 ? 1 : 0) : '—';
    if (age !== t.age) { t.age = age; row.age.textContent = age; }

    this._paintSelection(row, plate.id === this._selected);
  }

  /** Age (Myr since birth) or birth time when the simulation time is unknown; NaN for initial plates. */
  _ageValue(plate) {
    const born = finite(plate.born);
    if (!(born > 0)) return NaN;
    if (!Number.isFinite(this._time)) return born;
    return Math.max(0, this._time - born);
  }

  _paintSelection(row, selected) {
    if (row.selected === selected) return;
    row.selected = selected;
    row.tr.classList.toggle('is-selected', selected);
    if (selected) row.tr.setAttribute('aria-current', 'true');
    else row.tr.removeAttribute('aria-current');
  }

  /** Roving tab stop: the selected row, else the first row, is reachable with Tab. */
  _syncTabStop() {
    const first = this._tbody.firstElementChild;
    const selectedRow = this._selected != null ? this._rows.get(this._selected) : null;
    const stop = selectedRow ? selectedRow.tr : first;
    for (const row of this._rows.values()) row.tr.tabIndex = row.tr === stop ? 0 : -1;
  }

  _sortValue(plate, key) {
    switch (key) {
      case 'name': return typeof plate.name === 'string' ? plate.name : '';
      case 'kind': return KINDS[plate.kind] ? KINDS[plate.kind].order : 3;
      case 'area': return finite(plate.area);
      case 'speed': return finite(plate.speedCmYr);
      case 'age': {
        const v = this._ageValue(plate);
        // Initial plates are the oldest; without a clock they were born first.
        if (Number.isFinite(v)) return v;
        return Number.isFinite(this._time) ? Infinity : -Infinity;
      }
      default: return 0;
    }
  }

  _compare(ra, rb) {
    const a = this._sortValue(ra.plate, this._sortKey);
    const b = this._sortValue(rb.plate, this._sortKey);
    let d;
    if (typeof a === 'string' || typeof b === 'string') d = String(a).localeCompare(String(b));
    else if (Number.isNaN(a) || Number.isNaN(b)) d = Number.isNaN(a) ? (Number.isNaN(b) ? 0 : 1) : -1;
    else d = a === b ? 0 : a < b ? -1 : 1;
    if (Number.isNaN(a) !== Number.isNaN(b)) return d;   // missing values always last
    return d * this._sortDir || ra.id - rb.id;
  }

  // --------------------------------------------------------------------------- interaction

  _rowOf(target) {
    const tr = target instanceof Element ? target.closest('tr[data-id]') : null;
    return tr ? this._rows.get(Number(tr.dataset.id)) || null : null;
  }

  _choose(row) {
    if (!row) return;
    this.setSelected(row.id);
    if (this._onSelect) this._onSelect(row.id);
  }

  _onClick(e) {
    this._choose(this._rowOf(e.target));
  }

  _onKeyDown(e) {
    const row = this._rowOf(e.target);
    if (!row) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      this._choose(row);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next = e.key === 'ArrowDown' ? row.tr.nextElementSibling : row.tr.previousElementSibling;
      if (next) next.focus();
    }
  }

  _onOver(e) {
    const row = this._rowOf(e.target);
    const id = row ? row.id : null;
    if (id === this._hoverId) return;
    this._hoverId = id;
    if (this._onHover) this._onHover(id);
  }

  _onLeave() {
    if (this._hoverId == null) return;
    this._hoverId = null;
    if (this._onHover) this._onHover(null);
  }

  _onSort(e) {
    const button = e.target instanceof Element ? e.target.closest('.ptable-sort') : null;
    if (!button) return;
    const key = button.dataset.key;
    if (key === this._sortKey) this._sortDir = -this._sortDir;
    else {
      this._sortKey = key;
      this._sortDir = key === 'name' || key === 'kind' ? 1 : -1;
    }
    this._render();
  }
}
