// Margin Board — PDF reader with highlights.
// A PDF is a "document card" (card.doc = { asset, name, pages }). Every highlight you make is its own
// card (card.hl = { doc, page, rects, color, text, area }) so it can be linked, tagged, searched and
// placed on any board, and it always knows where it came from.
//   • select text → pick a colour → a highlight card
//   • "Area" → drag a box over a figure, table or scanned page → a picture highlight card
import { h, debounce, pickFiles } from '../util.js';
import { icon } from '../icons.js';
import { toast, popover, closeMenu, confirmDialog, modal } from '../ui.js';
import { getPdf, pdfjs } from '../docs.js';
import * as nbstore from '../store.js';
import * as kb from './store.js';
import { escapeAttr } from './html.js';

export const HL_COLORS = ['yellow', 'green', 'blue', 'pink', 'purple'];
export const HL_RGB = { yellow: '255,214,10', green: '52,199,89', blue: '64,140,255', pink: '255,92,170', purple: '160,100,255' };

// ---------- documents & highlights (data) ----------
export const allDocs = () => kb.allCards().filter(c => c.doc);
export const highlightsOf = docId => kb.allCards().filter(c => c.hl?.doc === docId).sort((a, b) => (a.hl.page - b.hl.page) || ((a.hl.rects?.[0]?.[2] ?? 0) - (b.hl.rects?.[0]?.[2] ?? 0)));
export const docOfAsset = asset => allDocs().find(c => c.doc.asset === asset) || null;

/** Make (or find) the document card for a PDF already stored as an asset. */
export async function docFromAsset(asset, name) {
  const have = docOfAsset(asset);
  if (have) return have;
  const pdf = await getPdf(asset);
  const title = (name || 'Document').replace(/\.pdf$/i, '');
  return kb.createCard({ title, html: '', doc: { asset, name: name || title + '.pdf', pages: pdf.numPages } });
}
/** Import PDF files as document cards. */
export async function importPdfs(files) {
  const out = [];
  for (const f of files) {
    if (!/pdf$/i.test(f.type) && !/\.pdf$/i.test(f.name)) { toast(`${f.name} is not a PDF.`); continue; }
    const t = toast(`Opening ${f.name}…`, { timeout: 0 });
    try {
      const asset = await nbstore.putAsset(f, { name: f.name, type: 'application/pdf', kind: 'kb-pdf' });
      out.push(await docFromAsset(asset, f.name));
    } catch (e) { toast(`Could not open ${f.name}: ${e.message || e}`, { kind: 'error' }); } finally { t.close(); }
  }
  return out;
}
/** PDFs that are already in your notebooks ("Imported documents"). */
export async function notebookPdfs() {
  const out = [];
  for (const m of nbstore.listMeta()) {
    if (m.kind !== 'document') continue;
    const nb = await nbstore.loadNotebook(m.id);
    const asset = nb?.pages?.find(p => p.bg?.type === 'pdf')?.bg.asset;
    if (asset) out.push({ title: m.title, asset });
  }
  return out;
}

export function sourceLabel(card) {
  const d = kb.getCard(card.hl?.doc);
  return d ? `${kb.cardTitle(d)} · p. ${card.hl.page + 1}` : 'Document removed';
}

// ---------- the reader view ----------
export class ReaderView {
  constructor(ws, docId, { page = 0, hl = null } = {}) {
    this.ws = ws; this.id = docId;
    this.zoom = kb.kvGet('readerZoom', 1);
    this.area = false;
    this.pages = [];
    this.el = h('div', { class: 'kbr' });
    const d = this.doc;
    if (!d) { this.el.append(h('div', { class: 'kb-missing' }, h('h3', null, 'This document was deleted.'))); return; }
    this.build();
    this.load(page, hl);
    this.unsub = kb.bus.on('card', debounce(id => { const c = kb.getCard(id); if (!c || c.hl?.doc === this.id || id === this.id) { this.drawAllHighlights(); this.renderSide(); } }, 120));
    this.selHandler = () => this.onSelection();
    document.addEventListener('selectionchange', this.selHandler);
    this.keyHandler = e => this.onKey(e);
    this.el.addEventListener('keydown', this.keyHandler);
  }
  get doc() { return kb.getCard(this.id); }

  build() {
    this.pageInput = h('input', { class: 'kbr-pagein', type: 'number', min: 1, value: 1, title: 'Go to page', onchange: () => this.goPage(+this.pageInput.value - 1) });
    this.pageCount = h('span', { class: 'muted' });
    this.areaBtn = h('button', { class: 'bv-tbtn', title: 'Area highlight: drag a box over a figure, table or scanned text (A)', onclick: () => this.setArea(!this.area) }, h('span', { html: icon('areaErase', 16) }), h('span', null, 'Area'));
    this.sideBtn = h('button', { class: 'icon-btn sm on', title: 'Highlights list', html: icon('columns', 18), onclick: () => { this.el.classList.toggle('no-side'); this.sideBtn.classList.toggle('on'); } });
    this.zoomLbl = h('button', { class: 'bv-zoom', title: 'Fit width', onclick: () => this.setZoom(1) });
    this.bar = h('div', { class: 'kbr-bar' },
      h('div', { class: 'kbr-title' }, h('span', { html: icon('file', 16) }), h('span', null, kb.cardTitle(this.doc))),
      h('div', { class: 'grow' }),
      this.pageInput, this.pageCount,
      h('span', { class: 'bv-tsep' }),
      h('button', { class: 'icon-btn sm', title: 'Zoom out', html: icon('zoomOut', 18), onclick: () => this.setZoom(this.zoom / 1.2) }),
      this.zoomLbl,
      h('button', { class: 'icon-btn sm', title: 'Zoom in', html: icon('zoomIn', 18), onclick: () => this.setZoom(this.zoom * 1.2) }),
      h('span', { class: 'bv-tsep' }),
      this.areaBtn,
      h('button', { class: 'icon-btn sm', title: 'Notes about this document', html: icon('edit', 18), onclick: () => this.ws.openCard(this.id, { side: true }) }),
      this.sideBtn);
    this.scroll = h('div', { class: 'kbr-scroll', tabindex: '0' });
    this.col = h('div', { class: 'kbr-col' });
    this.scroll.append(this.col);
    this.side = h('aside', { class: 'kbr-side' });
    this.el.append(this.bar, h('div', { class: 'kbr-body' }, this.scroll, this.side));
    // on a narrow screen the list would cover the page: start with it closed
    if (window.innerWidth <= 860) { this.el.classList.add('no-side'); this.sideBtn.classList.remove('on'); }
    this.scroll.addEventListener('scroll', () => this.onScroll(), { passive: true });
    this.ro = new ResizeObserver(debounce(() => this.layout(), 150));
    this.ro.observe(this.scroll);
  }

  async load(page, hlId) {
    const d = this.doc;
    try { this.pdf = await getPdf(d.doc.asset); }
    catch (e) {
      this.col.append(h('div', { class: 'kb-missing' }, h('h3', null, 'This PDF could not be opened.'), h('p', { class: 'muted' }, navigator.onLine ? 'The file is not on this device yet. If you use Google Drive, sync and try again.' : 'You are offline and the file is not on this device yet.')));
      return;
    }
    this.lib = await pdfjs();
    if (this.dead) return;
    this.pageCount.textContent = `/ ${this.pdf.numPages}`;
    if (d.doc.pages !== this.pdf.numPages) kb.updateCard(this.id, { doc: { ...d.doc, pages: this.pdf.numPages } }, { silent: true });
    // page sizes (unscaled)
    const first = await this.pdf.getPage(1);
    const vp0 = first.getViewport({ scale: 1 });
    for (let i = 0; i < this.pdf.numPages; i++) {
      const el = h('div', { class: 'kbr-page', dataset: { i } });
      const p = { i, el, w: vp0.width, h: vp0.height, sized: i === 0, rendered: 0 };
      this.pages.push(p);
      this.col.append(el);
      this.bindPage(p);
    }
    this.io = new IntersectionObserver(es => { for (const e of es) { const p = this.pages[+e.target.dataset.i]; p.visible = e.isIntersecting; if (e.isIntersecting) this.renderPage(p); } }, { root: this.scroll, rootMargin: '800px 0px' });
    for (const p of this.pages) this.io.observe(p.el);
    this.layout();
    this.renderSide();
    // read real sizes of other pages in the background (mixed page sizes are common)
    (async () => {
      for (const p of this.pages) {
        if (this.dead) return;
        if (p.sized) continue;
        const pg = await this.pdf.getPage(p.i + 1);
        const vp = pg.getViewport({ scale: 1 });
        p.sized = true;
        if (Math.abs(vp.width - p.w) > 1 || Math.abs(vp.height - p.h) > 1) { p.w = vp.width; p.h = vp.height; this.sizePage(p); }
      }
    })();
    requestAnimationFrame(() => { if (hlId) this.showHighlight(hlId); else if (page) this.goPage(page, false); });
  }

  // ---------- layout & rendering ----------
  baseScale(p) { const avail = Math.max(200, this.scroll.clientWidth - 48); return Math.min(avail / p.w, 2.2); }
  scaleOf(p) { return this.baseScale(this.pages[0]) * this.zoom; }
  layout() {
    if (!this.pages.length) return;
    const keep = this.laidOut ? this.currentPage() : null;
    for (const p of this.pages) this.sizePage(p);
    this.laidOut = true;
    this.zoomLbl.textContent = Math.round(this.zoom * 100) + '%';
    if (keep != null) this.goPage(keep, false, true);
  }
  sizePage(p) {
    const s = this.scaleOf(p);
    p.el.style.width = Math.floor(p.w * s) + 'px';
    p.el.style.height = Math.floor(p.h * s) + 'px';
    p.el.style.setProperty('--scale-factor', s);
    if (p.rendered && Math.abs(p.rendered - s) > 0.01) { p.rendered = 0; if (p.visible) this.renderPage(p); }
  }
  setZoom(z) {
    this.zoom = Math.max(0.4, Math.min(4, z));
    kb.kvSet('readerZoom', this.zoom);
    this.layout();
  }
  async renderPage(p) {
    const s = this.scaleOf(p);
    if (p.rendered === s || p.busy) return;
    p.busy = true;
    try {
      const pg = await this.pdf.getPage(p.i + 1);
      if (this.dead) return;
      const vp = pg.getViewport({ scale: s });
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cv = h('canvas', { class: 'kbr-canvas' });
      cv.width = Math.floor(vp.width * dpr); cv.height = Math.floor(vp.height * dpr);
      const g = cv.getContext('2d');
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      p.task?.cancel?.();
      p.task = pg.render({ canvasContext: g, viewport: vp });
      await p.task.promise;
      if (this.dead) return;
      const tl = h('div', { class: 'textLayer' });
      const hls = h('div', { class: 'kbr-hls' });
      p.el.textContent = '';
      p.el.append(cv, hls, tl);
      p.hls = hls; p.tl = tl;
      try {
        const tc = await pg.getTextContent();
        await new this.lib.TextLayer({ textContentSource: tc, container: tl, viewport: vp }).render();
        p.hasText = tc.items.some(it => it.str?.trim());
      } catch { p.hasText = false; }
      p.rendered = s;
      this.drawHighlights(p);
      this.trimRendered();
    } catch (e) {
      if (e?.name !== 'RenderingCancelledException') console.warn('reader render', e);
    } finally { p.busy = false; }
  }
  /** Keep memory low on iPad: drop pages far away from the screen. */
  trimRendered() {
    const cur = this.currentPage();
    for (const p of this.pages) if (p.rendered && Math.abs(p.i - cur) > 6 && !p.visible) { p.el.textContent = ''; p.rendered = 0; p.hls = p.tl = null; }
  }
  currentPage() {
    const top = this.scroll.scrollTop + this.scroll.clientHeight / 3;
    let best = 0;
    for (const p of this.pages) { if (p.el.offsetTop <= top) best = p.i; else break; }
    return best;
  }
  onScroll() {
    const c = this.currentPage();
    if (document.activeElement !== this.pageInput) this.pageInput.value = c + 1;
    clearTimeout(this.saveT);
    this.saveT = setTimeout(() => { kb.kvSet('readerPos:' + this.id, c); }, 500);
  }
  goPage(i, smooth = true, keepOffset = false) {
    const p = this.pages[Math.max(0, Math.min(this.pages.length - 1, i))];
    if (!p) return;
    if (keepOffset && !smooth) { this.scroll.scrollTop = p.el.offsetTop - 16; return; }
    this.scroll.scrollTo({ top: p.el.offsetTop - 16, behavior: smooth ? 'smooth' : 'auto' });
  }

  // ---------- highlights on the page ----------
  drawAllHighlights() { for (const p of this.pages) if (p.rendered) this.drawHighlights(p); }
  drawHighlights(p) {
    if (!p.hls) return;
    p.hls.textContent = '';
    for (const c of highlightsOf(this.id)) {
      for (const [pi, x, y, w, hh] of c.hl.rects || []) {
        if (pi !== p.i) continue;
        const rgb = HL_RGB[c.hl.color] || HL_RGB.yellow;
        p.hls.append(h('div', { class: 'kbr-hl' + (c.hl.area ? ' area' : '') + (this.flash === c.id ? ' flash' : ''), dataset: { id: c.id }, style: { left: x * 100 + '%', top: y * 100 + '%', width: w * 100 + '%', height: hh * 100 + '%', '--hl': rgb } }));
      }
    }
  }
  showHighlight(id) {
    const c = kb.getCard(id);
    if (!c?.hl) return;
    this.flash = id;
    const p = this.pages[c.hl.page];
    if (!p) return;
    const r = c.hl.rects?.find(x => x[0] === c.hl.page);
    const s = this.scaleOf(p);
    this.scroll.scrollTo({ top: p.el.offsetTop + (r ? r[2] * p.h * s : 0) - this.scroll.clientHeight / 3, behavior: 'auto' });
    this.drawAllHighlights();
    setTimeout(() => { this.flash = null; this.drawAllHighlights(); }, 2200);
  }
  /** A highlight under a point (client coords), if any. */
  hlAt(x, y) {
    let best = null, bestA = Infinity; // the smallest one wins (a text highlight inside an area box)
    for (const el of this.el.querySelectorAll('.kbr-hl')) { const r = el.getBoundingClientRect(); if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom && r.width * r.height < bestA) { best = el.dataset.id; bestA = r.width * r.height; } }
    return best;
  }
  hlMenu(id, x, y) {
    const c = kb.getCard(id);
    if (!c) return;
    const anchor = h('div', { style: { position: 'fixed', left: x + 'px', top: y + 'px', width: '1px', height: '1px' } });
    document.body.append(anchor);
    popover(anchor, h('div', { class: 'kbr-hlmenu' },
      h('div', { class: 'kbr-hlmenu-text' }, (c.hl.text || 'Area highlight').slice(0, 160)),
      h('div', { class: 'kbr-colors' }, HL_COLORS.map(col => h('button', { class: 'kbr-dot' + (c.hl.color === col ? ' on' : ''), style: { '--hl': HL_RGB[col] }, title: col, onclick: () => { kb.updateCard(id, { hl: { ...c.hl, color: col } }); closeMenu(); } }))),
      h('button', { class: 'menu-item', onclick: () => { closeMenu(); this.ws.openCard(id, { side: true }); } }, h('span', { class: 'mi-icon', html: icon('edit', 16) }), 'Open the card (add notes)'),
      h('button', { class: 'menu-item', onclick: () => { closeMenu(); this.ws.addToBoard([{ type: 'card', id }]); } }, h('span', { class: 'mi-icon', html: icon('layers', 16) }), 'Add to a board…'),
      h('button', { class: 'menu-item', onclick: () => { closeMenu(); navigator.clipboard?.writeText(c.hl.text || ''); toast('Copied.'); } }, h('span', { class: 'mi-icon', html: icon('copy', 16) }), 'Copy text'),
      h('button', { class: 'menu-item danger', onclick: async () => { closeMenu(); if (await confirmDialog('Delete this highlight? Its card is deleted too, and it is taken off every board.', { ok: 'Delete', danger: true })) kb.deleteCard(id); } }, h('span', { class: 'mi-icon', html: icon('trash', 16) }), 'Delete highlight')), { align: 'start' });
    setTimeout(() => anchor.remove(), 100);
  }

  // ---------- making highlights ----------
  pageOfNode(n) { const el = (n?.nodeType === 3 ? n.parentElement : n)?.closest?.('.kbr-page'); return el && this.col.contains(el) ? this.pages[+el.dataset.i] : null; }
  onSelection() {
    const s = getSelection();
    if (this.area || !s.rangeCount || s.isCollapsed || !this.pageOfNode(s.anchorNode)) { this.hideSelBar(); return; }
    clearTimeout(this.selT);
    this.selT = setTimeout(() => this.showSelBar(), 120);
  }
  selectionRects() {
    const s = getSelection();
    if (!s.rangeCount || s.isCollapsed) return [];
    const out = [];
    for (const r of s.getRangeAt(0).getClientRects()) {
      if (r.width < 1 || r.height < 2) continue;
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      const p = this.pages.find(pp => { const b = pp.el.getBoundingClientRect(); return cx >= b.left && cx <= b.right && cy >= b.top && cy <= b.bottom; });
      if (!p) continue;
      const b = p.el.getBoundingClientRect();
      out.push([p.i, (r.left - b.left) / b.width, (r.top - b.top) / b.height, r.width / b.width, r.height / b.height]);
    }
    // join pieces of the same line
    out.sort((a, b) => a[0] - b[0] || a[2] - b[2] || a[1] - b[1]);
    const merged = [];
    for (const r of out) {
      const m = merged[merged.length - 1];
      if (m && m[0] === r[0] && Math.abs(m[2] - r[2]) < Math.min(m[4], r[4]) * 0.5 && r[1] <= m[1] + m[3] + 0.015) {
        const x1 = Math.max(m[1] + m[3], r[1] + r[3]), y0 = Math.min(m[2], r[2]), y1 = Math.max(m[2] + m[4], r[2] + r[4]);
        m[1] = Math.min(m[1], r[1]); m[3] = x1 - m[1]; m[2] = y0; m[4] = y1 - y0;
      } else merged.push([...r]);
    }
    return merged.map(r => r.map((v, i) => (i ? Math.round(v * 10000) / 10000 : v)));
  }
  showSelBar() {
    const s = getSelection();
    if (!s.rangeCount || s.isCollapsed) return;
    const rr = s.getRangeAt(0).getBoundingClientRect();
    if (!this.selBar) {
      this.selBar = h('div', { class: 'kbr-selbar' },
        ...HL_COLORS.map(col => h('button', { class: 'kbr-dot', style: { '--hl': HL_RGB[col] }, title: `Highlight (${col})`, onpointerdown: e => e.preventDefault(), onclick: () => this.highlightSelection(col) })),
        h('span', { class: 'kbr-sep' }),
        h('button', { class: 'kbr-sbtn', title: 'Highlight and open the card to add a note', onpointerdown: e => e.preventDefault(), onclick: () => { const c = this.highlightSelection(kb.kvGet('lastHl', 'yellow')); if (c) this.ws.openCard(c.id, { side: true }); } }, h('span', { html: icon('edit', 15) }), 'Note'),
        h('button', { class: 'kbr-sbtn', title: 'Copy', onpointerdown: e => e.preventDefault(), onclick: () => { navigator.clipboard?.writeText(getSelection().toString()); toast('Copied.'); } }, h('span', { html: icon('copy', 15) })));
      document.body.append(this.selBar);
    }
    const W = this.selBar.offsetWidth || 260;
    // touch screens show their own Copy menu above the selection, so the bar goes below there
    const touch = matchMedia('(pointer: coarse)').matches;
    let top = touch ? rr.bottom + 14 : rr.top - 50;
    if (!touch && top < 60) top = rr.bottom + 10;
    if (touch && top > window.innerHeight - 60) top = rr.top - 104;
    this.selBar.style.left = Math.max(8, Math.min(window.innerWidth - W - 8, rr.left + rr.width / 2 - W / 2)) + 'px';
    this.selBar.style.top = top + 'px';
    this.selBar.style.display = 'flex';
  }
  hideSelBar() { if (this.selBar) this.selBar.style.display = 'none'; }
  highlightSelection(color) {
    const s = getSelection();
    const rects = this.selectionRects();
    const text = s.toString().replace(/-\s*\n\s*/g, '').replace(/\s+/g, ' ').trim();
    if (!rects.length || !text) { toast('Select some text on the page first.'); return null; }
    kb.kvSet('lastHl', color);
    const c = kb.createCard({ html: `<blockquote>${escapeAttr(text).replace(/>/g, '&gt;')}</blockquote>` });
    kb.updateCard(c.id, { hl: { doc: this.id, page: rects[0][0], rects, color, text } });
    s.removeAllRanges();
    this.hideSelBar();
    this.drawAllHighlights();
    this.renderSide();
    return c;
  }

  // area highlights
  setArea(on) {
    this.area = on;
    this.el.classList.toggle('area-mode', on);
    this.areaBtn.classList.toggle('on', on);
    if (on) { getSelection().removeAllRanges(); toast('Drag a box over the part of the page you want.'); }
  }
  bindPage(p) {
    p.el.addEventListener('pointerdown', e => {
      if (!this.area) return;
      e.preventDefault();
      const b = p.el.getBoundingClientRect();
      const x0 = e.clientX - b.left, y0 = e.clientY - b.top;
      const box = h('div', { class: 'kbr-box' });
      p.el.append(box);
      const move = ev => {
        const x1 = Math.max(0, Math.min(b.width, ev.clientX - b.left)), y1 = Math.max(0, Math.min(b.height, ev.clientY - b.top));
        Object.assign(box.style, { left: Math.min(x0, x1) + 'px', top: Math.min(y0, y1) + 'px', width: Math.abs(x1 - x0) + 'px', height: Math.abs(y1 - y0) + 'px' });
      };
      const up = async ev => {
        removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up);
        const r = box.getBoundingClientRect();
        box.remove();
        if (ev.type === 'pointercancel' || r.width < 12 || r.height < 12) return;
        await this.areaHighlight(p, [(r.left - b.left) / b.width, (r.top - b.top) / b.height, r.width / b.width, r.height / b.height]);
      };
      addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', up);
    });
    p.el.addEventListener('pointerup', e => {
      if (this.area) return;
      setTimeout(() => {
        if (!getSelection().isCollapsed) return;
        const id = this.hlAt(e.clientX, e.clientY);
        if (id) this.hlMenu(id, e.clientX, e.clientY);
      }, 10);
    });
  }
  async areaHighlight(p, [x, y, w, hh]) {
    const t = toast('Saving the area…', { timeout: 0 });
    try {
      const pg = await this.pdf.getPage(p.i + 1);
      const scale = Math.min(3, 1600 / (p.w * w)); // sharp, but not huge
      const vp = pg.getViewport({ scale });
      const full = document.createElement('canvas');
      full.width = Math.ceil(vp.width); full.height = Math.ceil(vp.height);
      await pg.render({ canvasContext: full.getContext('2d'), viewport: vp }).promise;
      const cut = document.createElement('canvas');
      cut.width = Math.max(1, Math.round(w * full.width)); cut.height = Math.max(1, Math.round(hh * full.height));
      cut.getContext('2d').drawImage(full, Math.round(x * full.width), Math.round(y * full.height), cut.width, cut.height, 0, 0, cut.width, cut.height);
      full.width = full.height = 0;
      const blob = await new Promise(res => cut.toBlob(res, 'image/png'));
      // the words inside the box, so the highlight can be found by search
      let text = '';
      try {
        const tc = await pg.getTextContent();
        const v1 = pg.getViewport({ scale: 1 });
        text = tc.items.filter(it => {
          const [px, py] = v1.convertToViewportPoint(it.transform[4], it.transform[5]);
          return px / v1.width >= x - 0.005 && px / v1.width <= x + w && py / v1.height >= y && py / v1.height <= y + hh + 0.01;
        }).map(it => it.str).join(' ').replace(/\s+/g, ' ').trim();
      } catch { /* scanned page */ }
      const name = `${kb.cardTitle(this.doc)} p${p.i + 1}.png`;
      const asset = await nbstore.putAsset(blob, { name, type: 'image/png', kind: 'kb-image' });
      const html = `<figure data-kind="image" data-asset="${asset}" data-name="${escapeAttr(name)}"></figure>` + (text ? `<p>${escapeAttr(text.slice(0, 2000)).replace(/>/g, '&gt;')}</p>` : '');
      const c = kb.createCard({ html });
      kb.updateCard(c.id, { hl: { doc: this.id, page: p.i, rects: [[p.i, x, y, w, hh].map((v, i) => (i ? Math.round(v * 10000) / 10000 : v))], color: kb.kvGet('lastHl', 'yellow'), text, area: true } });
      this.setArea(false);
      this.drawAllHighlights();
      this.renderSide();
      toast('Area saved as a highlight card.', { action: 'Open', onAction: () => this.ws.openCard(c.id, { side: true }) });
    } catch (e) { toast('Could not save the area: ' + (e.message || e), { kind: 'error' }); } finally { t.close(); }
  }

  // ---------- highlights list ----------
  renderSide() {
    const list = highlightsOf(this.id);
    this.side.textContent = '';
    this.side.append(h('div', { class: 'kbr-side-head' }, h('b', null, 'Highlights'), h('span', { class: 'muted' }, ` ${list.length}`), h('div', { class: 'grow' }),
      list.length ? h('button', { class: 'btn sm', title: 'Put every highlight of this document on a board', onclick: () => this.ws.addToBoard(list.map(c => ({ type: 'card', id: c.id }))) }, 'All to a board') : null));
    if (!list.length) {
      this.side.append(h('p', { class: 'muted fine kbr-side-empty' }, 'Select text on a page and pick a colour to highlight it. Use “Area” for pictures, tables or scanned pages. Every highlight becomes a card you can drag onto a board.'));
      return;
    }
    let lastPage = -1;
    for (const c of list) {
      if (c.hl.page !== lastPage) { lastPage = c.hl.page; this.side.append(h('div', { class: 'kbr-side-page' }, `Page ${lastPage + 1}`)); }
      const row = h('div', { class: 'kbr-item', style: { '--hl': HL_RGB[c.hl.color] || HL_RGB.yellow }, tabindex: '0', title: 'Click to show it on the page · drag onto a board' },
        h('div', { class: 'kbr-item-text' }, c.hl.area ? h('span', { class: 'muted' }, '▣ Area ') : null, (c.hl.text || '').slice(0, 220) || (c.hl.area ? 'Picture' : '')),
        this.noteOf(c) ? h('div', { class: 'kbr-item-note' }, this.noteOf(c)) : null,
        (c.tags || []).length ? h('div', { class: 'kb-row-meta' }, c.tags.map(kb.getTag).filter(Boolean).map(t => h('span', { class: `kb-tag sm c-${t.color}` }, '#' + t.name))) : null);
      this.ws.makeDraggable(row, { type: 'card', id: c.id }, () => this.showHighlight(c.id));
      row.addEventListener('dblclick', () => this.ws.openCard(c.id, { side: true }));
      row.addEventListener('contextmenu', e => { e.preventDefault(); this.hlMenu(c.id, e.clientX, e.clientY); });
      this.side.append(row);
    }
  }
  /** What the user wrote on a highlight card besides the quote. */
  noteOf(c) {
    const t = kb.cardText(c.id).replace(/\s+/g, ' ').trim();
    const q = (c.hl.text || '').replace(/\s+/g, ' ').trim();
    const rest = (c.title ? t.replace(c.title, '') : t).replace(q, '').trim();
    return rest.slice(0, 160);
  }

  onKey(e) {
    if (e.target.closest('input,textarea,[contenteditable="true"]')) return;
    if (e.key === 'a' && !e.ctrlKey && !e.metaKey) { e.preventDefault(); this.setArea(!this.area); }
    else if (e.key === 'Escape' && this.area) this.setArea(false);
    else if ((e.ctrlKey || e.metaKey) && (e.key === '=' || e.key === '+')) { e.preventDefault(); this.setZoom(this.zoom * 1.2); }
    else if ((e.ctrlKey || e.metaKey) && e.key === '-') { e.preventDefault(); this.setZoom(this.zoom / 1.2); }
    else if ((e.ctrlKey || e.metaKey) && e.key === '0') { e.preventDefault(); this.setZoom(1); }
  }

  destroy() {
    this.dead = true;
    this.io?.disconnect(); this.ro?.disconnect();
    this.unsub?.();
    document.removeEventListener('selectionchange', this.selHandler);
    this.selBar?.remove();
    for (const p of this.pages) p.task?.cancel?.();
    this.el.remove();
  }
}

// ---------- the documents list ----------
export class DocsView {
  constructor(ws) {
    this.ws = ws;
    this.el = h('div', { class: 'kb-lib' });
    this.render();
    this.unsub = kb.bus.on('any', debounce(() => this.render(), 200));
  }
  render() {
    const docs = allDocs().sort((a, b) => b.updatedAt - a.updatedAt);
    this.el.textContent = '';
    this.el.append(h('div', { class: 'kb-view-title' }, h('h1', null, 'Documents'), h('span', { class: 'muted' }, `${docs.length}`), h('div', { class: 'grow' }),
      h('button', { class: 'btn', onclick: () => this.fromNotebooks() }, h('span', { html: icon('book', 16) }), 'From my notebooks'),
      h('button', { class: 'btn primary', onclick: async () => { const f = await pickFiles({ accept: '.pdf,application/pdf', multiple: true }); const d = await importPdfs(f); if (d.length === 1) this.ws.go(`#/kb/r/${d[0].id}`); } }, h('span', { html: icon('upload', 16) }), 'Import PDF')));
    if (!docs.length) {
      this.el.append(h('div', { class: 'kb-empty-note muted' }, 'Import a PDF to read it here and highlight it. Your highlights become cards you can put on boards. PDFs you already imported into your notebooks can be opened too.'));
      return;
    }
    const list = h('div', { class: 'kb-list' });
    for (const d of docs) {
      const n = highlightsOf(d.id).length;
      const row = h('div', { class: 'kb-row', tabindex: '0' },
        h('span', { class: 'kbr-docic', html: icon('file', 20) }),
        h('div', { class: 'kb-row-main' }, h('div', { class: 'kb-row-title' }, kb.cardTitle(d)), h('div', { class: 'kb-row-snip' }, `${d.doc.pages || '?'} pages · ${n} highlight${n === 1 ? '' : 's'}`)),
        h('button', { class: 'icon-btn sm kb-row-more', title: 'More', html: icon('more', 16), onclick: e => { e.stopPropagation(); this.menu(e.currentTarget, d); } }));
      this.ws.makeDraggable(row, { type: 'card', id: d.id }, () => this.ws.go(`#/kb/r/${d.id}`));
      list.append(row);
    }
    this.el.append(list);
  }
  menu(anchor, d) {
    popover(anchor, [
      { label: 'Open', icon: 'file', onClick: () => this.ws.go(`#/kb/r/${d.id}`) },
      { label: 'Notes about it', icon: 'edit', onClick: () => this.ws.openCard(d.id, { side: true }) },
      { label: 'Add to a board…', icon: 'layers', onClick: () => this.ws.addToBoard([{ type: 'card', id: d.id }]) },
      '-',
      { label: 'Delete document…', icon: 'trash', danger: true, onClick: async () => {
        const hs = highlightsOf(d.id);
        if (!(await confirmDialog(`Delete “${kb.cardTitle(d)}”${hs.length ? ` and its ${hs.length} highlight card${hs.length > 1 ? 's' : ''}` : ''}? This cannot be undone.`, { ok: 'Delete', danger: true }))) return;
        for (const c of hs) kb.deleteCard(c.id);
        kb.deleteCard(d.id);
      } },
    ]);
  }
  async fromNotebooks() {
    const list = await notebookPdfs();
    if (!list.length) { toast('None of your notebooks is an imported PDF.'); return; }
    const m = modal({ title: 'Open a PDF from your notebooks', body: h('div', { class: 'kb-pick-list big' }, list.map(x => h('button', { class: 'kb-pick-item', onclick: async () => {
      m.close();
      try { const d = await docFromAsset(x.asset, x.title + '.pdf'); this.ws.go(`#/kb/r/${d.id}`); } catch (e) { toast('Could not open it: ' + (e.message || e), { kind: 'error' }); }
    } }, h('span', { class: 'mi-icon', html: icon('file', 15) }), h('span', { class: 'grow' }, x.title), docOfAsset(x.asset) ? h('small', null, 'already here') : null))) });
  }
  destroy() { this.unsub(); this.el.remove(); }
}
