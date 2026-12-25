// Margin Board — the endless whiteboard.
// Cards, sections and other boards sit at world coordinates; the view pans and zooms over them.
// Arrows connect any two things. Everything is undoable (Ctrl+Z) and saved as you go.
import { h, uid, clamp, throttleRAF, debounce } from '../util.js';
import { icon } from '../icons.js';
import { toast, popover, confirmDialog, promptDialog, closeMenu } from '../ui.js';
import * as kb from './store.js';
import { CardEditor, renderCardHTML } from './cardeditor.js';
import { highlightsOf, importPdfs, sourceLabel } from './reader.js';
import * as L from './layout.js';

export const CARD_COLORS = ['', 'red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'gray'];
export const EDGE_COLORS = { gray: '#8a8f9c', red: '#e5484d', orange: '#f76b15', green: '#30a46c', blue: '#3e63dd', purple: '#8e4ec6' };
const CARD_W = 300, SEC_W = 520, SEC_H = 340, BREF_W = 240, BREF_H = 96;
const isMac = /Mac|iPhone|iPad/.test(navigator.platform) || navigator.userAgent.includes('Mac');
const SVGNS = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs = {}) => { const e = document.createElementNS(SVGNS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); return e; };

let clipboard = null; // { items, edges } copied between boards

export class BoardView {
  constructor(ws, boardId) {
    this.ws = ws;
    this.id = boardId;
    this.els = new Map();     // item id -> element
    this.heights = new Map(); // item id -> measured height (auto-height cards)
    this.sel = new Set();     // selected item ids
    this.selEdge = null;
    this.undoStack = []; this.redoStack = [];
    this.touches = new Map();
    this.hand = false;
    const b = this.board;
    this.vx = b.view?.x ?? 0; this.vy = b.view?.y ?? 0; this.z = b.view?.z ?? 1;
    this.build();
    this.renderAll();
    this.unsubs = [
      kb.bus.on('card', id => this.onCardChange(id)),
      kb.bus.on('board', id => { if (id === this.id && !this.selfUpdate) this.onBoardChange(); else if (id !== this.id) this.refreshBoardRefs(id); }),
    ];
    this.saveView = debounce(() => kb.updateBoard(this.id, { view: { x: Math.round(this.vx), y: Math.round(this.vy), z: +this.z.toFixed(3) } }, { silent: true, touch: false }), 500);
    requestAnimationFrame(() => { if (!b.view || (b.view.x === 0 && b.view.y === 0 && b.items.length)) this.fit({ animate: false }); });
  }

  get board() { return kb.getBoard(this.id); }
  get items() { return this.board.items; }
  get edges() { return this.board.edges; }
  item(id) { return this.items.find(i => i.id === id); }

  // ---------- building ----------
  build() {
    this.world = h('div', { class: 'bv-world' });
    this.edgeSvg = svg('svg', { class: 'bv-edges', width: 1, height: 1 });
    this.defs = svg('defs');
    this.edgeSvg.append(this.defs);
    this.secLayer = h('div', { class: 'bv-layer secs' });
    this.itemLayer = h('div', { class: 'bv-layer items' });
    this.world.append(this.secLayer, this.edgeSvg, this.itemLayer);
    this.boxEl = h('div', { class: 'bv-box hidden' });
    this.tempSvg = svg('svg', { class: 'bv-temp' });
    this.selBar = h('div', { class: 'bv-selbar hidden' });
    this.toolbar = this.buildToolbar();
    this.empty = h('div', { class: 'bv-empty hidden' },
      h('div', { class: 'bv-empty-art', html: icon('layers', 40) }),
      h('h3', null, 'An empty board'),
      h('p', { class: 'muted' }, 'Double-click (or double-tap) anywhere to write a card. Drag cards in from the left, link them with arrows, and group them into sections.'),
      h('div', { class: 'btn-row', style: 'justify-content:center' },
        h('button', { class: 'btn primary', onclick: () => this.newCardAtCenter() }, h('span', { html: icon('plus', 16) }), 'New card'),
        h('button', { class: 'btn', onclick: () => this.addExisting() }, 'Add existing cards')));
    this.el = h('div', { class: 'bv', tabindex: '0' }, this.world, this.tempSvg, this.boxEl, this.empty, this.selBar, this.toolbar);
    this.applyView();
    this.bind();
    this.ro = new ResizeObserver(entries => {
      let changed = false;
      for (const en of entries) {
        const id = en.target.dataset.id;
        const hgt = en.target.offsetHeight;
        if (id && this.heights.get(id) !== hgt) { this.heights.set(id, hgt); changed = true; }
      }
      if (changed) { this.drawEdges(); this.placeSelBar(); }
    });
  }

  buildToolbar() {
    this.zoomLabel = h('button', { class: 'bv-zoom', title: 'Zoom to 100% (Ctrl+1)', onclick: () => this.zoomTo(1) }, '100%');
    this.handBtn = h('button', { class: 'icon-btn sm', title: 'Hand tool: drag to move around (H). Off: drag to select.', html: icon('hand', 18), onclick: () => this.setHand(!this.hand) });
    this.undoBtn = h('button', { class: 'icon-btn sm', title: 'Undo (Ctrl+Z)', html: icon('undo', 18), onclick: () => this.undo() });
    this.redoBtn = h('button', { class: 'icon-btn sm', title: 'Redo (Ctrl+Shift+Z)', html: icon('redo', 18), onclick: () => this.redo() });
    const bar = h('div', { class: 'bv-toolbar' },
      this.handBtn,
      h('span', { class: 'bv-tsep' }),
      h('button', { class: 'bv-tbtn', title: 'New card (N)', onclick: () => this.newCardAtCenter() }, h('span', { html: icon('plus', 16) }), h('span', null, 'Card')),
      h('button', { class: 'bv-tbtn', title: 'New section (S)', onclick: () => this.newSection() }, h('span', { html: icon('grid', 16) }), h('span', null, 'Section')),
      h('button', { class: 'bv-tbtn', title: 'New board inside this one (B)', onclick: () => this.newChildBoard() }, h('span', { html: icon('layers', 16) }), h('span', null, 'Board')),
      h('button', { class: 'bv-tbtn', title: 'Add cards you already have (A)', onclick: () => this.addExisting() }, h('span', { html: icon('insert', 16) }), h('span', null, 'Existing')),
      h('span', { class: 'bv-tsep' }),
      h('button', { class: 'icon-btn sm', title: 'Zoom out (Ctrl+−)', html: icon('zoomOut', 18), onclick: () => this.zoomBy(1 / 1.25) }),
      this.zoomLabel,
      h('button', { class: 'icon-btn sm', title: 'Zoom in (Ctrl+=)', html: icon('zoomIn', 18), onclick: () => this.zoomBy(1.25) }),
      h('button', { class: 'icon-btn sm', title: 'Fit everything (Ctrl+0)', html: icon('fit', 18), onclick: () => this.fit() }),
      h('span', { class: 'bv-tsep' }),
      this.undoBtn, this.redoBtn);
    bar.addEventListener('pointerdown', e => e.stopPropagation());
    return bar;
  }

  setHand(on) { this.hand = on; this.handBtn.classList.toggle('on', on); this.el.classList.toggle('hand', on); }

  renderAll() {
    for (const el of this.els.values()) { this.ro.unobserve(el); el.remove(); }
    this.els.clear();
    // sections first (largest first so small ones stay clickable on top)
    const secs = this.items.filter(i => i.type === 'section').sort((a, b) => b.w * b.h - a.w * a.h);
    for (const it of secs) this.renderItem(it);
    for (const it of this.items) if (it.type !== 'section') this.renderItem(it);
    this.drawEdges();
    this.updateEmpty();
    this.updateUndoUI();
  }

  updateEmpty() { this.empty.classList.toggle('hidden', this.items.length > 0); }

  renderItem(it) {
    const old = this.els.get(it.id);
    let el;
    if (it.type === 'card') el = this.cardEl(it);
    else if (it.type === 'section') el = this.sectionEl(it);
    else if (it.type === 'board') el = this.boardRefEl(it);
    else return;
    el.dataset.id = it.id;
    el.classList.toggle('sel', this.sel.has(it.id));
    for (const side of ['n', 'e', 's', 'w']) el.append(h('div', { class: `bv-dot d-${side}`, dataset: { side } }));
    this.position(el, it);
    if (old) { this.ro.unobserve(old); old.replaceWith(el); }
    else (it.type === 'section' ? this.secLayer : this.itemLayer).append(el);
    this.els.set(it.id, el);
    if (it.type === 'card' && !it.h) this.ro.observe(el);
    else this.heights.delete(it.id);
    return el;
  }

  cardEl(it) {
    const c = kb.getCard(it.ref);
    const el = h('div', { class: `bvi bv-card c-${c?.color || 'none'}` + (it.h ? ' fixed' : '') });
    if (!c) { el.append(h('div', { class: 'bv-card-inner missing' }, 'This card was deleted')); return el; }
    const inner = h('div', { class: 'bv-card-inner' });
    if (c.doc) {
      // a PDF: a document tile (double-click opens the reader)
      const n = highlightsOf(c.id).length;
      el.classList.add('bv-doc');
      inner.append(h('div', { class: 'bv-doc-row' }, h('div', { class: 'bv-doc-ic', html: icon('file', 22) }),
        h('div', { class: 'bv-doc-txt' }, h('div', { class: 'bv-card-title' }, kb.cardTitle(c)), h('div', { class: 'muted fine' }, `PDF · ${c.doc.pages || '?'} pages · ${n} highlight${n === 1 ? '' : 's'} · double-click to read`))));
    } else if (c.journal || c.title) inner.append(h('div', { class: 'bv-card-title' }, kb.cardTitle(c)));
    const tags = (c.tags || []).map(kb.getTag).filter(Boolean);
    if (tags.length) inner.append(h('div', { class: 'bv-card-tags' }, tags.map(t => h('span', { class: `kb-tag sm c-${t.color}` }, '#' + t.name))));
    const body = h('div', { class: 'bv-card-body kb-content' });
    renderCardHTML(body, c.html);
    if (!c.title && !c.html && !c.journal && !c.doc) body.append(h('p', { class: 'muted' }, 'Empty card'));
    inner.append(body);
    if (c.hl) {
      el.classList.add('bv-hlcard');
      el.style.setProperty('--hlc', `var(--kb-hl-${c.hl.color || 'yellow'})`);
      inner.append(h('button', { class: 'bv-src', title: 'Show it in the document', onclick: () => this.ws.go(`#/kb/r/${c.hl.doc}?h=${c.id}`) }, h('span', { html: icon('file', 13) }), sourceLabel(c)));
    }
    el.append(inner, h('div', { class: 'bv-rs-e', dataset: { rs: 'e' } }), h('div', { class: 'bv-rs-se', dataset: { rs: 'se' } }));
    return el;
  }

  sectionEl(it) {
    const title = h('div', { class: 'bv-sec-title' }, it.title || 'Section');
    return h('div', { class: `bvi bv-section c-${it.color || 'gray'}` }, h('div', { class: 'bv-sec-head' }, title), h('div', { class: 'bv-rs-se', dataset: { rs: 'se' } }));
  }

  boardRefEl(it) {
    const b = kb.getBoard(it.ref);
    const n = b ? b.items.filter(i => i.type === 'card').length : 0;
    return h('div', { class: 'bvi bv-bref' + (b ? '' : ' missing') },
      h('div', { class: 'bv-bref-ic', html: icon('layers', 22) }),
      h('div', { class: 'bv-bref-txt' }, h('div', { class: 'bv-bref-title' }, b ? b.title : 'Deleted board'), h('div', { class: 'muted fine' }, b ? `Board · ${n} card${n === 1 ? '' : 's'} · double-click to open` : '')));
  }

  position(el, it) {
    el.style.left = it.x + 'px'; el.style.top = it.y + 'px';
    el.style.width = (it.w || (it.type === 'board' ? BREF_W : CARD_W)) + 'px';
    if (it.type === 'section') el.style.height = it.h + 'px';
    else if (it.type === 'board') el.style.height = BREF_H + 'px';
    else el.style.height = it.h ? it.h + 'px' : '';
  }

  rect(it) {
    const w = it.w || (it.type === 'board' ? BREF_W : CARD_W);
    let hh = it.type === 'board' ? BREF_H : it.h;
    if (!hh) hh = this.heights.get(it.id) || this.els.get(it.id)?.offsetHeight || 80;
    return { x: it.x, y: it.y, w, h: hh };
  }

  // ---------- view ----------
  applyView() {
    this.world.style.transform = `translate(${this.vx}px, ${this.vy}px) scale(${this.z})`;
    this.el.style.setProperty('--z', this.z);
    this.el.style.backgroundPosition = `${this.vx}px ${this.vy}px`;
    let dots = 24 * this.z;
    while (dots < 16) dots *= 2; // zoomed far out: fewer dots, so the cards stand out
    this.el.style.backgroundSize = `${dots}px ${dots}px`;
    if (this.zoomLabel) this.zoomLabel.textContent = Math.round(this.z * 100) + '%';
    this.placeSelBar();
    this.saveView?.();
  }
  toWorld(cx, cy) { const r = this.el.getBoundingClientRect(); return { x: (cx - r.left - this.vx) / this.z, y: (cy - r.top - this.vy) / this.z }; }
  zoomAt(z, cx, cy) {
    z = clamp(z, 0.08, 3);
    const r = this.el.getBoundingClientRect();
    const px = cx - r.left, py = cy - r.top;
    this.vx = px - (px - this.vx) * (z / this.z);
    this.vy = py - (py - this.vy) * (z / this.z);
    this.z = z;
    this.applyView();
  }
  zoomBy(f) { const r = this.el.getBoundingClientRect(); this.zoomAt(this.z * f, r.left + r.width / 2, r.top + r.height / 2); }
  zoomTo(z) { const r = this.el.getBoundingClientRect(); this.zoomAt(z, r.left + r.width / 2, r.top + r.height / 2); }
  bounds(ids) {
    const list = ids ? this.items.filter(i => ids.includes(i.id)) : this.items;
    if (!list.length) return null;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const it of list) { const r = this.rect(it); x0 = Math.min(x0, r.x); y0 = Math.min(y0, r.y); x1 = Math.max(x1, r.x + r.w); y1 = Math.max(y1, r.y + r.h); }
    return { x0, y0, x1, y1 };
  }
  /** Fit-to-content (or to some items). */
  /** The part of the board you can see (a floating right panel covers the right edge). */
  vis() {
    const r = this.el.getBoundingClientRect();
    const cover = Math.min(r.width * 0.6, this.ws.coverRight?.() || 0);
    return { left: r.left, top: r.top, width: r.width - cover, height: r.height };
  }
  fit({ ids = null, animate = true, maxZ = 1 } = {}) {
    const b = this.bounds(ids);
    const r = this.vis();
    if (!r.width) return;
    if (!b) { this.vx = r.width / 2; this.vy = r.height / 3; this.z = 1; this.applyView(); return; }
    const pad = 80;
    const z = clamp(Math.min((r.width - pad * 2) / Math.max(1, b.x1 - b.x0), (r.height - pad * 2 - 60) / Math.max(1, b.y1 - b.y0), maxZ), 0.08, 3);
    const tx = r.width / 2 - ((b.x0 + b.x1) / 2) * z, ty = (r.height - 60) / 2 - ((b.y0 + b.y1) / 2) * z;
    this.animateTo(tx, ty, z, animate);
  }
  animateTo(tx, ty, tz, animate = true) {
    cancelAnimationFrame(this.anim);
    if (!animate) { this.vx = tx; this.vy = ty; this.z = tz; this.applyView(); return; }
    const sx = this.vx, sy = this.vy, sz = this.z, t0 = performance.now();
    const step = now => {
      const t = Math.min(1, (now - t0) / 260), e = 1 - Math.pow(1 - t, 3);
      this.vx = sx + (tx - sx) * e; this.vy = sy + (ty - sy) * e; this.z = sz + (tz - sz) * e;
      this.applyView();
      if (t < 1) this.anim = requestAnimationFrame(step);
    };
    this.anim = requestAnimationFrame(step);
  }
  /** Bring an item into view and select it (used by search, outline, links). */
  focusItem(id, { edit = false } = {}) {
    const it = this.item(id);
    if (!it) return;
    this.select([id]);
    const r = this.rect(it), vr = this.vis();
    const z = Math.max(this.z, 0.8);
    this.animateTo(vr.width / 2 - (r.x + r.w / 2) * z, vr.height / 2.4 - (r.y + Math.min(r.h, 300) / 2) * z, z);
    if (edit && it.type === 'card') setTimeout(() => this.editItem(id), 280);
  }
  focusRef(ref) { const it = this.items.find(i => i.ref === ref); if (it) this.focusItem(it.id); }

  // ---------- edges ----------
  drawEdges = throttleRAF(() => this.drawEdgesNow());
  drawEdgesNow(over = null) {
    for (const g of [...this.edgeSvg.querySelectorAll('g.bv-edge')]) g.remove();
    const rr = it => { const r = this.rect(it), o = over?.get(it.id); return o ? { ...r, x: o.x, y: o.y } : r; };
    const used = new Set();
    for (const e of this.edges) {
      const a = this.item(e.from), b = this.item(e.to);
      if (!a || !b) continue;
      const geo = edgePath(rr(a), rr(b), e.style || 'curve');
      const color = EDGE_COLORS[e.color] || EDGE_COLORS.gray;
      const head = e.head || 'end';
      const mk = this.marker(e.color || 'gray');
      used.add(e.color || 'gray');
      const g = svg('g', { class: 'bv-edge' + (this.selEdge === e.id ? ' sel' : ''), 'data-id': e.id });
      const hit = svg('path', { d: geo.d, class: 'bv-edge-hit' });
      const line = svg('path', { d: geo.d, class: 'bv-edge-line', stroke: color, 'stroke-dasharray': e.dash === 'dash' ? '8 6' : e.dash === 'dot' ? '1.5 5' : '' });
      if (head === 'end' || head === 'both') line.setAttribute('marker-end', `url(#${mk})`);
      if (head === 'both') line.setAttribute('marker-start', `url(#${mk})`);
      g.append(hit, line);
      if (e.label) {
        const t = svg('text', { x: geo.mid.x, y: geo.mid.y, class: 'bv-edge-label', 'text-anchor': 'middle', 'dominant-baseline': 'middle' });
        t.textContent = e.label;
        g.append(t);
      }
      this.edgeSvg.append(g);
    }
  }
  marker(color) {
    const id = `kbm-${this.id}-${color}`;
    if (!this.defs.querySelector('#' + CSS.escape(id))) {
      const m = svg('marker', { id, viewBox: '0 0 10 10', refX: 8.5, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse', markerUnits: 'strokeWidth' });
      m.append(svg('path', { d: 'M0,1 L9,5 L0,9 z', fill: EDGE_COLORS[color] || EDGE_COLORS.gray }));
      this.defs.append(m);
    }
    return id;
  }

  // ---------- changes (all go through here so undo works) ----------
  snapshot() { return JSON.stringify({ items: this.items, edges: this.edges }); }
  commit(mut, { record = true } = {}) {
    const before = this.snapshot();
    const items = structuredClone(this.items), edges = structuredClone(this.edges);
    mut(items, edges);
    if (record) { this.undoStack.push(before); if (this.undoStack.length > 200) this.undoStack.shift(); this.redoStack = []; }
    this.selfUpdate = true;
    try { kb.updateBoard(this.id, { items, edges }); } finally { this.selfUpdate = false; }
    this.updateUndoUI();
    this.updateEmpty();
  }
  restore(snap) {
    const { items, edges } = JSON.parse(snap);
    this.selfUpdate = true;
    try { kb.updateBoard(this.id, { items, edges }); } finally { this.selfUpdate = false; }
    this.sel = new Set([...this.sel].filter(id => items.some(i => i.id === id)));
    this.selEdge = null;
    this.renderAll();
    this.placeSelBar();
  }
  undo() { if (this.editing) return; const s = this.undoStack.pop(); if (!s) return; this.redoStack.push(this.snapshot()); this.restore(s); this.cleanupEmptyCards(); }
  redo() { if (this.editing) return; const s = this.redoStack.pop(); if (!s) return; this.undoStack.push(this.snapshot()); this.restore(s); }
  updateUndoUI() { if (this.undoBtn) { this.undoBtn.disabled = !this.undoStack.length; this.redoBtn.disabled = !this.redoStack.length; } }

  onBoardChange() {
    const b = this.board;
    if (!b) { this.ws.go('#/kb'); return; }
    if (this.editing && !b.items.some(i => i.id === this.editing.itemId)) this.stopEdit();
    this.renderAll();
  }
  onCardChange(id) {
    for (const it of this.items) {
      if (it.ref !== id || (this.editing && this.editing.itemId === it.id)) continue;
      this.renderItem(it);
    }
    if (this.items.some(i => i.ref === id)) this.drawEdges();
  }
  refreshBoardRefs(id) { for (const it of this.items) if (it.type === 'board' && it.ref === id) this.renderItem(it); }

  // ---------- creating things ----------
  center() { const r = this.vis(); return this.toWorld(r.left + r.width / 2, r.top + r.height / 2.4); }
  freeSpot(x, y, w = CARD_W, hgt = 120) {
    // nudge down until it does not sit on top of another card
    for (let i = 0; i < 40; i++) {
      const hit = this.items.some(it => it.type !== 'section' && (() => { const r = this.rect(it); return x < r.x + r.w && x + w > r.x && y < r.y + r.h && y + hgt > r.y; })());
      if (!hit) break;
      y += 40; x += 20;
    }
    return { x, y };
  }
  newCardAt(p, { edit = true, connectFrom = null } = {}) {
    if (this.editing) this.stopEdit();
    const c = kb.createCard({});
    const it = { id: uid('i'), type: 'card', ref: c.id, x: Math.round(p.x - CARD_W / 2), y: Math.round(p.y - 30), w: CARD_W, fresh: true };
    this.commit((items, edges) => {
      items.push(it);
      if (connectFrom) edges.push({ id: uid('e'), from: connectFrom, to: it.id, style: 'curve', head: 'end', color: 'gray', dash: 'solid' });
    });
    this.renderItem(it);
    this.drawEdges();
    this.select([it.id]);
    if (edit) this.editItem(it.id, { title: true });
    return it;
  }
  newCardAtCenter() { const c = this.center(); const p = this.freeSpot(c.x - CARD_W / 2, c.y - 40); this.newCardAt({ x: p.x + CARD_W / 2, y: p.y + 30 }); }
  newSection(at) {
    const ids = [...this.sel].filter(id => this.item(id)?.type !== 'section');
    if (ids.length) return this.groupIntoSection(ids);
    const c = at || this.center();
    const it = { id: uid('i'), type: 'section', title: 'New section', color: 'gray', x: Math.round(c.x - SEC_W / 2), y: Math.round(c.y - SEC_H / 2), w: SEC_W, h: SEC_H };
    this.commit(items => items.push(it));
    this.renderAll(); this.select([it.id]);
    this.renameSection(it.id);
  }
  groupIntoSection(ids) {
    const b = this.bounds(ids);
    const pad = 28, head = 40;
    const it = { id: uid('i'), type: 'section', title: 'New section', color: 'gray', x: Math.round(b.x0 - pad), y: Math.round(b.y0 - pad - head), w: Math.round(b.x1 - b.x0 + pad * 2), h: Math.round(b.y1 - b.y0 + pad * 2 + head) };
    this.commit(items => items.push(it));
    this.renderAll(); this.select([it.id]);
    this.renameSection(it.id);
  }
  newChildBoard(at) {
    const nb = kb.createBoard({ title: 'New board', parent: this.id });
    const c = at || this.center();
    const p = this.freeSpot(c.x - BREF_W / 2, c.y - BREF_H / 2, BREF_W, BREF_H);
    const it = { id: uid('i'), type: 'board', ref: nb.id, x: Math.round(p.x), y: Math.round(p.y), w: BREF_W };
    this.commit(items => items.push(it));
    this.renderItem(it); this.select([it.id]);
    promptDialog('Board name', 'New board', { title: 'Name the new board', ok: 'Save' }).then(n => { if (n) kb.updateBoard(nb.id, { title: n }); });
  }
  /** Put existing cards/boards here (from the library, the sidebar, search). */
  addRefs(refs, at) {
    let p = at || this.center();
    const added = [];
    const its = [];
    for (const r of refs) {
      if (r.type === 'board' && r.id === this.id) { toast('A board cannot contain itself.'); continue; }
      if (this.items.some(i => i.ref === r.id)) { added.push(this.items.find(i => i.ref === r.id).id); continue; }
      const w = r.type === 'board' ? BREF_W : CARD_W;
      const spot = this.freeSpot(p.x - w / 2, p.y - 30, w, r.type === 'board' ? BREF_H : 120);
      const it = { id: uid('i'), type: r.type === 'board' ? 'board' : 'card', ref: r.id, x: Math.round(spot.x), y: Math.round(spot.y), w };
      its.push(it); added.push(it.id);
      p = { x: p.x + 30, y: p.y + 30 };
    }
    if (its.length) { this.commit(items => items.push(...its)); for (const it of its) this.renderItem(it); this.drawEdges(); }
    if (added.length) this.select(added);
    if (added.length && !its.length) toast('Already on this board.');
    this.autoGrow(its.map(i => i.id));
  }
  dropRef(cx, cy, ref) { this.addRefs([ref], this.toWorld(cx, cy)); }
  addExisting() { this.ws.pickRefs({ title: 'Add existing cards to this board', multi: true, onPick: refs => this.addRefs(refs) }); }

  // ---------- selection ----------
  select(ids, { add = false } = {}) {
    if (!add) this.sel.clear();
    for (const id of ids) this.sel.add(id);
    this.selEdge = null;
    for (const [id, el] of this.els) el.classList.toggle('sel', this.sel.has(id));
    this.edgeSvg.querySelectorAll('g.bv-edge.sel').forEach(g => g.classList.remove('sel'));
    this.placeSelBar();
    this.ws.onBoardSelection?.(this);
  }
  selectEdge(id) {
    this.sel.clear();
    for (const el of this.els.values()) el.classList.remove('sel');
    this.selEdge = id;
    this.edgeSvg.querySelectorAll('g.bv-edge').forEach(g => g.classList.toggle('sel', g.dataset.id === id));
    this.placeSelBar();
  }
  selectedCardId() {
    if (this.sel.size !== 1) return null;
    const it = this.item([...this.sel][0]);
    return it?.type === 'card' ? it.ref : null;
  }

  placeSelBar() {
    const bar = this.selBar;
    if (!bar) return;
    if (this.editing || (!this.sel.size && !this.selEdge) || this.dragging) { bar.classList.add('hidden'); return; }
    bar.textContent = '';
    bar.classList.remove('hidden');
    let r;
    if (this.selEdge) {
      const e = this.edges.find(x => x.id === this.selEdge);
      if (!e) { bar.classList.add('hidden'); return; }
      this.edgeBar(bar, e);
      const g = this.edgeSvg.querySelector(`g.bv-edge[data-id="${CSS.escape(e.id)}"] .bv-edge-line`);
      r = g?.getBoundingClientRect();
    } else {
      const sel = [...this.sel].map(id => this.item(id)).filter(Boolean);
      if (!sel.length) { bar.classList.add('hidden'); return; }
      this.itemBar(bar, sel);
      const b = this.bounds(sel.map(i => i.id));
      const vr = this.el.getBoundingClientRect();
      r = { left: vr.left + this.vx + b.x0 * this.z, top: vr.top + this.vy + b.y0 * this.z, width: (b.x1 - b.x0) * this.z };
    }
    if (!r) { bar.classList.add('hidden'); return; }
    const vr = this.el.getBoundingClientRect();
    const w = bar.offsetWidth;
    bar.style.left = clamp(r.left - vr.left + r.width / 2 - w / 2, 8, vr.width - w - 8) + 'px';
    bar.style.top = Math.max(8, r.top - vr.top - bar.offsetHeight - 10) + 'px';
  }

  itemBar(bar, sel) {
    const btn = (ic, title, fn, label) => h('button', { class: 'bv-sb-btn', title, onclick: e => { e.stopPropagation(); fn(e.currentTarget); } }, ic ? h('span', { html: icon(ic, 16) }) : null, label ? h('span', null, label) : null);
    const cards = sel.filter(i => i.type === 'card');
    const secs = sel.filter(i => i.type === 'section');
    const brefs = sel.filter(i => i.type === 'board');
    if (cards.length || secs.length) {
      const colors = h('div', { class: 'bv-sb-colors' }, CARD_COLORS.map(c => h('button', { class: `bv-sw c-${c || 'none'}`, title: c || 'No colour', onclick: e => { e.stopPropagation(); this.setColor(c); } })));
      bar.append(colors, h('span', { class: 'bv-sb-sep' }));
    }
    if (cards.length === 1) bar.append(btn('edit', 'Edit here (Enter)', () => this.editItem(cards[0].id)), btn('columns', 'Open beside the board', () => this.ws.openCard(cards[0].ref, { side: true })));
    if (brefs.length === 1) bar.append(btn('chevronRight', 'Open board', () => this.ws.go(`#/kb/b/${brefs[0].ref}`), 'Open'));
    if (secs.length === 1) bar.append(btn('edit', 'Rename section', () => this.renameSection(secs[0].id)), btn('fit', 'Zoom to section', () => this.fit({ ids: [secs[0].id], maxZ: 1.2 })));
    if (sel.length === 1 && sel[0].type !== 'section' && this.edges.some(e => e.from === sel[0].id || e.to === sel[0].id)) bar.append(btn('share', 'Mind map: lay out everything connected to this, as a tree (M)', a => this.mindMapMenu(a, sel[0].id), 'Mind map'));
    if (sel.filter(i => i.type !== 'section').length > 1) bar.append(btn('columns', 'Arrange: tidy up, space out, align', a => this.arrangeMenu(a), 'Arrange'));
    if (sel.length > 1 || cards.length) bar.append(btn('grid', 'Group into a section (Ctrl+G)', () => this.groupIntoSection([...this.sel])));
    bar.append(btn('trash', secs.length && !cards.length ? 'Remove section (cards stay)' : 'Remove from this board (Delete)', () => this.removeSelected()));
    bar.append(btn('more', 'More', a => this.itemMenu(a, sel)));
  }

  itemMenu(anchor, sel) {
    const cards = sel.filter(i => i.type === 'card');
    const one = sel.length === 1 ? sel[0] : null;
    popover(anchor, [
      one?.type === 'card' ? { label: 'Open as a page', icon: 'file', onClick: () => this.ws.go(`#/kb/c/${one.ref}`) } : null,
      one?.type === 'card' ? { label: kb.isPinned(one.ref) ? 'Unpin' : 'Pin to sidebar', icon: 'star', onClick: () => kb.togglePin('card', one.ref) } : null,
      one?.type === 'board' ? { label: kb.isPinned(one.ref) ? 'Unpin' : 'Pin to sidebar', icon: 'star', onClick: () => kb.togglePin('board', one.ref) } : null,
      cards.length ? { label: 'Duplicate as new card' + (cards.length > 1 ? 's' : ''), icon: 'copy', hint: 'Ctrl+D', onClick: () => this.duplicate() } : null,
      one?.type === 'card' && one.h ? { label: 'Fit height to text', icon: 'fit', onClick: () => this.commit(items => { delete items.find(i => i.id === one.id).h; }) || this.renderAll() } : null,
      { label: 'Copy', icon: 'copy', hint: 'Ctrl+C', onClick: () => this.copy() },
      '-',
      cards.length ? { label: `Delete card${cards.length > 1 ? 's' : ''} everywhere…`, icon: 'trash', danger: true, onClick: () => this.deleteCardsEverywhere(cards.map(c => c.ref)) } : null,
    ].filter(Boolean));
  }

  edgeBar(bar, e) {
    const set = patch => { this.commit((items, edges) => Object.assign(edges.find(x => x.id === e.id), patch)); this.drawEdgesNow(); this.selectEdge(e.id); };
    const opt = (cur, val, label, title, fn) => h('button', { class: 'bv-sb-btn' + (cur === val ? ' on' : ''), title, onclick: ev => { ev.stopPropagation(); fn(val); } }, label);
    bar.append(
      opt(e.style || 'curve', 'curve', '⌒', 'Curved', v => set({ style: v })),
      opt(e.style || 'curve', 'straight', '╱', 'Straight', v => set({ style: v })),
      opt(e.style || 'curve', 'elbow', '┐', 'Right-angled', v => set({ style: v })),
      h('span', { class: 'bv-sb-sep' }),
      opt(e.dash || 'solid', 'solid', '━', 'Solid line', v => set({ dash: v })),
      opt(e.dash || 'solid', 'dash', '╍', 'Dashed line', v => set({ dash: v })),
      opt(e.dash || 'solid', 'dot', '┈', 'Dotted line', v => set({ dash: v })),
      h('span', { class: 'bv-sb-sep' }),
      opt(e.head || 'end', 'none', '—', 'No arrow head', v => set({ head: v })),
      opt(e.head || 'end', 'end', '→', 'Arrow at the end', v => set({ head: v })),
      opt(e.head || 'end', 'both', '↔', 'Arrows at both ends', v => set({ head: v })),
      h('button', { class: 'bv-sb-btn', title: 'Reverse direction', onclick: ev => { ev.stopPropagation(); set({ from: e.to, to: e.from }); } }, '⇄'),
      h('span', { class: 'bv-sb-sep' }),
      h('div', { class: 'bv-sb-colors' }, Object.entries(EDGE_COLORS).map(([k, v]) => h('button', { class: 'bv-sw' + ((e.color || 'gray') === k ? ' on' : ''), style: { background: v }, title: k, onclick: ev => { ev.stopPropagation(); set({ color: k }); } }))),
      h('span', { class: 'bv-sb-sep' }),
      h('button', { class: 'bv-sb-btn', title: 'Label (double-click the arrow)', onclick: ev => { ev.stopPropagation(); this.labelEdge(e.id); } }, h('span', { html: icon('text', 16) })),
      h('button', { class: 'bv-sb-btn', title: 'Delete arrow (Delete)', onclick: ev => { ev.stopPropagation(); this.removeSelected(); } }, h('span', { html: icon('trash', 16) })));
  }

  async labelEdge(id) {
    const e = this.edges.find(x => x.id === id);
    if (!e) return;
    const t = await promptDialog('Label', e.label || '', { title: 'Arrow label', ok: 'Save', placeholder: 'e.g. causes, supports, but…' });
    if (t == null) return;
    this.commit((items, edges) => { edges.find(x => x.id === id).label = t; });
    this.drawEdgesNow(); this.selectEdge(id);
  }

  async renameSection(id) {
    const it = this.item(id);
    if (!it) return;
    const t = await promptDialog('Section name', it.title || '', { title: 'Section', ok: 'Save' });
    if (t == null) return;
    this.commit(items => { items.find(i => i.id === id).title = t || 'Section'; });
    this.renderItem(this.item(id));
    this.placeSelBar();
  }

  setColor(color) {
    const sel = [...this.sel].map(id => this.item(id)).filter(Boolean);
    const secs = sel.filter(i => i.type === 'section');
    if (secs.length) { this.commit(items => { for (const s of secs) items.find(i => i.id === s.id).color = color || 'gray'; }); for (const s of secs) this.renderItem(this.item(s.id)); }
    for (const c of sel.filter(i => i.type === 'card')) kb.updateCard(c.ref, { color });
    this.select([...this.sel]);
  }

  removeSelected() {
    if (this.selEdge) { const id = this.selEdge; this.commit((items, edges) => { const i = edges.findIndex(e => e.id === id); if (i >= 0) edges.splice(i, 1); }); this.selEdge = null; this.drawEdgesNow(); this.placeSelBar(); return; }
    const ids = new Set(this.sel);
    if (!ids.size) return;
    const refs = this.items.filter(i => ids.has(i.id) && i.type === 'card').map(i => i.ref);
    this.commit((items, edges) => {
      for (let i = items.length - 1; i >= 0; i--) if (ids.has(items[i].id)) items.splice(i, 1);
      for (let i = edges.length - 1; i >= 0; i--) if (ids.has(edges[i].from) || ids.has(edges[i].to)) edges.splice(i, 1);
    });
    this.sel.clear();
    this.renderAll();
    this.placeSelBar();
    this.cleanupEmptyCards(refs);
    if (refs.length) toast(`Removed from this board. The card${refs.length > 1 ? 's are' : ' is'} still in your card library.`, { action: 'Undo', onAction: () => this.undo() });
  }

  async deleteCardsEverywhere(refs) {
    const onOther = refs.filter(r => kb.boardsWith(r).length > 1).length;
    if (!(await confirmDialog(`Delete ${refs.length > 1 ? refs.length + ' cards' : 'this card'} for good? ${onOther ? 'It is also removed from the other boards it is on. ' : ''}This cannot be undone.`, { ok: 'Delete', danger: true }))) return;
    for (const r of refs) kb.deleteCard(r);
    this.sel.clear();
    this.renderAll();
    this.placeSelBar();
  }

  /** Empty cards made by accident (double-click then nothing typed) don't stay in the library. */
  cleanupEmptyCards(refs = null) {
    const list = refs || kb.allCards().filter(c => !c.title && !c.html && !c.journal && !(c.tags || []).length).map(c => c.id);
    for (const r of list) {
      const c = kb.getCard(r);
      if (c && !c.title && !c.html && !c.journal && !(c.tags || []).length && !kb.boardsWith(r).length && Date.now() - c.createdAt < 36e5) kb.deleteCard(r);
    }
  }

  duplicate() {
    const sel = [...this.sel].map(id => this.item(id)).filter(i => i?.type === 'card');
    const its = sel.map(it => {
      const c = kb.getCard(it.ref);
      const n = kb.createCard({ title: c.title ? c.title + ' (copy)' : '', html: c.html, tags: c.tags, props: c.props, color: c.color });
      return { ...it, id: uid('i'), ref: n.id, x: it.x + 30, y: it.y + 30 };
    });
    if (!its.length) return;
    this.commit(items => items.push(...its));
    for (const it of its) this.renderItem(it);
    this.select(its.map(i => i.id));
  }

  copy({ cut = false } = {}) {
    const ids = new Set(this.sel);
    if (!ids.size) return;
    clipboard = { items: structuredClone(this.items.filter(i => ids.has(i.id))), edges: structuredClone(this.edges.filter(e => ids.has(e.from) && ids.has(e.to))) };
    if (cut) this.removeSelected(); else toast(`Copied ${ids.size} item${ids.size > 1 ? 's' : ''}. Paste on any board with Ctrl+V — cards stay linked, not duplicated.`);
  }
  paste(at) {
    if (!clipboard) return;
    const map = new Map();
    const b = (() => { let x0 = Infinity, y0 = Infinity; for (const it of clipboard.items) { x0 = Math.min(x0, it.x); y0 = Math.min(y0, it.y); } return { x0, y0 }; })();
    const p = at || this.center();
    const its = [];
    for (const it of clipboard.items) {
      if (it.type !== 'section' && this.items.some(i => i.ref === it.ref)) { map.set(it.id, this.items.find(i => i.ref === it.ref).id); continue; }
      if (it.type === 'board' && it.ref === this.id) continue;
      if (it.type === 'card' && !kb.getCard(it.ref)) continue;
      const n = { ...structuredClone(it), id: uid('i'), x: Math.round(it.x - b.x0 + p.x - 100), y: Math.round(it.y - b.y0 + p.y - 60) };
      map.set(it.id, n.id); its.push(n);
    }
    const eds = clipboard.edges.filter(e => map.has(e.from) && map.has(e.to)).map(e => ({ ...e, id: uid('e'), from: map.get(e.from), to: map.get(e.to) }));
    this.commit((items, edges) => { items.push(...its); edges.push(...eds); });
    this.renderAll();
    this.select(its.map(i => i.id));
  }

  // ---------- editing a card on the board ----------
  editItem(id, { title = false } = {}) {
    const it = this.item(id);
    if (!it || it.type !== 'card') return;
    const c = kb.getCard(it.ref);
    if (!c) return;
    if (this.editing) this.stopEdit();
    const el = this.els.get(id);
    el.classList.add('editing');
    const inner = el.querySelector('.bv-card-inner');
    const ed = new CardEditor(c, { ws: this.ws, compact: true, meta: true, onEscape: () => { this.stopEdit(); this.el.focus(); } });
    inner.replaceWith(ed.el);
    ed.el.classList.add('bv-card-inner');
    this.editing = { itemId: id, ed, fresh: !!it.fresh };
    this.select([id]);
    this.placeSelBar();
    setTimeout(() => (title || !c.title && !c.html ? ed.focusTitle() : ed.focus(true)), 20);
  }
  stopEdit() {
    const e = this.editing;
    if (!e) return;
    this.editing = null;
    e.ed.destroy();
    const it = this.item(e.itemId);
    if (it) {
      const c = kb.getCard(it.ref);
      if (e.fresh || it.fresh) {
        if (c && !c.title && !c.html && !(c.tags || []).length) {
          // nothing typed: forget the new card
          this.undoStack.pop();
          this.selfUpdate = true;
          try { kb.updateBoard(this.id, { items: this.items.filter(i => i.id !== it.id), edges: this.edges.filter(x => x.from !== it.id && x.to !== it.id) }); } finally { this.selfUpdate = false; }
          this.cleanupEmptyCards([it.ref]);
          this.sel.delete(it.id);
          this.renderAll(); this.placeSelBar();
          return;
        }
        this.selfUpdate = true;
        try { kb.updateBoard(this.id, { items: this.items.map(i => (i.id === it.id ? (({ fresh, ...rest }) => rest)(i) : i)) }, { silent: true }); } finally { this.selfUpdate = false; }
      }
      this.renderItem(this.item(e.itemId));
      this.drawEdges();
    }
    this.placeSelBar();
  }

  // ---------- auto-grow sections ----------
  /** A card dropped into a section makes the section grow to hold it. */
  autoGrow(ids) {
    const pad = 24;
    const secs = this.items.filter(i => i.type === 'section');
    if (!secs.length || !ids.length) return;
    const grow = new Map();
    for (const id of ids) {
      const it = this.item(id);
      if (!it || it.type === 'section') continue;
      const r = this.rect(it), cx = r.x + r.w / 2, cy = r.y + Math.min(r.h, 120) / 2;
      const home = secs.filter(s => cx > s.x && cx < s.x + s.w && cy > s.y && cy < s.y + s.h).sort((a, b) => a.w * a.h - b.w * b.h)[0];
      if (!home) continue;
      const g = grow.get(home.id) || { x0: home.x, y0: home.y, x1: home.x + home.w, y1: home.y + home.h };
      g.x0 = Math.min(g.x0, r.x - pad); g.y0 = Math.min(g.y0, r.y - pad - 36); g.x1 = Math.max(g.x1, r.x + r.w + pad); g.y1 = Math.max(g.y1, r.y + r.h + pad);
      grow.set(home.id, g);
    }
    const changed = [...grow].filter(([id, g]) => { const s = this.item(id); return g.x0 < s.x || g.y0 < s.y || g.x1 > s.x + s.w || g.y1 > s.y + s.h; });
    if (!changed.length) return;
    this.selfUpdate = true;
    try {
      kb.updateBoard(this.id, { items: this.items.map(i => { const g = grow.get(i.id); return g ? { ...i, x: Math.round(g.x0), y: Math.round(g.y0), w: Math.round(g.x1 - g.x0), h: Math.round(g.y1 - g.y0) } : i; }) });
    } finally { this.selfUpdate = false; }
    for (const [id] of changed) this.position(this.els.get(id), this.item(id));
    this.drawEdges();
  }
  /** Things inside a section (they move with it). */
  contents(sec) {
    return this.items.filter(i => {
      if (i.id === sec.id) return false;
      const r = this.rect(i);
      if (i.type === 'section' && i.w * i.h >= sec.w * sec.h) return false;
      const cx = r.x + r.w / 2, cy = r.y + Math.min(r.h, 120) / 2;
      return cx > sec.x && cx < sec.x + sec.w && cy > sec.y && cy < sec.y + sec.h;
    }).map(i => i.id);
  }

  // ---------- input ----------
  bind() {
    const el = this.el;
    el.addEventListener('pointerdown', e => this.onDown(e));
    el.addEventListener('pointermove', e => this.onMove(e));
    el.addEventListener('pointerup', e => this.onUp(e));
    el.addEventListener('pointercancel', e => this.onUp(e, true));
    el.addEventListener('wheel', e => this.onWheel(e), { passive: false });
    el.addEventListener('keydown', e => this.onKey(e));
    el.addEventListener('contextmenu', e => this.onContext(e));
    el.addEventListener('dblclick', e => e.preventDefault());
    // iPad: keep Safari from scrolling / zooming the page
    el.addEventListener('touchmove', e => { if (!e.target.closest('.kbe-body, .kbe-title')) e.preventDefault(); }, { passive: false });
    // drop files from the computer: each becomes a card with the file inside
    el.addEventListener('dragover', e => { if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault(); });
    el.addEventListener('drop', e => this.onFileDrop(e));
  }

  hitItem(target) { const el = target.closest?.('.bvi'); return el && this.els.get(el.dataset.id) === el ? this.item(el.dataset.id) : null; }
  /** Where an arrow being drawn would end: a card or board, or a section only by its title bar. */
  connectTarget(e) {
    const t = document.elementFromPoint(e.clientX, e.clientY) || this.el;
    const it = this.hitItem(t);
    if (it?.type === 'section' && !t.closest('.bv-sec-head')) return null;
    return it;
  }

  onDown(e) {
    if (e.target.closest('.bv-toolbar, .bv-selbar, .bv-src')) return;
    const editingEl = this.editing && this.els.get(this.editing.itemId);
    if (editingEl && editingEl.contains(e.target) && !e.target.closest('.bv-dot, [data-rs]')) return; // typing in the card
    if (this.editing) this.stopEdit();
    closeMenu();
    if (document.activeElement !== this.el && !e.target.closest('input,textarea,[contenteditable="true"]')) this.el.focus({ preventScroll: true });
    cancelAnimationFrame(this.anim);

    if (e.pointerType === 'touch') {
      this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.touches.size === 2) {
        this.act = null; // a pinch replaces whatever one finger started
        const [a, b] = [...this.touches.values()];
        this.pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, z: this.z, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
        return;
      }
      if (this.touches.size > 2) return;
    }
    if (e.button === 1 || (e.button === 0 && (this.hand || this.spaceDown) && e.pointerType !== 'touch')) return this.startPan(e);
    if (e.button === 2) return;
    try { this.el.setPointerCapture(e.pointerId); } catch { /* gone */ }

    const p = this.toWorld(e.clientX, e.clientY);
    const dot = e.target.closest('.bv-dot');
    const rs = e.target.closest('[data-rs]');
    const edgeG = e.target.closest?.('g.bv-edge');
    const it = this.hitItem(e.target);
    const base = { id: e.pointerId, sx: e.clientX, sy: e.clientY, p0: p, moved: false, pt: e.pointerType };

    if (dot && it) { this.act = { ...base, type: 'connect', from: it.id, side: dot.dataset.side }; return; }
    if (rs && it) { this.act = { ...base, type: 'resize', item: it.id, mode: rs.dataset.rs, orig: { ...this.rect(it) }, before: this.snapshot() }; return; }
    if (edgeG) { this.selectEdge(edgeG.dataset.id); this.act = { ...base, type: 'edge', edge: edgeG.dataset.id }; return; }
    if (it) {
      if (e.shiftKey || e.metaKey || e.ctrlKey) { if (this.sel.has(it.id)) { this.sel.delete(it.id); this.select([...this.sel]); } else this.select([it.id], { add: true }); }
      else if (!this.sel.has(it.id)) this.select([it.id]);
      this.act = { ...base, type: 'move', item: it.id };
      return;
    }
    // empty space
    if (e.pointerType === 'touch') return this.startPan(e);
    if (!e.shiftKey) this.select([]);
    this.act = { ...base, type: 'box', add: e.shiftKey };
  }

  startPan(e) {
    try { this.el.setPointerCapture(e.pointerId); } catch { /* gone */ }
    this.act = { type: 'pan', id: e.pointerId, x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, moved: false, pt: e.pointerType, empty: !this.hitItem(e.target) };
    this.el.classList.add('panning');
  }

  onMove(e) {
    if (this.touches.has(e.pointerId)) {
      this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.pinch && this.touches.size === 2) {
        const [a, b] = [...this.touches.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y), cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
        this.vx += cx - this.pinch.cx; this.vy += cy - this.pinch.cy;
        this.pinch.cx = cx; this.pinch.cy = cy;
        this.zoomAt(this.pinch.z * d / this.pinch.d, cx, cy);
        return;
      }
    }
    const a = this.act;
    if (!a || a.id !== e.pointerId) return;
    const dist = Math.hypot(e.clientX - a.sx, e.clientY - a.sy);
    if (!a.moved && dist < (a.pt === 'touch' ? 8 : 4)) return;
    a.moved = true;
    const p = this.toWorld(e.clientX, e.clientY);
    if (a.type === 'pan') { this.vx += e.clientX - a.x; this.vy += e.clientY - a.y; a.x = e.clientX; a.y = e.clientY; this.applyView(); return; }
    if (a.type === 'move') return this.dragMove(a, p);
    if (a.type === 'box') return this.drawBox(a, e);
    if (a.type === 'connect') return this.drawConnect(a, e, p);
    if (a.type === 'resize') return this.dragResize(a, p);
  }

  onUp(e, cancelled = false) {
    if (this.touches.has(e.pointerId)) {
      this.touches.delete(e.pointerId);
      if (this.touches.size < 2) this.pinch = null;
    }
    const a = this.act;
    if (!a || a.id !== e.pointerId) return;
    this.act = null;
    this.el.classList.remove('panning');
    try { this.el.releasePointerCapture(e.pointerId); } catch { /* gone */ }
    if (cancelled) { this.cancelAct(a); return; }
    if (a.type === 'move' && a.moved) this.endMove(a);
    else if (a.type === 'box' && a.moved) this.endBox(a, e);
    else if (a.type === 'connect') this.endConnect(a, e);
    else if (a.type === 'resize' && a.moved) this.endResize(a);
    if (!a.moved) this.onTap(e, a);
  }

  cancelAct(a) {
    if (a.type === 'move' && a.moved) { this.dragging = false; this.renderAll(); }
    this.boxEl.classList.add('hidden');
    this.tempSvg.textContent = '';
    this.placeSelBar();
  }

  /** Taps and double-taps (works the same with mouse, finger and Apple Pencil). */
  onTap(e, a) {
    const now = performance.now();
    const it = this.hitItem(e.target);
    const key = it ? it.id : a.edge ? 'edge:' + a.edge : 'empty';
    const last = this.lastTap;
    const dbl = last && now - last.t < 380 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 24 && last.key === key;
    this.lastTap = dbl ? null : { t: now, x: e.clientX, y: e.clientY, key };
    if (!dbl) {
      if (key === 'empty' && a.type === 'pan' && a.empty) this.select([]);
      return;
    }
    if (it?.type === 'card' && kb.getCard(it.ref)?.doc) this.ws.go(`#/kb/r/${it.ref}`);
    else if (it?.type === 'card') this.editItem(it.id);
    else if (it?.type === 'board') this.ws.go(`#/kb/b/${it.ref}`);
    else if (it?.type === 'section') { if (e.target.closest('.bv-sec-head')) this.renameSection(it.id); else this.newCardAt(this.toWorld(e.clientX, e.clientY)); }
    else if (a.edge) this.labelEdge(a.edge);
    else this.newCardAt(this.toWorld(e.clientX, e.clientY));
  }

  // moving
  dragMove(a, p) {
    if (!a.group) {
      // everything selected + whatever sits inside selected sections
      const ids = new Set(this.sel);
      for (const id of [...ids]) { const it = this.item(id); if (it?.type === 'section') for (const c of this.contents(it)) ids.add(c); }
      a.group = [...ids].map(id => this.item(id)).filter(Boolean).map(it => ({ id: it.id, x: it.x, y: it.y }));
      this.dragging = true;
      this.placeSelBar();
      for (const g of a.group) this.els.get(g.id)?.classList.add('dragging');
    }
    const dx = p.x - a.p0.x, dy = p.y - a.p0.y;
    for (const g of a.group) {
      const el = this.els.get(g.id);
      if (el) { el.style.left = g.x + dx + 'px'; el.style.top = g.y + dy + 'px'; }
    }
    a.dx = dx; a.dy = dy;
    // live arrows: draw with temporary positions
    this.withTemp(a.group, dx, dy, () => this.drawEdgesNow());
  }
  withTemp(group, dx, dy, fn) {
    const b = this.board, saved = b.items;
    const map = new Map(group.map(g => [g.id, g]));
    b.items = saved.map(i => (map.has(i.id) ? { ...i, x: map.get(i.id).x + dx, y: map.get(i.id).y + dy } : i));
    try { fn(); } finally { b.items = saved; }
  }
  endMove(a) {
    this.dragging = false;
    for (const g of a.group || []) this.els.get(g.id)?.classList.remove('dragging');
    if (!a.group) return;
    const map = new Map(a.group.map(g => [g.id, g]));
    this.commit(items => { for (const it of items) { const g = map.get(it.id); if (g) { it.x = Math.round(g.x + a.dx); it.y = Math.round(g.y + a.dy); } } });
    this.autoGrow(a.group.map(g => g.id));
    this.drawEdgesNow();
    this.placeSelBar();
  }

  // box selection
  drawBox(a, e) {
    const r = this.el.getBoundingClientRect();
    const x0 = Math.min(a.sx, e.clientX) - r.left, y0 = Math.min(a.sy, e.clientY) - r.top;
    Object.assign(this.boxEl.style, { left: x0 + 'px', top: y0 + 'px', width: Math.abs(e.clientX - a.sx) + 'px', height: Math.abs(e.clientY - a.sy) + 'px' });
    this.boxEl.classList.remove('hidden');
  }
  endBox(a, e) {
    this.boxEl.classList.add('hidden');
    const p1 = this.toWorld(e.clientX, e.clientY);
    const x0 = Math.min(a.p0.x, p1.x), y0 = Math.min(a.p0.y, p1.y), x1 = Math.max(a.p0.x, p1.x), y1 = Math.max(a.p0.y, p1.y);
    const ids = this.items.filter(it => {
      const r = this.rect(it);
      if (it.type === 'section') return r.x >= x0 && r.y >= y0 && r.x + r.w <= x1 && r.y + r.h <= y1; // sections only when fully inside
      return r.x < x1 && r.x + r.w > x0 && r.y < y1 && r.y + r.h > y0;
    }).map(i => i.id);
    this.select(a.add ? [...this.sel, ...ids] : ids);
  }

  // arrows
  drawConnect(a, e, p) {
    const from = this.item(a.from);
    const vr = this.el.getBoundingClientRect();
    const fr = this.rect(from);
    const target = this.connectTarget(e);
    const tr = target && target.id !== a.from ? this.rect(target) : { x: p.x, y: p.y, w: 0, h: 0 };
    const geo = edgePath(fr, tr, 'curve');
    this.tempSvg.innerHTML = '';
    const g = svg('g', { transform: `translate(${this.vx} ${this.vy}) scale(${this.z})` });
    g.append(svg('path', { d: geo.d, class: 'bv-edge-line temp' }));
    this.tempSvg.append(g);
    this.tempSvg.setAttribute('width', vr.width); this.tempSvg.setAttribute('height', vr.height);
    for (const el of this.els.values()) el.classList.toggle('drop-target', target && el.dataset.id === target.id && target.id !== a.from);
  }
  endConnect(a, e) {
    this.tempSvg.textContent = '';
    for (const el of this.els.values()) el.classList.remove('drop-target');
    if (!a.moved) return;
    const target = this.connectTarget(e);
    if (target && target.id !== a.from) {
      if (this.edges.some(x => (x.from === a.from && x.to === target.id))) { toast('Those are already connected.'); return; }
      const id = uid('e');
      this.commit((items, edges) => edges.push({ id, from: a.from, to: target.id, style: 'curve', head: 'end', color: 'gray', dash: 'solid' }));
      this.drawEdgesNow();
      this.selectEdge(id);
    } else if (!target) {
      // let go on empty space: a new card there, already connected
      this.newCardAt(this.toWorld(e.clientX, e.clientY), { connectFrom: a.from });
    }
  }

  // resizing
  dragResize(a, p) {
    const it = this.item(a.item);
    const el = this.els.get(a.item);
    const dx = p.x - a.p0.x, dy = p.y - a.p0.y;
    const minW = it.type === 'section' ? 200 : 180, minH = it.type === 'section' ? 120 : 80;
    a.w = Math.round(clamp(a.orig.w + dx, minW, 2400));
    el.style.width = a.w + 'px';
    if (a.mode === 'se') { a.h = Math.round(clamp(a.orig.h + dy, minH, 4000)); el.style.height = a.h + 'px'; if (it.type === 'card') el.classList.add('fixed'); }
    const tmp = { ...it, w: a.w, ...(a.h ? { h: a.h } : {}) };
    const b = this.board, saved = b.items;
    b.items = saved.map(i => (i.id === it.id ? tmp : i));
    try { this.drawEdgesNow(); } finally { b.items = saved; }
  }
  endResize(a) {
    this.commit(items => { const it = items.find(i => i.id === a.item); it.w = a.w; if (a.h) it.h = a.h; });
    this.renderItem(this.item(a.item));
    this.drawEdges();
    this.placeSelBar();
  }

  onWheel(e) {
    if (e.target.closest('.bv-toolbar, .bv-selbar')) return;
    const scrollable = e.target.closest('.bv-card.editing .kbe-body, .bv-card.fixed.editing');
    if (scrollable && !e.ctrlKey && scrollable.scrollHeight > scrollable.clientHeight) return;
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) {
      this.zoomAt(this.z * Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0025) * (Math.abs(e.deltaY) < 30 ? 2.5 : 1)), e.clientX, e.clientY);
    } else {
      const k = e.deltaMode === 1 ? 30 : 1;
      this.vx -= (e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX) * k;
      this.vy -= (e.shiftKey && !e.deltaX ? 0 : e.deltaY) * k;
      this.applyView();
    }
  }

  onContext(e) {
    if (e.target.closest('.bv-card.editing')) return;
    e.preventDefault();
    const it = this.hitItem(e.target);
    const p = this.toWorld(e.clientX, e.clientY);
    const anchor = h('div', { style: `position:fixed;left:${e.clientX}px;top:${e.clientY}px;width:1px;height:1px` });
    document.body.append(anchor);
    setTimeout(() => anchor.remove(), 4000);
    if (it) { if (!this.sel.has(it.id)) this.select([it.id]); return this.itemMenu(anchor, [...this.sel].map(id => this.item(id)).filter(Boolean)); }
    popover(anchor, [
      { label: 'New card here', icon: 'plus', hint: 'Double-click', onClick: () => this.newCardAt(p) },
      { label: 'New section here', icon: 'grid', onClick: () => this.newSection(p) },
      { label: 'New board here', icon: 'layers', onClick: () => this.newChildBoard(p) },
      { label: 'Add existing cards…', icon: 'insert', onClick: () => this.addExisting() },
      { label: 'Paste', icon: 'copy', hint: 'Ctrl+V', disabled: !clipboard, onClick: () => this.paste(p) },
      '-',
      { label: 'Fit everything', icon: 'fit', hint: 'Ctrl+0', onClick: () => this.fit() },
      { label: 'Select all', icon: 'check', hint: 'Ctrl+A', onClick: () => this.select(this.items.map(i => i.id)) },
      { label: 'Space out overlapping cards', icon: 'columns', disabled: this.items.length < 2, onClick: () => this.arrange('space', this.items.filter(i => i.type !== 'section').map(i => i.id)) },
    ], { align: 'start' });
  }

  async onFileDrop(e) {
    const files = [...(e.dataTransfer?.files || [])];
    if (!files.length) return;
    e.preventDefault();
    const p = this.toWorld(e.clientX, e.clientY);
    const { putAsset } = await import('../store.js');
    const its = [];
    let y = p.y;
    for (const f of files) {
      if (f.size > 200e6) { toast(`${f.name} is larger than 200 MB and was skipped.`); continue; }
      if (/pdf$/i.test(f.type) || /\.pdf$/i.test(f.name)) {
        // a PDF becomes a document you can read and highlight
        const [d] = await importPdfs([f]);
        if (d) { its.push({ id: uid('i'), type: 'card', ref: d.id, x: Math.round(p.x - CARD_W / 2), y: Math.round(y), w: CARD_W }); y += 120; }
        continue;
      }
      const kind = f.type.startsWith('image/') ? 'image' : f.type.startsWith('video/') ? 'video' : f.type.startsWith('audio/') ? 'audio' : 'file';
      const id = await putAsset(f, { name: f.name, type: f.type, kind: 'kb-' + kind });
      const name = f.name.replace(/"/g, '');
      const c = kb.createCard({ title: f.name.replace(/\.[^.]+$/, ''), html: `<figure data-kind="${kind}" data-asset="${id}" data-name="${name}"></figure>` });
      its.push({ id: uid('i'), type: 'card', ref: c.id, x: Math.round(p.x - CARD_W / 2), y: Math.round(y), w: CARD_W });
      y += 60;
    }
    if (!its.length) return;
    this.commit(items => items.push(...its));
    for (const it of its) this.renderItem(it);
    this.select(its.map(i => i.id));
    this.autoGrow(its.map(i => i.id));
  }

  onKey(e) {
    if (e.target.closest('.kbe, input, textarea, select')) return;
    const mod = isMac ? e.metaKey : e.ctrlKey;
    const k = e.key.toLowerCase();
    if (k === ' ' && !mod) { this.spaceDown = true; this.el.classList.add('hand'); e.preventDefault(); const up = ev => { if (ev.key === ' ') { this.spaceDown = false; this.el.classList.toggle('hand', this.hand); removeEventListener('keyup', up); } }; addEventListener('keyup', up); return; }
    if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? this.redo() : this.undo(); return; }
    if (mod && k === 'y') { e.preventDefault(); this.redo(); return; }
    if (mod && k === 'a') { e.preventDefault(); this.select(this.items.map(i => i.id)); return; }
    if (mod && k === 'g') { e.preventDefault(); if (this.sel.size) this.groupIntoSection([...this.sel]); return; }
    if (mod && k === 'd') { e.preventDefault(); this.duplicate(); return; }
    if (mod && k === 'c') { e.preventDefault(); this.copy(); return; }
    if (mod && k === 'x') { e.preventDefault(); this.copy({ cut: true }); return; }
    if (mod && k === 'v') { e.preventDefault(); this.paste(); return; }
    if (mod && k === '0') { e.preventDefault(); this.fit(); return; }
    if (mod && k === '1') { e.preventDefault(); this.zoomTo(1); return; }
    if (mod && (k === '=' || k === '+')) { e.preventDefault(); this.zoomBy(1.25); return; }
    if (mod && k === '-') { e.preventDefault(); this.zoomBy(0.8); return; }
    if (mod) return;
    if (k === 'delete' || k === 'backspace') { e.preventDefault(); this.removeSelected(); return; }
    if (k === 'escape') { this.select([]); return; }
    if (k === 'enter') {
      e.preventDefault();
      const id = [...this.sel][0], it = id && this.item(id);
      if (it?.type === 'card') this.editItem(it.id);
      else if (it?.type === 'board') this.ws.go(`#/kb/b/${it.ref}`);
      else if (it?.type === 'section') this.renameSection(it.id);
      return;
    }
    if (k === 'n') { e.preventDefault(); this.newCardAtCenter(); return; }
    if (k === 's') { e.preventDefault(); this.newSection(); return; }
    if (k === 'b') { e.preventDefault(); this.newChildBoard(); return; }
    if (k === 'a') { e.preventDefault(); this.addExisting(); return; }
    if (k === 'h') { e.preventDefault(); this.setHand(!this.hand); return; }
    if (k === 'tab' && this.sel.size === 1) { e.preventDefault(); this.addChild([...this.sel][0], e.shiftKey); return; }
    if (k === 'm' && this.sel.size === 1) { e.preventDefault(); this.mindMap([...this.sel][0], kb.kvGet('mindDir', 'right')); return; }
    if (k === 'f' && this.sel.size) { e.preventDefault(); this.fit({ ids: [...this.sel], maxZ: 1.2 }); return; }
    if (k.startsWith('arrow')) {
      e.preventDefault();
      const dir = { arrowleft: [-1, 0], arrowright: [1, 0], arrowup: [0, -1], arrowdown: [0, 1] }[k];
      if (e.altKey && this.sel.size) { // nudge
        const ids = new Set(this.sel), step = e.shiftKey ? 50 : 10;
        this.commit(items => { for (const it of items) if (ids.has(it.id)) { it.x += dir[0] * step; it.y += dir[1] * step; } });
        for (const id of ids) this.position(this.els.get(id), this.item(id));
        this.drawEdges(); this.placeSelBar();
        return;
      }
      this.navigate(dir);
    }
  }

  // ---------- automatic layouts ----------
  rectsMap(ids) { const m = new Map(); for (const id of ids) { const it = this.item(id); if (it) m.set(id, this.rect(it)); } return m; }
  /** Move items to new spots as one undoable step, with a short glide so you can follow what moved. */
  applyPositions(pos, { msg } = {}) {
    if (!pos?.size) { toast('Nothing needed to move.'); return; }
    const from = new Map([...pos.keys()].map(id => { const it = this.item(id); return [id, { x: it.x, y: it.y }]; }));
    // sections move together with whatever sits inside them
    this.commit(items => { for (const it of items) { const p = pos.get(it.id); if (p) { it.x = p.x; it.y = p.y; } } });
    const t0 = performance.now(), D = 260;
    const step = now => {
      const k = Math.min(1, (now - t0) / D), e = 1 - Math.pow(1 - k, 3);
      for (const [id, p] of pos) {
        const it = this.item(id), f = from.get(id), el = this.els.get(id);
        if (!it || !el) continue;
        el.style.left = f.x + (p.x - f.x) * e + 'px'; el.style.top = f.y + (p.y - f.y) * e + 'px';
      }
      this.drawEdgesNow(new Map([...pos].map(([id, p]) => { const f = from.get(id); return [id, { x: f.x + (p.x - f.x) * e, y: f.y + (p.y - f.y) * e }]; })));
      if (k < 1 && this.el.isConnected) requestAnimationFrame(step);
      else { for (const id of pos.keys()) { const it = this.item(id); if (it) this.position(this.els.get(id), it); } this.drawEdges(); this.placeSelBar(); }
    };
    requestAnimationFrame(step);
    if (msg) toast(msg, { action: 'Undo', onAction: () => this.undo() });
  }
  mindMapMenu(anchor, id) {
    const cur = kb.kvGet('mindDir', 'right');
    popover(anchor, [
      { header: 'Lay out as a mind map' },
      { label: 'Grow to the right', icon: 'chevronRight', checked: cur === 'right', onClick: () => this.mindMap(id, 'right') },
      { label: 'Grow on both sides', icon: 'columns', checked: cur === 'both', onClick: () => this.mindMap(id, 'both') },
      { label: 'Grow downwards (tree)', icon: 'chevronDown', checked: cur === 'down', onClick: () => this.mindMap(id, 'down') },
      '-',
      { label: 'Add a branch', icon: 'plus', hint: 'Tab', onClick: () => this.addChild(id) },
    ]);
  }
  mindMap(rootId, dir = 'right') {
    kb.kvSet('mindDir', dir);
    const ids = this.items.filter(i => i.type !== 'section').map(i => i.id);
    const rects = this.rectsMap(ids);
    const pos = L.mindMap(rootId, rects, this.edges, { dir });
    if (!pos) { toast('Connect cards to this one with arrows first (drag from the dot on its edge).'); return; }
    // whatever is not part of the tree makes room for it
    const next = new Map(rects);
    for (const [id, p] of pos) next.set(id, { ...rects.get(id), ...p });
    const room = L.spaceOut(ids, next, { fixed: new Set(pos.keys()) });
    for (const [id, p] of room) pos.set(id, p);
    for (const [id, p] of [...pos]) { const r = rects.get(id); if (r.x === p.x && r.y === p.y) pos.delete(id); }
    this.applyPositions(pos, { msg: 'Laid out as a mind map.' });
    if (pos.size) setTimeout(() => this.fit({ ids: [rootId, ...pos.keys()], maxZ: 1 }), 300);
  }
  arrangeMenu(anchor) {
    const ids = [...this.sel].filter(id => this.item(id)?.type !== 'section');
    popover(anchor, [
      { label: 'Tidy up (neat grid)', icon: 'grid', onClick: () => this.arrange('tidy', ids) },
      { label: 'Space out (no overlaps)', icon: 'columns', onClick: () => this.arrange('space', ids) },
      '-',
      { label: 'Align left edges', onClick: () => this.arrange('left', ids) },
      { label: 'Align centres', onClick: () => this.arrange('center', ids) },
      { label: 'Align top edges', onClick: () => this.arrange('top', ids) },
      { label: 'Align middles', onClick: () => this.arrange('middle', ids) },
      { label: 'Distribute across', disabled: ids.length < 3, onClick: () => this.arrange('dh', ids) },
      { label: 'Distribute down', disabled: ids.length < 3, onClick: () => this.arrange('dv', ids) },
    ]);
  }
  arrange(how, ids) {
    const rects = this.rectsMap(ids);
    let pos;
    if (how === 'tidy') pos = L.tidy(ids, rects);
    else if (how === 'space') pos = L.spaceOut(ids, rects);
    else if (how === 'dh' || how === 'dv') pos = L.distribute(ids, rects, how === 'dh' ? 'h' : 'v');
    else pos = L.align(ids, rects, how);
    for (const [id, p] of [...pos]) { const r = rects.get(id); if (r.x === p.x && r.y === p.y) pos.delete(id); }
    // tidy/align can land on other cards: make room
    if (pos.size && how !== 'space') {
      const all = this.items.filter(i => i.type !== 'section').map(i => i.id);
      const next = this.rectsMap(all);
      for (const [id, p] of pos) next.set(id, { ...next.get(id), ...p });
      const fixed = new Set(ids);
      for (const [id, p] of L.spaceOut(all, next, { fixed })) pos.set(id, p);
      // if things that were arranged still overlap each other (align can stack them), space them too
      for (const [id, p] of L.spaceOut(ids, new Map(ids.map(id => [id, next.get(id)])))) pos.set(id, p);
    }
    this.applyPositions(pos);
  }
  /** Tab: a new card connected to this one (a branch). Shift+Tab: a sibling. */
  addChild(id, sibling = false) {
    let parent = id;
    if (sibling) { const e = this.edges.find(x => x.to === id); if (!e) { toast('This card has no parent arrow.'); return; } parent = e.from; }
    const pit = this.item(parent);
    if (!pit || pit.type === 'section') return;
    const r = this.rect(pit);
    const kids = this.edges.filter(e => e.from === parent).map(e => this.item(e.to)).filter(Boolean);
    const below = kids.length ? Math.max(...kids.map(k => { const kr = this.rect(k); return kr.y + kr.h; })) + 28 : r.y;
    const x = kids.length ? Math.min(...kids.map(k => k.x)) : r.x + r.w + 90;
    const p = this.freeSpot(x, below, CARD_W, 80);
    const it = this.newCardAt({ x: p.x + CARD_W / 2, y: p.y + 30 }, { connectFrom: parent });
    this.ensureVisible(it);
  }

  /** Arrow keys move the selection to the nearest thing in that direction. */
  navigate([dx, dy]) {
    const cur = this.item([...this.sel][0]);
    const list = this.items.filter(i => i.type !== 'section');
    if (!list.length) return;
    if (!cur) { this.focusItem(list[0].id); return; }
    const r = this.rect(cur), cx = r.x + r.w / 2, cy = r.y + r.h / 2;
    let best = null, bestScore = Infinity;
    for (const it of list) {
      if (it.id === cur.id) continue;
      const o = this.rect(it), ox = o.x + o.w / 2 - cx, oy = o.y + o.h / 2 - cy;
      const along = ox * dx + oy * dy;
      if (along <= 4) continue;
      const across = Math.abs(ox * dy - oy * dx);
      const s = along + across * 2.2;
      if (s < bestScore) { bestScore = s; best = it; }
    }
    if (best) { this.select([best.id]); this.ensureVisible(best); }
  }
  ensureVisible(it) {
    const r = this.rect(it), vr = this.vis();
    const sx = this.vx + r.x * this.z, sy = this.vy + r.y * this.z, sw = r.w * this.z, sh = Math.min(r.h, 400) * this.z;
    let tx = this.vx, ty = this.vy;
    if (sx < 40) tx += 40 - sx; else if (sx + sw > vr.width - 40) tx -= sx + sw - vr.width + 40;
    if (sy < 60) ty += 60 - sy; else if (sy + sh > vr.height - 80) ty -= sy + sh - vr.height + 80;
    if (tx !== this.vx || ty !== this.vy) this.animateTo(tx, ty, this.z);
  }

  /** For the outline panel. */
  outline() {
    const secs = this.items.filter(i => i.type === 'section');
    const inSec = new Map();
    for (const s of secs) for (const id of this.contents(s)) if (!inSec.has(id)) inSec.set(id, s.id);
    const label = it => it.type === 'card' ? kb.cardTitle(kb.getCard(it.ref)) : it.type === 'board' ? (kb.getBoard(it.ref)?.title || 'Board') : (it.title || 'Section');
    const byY = (a, b) => a.y - b.y || a.x - b.x;
    return {
      sections: secs.sort(byY).map(s => ({ id: s.id, label: label(s), color: s.color, items: this.items.filter(i => inSec.get(i.id) === s.id && i.type !== 'section').sort(byY).map(i => ({ id: i.id, type: i.type, label: label(i) })) })),
      loose: this.items.filter(i => i.type !== 'section' && !inSec.has(i.id)).sort(byY).map(i => ({ id: i.id, type: i.type, label: label(i) })),
    };
  }

  destroy() {
    if (this.editing) this.stopEdit();
    this.saveView.flush?.();
    this.unsubs.forEach(u => u());
    this.ro.disconnect();
    cancelAnimationFrame(this.anim);
    this.el.remove();
  }
}

// ---------- arrow geometry ----------
function edgePath(a, b, style) {
  const ac = { x: a.x + a.w / 2, y: a.y + a.h / 2 }, bc = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
  const dx = bc.x - ac.x, dy = bc.y - ac.y;
  const horiz = Math.abs(dx) / Math.max(1, a.w + b.w) >= Math.abs(dy) / Math.max(1, a.h + b.h);
  let p1, p2, n1, n2;
  if (horiz) {
    const s = Math.sign(dx) || 1;
    p1 = { x: s > 0 ? a.x + a.w : a.x, y: ac.y }; p2 = { x: s > 0 ? b.x : b.x + b.w, y: bc.y };
    n1 = { x: s, y: 0 }; n2 = { x: -s, y: 0 };
  } else {
    const s = Math.sign(dy) || 1;
    p1 = { x: ac.x, y: s > 0 ? a.y + a.h : a.y }; p2 = { x: bc.x, y: s > 0 ? b.y : b.y + b.h };
    n1 = { x: 0, y: s }; n2 = { x: 0, y: -s };
  }
  if (style === 'straight') return { d: `M${p1.x},${p1.y} L${p2.x},${p2.y}`, mid: { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 } };
  if (style === 'elbow') {
    if (horiz) { const mx = (p1.x + p2.x) / 2; return { d: `M${p1.x},${p1.y} L${mx},${p1.y} L${mx},${p2.y} L${p2.x},${p2.y}`, mid: { x: mx, y: (p1.y + p2.y) / 2 } }; }
    const my = (p1.y + p2.y) / 2;
    return { d: `M${p1.x},${p1.y} L${p1.x},${my} L${p2.x},${my} L${p2.x},${p2.y}`, mid: { x: (p1.x + p2.x) / 2, y: my } };
  }
  const k = Math.max(40, Math.hypot(p2.x - p1.x, p2.y - p1.y) * 0.4);
  const c1 = { x: p1.x + n1.x * k, y: p1.y + n1.y * k }, c2 = { x: p2.x + n2.x * k, y: p2.y + n2.y * k };
  const mid = { x: 0.125 * p1.x + 0.375 * c1.x + 0.375 * c2.x + 0.125 * p2.x, y: 0.125 * p1.y + 0.375 * c1.y + 0.375 * c2.y + 0.125 * p2.y };
  return { d: `M${p1.x},${p1.y} C${c1.x},${c1.y} ${c2.x},${c2.y} ${p2.x},${p2.y}`, mid };
}
