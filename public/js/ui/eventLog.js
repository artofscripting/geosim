// Event log (SPEC §5.7, owner PANELS): simulation events, newest first, with filter chips.
//
// Notes:
//  * add() receives events oldest → newest (SPEC §4.3 order); rows are prepended so the newest is on
//    top. Only the last 300 events are kept. Events whose `id` was already added are ignored.
//  * Rows of events that carry a `pos` are buttons: click / Enter / Space calls onSelect(event).
//  * Messages are inserted as text (never HTML). Filtering toggles a CSS attribute, so switching
//    filters costs no re-render.
//  * While the reader is scrolled down, newly prepended rows do not move the rows in view.

const MAX_EVENTS = 300;

const FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'rift', label: 'Rifts' },
  { key: 'collision', label: 'Collisions' },
  { key: 'suture', label: 'Sutures' },
  { key: 'other', label: 'Other' },
];

const KIND_NAMES = {
  rift: 'Rift',
  suture: 'Suture',
  absorb: 'Microplate absorbed',
  'plate-death': 'Plate vanished',
  collision: 'Collision',
  supercontinent: 'Supercontinent',
  breakup: 'Supercontinent breakup',
  hotspot: 'Hotspot',
  info: 'Note',
};

// 16 × 16 stroke icons (static markup).
const ICON_PATHS = {
  rift: '<path d="M5.5 8.5H1.75M3.25 6.75 1.5 8.5l1.75 1.75M10.5 8.5h3.75M12.75 6.75l1.75 1.75-1.75 1.75"/><path d="M8 1.75 7.1 4.6l1.6 2.3-1.6 2.6 1.5 2.4-.9 2.35"/>',
  collision: '<path d="M1.5 11.5h3.25M3.25 9.75 5 11.5l-1.75 1.75M14.5 11.5h-3.25M12.75 9.75 11 11.5l1.75 1.75"/><path d="M4.75 7.5 8 2.5l3.25 5"/>',
  suture: '<path d="M8 1.75v12.5"/><path d="M5 4.25 11 5.75M5 7.25l6 1.5M5 10.25l6 1.5"/>',
  absorb: '<circle cx="10" cy="8" r="4.5"/><circle cx="3.25" cy="8" r="1.75" fill="currentColor" stroke="none"/>',
  'plate-death': '<circle cx="8" cy="8" r="6.25"/><path d="m5.75 5.75 4.5 4.5m0-4.5-4.5 4.5"/>',
  supercontinent: '<circle cx="8" cy="8" r="6.25"/><path d="M4.9 6.1c1.3-1.5 3.4-1.7 4.9-.6 1.3.9 1.5 2.7.4 4-1.1 1.3-3.2 1.7-4.6.7-1.3-.9-1.6-2.8-.7-4.1z" fill="currentColor" stroke="none"/>',
  breakup: '<path d="M6.75 1.9a6.25 6.25 0 0 0 0 12.2M9.25 1.9a6.25 6.25 0 0 1 0 12.2"/><path d="M8 1.75 7.2 5l1.6 3-1.6 3 .8 3.25"/>',
  hotspot: '<path d="M8 14.5c-2.6 0-4.4-1.8-4.4-4.3 0-2.8 2.3-3.9 2.8-6.9 1.6 1 2.4 2.6 2.4 3.9 1-.5 1.6-1.4 1.7-2.5 1.5 1.2 2.2 3.1 2.2 5.2 0 2.7-1.9 4.6-4.7 4.6z"/>',
  info: '<circle cx="8" cy="8" r="6.25"/><path d="M8 7.25v4M8 4.75v.1"/>',
  locate: '<circle cx="8" cy="8" r="3.75"/><path d="M8 1.5v2.75M8 11.75v2.75M1.5 8h2.75M11.75 8h2.75"/>',
};

const SVG_NS = 'http://www.w3.org/2000/svg';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

const groupOf = (kind) => (kind === 'rift' || kind === 'collision' || kind === 'suture' ? kind : 'other');

const isVec3 = (v) => v != null && v.length >= 3 && Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]);

/**
 * Scrolling list of simulation events with kind icons and filter chips.
 */
export class EventLog {
  /**
   * @param {HTMLElement} container element to render into; the log fills it.
   * @param {{onSelect?: (event: object) => void}} [options] called with an event that has a `pos`
   *   when its row is activated.
   */
  constructor(container, { onSelect = null } = {}) {
    if (!container || typeof container.appendChild !== 'function') {
      throw new TypeError('EventLog needs a container element');
    }
    this._container = container;
    this._onSelect = typeof onSelect === 'function' ? onSelect : null;
    this._destroyed = false;
    this._filter = 'all';
    this._counts = { all: 0, rift: 0, collision: 0, suture: 0, other: 0 };
    this._ids = new Set();
    this._eventOf = new WeakMap();
    this._icons = new Map();

    this._onClick = this._onClick.bind(this);
    this._onKeyDown = this._onKeyDown.bind(this);
    this._onChip = this._onChip.bind(this);
    this._onAnimationEnd = (e) => e.target.classList.remove('is-new');

    this._buildDom();
    this._syncChrome();
  }

  /**
   * Add events (array ordered oldest → newest, as posted by the worker; a single event also works).
   * @param {object[]|object} events
   */
  add(events) {
    if (this._destroyed || !events) return;
    const list = Array.isArray(events) ? events : [events];
    if (list.length === 0) return;
    const fragment = document.createDocumentFragment();
    let added = 0;
    for (let i = list.length - 1; i >= 0 && added < MAX_EVENTS; i--) {
      const event = list[i];
      if (!event || typeof event !== 'object') continue;
      if (event.id != null) {
        if (this._ids.has(event.id)) continue;
        this._ids.add(event.id);
      }
      fragment.append(this._makeRow(event));
      added++;
    }
    if (added === 0) return;
    const scroller = this._list;
    const keepView = scroller.scrollTop > 0;
    const before = keepView ? scroller.scrollHeight : 0;
    scroller.prepend(fragment);
    while (scroller.childElementCount > MAX_EVENTS) this._removeRow(scroller.lastElementChild);
    if (keepView) scroller.scrollTop += scroller.scrollHeight - before;
    this._syncChrome();
  }

  /** Remove all events. */
  clear() {
    if (this._destroyed) return;
    this._list.replaceChildren();
    this._ids.clear();
    for (const key of Object.keys(this._counts)) this._counts[key] = 0;
    this._list.scrollTop = 0;
    this._syncChrome();
  }

  /** Remove the log from its container and release listeners. */
  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this._list.removeEventListener('click', this._onClick);
    this._list.removeEventListener('keydown', this._onKeyDown);
    this._list.removeEventListener('animationend', this._onAnimationEnd);
    this._chips.removeEventListener('click', this._onChip);
    this._root.remove();
    this._ids.clear();
    this._onSelect = null;
  }

  // --------------------------------------------------------------------------- internals

  _buildDom() {
    const root = el('div', 'evlog');
    const chips = el('div', 'evlog-chips');
    chips.setAttribute('role', 'toolbar');
    chips.setAttribute('aria-label', 'Filter events');
    this._chipCounts = {};
    this._chipButtons = {};
    for (const f of FILTERS) {
      const button = el('button', 'evlog-chip');
      button.type = 'button';
      button.dataset.filter = f.key;
      button.setAttribute('aria-pressed', String(f.key === this._filter));
      const count = el('span', 'evlog-count', '0');
      button.append(f.label, count);
      chips.append(button);
      this._chipCounts[f.key] = count;
      this._chipButtons[f.key] = button;
    }
    const list = el('div', 'evlog-list');
    list.setAttribute('role', 'log');
    list.setAttribute('aria-live', 'off');
    list.setAttribute('aria-label', 'Simulation events, newest first');
    list.dataset.filter = this._filter;
    this._empty = el('p', 'evlog-empty');
    root.append(chips, list, this._empty);
    this._root = root;
    this._chips = chips;
    this._list = list;
    this._container.append(root);
    list.addEventListener('click', this._onClick);
    list.addEventListener('keydown', this._onKeyDown);
    list.addEventListener('animationend', this._onAnimationEnd);
    chips.addEventListener('click', this._onChip);
  }

  _icon(kind) {
    const key = ICON_PATHS[kind] ? kind : 'info';
    let template = this._icons.get(key);
    if (!template) {
      template = document.createElementNS(SVG_NS, 'svg');
      template.setAttribute('viewBox', '0 0 16 16');
      template.setAttribute('fill', 'none');
      template.setAttribute('stroke', 'currentColor');
      template.setAttribute('stroke-width', '1.5');
      template.setAttribute('stroke-linecap', 'round');
      template.setAttribute('stroke-linejoin', 'round');
      template.setAttribute('aria-hidden', 'true');
      template.innerHTML = ICON_PATHS[key];   // static, trusted markup
      this._icons.set(key, template);
    }
    return template.cloneNode(true);
  }

  _makeRow(event) {
    const kind = typeof event.kind === 'string' ? event.kind : 'info';
    const group = groupOf(kind);
    const row = el('div', 'evlog-row is-new');
    row.dataset.kind = kind;
    row.dataset.group = group;
    const icon = this._icon(kind);
    icon.classList.add('evlog-icon');
    const time = Number(event.time);
    const timeText = Number.isFinite(time) ? `t = ${time.toFixed(1)} Myr` : 't = —';
    const message = typeof event.message === 'string' && event.message ? event.message : (KIND_NAMES[kind] || kind);
    row.append(icon, el('span', 'evlog-time', timeText), el('span', 'evlog-msg', message));
    if (isVec3(event.pos)) {
      row.classList.add('is-clickable');
      row.tabIndex = 0;
      row.setAttribute('role', 'button');
      row.setAttribute('aria-label', `${KIND_NAMES[kind] || kind} at ${timeText}: ${message}. Show on globe`);
      row.title = 'Show on the globe';
      const go = this._icon('locate');
      go.classList.add('evlog-go');
      row.append(go);
    }
    this._eventOf.set(row, event);
    this._counts.all++;
    this._counts[group]++;
    return row;
  }

  _removeRow(row) {
    if (!row) return;
    const event = this._eventOf.get(row);
    if (event && event.id != null) this._ids.delete(event.id);
    const group = row.dataset.group;
    if (group && this._counts[group] > 0) this._counts[group]--;
    if (this._counts.all > 0) this._counts.all--;
    row.remove();
  }

  _syncChrome() {
    for (const f of FILTERS) {
      const text = String(this._counts[f.key]);
      const node = this._chipCounts[f.key];
      if (node.textContent !== text) node.textContent = text;
    }
    const visible = this._counts[this._filter];
    this._empty.hidden = visible > 0;
    if (visible === 0) {
      this._empty.textContent = this._counts.all === 0
        ? 'No events yet. Rifts, collisions and other milestones appear here as the simulation runs.'
        : `No ${FILTERS.find((f) => f.key === this._filter).label.toLowerCase()} in the last ${MAX_EVENTS} events.`;
    }
  }

  _select(row) {
    const event = row ? this._eventOf.get(row) : null;
    if (event && this._onSelect) this._onSelect(event);
  }

  _onClick(e) {
    const row = e.target instanceof Element ? e.target.closest('.evlog-row.is-clickable') : null;
    if (row) this._select(row);
  }

  _onKeyDown(e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const row = e.target instanceof Element ? e.target.closest('.evlog-row.is-clickable') : null;
    if (!row) return;
    e.preventDefault();
    this._select(row);
  }

  _onChip(e) {
    const button = e.target instanceof Element ? e.target.closest('.evlog-chip') : null;
    if (!button || button.dataset.filter === this._filter) return;
    this._filter = button.dataset.filter;
    this._list.dataset.filter = this._filter;
    for (const f of FILTERS) this._chipButtons[f.key].setAttribute('aria-pressed', String(f.key === this._filter));
    this._list.scrollTop = 0;
    this._syncChrome();
  }
}
