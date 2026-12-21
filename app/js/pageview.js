// PageList: a scrollable, zoomable, virtualized column of pages you can write on.
// Handles Apple Pencil / pen / mouse / finger input, palm rejection, pinch-zoom.
import { h, uid, clamp, debounce, throttleRAF, isIOS } from './util.js';
import { icon } from './icons.js';
import * as ink from './ink.js';
import { renderPdfInto, getBitmap, getHtml, DOC_MARGIN, drawHtmlPage } from './docs.js';
import * as store from './store.js';
import { settings } from './settings.js';
import { pageRuns, peekRuns, runAt, faceOf, sampleColors, drawEdits, cssFamily } from './pdfedit.js';
import { toast } from './ui.js';

const assetUrls = new Map();
async function assetUrl(id) {
  if (!assetUrls.has(id)) assetUrls.set(id, store.getAssetBlob(id).then(b => URL.createObjectURL(b)));
  return assetUrls.get(id);
}

const MAX_AREA = isIOS() ? 7e6 : 16e6;
const GAP = 20;

export class PageList {
  constructor(editor, holder, { side = 'main' } = {}) {
    this.ed = editor;
    this.holder = holder;
    this.side = side;
    this.zoom = 1;
    this.fit = true;
    this.mounted = new Map();
    this.pageEls = new Map();
    this.touches = new Map();
    this.active = null;
    this.sel = null;
    this.el = h('div', { class: 'scroller', tabindex: '-1' });
    this.inner = h('div', { class: 'pages' });
    this.el.append(this.inner);
    this.io = new IntersectionObserver(es => this.onIntersect(es), { root: this.el, rootMargin: '120% 40%' });
    this.rerender = debounce(() => this.rerenderVisible(), 140);
    this.bind();
    this.ro = new ResizeObserver(() => { if (this.fit) this.fitWidth(); });
    this.ro.observe(this.el);
    this.build();
  }

  destroy() {
    this.io.disconnect();
    this.ro.disconnect();
    for (const c of this.mounted.values()) c.bgTask?.cancel();
    this.mounted.clear();
    this.el.remove();
  }

  get pages() { return this.holder.pages; }

  // ---------- layout ----------
  build() {
    const keepTop = this.el.scrollTop;
    this.io.disconnect();
    for (const c of this.mounted.values()) c.bgTask?.cancel();
    this.mounted.clear();
    this.pageEls.clear();
    this.inner.textContent = '';
    this.pages.forEach((page, i) => {
      const el = h('div', { class: 'page', dataset: { id: page.id } });
      const foot = h('div', { class: 'page-foot' },
        h('span', null, `${i + 1} / ${this.pages.length}`),
        h('button', { class: 'icon-btn sm', title: 'Page options', html: icon('more', 16), onclick: ev => this.ed.pageMenu(ev.currentTarget, this, page) }));
      const wrap = h('div', { class: 'page-wrap' }, el, foot);
      this.pageEls.set(page.id, el);
      this.inner.append(wrap);
      this.io.observe(el);
    });
    if (this.side === 'main') {
      this.inner.append(h('button', { class: 'add-page', onclick: () => this.ed.addPage(this, this.pages.length - 1) },
        h('span', { html: icon('plus', 18) }), 'Add page'));
    }
    this.applySizes();
    if (this.fit) this.fitWidth();
    this.el.scrollTop = keepTop;
  }

  applySizes() {
    const z = this.zoom;
    for (const page of this.pages) {
      const el = this.pageEls.get(page.id);
      if (!el) continue;
      el.style.width = page.w * z + 'px';
      el.style.height = page.h * z + 'px';
    }
    for (const c of this.mounted.values()) this.layoutLayers(c);
    this.inner.style.setProperty('--zoom', z);
  }

  fitWidth() {
    const maxW = Math.max(...this.pages.map(p => p.w), 100);
    const avail = this.el.clientWidth - 36;
    if (avail <= 0) return;
    const z = clamp(avail / maxW, 0.25, 1.5);
    if (Math.abs(z - this.zoom) > 0.005) { this.setZoom(z, null, true); }
  }

  setZoom(z, anchor, keepFit = false) {
    z = clamp(z, 0.25, 6);
    if (!keepFit) this.fit = false;
    if (this.sel) this.clearSelection();
    const rect = this.el.getBoundingClientRect();
    const ax = anchor ? anchor.x : rect.left + rect.width / 2;
    const ay = anchor ? anchor.y : rect.top + rect.height / 2;
    const atTop = !anchor && this.el.scrollTop < 2;
    const ref = this.pageAtClientY(ay);
    let fx = 0.5, fy = 0.5;
    if (ref) {
      const pr = ref.getBoundingClientRect();
      fx = (ax - pr.left) / pr.width; fy = (ay - pr.top) / pr.height;
    }
    this.zoom = z;
    this.applySizes();
    if (ref) {
      const pr = ref.getBoundingClientRect();
      this.el.scrollLeft += pr.left + fx * pr.width - ax;
      this.el.scrollTop += pr.top + fy * pr.height - ay;
    }
    if (atTop) this.el.scrollTop = 0;
    this.rerender();
    this.ed.onZoom?.(this);
  }

  pageAtClientY(y) {
    let best = null, bd = Infinity;
    for (const el of this.pageEls.values()) {
      const r = el.getBoundingClientRect();
      const d = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
      if (d < bd) { bd = d; best = el; }
      if (d === 0) break;
    }
    return best;
  }

  currentIndex() {
    const r = this.el.getBoundingClientRect();
    const el = this.pageAtClientY(r.top + r.height * 0.4);
    return el ? this.pages.findIndex(p => p.id === el.dataset.id) : 0;
  }
  currentPage() { return this.pages[Math.max(0, this.currentIndex())]; }

  scrollToPage(i, smooth = true) {
    const p = this.pages[clamp(i, 0, this.pages.length - 1)];
    const el = p && this.pageEls.get(p.id);
    if (el) this.el.scrollTo({ top: el.parentElement.offsetTop - 12, behavior: smooth ? 'smooth' : 'auto' });
  }

  // ---------- virtualization ----------
  onIntersect(entries) {
    for (const e of entries) {
      const id = e.target.dataset.id;
      if (e.isIntersecting) this.mount(id);
      else this.unmount(id);
    }
  }

  mount(id) {
    if (this.mounted.has(id)) return;
    if (this.ed.tool === 'pdftext') setTimeout(() => this.prefetchRuns(), 0);
    const page = this.pages.find(p => p.id === id);
    const el = this.pageEls.get(id);
    if (!page || !el) return;
    const c = {
      page, el,
      bg: h('canvas', { class: 'layer bg' }),
      html: null,
      imgs: h('div', { class: 'layer unit imgs' }),
      ink: h('canvas', { class: 'layer ink' }),
      live: h('canvas', { class: 'layer live' }),
      texts: h('div', { class: 'layer unit texts' }),
      scale: 0,
    };
    el.append(c.bg, c.imgs, c.ink, c.live, c.texts);
    this.mounted.set(id, c);
    this.renderCtx(c, true);
  }

  unmount(id) {
    const c = this.mounted.get(id);
    if (!c) return;
    if (this.active?.c === c) return; // never drop the page being written on
    c.bgTask?.cancel();
    for (const cv of [c.bg, c.ink, c.live]) { cv.width = cv.height = 0; }
    c.el.querySelectorAll('.layer').forEach(n => n.remove());
    this.mounted.delete(id);
  }

  renderScale(page) {
    let s = this.zoom * (window.devicePixelRatio || 1);
    if (page.w * page.h * s * s > MAX_AREA) s = Math.sqrt(MAX_AREA / (page.w * page.h));
    return s;
  }

  layoutLayers(c) {
    const t = `scale(${this.zoom})`;
    c.imgs.style.transform = t;
    c.texts.style.transform = t;
    if (c.html) c.html.style.transform = t;
    for (const n of [c.imgs, c.texts, c.html]) if (n) { n.style.width = c.page.w + 'px'; n.style.height = c.page.h + 'px'; }
  }

  rerenderVisible() {
    for (const c of this.mounted.values()) {
      if (Math.abs(c.scale - this.renderScale(c.page)) > 0.01) this.renderCtx(c, true);
    }
  }

  renderCtx(c, withBg) {
    const page = c.page;
    const s = this.renderScale(page);
    c.scale = s;
    const W = Math.round(page.w * s), H = Math.round(page.h * s);
    for (const cv of [c.bg, c.ink, c.live]) { if (cv.width !== W) cv.width = W; if (cv.height !== H) cv.height = H; }
    this.layoutLayers(c);
    if (withBg) this.renderBg(c);
    this.redrawInk(c);
    this.buildImages(c);
    this.buildTexts(c);
    if (this.sel?.c === c) this.drawSelection();
  }

  renderBg(c) {
    const page = c.page, s = c.scale;
    c.bgTask?.cancel();
    c.bgTask = null;
    // Draw into an offscreen canvas first so the old image stays visible (no flicker while zooming).
    const off = document.createElement('canvas');
    off.width = c.bg.width; off.height = c.bg.height;
    const ctx = off.getContext('2d');
    ink.drawTemplate(ctx, page, s);
    const blit = () => { const g = c.bg.getContext('2d'); g.clearRect(0, 0, c.bg.width, c.bg.height); g.drawImage(off, 0, 0); };
    const bg = page.bg;
    if (!bg) { blit(); this.removeHtml(c); return; }
    if (bg.type === 'pdf') {
      if (!c.bg.dataset.ready) blit();
      const task = renderPdfInto(ctx, bg.asset, bg.index, s * (page.w / page.w));
      c.bgTask = task;
      task.promise
        .then(() => (c.bgTask === task && page.edits?.length ? drawEdits(ctx, page, s).catch(e => console.warn('pdf edits', e)) : null))
        .then(() => { if (c.bgTask === task) { blit(); c.bg.dataset.ready = '1'; } });
    } else if (bg.type === 'image') {
      getBitmap(bg.asset).then(img => { ctx.drawImage(img, 0, 0, off.width, off.height); blit(); })
        .catch(e => { blit(); this.bgError(c, e); });
    } else if (bg.type === 'html') {
      blit();
      this.renderHtml(c);
    }
  }

  bgError(c, e) {
    const g = c.bg.getContext('2d');
    g.fillStyle = '#888';
    g.font = `${14 * c.scale}px system-ui`;
    g.fillText('Could not load: ' + (e.message || e).slice(0, 80), 20 * c.scale, 40 * c.scale);
  }

  removeHtml(c) { c.html?.remove(); c.html = null; }

  async renderHtml(c) {
    const page = c.page;
    if (!c.html) {
      c.html = h('div', { class: 'layer unit htmlbg' });
      c.el.insertBefore(c.html, c.imgs);
      this.layoutLayers(c);
    }
    try {
      const html = await getHtml(page.bg.asset);
      if (!c.html) return;
      c.html.innerHTML = '';
      const clip = h('div', { class: 'doc-clip', style: { top: DOC_MARGIN + 'px', height: (page.h - DOC_MARGIN * 2) + 'px' } });
      const content = h('div', { class: 'doc-html', html, style: { top: -page.bg.offset + 'px', padding: `0 ${DOC_MARGIN}px` } });
      clip.append(content);
      c.html.append(clip);
    } catch (e) { this.bgError(c, e); }
  }

  redrawInk(c, { exclude } = {}) {
    const g = c.ink.getContext('2d');
    g.clearRect(0, 0, c.ink.width, c.ink.height);
    const strokes = exclude ? c.page.strokes.filter(s => !exclude.has(s.id)) : c.page.strokes;
    ink.drawStrokes(g, strokes, c.scale, { dim: this.ed.replayDim?.() });
  }

  async buildImages(c) {
    c.imgs.textContent = '';
    for (const im of c.page.images || []) {
      const el = h('img', { class: 'pimg', draggable: 'false', dataset: { id: im.id }, style: { left: im.x + 'px', top: im.y + 'px', width: im.w + 'px', height: im.h + 'px' } });
      c.imgs.append(el);
      assetUrl(im.asset).then(u => { el.src = u; }).catch(() => { el.alt = 'Image unavailable'; });
    }
  }

  buildTexts(c) {
    c.texts.textContent = '';
    for (const t of c.page.texts || []) c.texts.append(this.textEl(c, t));
  }

  textEl(c, t) {
    return h('div', {
      class: 'textbox', dataset: { id: t.id },
      style: { left: t.x + 'px', top: t.y + 'px', fontSize: t.size + 'px', color: t.c, maxWidth: Math.max(80, c.page.w - t.x - 12) + 'px' },
    }, t.text);
  }

  refreshPage(id, { bg = false } = {}) {
    const c = this.mounted.get(id);
    if (c) {
      c.page = this.pages.find(p => p.id === id) || c.page;
      if (bg) this.renderCtx(c, true);
      else { this.redrawInk(c); this.buildImages(c); this.buildTexts(c); }
    }
  }
  redrawAllInk() { for (const c of this.mounted.values()) this.redrawInk(c); }

  // ---------- coordinates ----------
  local(e, c) {
    const r = c.el.getBoundingClientRect();
    return { x: (e.clientX - r.left) / this.zoom, y: (e.clientY - r.top) / this.zoom };
  }
  ctxFor(target) {
    const el = target.closest?.('.page');
    if (!el || !this.inner.contains(el)) return null;
    this.mount(el.dataset.id);
    return this.mounted.get(el.dataset.id) || null;
  }
  ctxAtPoint(x, y) {
    for (const c of this.mounted.values()) {
      const r = c.el.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return c;
    }
    return null;
  }

  // ---------- input ----------
  bind() {
    const el = this.el;
    el.addEventListener('pointerdown', e => this.onDown(e));
    el.addEventListener('pointermove', e => this.onMove(e));
    el.addEventListener('pointerup', e => this.onUp(e));
    el.addEventListener('pointercancel', e => this.onUp(e, true));
    el.addEventListener('lostpointercapture', e => { if (this.active?.id === e.pointerId) this.onUp(e, true); });
    el.addEventListener('wheel', e => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        this.setZoom(this.zoom * Math.exp(-e.deltaY * 0.0045), { x: e.clientX, y: e.clientY });
      }
    }, { passive: false });
    // iOS: stop the system from turning Pencil drags into scrolls / text selection.
    el.addEventListener('touchstart', e => { if (e.touches.length && e.touches[0].touchType === 'stylus') e.preventDefault(); }, { passive: false });
    el.addEventListener('touchmove', e => { e.preventDefault(); }, { passive: false });
    el.addEventListener('contextmenu', e => { if (!e.target.closest('.textbox[contenteditable="true"], .pdfedit-box')) e.preventDefault(); });
    // Keep keyboard focus in a new text box (the browser would otherwise move it to the scroller).
    el.addEventListener('mousedown', e => { if (this.ed.tool === 'text' && !e.target.closest('.textbox.editing')) e.preventDefault(); });
    el.addEventListener('dblclick', e => { if (this.ed.tool === 'text') return; e.preventDefault(); });
  }

  onDown(e) {
    const t = e.target;
    if (t.closest('.textbox[contenteditable="true"], .pdfedit-box, .sel-bar, .page-foot, .add-page')) return;
    if (this.ed.tool !== 'text') this.el.focus({ preventScroll: true });
    const pt = e.pointerType;
    this.stopMomentum();

    if (pt === 'touch') {
      // Palm rejection: ignore touches while the pen is on the glass, and for a moment after it lifts
      // (the hand rests on the screen between letters and words).
      if (this.penDown || performance.now() - (this.penUpAt || 0) < 700) return;
      if (this.active?.type === 'draw' && this.active.pointerType === 'touch') {
        // A second finger arrived: this is a gesture, not handwriting.
        const a = this.active; this.cancelActive();
        this.touches.set(a.id, { x: a.lastClient.x, y: a.lastClient.y });
      }
      if (this.touches.size > 0 || !this.ed.fingerDraws() || this.ed.tool === 'hand') { this.touchDown(e); return; }
    }
    if (pt === 'pen') {
      this.ed.penSeen();
      this.penActiveAt = performance.now();
      if (this.touches.size || this.gesture) { this.touches.clear(); this.gesture = null; this.pinch = null; }
    }
    // If the previous stroke never got its "pen lifted" event (it happens on iPad with quick marks),
    // keep it instead of letting this new stroke throw it away.
    if (pt !== 'touch' && this.active?.type === 'draw') this.onUp({ pointerId: this.active.id }, true);
    if (pt === 'mouse' && (e.button === 1 || (e.button === 0 && (this.ed.tool === 'hand' || this.ed.spaceDown)))) {
      e.preventDefault();
      this.capture(e.pointerId);
      this.active = { type: 'pan', id: e.pointerId, x: e.clientX, y: e.clientY };
      this.el.classList.add('panning');
      return;
    }
    if (pt === 'mouse' && e.button !== 0) return;

    const c = this.ctxFor(t);
    let tool = this.ed.tool;
    if (e.button === 5 || (e.buttons & 32)) tool = 'eraser'; // pen eraser end (Surface / Wacom)
    if (!c) { if (this.sel) this.clearSelection(); return; }
    const p = this.local(e, c);

    if (this.ed.replay && this.ed.replay.seekFromInk(c.page, p.x, p.y)) return;

    if (tool === 'area') {
      e.preventDefault();
      if (c.page.bg?.type !== 'pdf') { toast('Remove area works on PDF pages.'); return; }
      this.capture(e.pointerId);
      if (pt === 'pen') this.penDown = true;
      this.active = { type: 'area', id: e.pointerId, c, p0: p, p1: p, pointerType: pt };
      return;
    }

    if (tool === 'pdftext') {
      e.preventDefault();
      if (!t.closest('.pdfedit-box')) this.editPdfText(c, p, e);
      return;
    }

    if (tool === 'text') {
      e.preventDefault();
      const tb = t.closest('.textbox');
      if (tb) this.editText(c, tb.dataset.id);
      else this.newText(c, p);
      return;
    }

    e.preventDefault();
    this.capture(e.pointerId);
    if (pt === 'pen') this.penDown = true;
    const base = { id: e.pointerId, pointerType: pt, c, lastClient: { x: e.clientX, y: e.clientY } };

    if (tool === 'pen' || tool === 'hl') {
      if (this.sel) this.clearSelection();
      const isHl = tool === 'hl';
      const s = {
        id: uid('s'),
        t: isHl ? 'hl' : (settings.penStyle === 'ballpoint' ? 'ball' : 'pen'),
        c: isHl ? this.ed.hlColor : this.ed.color,
        w: isHl ? this.ed.hlWidth : this.ed.penWidth,
        p: [],
      };
      const rec = this.ed.recordingStamp?.();
      if (rec) s.rec = rec;
      this.active = { ...base, type: 'draw', s };
      this.addPoints(e);
    } else if (tool === 'eraser') {
      if (this.sel) this.clearSelection();
      this.active = { ...base, type: 'erase', before: this.ed.snap(c.page), removed: false, last: p };
      this.eraseAt(c, p, p);
    } else if (tool === 'lasso') {
      if (this.sel && this.sel.c === c && this.inSel(p)) {
        this.active = { ...base, type: 'move', start: p, dx: 0, dy: 0, before: this.ed.snap(c.page) };
      } else {
        if (this.sel) this.clearSelection();
        this.active = { ...base, type: 'lasso', poly: [p.x, p.y] };
      }
    }
  }

  onMove(e) {
    if (this.touches.has(e.pointerId)) { this.touchMove(e); return; }
    const a = this.active;
    if (!a || a.id !== e.pointerId) return;
    if (a.type === 'pan') {
      this.el.scrollLeft -= e.clientX - a.x; this.el.scrollTop -= e.clientY - a.y;
      a.x = e.clientX; a.y = e.clientY;
      return;
    }
    a.lastClient = { x: e.clientX, y: e.clientY };
    const c = a.c;
    if (a.type === 'draw') this.addPoints(e);
    else if (a.type === 'erase') {
      const evs = e.getCoalescedEvents?.() || [e];
      for (const ev of evs) { const p = this.local(ev, c); this.eraseAt(c, a.last, p); a.last = p; }
    } else if (a.type === 'lasso') {
      const p = this.local(e, c);
      a.poly.push(p.x, p.y);
      this.drawLassoLive(c, a.poly);
    } else if (a.type === 'move') {
      const p = this.local(e, c);
      a.dx = p.x - a.start.x; a.dy = p.y - a.start.y;
      this.previewMove(a.dx, a.dy);
    } else if (a.type === 'area') {
      a.p1 = this.local(e, c);
      this.drawAreaLive(c, a.p0, a.p1);
    }
  }

  drawAreaLive(c, p0, p1) {
    const g = c.live.getContext('2d'), s = c.scale;
    g.clearRect(0, 0, c.live.width, c.live.height);
    const x = Math.min(p0.x, p1.x) * s, y = Math.min(p0.y, p1.y) * s, w = Math.abs(p1.x - p0.x) * s, h = Math.abs(p1.y - p0.y) * s;
    g.fillStyle = 'rgba(220, 38, 38, 0.12)'; g.fillRect(x, y, w, h);
    g.setLineDash([6 * (window.devicePixelRatio || 1), 4 * (window.devicePixelRatio || 1)]);
    g.strokeStyle = '#dc2626'; g.lineWidth = 1.5 * (window.devicePixelRatio || 1); g.strokeRect(x, y, w, h);
    g.setLineDash([]);
  }

  onUp(e, cancelled = false) {
    if (this.touches.has(e.pointerId)) { this.touchUp(e); return; }
    const a = this.active;
    if (!a || a.id !== e.pointerId) return;
    if (a.pointerType === 'pen') { this.penDown = false; this.penUpAt = performance.now(); }
    this.active = null;
    this.el.classList.remove('panning');
    const c = a.c;
    if (a.type === 'draw') {
      const s = a.s;
      if (!cancelled && s.p.length) { // land exactly where the pen lifted (smoothing lags behind)
        const { x, y } = this.local(e, c);
        const n = s.p.length;
        if (Math.hypot(x - s.p[n - 3], y - s.p[n - 2]) > 0.3) s.p.push(x, y, s.p[n - 1]);
      }
      this.clearLive(c, a.liveBox);
      if (s.p.length < 3) return;
      s.p = ink.simplify(s.p);
      this.ed.change(c.page, () => c.page.strokes.push(s), { side: this });
      ink.drawStroke(c.ink.getContext('2d'), s, c.scale);
    } else if (a.type === 'erase') {
      this.clearLive(c);
      if (a.removed) this.ed.record(c.page, a.before, { side: this });
    } else if (a.type === 'lasso') {
      this.clearLive(c);
      if (!cancelled) this.selectPoly(c, a.poly);
    } else if (a.type === 'move') {
      this.commitMove(a);
    } else if (a.type === 'area') {
      this.clearLive(c);
      const page = c.page;
      const x = Math.max(0, Math.min(a.p0.x, a.p1.x)), y = Math.max(0, Math.min(a.p0.y, a.p1.y));
      const w = Math.min(page.w, Math.max(a.p0.x, a.p1.x)) - x, h = Math.min(page.h, Math.max(a.p0.y, a.p1.y)) - y;
      if (cancelled || w < 3 || h < 3) { if (!cancelled) toast('Drag a box over the part of the page you want to remove.'); return; }
      const r = v => Math.round(v * 10) / 10;
      this.ed.change(page, () => { page.edits = [...(page.edits || []), { id: uid('e'), type: 'area', x: r(x), y: r(y), w: r(w), h: r(h), fill: 'auto' }]; });
      this.ed.refreshAll(page.id, { bg: true });
    }
  }

  capture(id) { try { this.el.setPointerCapture(id); } catch { /* pointer already gone */ } }

  cancelActive() {
    const a = this.active;
    if (!a) return;
    this.active = null;
    if (a.c) this.clearLive(a.c);
    if (a.type === 'move' && this.sel) { this.previewMove(0, 0); }
  }

  // ---------- handwriting ----------
  addPoints(e) {
    const a = this.active, c = a.c;
    const evs = e.getCoalescedEvents?.() || [e];
    const usePressure = settings.pressure && e.pointerType === 'pen';
    const pts = a.s.p;
    for (const ev of evs.length ? evs : [e]) {
      let { x, y } = this.local(ev, c);
      a.prevRaw = a.raw; a.raw = { x, y, t: ev.timeStamp || performance.now() };
      const n = pts.length;
      if (n) {
        const lx = pts[n - 3], ly = pts[n - 2];
        if (Math.hypot(x - lx, y - ly) < 0.15) continue;
        x = lx + (x - lx) * 0.7; y = ly + (y - ly) * 0.7; // light smoothing
      }
      let pr = usePressure ? (ev.pressure || 0.5) : 0.5;
      if (usePressure && n) pr = pts[n - 1] * 0.5 + pr * 0.5;
      pts.push(x, y, pr);
    }
    // Where the pen tip is heading: the browser's own prediction if it has one, else a short extrapolation.
    a.pred = null;
    const pe = e.getPredictedEvents?.();
    if (pe?.length) a.pred = this.local(pe[pe.length - 1], c);
    else if (a.raw && a.prevRaw) {
      const dt = Math.max(1, a.raw.t - a.prevRaw.t);
      if (dt < 40) {
        const k = Math.min(1, 14 / dt), dx = (a.raw.x - a.prevRaw.x) * k, dy = (a.raw.y - a.prevRaw.y) * k;
        const d = Math.hypot(dx, dy), lim = 5;
        if (d > 0.2) a.pred = { x: a.raw.x + dx * Math.min(1, lim / d), y: a.raw.y + dy * Math.min(1, lim / d) };
      }
    }
    this.drawLive();
  }

  drawLive = throttleRAF(() => {
    const a = this.active;
    if (!a || a.type !== 'draw') return;
    const c = a.c, s = a.s, sc = c.scale;
    const g = c.live.getContext('2d');
    // The stored points are lightly smoothed and trail the pen a little; on screen, run the ink all the
    // way to the real pen position plus a short look-ahead, so it stays under the tip.
    let p = s.p;
    const n = p.length;
    if (n && a.raw) {
      const pr = p[n - 1];
      p = p.slice();
      if (Math.hypot(a.raw.x - p[n - 3], a.raw.y - p[n - 2]) > 0.05) p.push(a.raw.x, a.raw.y, pr);
      if (a.pred && s.t !== 'hl') p.push(a.pred.x, a.pred.y, pr);
    }
    // Only wipe the part of the layer the previous frame drew on (much faster than the whole page on iPad).
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < p.length; i += 3) {
      if (p[i] < x0) x0 = p[i]; if (p[i] > x1) x1 = p[i];
      if (p[i + 1] < y0) y0 = p[i + 1]; if (p[i + 1] > y1) y1 = p[i + 1];
    }
    const pad = s.w * 2 + 3;
    const box = [Math.floor((x0 - pad) * sc), Math.floor((y0 - pad) * sc), Math.ceil((x1 + pad) * sc), Math.ceil((y1 + pad) * sc)];
    const old = a.liveBox || box;
    g.clearRect(Math.min(old[0], box[0]), Math.min(old[1], box[1]), Math.max(old[2], box[2]) - Math.min(old[0], box[0]), Math.max(old[3], box[3]) - Math.min(old[1], box[1]));
    a.liveBox = box;
    ink.drawStroke(g, p === s.p ? s : { ...s, p }, sc);
  });

  clearLive(c, box) {
    const g = c.live.getContext('2d');
    if (box && !(this.sel?.c === c)) g.clearRect(box[0], box[1], box[2] - box[0], box[3] - box[1]);
    else g.clearRect(0, 0, c.live.width, c.live.height);
    if (this.sel?.c === c) this.drawSelection();
  }

  // ---------- eraser ----------
  eraseAt(c, from, to) {
    const r = this.ed.eraserSize / Math.max(0.6, Math.min(this.zoom, 2));
    const a = this.active;
    const dist = Math.hypot(to.x - from.x, to.y - from.y);
    const steps = Math.max(1, Math.ceil(dist / (r / 2)));
    let strokes = c.page.strokes, changed = false;
    for (let i = 0; i <= steps; i++) {
      const x = from.x + (to.x - from.x) * i / steps, y = from.y + (to.y - from.y) * i / steps;
      const keep = strokes.filter(s => !ink.hitStroke(s, x, y, r));
      if (keep.length !== strokes.length) { strokes = keep; changed = true; }
    }
    if (changed) { c.page.strokes = strokes; a.removed = true; this.redrawInk(c); }
    // eraser cursor
    const g = c.live.getContext('2d');
    g.clearRect(0, 0, c.live.width, c.live.height);
    g.strokeStyle = 'rgba(120,120,120,0.8)'; g.lineWidth = 1.5;
    g.beginPath(); g.arc(to.x * c.scale, to.y * c.scale, r * c.scale, 0, 6.283); g.stroke();
  }

  // ---------- lasso selection ----------
  drawLassoLive(c, poly) {
    const g = c.live.getContext('2d'), s = c.scale;
    g.clearRect(0, 0, c.live.width, c.live.height);
    g.save();
    g.setLineDash([6, 5]); g.lineWidth = 1.5; g.strokeStyle = '#4f46e5'; g.fillStyle = 'rgba(79,70,229,0.06)';
    g.beginPath(); g.moveTo(poly[0] * s, poly[1] * s);
    for (let i = 2; i < poly.length; i += 2) g.lineTo(poly[i] * s, poly[i + 1] * s);
    g.closePath(); g.fill(); g.stroke();
    g.restore();
  }

  selectPoly(c, poly) {
    if (poly.length < 6) return;
    const page = c.page;
    const strokes = new Set(page.strokes.filter(s => ink.strokeInPoly(s, poly)).map(s => s.id));
    const texts = new Set((page.texts || []).filter(t => ink.pointInPoly(t.x + 10, t.y + t.size / 2, poly)).map(t => t.id));
    const images = new Set((page.images || []).filter(im => ink.pointInPoly(im.x + im.w / 2, im.y + im.h / 2, poly)).map(im => im.id));
    if (!strokes.size && !texts.size && !images.size) return;
    this.sel = { c, strokes, texts, images };
    this.updateSelBox();
    this.drawSelection();
    this.showSelBar();
  }

  selectItems(c, { strokes = [], texts = [], images = [] }) {
    if (this.sel) this.clearSelection();
    this.sel = { c, strokes: new Set(strokes), texts: new Set(texts), images: new Set(images) };
    this.updateSelBox(); this.drawSelection(); this.showSelBar();
  }

  updateSelBox() {
    const { c, strokes, texts, images } = this.sel;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const add = (a, b, cc, d) => { x0 = Math.min(x0, a); y0 = Math.min(y0, b); x1 = Math.max(x1, cc); y1 = Math.max(y1, d); };
    for (const s of c.page.strokes) if (strokes.has(s.id)) { const b = ink.strokeBBox(s); add(b.x0, b.y0, b.x1, b.y1); }
    for (const t of c.page.texts || []) if (texts.has(t.id)) {
      const el = c.texts.querySelector(`[data-id="${t.id}"]`);
      add(t.x, t.y, t.x + (el ? el.offsetWidth : 100), t.y + (el ? el.offsetHeight : t.size * 1.4));
    }
    for (const im of c.page.images || []) if (images.has(im.id)) add(im.x, im.y, im.x + im.w, im.y + im.h);
    this.sel.box = { x0: x0 - 6, y0: y0 - 6, x1: x1 + 6, y1: y1 + 6 };
  }

  inSel(p) {
    const b = this.sel?.box;
    return b && p.x >= b.x0 && p.x <= b.x1 && p.y >= b.y0 && p.y <= b.y1;
  }

  drawSelection(dx = 0, dy = 0) {
    const { c, box } = this.sel;
    const g = c.live.getContext('2d'), s = c.scale;
    g.clearRect(0, 0, c.live.width, c.live.height);
    g.save();
    g.setLineDash([6, 5]); g.lineWidth = 1.5; g.strokeStyle = '#4f46e5'; g.fillStyle = 'rgba(79,70,229,0.05)';
    g.fillRect((box.x0 + dx) * s, (box.y0 + dy) * s, (box.x1 - box.x0) * s, (box.y1 - box.y0) * s);
    g.strokeRect((box.x0 + dx) * s, (box.y0 + dy) * s, (box.x1 - box.x0) * s, (box.y1 - box.y0) * s);
    g.restore();
  }

  previewMove(dx, dy) {
    const sel = this.sel, c = sel.c;
    this.redrawInk(c, { exclude: dx || dy ? sel.strokes : null });
    this.drawSelection(dx, dy);
    if (dx || dy) {
      const g = c.live.getContext('2d');
      g.save(); g.translate(dx * c.scale, dy * c.scale);
      ink.drawStrokes(g, c.page.strokes.filter(s => sel.strokes.has(s.id)), c.scale);
      g.restore();
    }
    for (const id of sel.texts) { const el = c.texts.querySelector(`[data-id="${id}"]`); if (el) el.style.translate = `${dx}px ${dy}px`; }
    for (const id of sel.images) { const el = c.imgs.querySelector(`[data-id="${id}"]`); if (el) el.style.translate = `${dx}px ${dy}px`; }
    this.selBar?.style.setProperty('translate', `${dx * this.zoom}px ${dy * this.zoom}px`);
  }

  commitMove(a) {
    const sel = this.sel, c = sel.c, page = c.page;
    const { dx, dy } = a;
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) { this.previewMove(0, 0); return; }
    this.transformSelection(s => ink.translateStroke(s, dx, dy), o => ({ ...o, x: ink.round(o.x + dx), y: ink.round(o.y + dy) }), a.before);
    void page;
  }

  /** Apply fs to selected strokes and fo to selected texts/images, with undo. */
  transformSelection(fs, fo, before) {
    const sel = this.sel, c = sel.c, page = c.page;
    before = before || this.ed.snap(page);
    const newIds = new Set();
    page.strokes = page.strokes.map(s => { if (!sel.strokes.has(s.id)) return s; const n = fs(s); newIds.add(n.id); return n; });
    page.texts = (page.texts || []).map(t => sel.texts.has(t.id) ? fo(t, 'text') : t);
    page.images = (page.images || []).map(im => sel.images.has(im.id) ? fo(im, 'image') : im);
    sel.strokes = newIds;
    this.ed.record(page, before, { side: this });
    this.redrawInk(c); this.buildTexts(c); this.buildImages(c);
    this.updateSelBox(); this.drawSelection(); this.showSelBar();
  }

  showSelBar() {
    this.selBar?.remove();
    const { c, box } = this.sel;
    const bar = this.ed.selectionBar(this);
    bar.classList.add('sel-bar');
    bar.style.top = Math.max(-40, box.y0 * this.zoom - 46) + 'px';
    c.el.append(bar);
    const maxLeft = c.page.w * this.zoom - bar.offsetWidth;
    bar.style.left = Math.max(0, Math.min(box.x0 * this.zoom, maxLeft)) + 'px';
    this.selBar = bar;
  }

  clearSelection() {
    if (!this.sel) return;
    const c = this.sel.c;
    this.sel = null;
    this.selBar?.remove(); this.selBar = null;
    const g = c.live.getContext('2d');
    g.clearRect(0, 0, c.live.width, c.live.height);
  }

  deleteSelection() {
    const sel = this.sel; if (!sel) return;
    const page = sel.c.page;
    this.ed.change(page, () => {
      page.strokes = page.strokes.filter(s => !sel.strokes.has(s.id));
      page.texts = (page.texts || []).filter(t => !sel.texts.has(t.id));
      page.images = (page.images || []).filter(i => !sel.images.has(i.id));
    }, { side: this });
    const c = sel.c;
    this.clearSelection();
    this.redrawInk(c); this.buildTexts(c); this.buildImages(c);
  }

  selectionContent() {
    const sel = this.sel; if (!sel) return null;
    const page = sel.c.page;
    return {
      strokes: page.strokes.filter(s => sel.strokes.has(s.id)),
      texts: (page.texts || []).filter(t => sel.texts.has(t.id)),
      images: (page.images || []).filter(i => sel.images.has(i.id)),
      box: { ...sel.box },
    };
  }

  // ---------- text boxes ----------
  newText(c, p) {
    const t = { id: uid('t'), x: ink.round(p.x), y: ink.round(p.y - this.ed.textSize * 0.7), text: '', size: this.ed.textSize, c: this.ed.color };
    const el = this.textEl(c, t);
    c.texts.append(el);
    this.beginEdit(c, el, t, true);
  }

  editText(c, id) {
    const t = (c.page.texts || []).find(x => x.id === id);
    const el = c.texts.querySelector(`[data-id="${id}"]`);
    if (t && el) this.beginEdit(c, el, t, false);
  }

  beginEdit(c, el, t, isNew) {
    el.contentEditable = 'true';
    el.classList.add('editing');
    el.spellcheck = true;
    setTimeout(() => {
      el.focus();
      const r = document.createRange(); r.selectNodeContents(el); r.collapse(false);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
    }, 0);
    const finish = () => {
      el.removeEventListener('blur', finish);
      el.contentEditable = 'false';
      el.classList.remove('editing');
      const text = el.innerText.replace(/\n$/, '');
      const page = c.page;
      if (isNew) {
        if (text.trim()) this.ed.change(page, () => { page.texts = [...(page.texts || []), { ...t, text }]; }, { side: this });
        else el.remove();
      } else if (text !== t.text) {
        this.ed.change(page, () => {
          page.texts = text.trim() ? page.texts.map(x => x.id === t.id ? { ...x, text } : x) : page.texts.filter(x => x.id !== t.id);
        }, { side: this });
      }
      this.buildTexts(c);
    };
    el.addEventListener('blur', finish);
    el.addEventListener('keydown', ev => {
      ev.stopPropagation();
      if (ev.key === 'Escape') el.blur();
    });
  }

  // ---------- editing the PDF's own text ----------
  /** Load the text runs of mounted PDF pages ahead of time (iPad only shows the keyboard within the tap). */
  prefetchRuns() {
    for (const c of this.mounted.values()) if (c.page.bg?.type === 'pdf') pageRuns(c.page.bg.asset, c.page.bg.index).catch(() => {});
  }

  async editPdfText(c, p, ev) {
    const page = c.page;
    if (page.bg?.type !== 'pdf') { toast('Edit text works on PDF pages. Use the Type text tool (T) to add text here.'); return; }
    this.finishPdfEdit?.();
    let runs = peekRuns(page.bg.asset, page.bg.index);
    if (!runs) {
      try { runs = await pageRuns(page.bg.asset, page.bg.index); } catch (e) { toast('Could not read this PDF page: ' + (e.message || e)); return; }
    }
    const run = runAt(runs.items, p.x, p.y);
    if (!run) { toast('No typed text here. Tap a word or number. (Scanned pages and handwriting can’t be edited.)', { timeout: 4000 }); return; }
    const existing = (page.edits || []).find(e => e.idx === run.idx && e.orig === run.str);
    const colors = existing ? { color: existing.color, bg: existing.bgc } : sampleColors(c.bg, run, c.scale);
    const face = existing?.face || faceOf(runs.page, run.font, run.generic);
    const lh = (run.asc + run.desc) * run.size;
    const box = h('div', {
      class: 'pdfedit-box', contentEditable: 'true', spellcheck: 'false',
      style: {
        left: (run.x - run.size * 0.04) + 'px', top: (run.base - run.asc * run.size) + 'px',
        minWidth: (run.w + run.size * 0.08) + 'px', height: lh + 'px', lineHeight: lh + 'px',
        fontSize: run.size + 'px', fontFamily: cssFamily(face, run.font),
        fontWeight: face.bold ? '700' : '400', fontStyle: face.italic ? 'italic' : 'normal',
        color: colors.color, background: colors.bg, padding: `0 ${run.size * 0.04}px`,
      },
    }, existing ? existing.text : run.str);
    c.texts.append(box);
    box.focus();
    // Put the caret where the user tapped.
    const r = document.caretRangeFromPoint?.(ev.clientX, ev.clientY);
    if (r && box.contains(r.startContainer)) { const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r); }
    else { const rr = document.createRange(); rr.selectNodeContents(box); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(rr); }

    let done = false;
    const finish = (save = true) => {
      if (done) return;
      done = true;
      this.finishPdfEdit = null;
      box.removeEventListener('blur', onBlur);
      const text = box.textContent.replace(/\s*[\r\n]+\s*/g, ' ');
      box.remove();
      if (!save) return;
      const prev = existing ? existing.text : run.str;
      if (text === prev) return;
      this.ed.change(page, () => {
        const others = (page.edits || []).filter(e => !(e.idx === run.idx && e.orig === run.str));
        page.edits = text === run.str ? others : [...others, {
          id: existing?.id || uid('e'), idx: run.idx, orig: run.str, text,
          x: run.x, base: run.base, size: run.size, w: run.w, asc: run.asc, desc: run.desc,
          color: colors.color, bgc: colors.bg, face,
        }];
      });
      this.ed.refreshAll(page.id, { bg: true });
    };
    const onBlur = () => finish(true);
    this.finishPdfEdit = () => finish(true);
    box.addEventListener('blur', onBlur);
    box.addEventListener('keydown', k => {
      k.stopPropagation();
      if (k.key === 'Enter') { k.preventDefault(); finish(true); }
      if (k.key === 'Escape') { k.preventDefault(); finish(false); }
    });
    box.addEventListener('paste', k => { k.preventDefault(); document.execCommand('insertText', false, (k.clipboardData.getData('text/plain') || '').replace(/\s+/g, ' ')); });
  }

  addTextAt(page, x, y, text, opts = {}) {
    const t = { id: uid('t'), x, y, text, size: opts.size || this.ed.textSize, c: opts.c || this.ed.color };
    this.ed.change(page, () => { page.texts = [...(page.texts || []), t]; }, { side: this });
    this.refreshPage(page.id);
    return t;
  }

  // ---------- finger gestures: pan, pinch-zoom, 2-finger tap = undo ----------
  touchDown(e) {
    this.capture(e.pointerId);
    this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const n = this.touches.size;
    if (n === 1) this.gesture = { start: performance.now(), maxN: 1, moved: 0, vx: 0, vy: 0, lt: performance.now() };
    if (this.gesture) {
      if (n > this.gesture.maxN && n >= 2 && performance.now() - this.gesture.start > 160) this.gesture.staggered = true; // fingers landed apart: a palm, not a tap
      this.gesture.maxN = Math.max(this.gesture.maxN, n);
    }
    if (n === 2) this.startPinch();
  }
  startPinch() {
    const [a, b] = [...this.touches.values()];
    this.pinch = { d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, z0: this.zoom, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
  }
  touchMove(e) {
    const prev = this.touches.get(e.pointerId);
    const cur = { x: e.clientX, y: e.clientY };
    this.touches.set(e.pointerId, cur);
    const g = this.gesture;
    if (g) g.moved += Math.hypot(cur.x - prev.x, cur.y - prev.y);
    if (this.touches.size === 1) {
      const dx = cur.x - prev.x, dy = cur.y - prev.y;
      this.el.scrollLeft -= dx; this.el.scrollTop -= dy;
      const now = performance.now(), dt = Math.max(1, now - g.lt);
      g.vx = 0.8 * (dx / dt) + 0.2 * g.vx; g.vy = 0.8 * (dy / dt) + 0.2 * g.vy; g.lt = now;
    } else if (this.touches.size >= 2 && this.pinch) {
      const [a, b] = [...this.touches.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
      this.el.scrollLeft -= cx - this.pinch.cx; this.el.scrollTop -= cy - this.pinch.cy;
      this.pinch.cx = cx; this.pinch.cy = cy;
      const z = this.pinch.z0 * d / this.pinch.d0;
      if (Math.abs(z - this.zoom) / this.zoom > 0.01) this.setZoom(z, { x: cx, y: cy });
    }
  }
  touchUp(e) {
    this.touches.delete(e.pointerId);
    const g = this.gesture;
    if (this.touches.size === 1) { this.pinch = null; }
    if (this.touches.size === 0) {
      this.pinch = null;
      if (g) {
        // A tap right after writing is almost always the hand resting, never undo then.
        const sincePen = performance.now() - Math.max(this.penUpAt || 0, this.penActiveAt || 0);
        const quick = performance.now() - g.start < 300 && g.moved < 24 && !g.staggered && sincePen > 1500;
        if (quick && g.maxN === 2) this.ed.undo();
        else if (quick && g.maxN === 3) this.ed.redo();
        else if (g.maxN === 1 && performance.now() - g.lt < 80) this.momentum(g.vx, g.vy);
      }
      this.gesture = null;
    }
  }
  momentum(vx, vy) {
    let last = performance.now();
    const step = now => {
      const dt = now - last; last = now;
      this.el.scrollLeft -= vx * dt; this.el.scrollTop -= vy * dt;
      const decay = Math.pow(0.995, dt);
      vx *= decay; vy *= decay;
      if (Math.abs(vx) + Math.abs(vy) > 0.02) this.momentumId = requestAnimationFrame(step);
    };
    this.momentumId = requestAnimationFrame(step);
  }
  stopMomentum() { cancelAnimationFrame(this.momentumId); }

  /** Render a page (background + ink + typed text) to a canvas, e.g. for AI or thumbnails. */
  static async renderPageImage(page, scale = 1.5) {
    const cv = document.createElement('canvas');
    cv.width = Math.round(page.w * scale); cv.height = Math.round(page.h * scale);
    const g = cv.getContext('2d');
    ink.drawTemplate(g, page, scale);
    try {
      if (page.bg?.type === 'pdf') { await renderPdfInto(g, page.bg.asset, page.bg.index, scale).promise; await drawEdits(g, page, scale); }
      else if (page.bg?.type === 'image') g.drawImage(await getBitmap(page.bg.asset), 0, 0, cv.width, cv.height);
      else if (page.bg?.type === 'html') await drawHtmlPage(g, page, scale);
    } catch (e) { console.warn(e); }
    for (const im of page.images || []) {
      try { g.drawImage(await getBitmap(im.asset), im.x * scale, im.y * scale, im.w * scale, im.h * scale); } catch { /* skip */ }
    }
    ink.drawStrokes(g, page.strokes, scale);
    for (const t of page.texts || []) {
      g.fillStyle = t.c; g.font = `${t.size * scale}px system-ui, sans-serif`;
      wrapText(g, t.text, t.x * scale, (t.y + t.size) * scale, (page.w - t.x - 12) * scale, t.size * 1.35 * scale, page.h * scale);
    }
    return cv;
  }
}

function wrapText(g, text, x, y, maxW, lh, maxY) {
  for (const para of String(text).split('\n')) {
    let line = '';
    for (const word of para.split(' ')) {
      const test = line ? line + ' ' + word : word;
      if (g.measureText(test).width > maxW && line) { g.fillText(line, x, y); y += lh; line = word; if (y > maxY) return; }
      else line = test;
    }
    g.fillText(line, x, y); y += lh;
    if (y > maxY) return;
  }
}
