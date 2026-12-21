// The notebook editor: toolbar, main pages, split view with attached documents,
// undo/redo, keyboard shortcuts, side panels (AI, recordings, search).
import { h, uid, debounce, throttleRAF, pickFiles, clamp, isTouchDevice } from './util.js';
import { icon } from './icons.js';
import { toast, errorToast, popover, closeMenu, confirmDialog, promptDialog, iconBtn, modal } from './ui.js';
import * as store from './store.js';
import { settings } from './settings.js';
import { PageList } from './pageview.js';
import { fileToPages, ACCEPT, loadImage } from './docs.js';
import * as ink from './ink.js';
import { recorder, RecordingsPanel, RecordingBar } from './recorder.js';
import { AIPanel } from './ai.js';
import { exportPdf, shareOrDownload } from './exporter.js';

const TOOLS = [
  ['pen', 'pen', 'Pen (P)'],
  ['hl', 'highlighter', 'Highlighter (H)'],
  ['eraser', 'eraser', 'Eraser (E)'],
  ['lasso', 'lasso', 'Lasso select (L)'],
  ['text', 'text', 'Type text (T)'],
  ['pdftext', 'textEdit', 'Edit PDF text: tap a word or number to change it (X)'],
  ['area', 'areaErase', 'Remove area: drag a box over any part of a PDF page to wipe it out (R)'],
  ['hand', 'hand', 'Hand / scroll (Space)'],
];
const TEMPLATE_NAMES = { blank: 'Blank', lined: 'Lined', grid: 'Grid', dotted: 'Dotted', cornell: 'Cornell notes', music: 'Music staff' };

export class Editor {
  constructor(root, nb, { onExit, quick = false }) {
    this.root = root;
    this.nb = nb;
    this.onExit = onExit;
    // Quick edit: open a PDF/doc, edit, download. Nothing is saved on the device or in Drive.
    this.quick = quick;
    this.changed = false;
    this.tool = 'pen';
    this.colorIdx = 0; this.hlIdx = 0; this.widthIdx = 1; this.hlWidthIdx = 1; this.eraserIdx = 1;
    this.textSize = settings.textSize;
    this.undoStack = []; this.redoStack = [];
    this.thumbDirty = !quick && !store.getMeta(nb.id)?.thumb;
    this.saveSoon = debounce(() => this.save({ idle: true }), 1500);
    this.spaceDown = false;
    this.replay = null;
    this.build();
    this.keyHandler = e => this.onKey(e);
    this.keyUpHandler = e => { if (e.code === 'Space') { this.spaceDown = false; this.el.classList.remove('space'); } };
    document.addEventListener('keydown', this.keyHandler);
    document.addEventListener('keyup', this.keyUpHandler);
    this.visHandler = () => { if (document.visibilityState === 'hidden') { this.saveSoon.cancel(); this.save(); } };
    document.addEventListener('visibilitychange', this.visHandler);
    this.recUnsub = recorder.bus.on('state', () => this.updateRecUI());
    this.updateRecUI();
  }

  // ---------- getters used by PageList ----------
  get color() { return settings.colors[this.colorIdx] || '#111'; }
  get hlColor() { return settings.hlColors[this.hlIdx] || '#fde047'; }
  get penWidth() { return settings.penWidths[this.widthIdx]; }
  get hlWidth() { return settings.hlWidths[this.hlWidthIdx]; }
  get eraserSize() { return [5, 11, 22][this.eraserIdx]; }
  fingerDraws() {
    if (settings.fingerDraw === 'always') return true;
    if (settings.fingerDraw === 'never') return false;
    return !localStorage.getItem('margin-pen-seen');
  }
  penSeen() {
    if (settings.fingerDraw === 'auto' && !localStorage.getItem('margin-pen-seen')) {
      localStorage.setItem('margin-pen-seen', '1');
      toast('Stylus detected — fingers now scroll & zoom, the pen writes. (Change in Settings)', { timeout: 5000 });
    }
  }
  recordingStamp() {
    return recorder.activeFor(this.nb.id) ? { id: recorder.recId, t: Math.round(recorder.elapsed() * 10) / 10 } : null;
  }
  replayDim() {
    const r = this.replay;
    if (!r || !r.active) return null;
    return s => s.rec && s.rec.id === r.id && s.rec.t > r.time;
  }

  // ---------- DOM ----------
  build() {
    this.el = h('div', { class: 'editor tool-pen' });
    this.titleInput = h('input', { class: 'title-input', value: this.nb.title, 'aria-label': 'Notebook title', onchange: () => this.rename(this.titleInput.value) });
    this.titleInput.addEventListener('keydown', e => { if (e.key === 'Enter') this.titleInput.blur(); e.stopPropagation(); });
    this.undoBtn = iconBtn('undo', 'Undo (Ctrl+Z)', () => this.undo());
    this.redoBtn = iconBtn('redo', 'Redo (Ctrl+Y)', () => this.redo());

    this.toolBtns = {};
    const toolsBox = h('div', { class: 'tool-group' }, TOOLS.map(([id, ic, label]) => {
      const b = h('button', { class: 'tool-btn', title: label, 'aria-label': label, html: icon(ic, 22), onclick: () => this.setTool(id, true) });
      this.toolBtns[id] = b;
      return b;
    }));
    this.swatchBox = h('div', { class: 'swatches' });
    this.widthBox = h('div', { class: 'widths' });
    this.recBtn = h('button', { class: 'icon-btn rec-btn', title: 'Record lecture', html: icon('mic'), onclick: () => this.toggleRecording() });

    const right = this.quick
      ? h('div', { class: 'tb-right' },
        h('span', { class: 'quick-pill', title: 'Quick edit: this file is not saved on this device or in Google Drive. Download it when you are done.' }, 'Not saved'),
        iconBtn('pages', 'Pages: delete pages', () => this.managePages()),
        iconBtn('search', 'Search (Ctrl+F)', () => this.togglePanel('find')),
        iconBtn('more', 'More', e => this.moreMenu(e.currentTarget)),
        h('button', { class: 'btn dl-btn', title: 'Download as a Word document (.docx) that keeps the same layout, tables, colours and fonts', onclick: () => this.exportWord() }, h('span', { html: icon('file', 16) }), h('span', null, 'Word')),
        h('button', { class: 'btn primary dl-btn', title: 'Download the edited PDF (Ctrl+E)', onclick: () => this.exportNotebook() }, h('span', { html: icon('download', 16) }), h('span', null, 'PDF')))
      : h('div', { class: 'tb-right' },
        this.recBtn,
        iconBtn('columns', 'Documents side-by-side', e => this.docsMenu(e.currentTarget)),
        iconBtn('sparkles', 'AI assistant', () => this.togglePanel('ai'), 'ai-btn'),
        iconBtn('headphones', 'Recordings & transcripts', () => this.togglePanel('rec')),
        iconBtn('search', 'Search in notebook (Ctrl+F)', () => this.togglePanel('find')),
        iconBtn('more', 'More', e => this.moreMenu(e.currentTarget)));
    const top = h('header', { class: 'etop' },
      h('div', { class: 'tb-left' },
        iconBtn('back', this.quick ? 'Close' : 'Back to library', () => this.exit()),
        this.titleInput,
        this.undoBtn, this.redoBtn),
      h('div', { class: 'etools' }, toolsBox, h('div', { class: 'tb-sep' }), this.swatchBox, h('div', { class: 'tb-sep' }), this.widthBox),
      right,
    );
    if (this.quick) this.el.classList.add('quick');

    this.mainPL = new PageList(this, this.nb, { side: 'main' });
    this.mainPane = h('section', { class: 'pane main-pane' }, this.mainPL.el);
    this.docPane = h('section', { class: 'pane doc-pane hidden' });
    this.panelHost = h('aside', { class: 'panel-host hidden' });
    this.body = h('div', { class: 'ebody' }, this.docPane, this.mainPane, this.panelHost);
    this.recBarHost = h('div', { class: 'recbar-host' });
    this.pageInd = h('button', { class: 'page-ind', title: 'Go to page', onclick: () => this.gotoPagePrompt() });
    this.mainPL.el.addEventListener('scroll', throttleRAF(() => this.updatePageInd()), { passive: true });

    this.el.append(top, this.recBarHost, this.body, this.pageInd, this.dropOverlay());
    this.root.append(this.el);
    this.mainPL.fitWidth();
    this.renderSwatches();
    this.updateUndoUI();
    setTimeout(() => this.updatePageInd(), 50);
    if (this.quick) {
      this.setTool('pdftext');
      const hasPdf = this.nb.pages.some(p => p.bg?.type === 'pdf');
      toast(hasPdf ? 'Tap any word or number to change it. Press Download when you are done. Nothing is saved.'
        : 'Add text with the T tool or write with the pen, then press Download. Nothing is saved.', { timeout: 6000 });
      if (!hasPdf) this.setTool('text');
      this.unloadHandler = e => { if (this.changed) { e.preventDefault(); e.returnValue = ''; } };
      window.addEventListener('beforeunload', this.unloadHandler);
    }
    if (!this.quick && this.nb.docs?.length && this.nb.lastDoc) {
      const d = this.nb.docs.find(x => x.id === this.nb.lastDoc);
      if (d) this.openDoc(d.id);
    }
  }

  updatePageInd() {
    const pl = this.mainPL;
    this.pageInd.textContent = `${pl.currentIndex() + 1} / ${this.nb.pages.length}`;
  }

  async gotoPagePrompt() {
    const v = await promptDialog(`Go to page (1–${this.nb.pages.length})`, String(this.mainPL.currentIndex() + 1), { ok: 'Go' });
    const n = parseInt(v, 10);
    if (n) this.mainPL.scrollToPage(n - 1);
  }

  setTool(id, fromClick) {
    if (fromClick && id === this.tool && id !== 'hand') { this.toolOptions(this.toolBtns[id]); return; }
    this.tool = id;
    for (const [k, b] of Object.entries(this.toolBtns)) b.classList.toggle('active', k === id);
    this.el.className = this.el.className.replace(/tool-\w+/, 'tool-' + id);
    for (const pl of this.lists()) {
      if (id !== 'lasso') pl.clearSelection();
      if (id !== 'pdftext') pl.finishPdfEdit?.();
      else pl.prefetchRuns();
    }
    if (id === 'pdftext' && fromClick && !localStorage.getItem('margin-pdftext-tip')) {
      localStorage.setItem('margin-pdftext-tip', '1');
      toast('Tap any typed word or number in a PDF, change it, then press Enter. It keeps the original font, size and colour.', { timeout: 6000 });
    }
    this.renderSwatches();
  }

  toolOptions(anchor) {
    if (this.tool === 'pen') {
      popover(anchor, [
        { header: 'Pen type' },
        { label: 'Fountain pen (pressure)', checked: settings.penStyle === 'fountain', onClick: () => { settings.penStyle = 'fountain'; } },
        { label: 'Ballpoint (even width)', checked: settings.penStyle === 'ballpoint', onClick: () => { settings.penStyle = 'ballpoint'; } },
      ], { align: 'start' });
    } else if (this.tool === 'text') {
      popover(anchor, [{ header: 'Text size' }, ...[12, 14, 16, 20, 26, 34].map(s => ({ label: s + ' pt', checked: this.textSize === s, onClick: () => { this.textSize = s; settings.textSize = s; } }))], { align: 'start' });
    }
  }

  renderSwatches() {
    const isHl = this.tool === 'hl';
    const colors = isHl ? settings.hlColors : settings.colors;
    const cur = isHl ? this.hlIdx : this.colorIdx;
    this.swatchBox.textContent = '';
    colors.forEach((c, i) => {
      const b = h('button', { class: 'swatch' + (i === cur ? ' active' : ''), title: 'Color — double-click/long-press to change', style: { '--c': c } });
      b.addEventListener('click', () => {
        if (isHl) this.hlIdx = i; else this.colorIdx = i;
        if (this.tool === 'eraser' || this.tool === 'hand' || this.tool === 'lasso') this.setTool(isHl ? 'hl' : 'pen');
        this.renderSwatches();
      });
      let lp;
      b.addEventListener('pointerdown', () => { lp = setTimeout(() => this.editSwatch(i, isHl, b), 550); });
      b.addEventListener('pointerup', () => clearTimeout(lp));
      b.addEventListener('pointerleave', () => clearTimeout(lp));
      b.addEventListener('dblclick', () => this.editSwatch(i, isHl, b));
      this.swatchBox.append(b);
    });
    // widths
    this.widthBox.textContent = '';
    const isEr = this.tool === 'eraser';
    const arr = isEr ? [5, 11, 22] : isHl ? settings.hlWidths : settings.penWidths;
    const wi = isEr ? this.eraserIdx : isHl ? this.hlWidthIdx : this.widthIdx;
    arr.forEach((w, i) => {
      const dot = Math.round(isEr ? 4 + i * 4 : isHl ? 5 + i * 3 : 3 + i * 3);
      const b = h('button', { class: 'width-btn' + (i === wi ? ' active' : ''), title: isEr ? 'Eraser size' : 'Thickness' },
        h('span', { style: { width: dot + 'px', height: dot + 'px', background: isEr ? 'transparent' : (isHl ? this.hlColor : this.color), border: isEr ? '1.5px solid currentColor' : 'none' } }));
      b.onclick = () => { if (isEr) this.eraserIdx = i; else if (isHl) this.hlWidthIdx = i; else this.widthIdx = i; this.renderSwatches(); };
      this.widthBox.append(b);
    });
    for (const [k, b] of Object.entries(this.toolBtns)) b.classList.toggle('active', k === this.tool);
  }

  editSwatch(i, isHl, anchor) {
    const input = h('input', { type: 'color', value: (isHl ? settings.hlColors : settings.colors)[i] });
    const presets = ['#111827', '#6b7280', '#2563eb', '#0891b2', '#16a34a', '#ca8a04', '#ea580c', '#dc2626', '#db2777', '#9333ea', '#fde047', '#86efac', '#93c5fd', '#f9a8d4', '#fdba74'];
    const set = c => {
      const arr = [...(isHl ? settings.hlColors : settings.colors)];
      arr[i] = c;
      if (isHl) settings.hlColors = arr; else settings.colors = arr;
      this.renderSwatches();
    };
    input.addEventListener('input', () => set(input.value));
    popover(anchor, h('div', { class: 'color-pop' },
      h('div', { class: 'preset-grid' }, presets.map(c => h('button', { class: 'swatch', style: { '--c': c }, onclick: () => { set(c); closeMenu(); } }))),
      h('label', { class: 'field row' }, h('span', null, 'Custom'), input)), { align: 'center' });
  }

  lists() { return [this.mainPL, this.docPL].filter(Boolean); }
  refreshAll(pageId, opts) { for (const pl of this.lists()) pl.refreshPage(pageId, opts); }

  // ---------- history ----------
  snap(page) {
    return { strokes: page.strokes.slice(), texts: (page.texts || []).map(t => ({ ...t })), images: (page.images || []).map(i => ({ ...i })), edits: (page.edits || []).map(e => ({ ...e })) };
  }
  record(page, before) {
    this.undoStack.push({ pageId: page.id, before, after: this.snap(page) });
    if (this.undoStack.length > 300) this.undoStack.shift();
    this.redoStack = [];
    if (page === this.nb.pages[0]) this.thumbDirty = true;
    this.dirty();
  }
  change(page, fn) {
    const before = this.snap(page);
    fn();
    this.record(page, before);
  }
  findPage(id) {
    for (const p of this.nb.pages) if (p.id === id) return p;
    for (const d of this.nb.docs || []) for (const p of d.pages) if (p.id === id) return p;
    return null;
  }
  applySnap(page, s) {
    page.strokes = s.strokes.slice();
    page.texts = s.texts.map(t => ({ ...t }));
    page.images = s.images.map(i => ({ ...i }));
    const editsChanged = JSON.stringify(page.edits || []) !== JSON.stringify(s.edits || []);
    if (s.edits) page.edits = s.edits.map(e => ({ ...e }));
    for (const pl of this.lists()) { pl.clearSelection(); pl.refreshPage(page.id, { bg: editsChanged }); }
    if (page === this.nb.pages[0]) this.thumbDirty = true;
  }
  undo() {
    const op = this.undoStack.pop();
    if (!op) return;
    const page = this.findPage(op.pageId);
    if (page) this.applySnap(page, op.before);
    this.redoStack.push(op);
    this.dirty();
  }
  redo() {
    const op = this.redoStack.pop();
    if (!op) return;
    const page = this.findPage(op.pageId);
    if (page) this.applySnap(page, op.after);
    this.undoStack.push(op);
    this.dirty();
  }
  updateUndoUI() {
    this.undoBtn.disabled = !this.undoStack.length;
    this.redoBtn.disabled = !this.redoStack.length;
  }

  dirty() {
    this.updateUndoUI();
    if (this.quick) { this.changed = true; return; }
    this.saveSoon();
  }

  async save({ idle = false } = {}) {
    if (this.quick) return;
    if (idle) {
      // Never save in the middle of writing: saving briefly blocks the screen, which made the next letter lag.
      const now = performance.now();
      const writing = this.lists().some(pl => pl.active || pl.penDown || now - Math.max(pl.penUpAt || 0, pl.penActiveAt || 0) < 1200);
      if (writing) { this.saveSoon(); return; }
    }
    try {
      await store.saveNotebook(this.nb);
      // The cover picture is costly to draw (it can mean rendering a whole PDF page): refresh it at most twice a minute while working.
      if (this.thumbDirty && (!idle || performance.now() - (this.thumbAt || -1e9) > 30000)) {
        this.thumbAt = performance.now();
        this.thumbDirty = false;
        const cv = await PageList.renderPageImage(this.nb.pages[0], 0.45);
        await store.setThumb(this.nb.id, cv.toDataURL('image/jpeg', 0.72));
      }
    } catch (e) { errorToast(e, 'Could not save'); }
  }

  async rename(t) {
    t = t.trim() || 'Untitled notebook';
    this.nb.title = t;
    this.titleInput.value = t;
    this.dirty();
  }

  // ---------- pages ----------
  addPage(pl, afterIdx, template) {
    const holder = pl.holder;
    const ref = holder.pages[afterIdx] || holder.pages[holder.pages.length - 1];
    const d = this.nb.defaults || {};
    const p = store.newPage({
      w: ref && !ref.bg ? ref.w : undefined, h: ref && !ref.bg ? ref.h : undefined,
      size: d.size, landscape: d.landscape,
      template: template || (ref && !ref.bg ? ref.template : d.template || 'lined'),
      paper: ref && !ref.bg ? ref.paper : d.paper || 'white',
    });
    holder.pages.splice(afterIdx + 1, 0, p);
    pl.build();
    pl.scrollToPage(afterIdx + 1);
    this.dirty();
    this.updatePageInd();
  }

  pageMenu(anchor, pl, page) {
    const idx = pl.holder.pages.indexOf(page);
    popover(anchor, [
      { label: 'Add page after', icon: 'plus', onClick: () => this.addPage(pl, idx) },
      { label: 'Duplicate page', icon: 'copy', onClick: () => {
        const copy = { ...structuredClone(page), id: uid('p') };
        copy.strokes = copy.strokes.map(s => ({ ...s, id: uid('s') }));
        pl.holder.pages.splice(idx + 1, 0, copy); pl.build(); this.dirty();
      } },
      { label: 'Insert image…', icon: 'image', onClick: () => this.insertImage(page, pl) },
      { label: 'Paste', icon: 'copy', disabled: !this.clipboard, onClick: () => this.paste(pl, page) },
      '-',
      { header: 'Paper' },
      ...(!page.bg ? Object.entries(TEMPLATE_NAMES).map(([k, n]) => ({ label: n, checked: page.template === k, onClick: () => { page.template = k; pl.refreshPage(page.id, { bg: true }); this.thumbDirty ||= idx === 0; this.dirty(); } })) : []),
      ...(!page.bg ? [{ label: 'Paper colour…', icon: 'sun', onClick: () => this.paperMenu(anchor, pl, page) }] : []),
      { label: 'Apply this paper to all pages', disabled: !!page.bg, onClick: () => {
        for (const p of pl.holder.pages) if (!p.bg) { p.template = page.template; p.paper = page.paper; }
        pl.build(); this.dirty();
      } },
      '-',
      { label: 'Move up', icon: 'chevronUp', disabled: idx === 0, onClick: () => this.movePage(pl, idx, -1) },
      { label: 'Move down', icon: 'chevronDown', disabled: idx === pl.holder.pages.length - 1, onClick: () => this.movePage(pl, idx, 1) },
      { label: 'Clear ink & text on page', icon: 'eraser', onClick: () => { this.change(page, () => { page.strokes = []; page.texts = []; page.images = []; }); pl.refreshPage(page.id); } },
      { label: 'Delete page', icon: 'trash', danger: true, disabled: pl.holder.pages.length <= 1, onClick: async () => {
        if (!(await confirmDialog('Delete this page? This cannot be undone.', { ok: 'Delete', danger: true }))) return;
        pl.holder.pages.splice(idx, 1); pl.build(); this.thumbDirty ||= idx === 0; this.dirty(); this.updatePageInd();
      } },
    ]);
  }

  /** Pages view: see every page and delete the ones you don't want. */
  managePages() {
    const holder = this.nb;
    const sel = new Set();
    const grid = h('div', { class: 'pg-grid' });
    const delBtn = h('button', { class: 'btn danger', disabled: true });
    const allBtn = h('button', { class: 'btn' }, 'Select all');
    const update = () => {
      delBtn.textContent = sel.size ? `Delete ${sel.size} page${sel.size > 1 ? 's' : ''}` : 'Delete selected';
      delBtn.disabled = !sel.size || sel.size >= holder.pages.length;
      delBtn.title = sel.size >= holder.pages.length ? 'At least one page has to stay' : '';
      grid.querySelectorAll('.pg-cell').forEach(c => c.classList.toggle('sel', sel.has(c.dataset.id)));
    };
    const thumbs = [];
    holder.pages.forEach((p, i) => {
      const th = h('div', { class: 'pg-thumb', style: { aspectRatio: `${p.w} / ${p.h}` } });
      thumbs.push([p, th]);
      grid.append(h('button', { class: 'pg-cell', dataset: { id: p.id }, title: `Page ${i + 1}`, onclick: () => { if (sel.has(p.id)) sel.delete(p.id); else sel.add(p.id); update(); } },
        th, h('span', { class: 'pg-num' }, String(i + 1)), h('span', { class: 'pg-check', html: icon('check', 14) })));
    });
    allBtn.onclick = () => { if (sel.size === holder.pages.length) sel.clear(); else holder.pages.forEach(p => sel.add(p.id)); update(); };
    const m = modal({
      title: `Pages (${holder.pages.length})`, wide: true, className: 'pages-modal',
      body: h('div', null, h('p', { class: 'muted' }, 'Tap the pages you want to remove, then press Delete.'), grid, h('div', { class: 'btn-row' }, allBtn, delBtn)),
    });
    delBtn.onclick = async () => {
      const n = sel.size;
      if (!n || n >= holder.pages.length) return;
      if (!(await confirmDialog(`Delete ${n} page${n > 1 ? 's' : ''}?${this.quick ? '' : ' This cannot be undone.'}`, { ok: 'Delete', danger: true }))) return;
      const firstGone = holder.pages[0] && sel.has(holder.pages[0].id);
      holder.pages = holder.pages.filter(p => !sel.has(p.id));
      for (const pl of this.lists()) pl.build();
      this.thumbDirty ||= firstGone;
      this.dirty(); this.updatePageInd();
      m.close();
      toast(`Deleted ${n} page${n > 1 ? 's' : ''}`);
    };
    update();
    (async () => {
      for (const [p, th] of thumbs) {
        if (!m.el.isConnected) return;
        try { const cv = await PageList.renderPageImage(p, Math.min(0.35, 180 / p.w)); th.append(cv); } catch { /* skip */ }
      }
    })();
  }

  paperMenu(anchor, pl, page) {
    popover(anchor, Object.keys(store.PAPERS).map(k => ({ label: k[0].toUpperCase() + k.slice(1), checked: page.paper === k, onClick: () => { page.paper = k; pl.refreshPage(page.id, { bg: true }); this.dirty(); } })));
  }

  movePage(pl, idx, d) {
    const arr = pl.holder.pages;
    const [p] = arr.splice(idx, 1);
    arr.splice(idx + d, 0, p);
    pl.build(); pl.scrollToPage(idx + d, false);
    this.thumbDirty = true; this.dirty();
  }

  async insertImage(page, pl) {
    const [file] = await pickFiles({ accept: 'image/*', multiple: false });
    if (!file) return;
    try {
      const img = await loadImage(file);
      const ratio = img.naturalHeight / img.naturalWidth;
      URL.revokeObjectURL(img.src);
      const asset = await store.putAsset(file, { name: file.name, temp: this.quick });
      const w = Math.min(page.w * 0.6, 320), hh = w * ratio;
      const im = { id: uid('i'), asset, x: Math.round((page.w - w) / 2), y: 80, w: Math.round(w), h: Math.round(hh) };
      this.change(page, () => { page.images = [...(page.images || []), im]; });
      pl.refreshPage(page.id);
      this.setTool('lasso');
      const c = pl.mounted.get(page.id);
      if (c) pl.selectItems(c, { images: [im.id] });
    } catch (e) { errorToast(e); }
  }

  // ---------- selection ----------
  selectionBar(pl) {
    const b = (ic, title, fn, cls = '') => h('button', { class: 'icon-btn sm ' + cls, title, html: icon(ic, 17), onclick: e => { e.stopPropagation(); fn(); } });
    const colors = h('div', { class: 'sel-colors' }, settings.colors.map(c => h('button', { class: 'swatch sm', style: { '--c': c }, onclick: () => pl.transformSelection(s => ({ ...s, c: s.t === 'hl' ? s.c : c }), o => (o.text !== undefined ? { ...o, c } : o)) })));
    return h('div', { class: 'sel-bar-inner' },
      b('trash', 'Delete', () => pl.deleteSelection()),
      b('copy', 'Copy', () => this.copySel(pl)),
      b('edit', 'Cut', () => { this.copySel(pl); pl.deleteSelection(); }),
      b('plus', 'Duplicate', () => { this.copySel(pl); this.paste(pl, pl.sel.c.page); }),
      b('zoomIn', 'Bigger', () => this.scaleSel(pl, 1.2)),
      b('zoomOut', 'Smaller', () => this.scaleSel(pl, 1 / 1.2)),
      colors,
      b('sparkles', 'Ask AI about the selection', () => this.aiOnSelection(pl, 'explain'), 'ai-btn'),
      h('button', { class: 'chip-btn', title: 'Convert handwriting to typed text (AI)', onclick: () => this.aiOnSelection(pl, 'ocr') }, 'Aa → text'));
  }

  scaleSel(pl, k) {
    const { box } = pl.sel;
    const ox = box.x0 + 6, oy = box.y0 + 6;
    const r = ink.round;
    pl.transformSelection(s => ink.scaleStroke(s, ox, oy, k), o => {
      const n = { ...o, x: r(ox + (o.x - ox) * k), y: r(oy + (o.y - oy) * k) };
      if (o.w !== undefined && o.h !== undefined) { n.w = r(o.w * k); n.h = r(o.h * k); }
      if (o.size) n.size = Math.max(6, Math.round(o.size * k));
      return n;
    });
  }

  copySel(pl) {
    const c = pl.selectionContent();
    if (c) { this.clipboard = structuredClone(c); toast('Copied'); }
  }

  paste(pl, page) {
    const cb = this.clipboard;
    if (!cb) return;
    page = page || pl.currentPage();
    const off = 18;
    const strokes = cb.strokes.map(s => ({ ...ink.translateStroke(s, off, off), id: uid('s') }));
    const texts = cb.texts.map(t => ({ ...t, id: uid('t'), x: t.x + off, y: t.y + off }));
    const images = cb.images.map(i => ({ ...i, id: uid('i'), x: i.x + off, y: i.y + off }));
    this.change(page, () => {
      page.strokes = [...page.strokes, ...strokes];
      page.texts = [...(page.texts || []), ...texts];
      page.images = [...(page.images || []), ...images];
    });
    pl.refreshPage(page.id);
    this.setTool('lasso');
    const c = pl.mounted.get(page.id);
    if (c) pl.selectItems(c, { strokes: strokes.map(s => s.id), texts: texts.map(t => t.id), images: images.map(i => i.id) });
    cb.strokes = strokes; cb.texts = texts; cb.images = images; // successive pastes cascade
  }

  async aiOnSelection(pl, mode) {
    const sel = pl.selectionContent();
    if (!sel) return;
    const page = pl.sel.c.page;
    const k = 2;
    const full = await PageList.renderPageImage(page, k);
    const b = sel.box;
    const x = Math.max(0, b.x0 * k), y = Math.max(0, b.y0 * k);
    const w = Math.min(full.width - x, (b.x1 - b.x0) * k), hh = Math.min(full.height - y, (b.y1 - b.y0) * k);
    const crop = document.createElement('canvas');
    crop.width = Math.max(1, w); crop.height = Math.max(1, hh);
    crop.getContext('2d').drawImage(full, x, y, w, hh, 0, 0, w, hh);
    const dataUrl = crop.toDataURL('image/png');
    const panel = this.openPanel('ai');
    if (mode === 'ocr') {
      panel.run('Transcribe the handwriting in this image into clean typed text. Keep line breaks and math (use plain text or LaTeX). Reply with only the transcription.', { images: [dataUrl], insertTarget: { pl, page, x: b.x0 + 6, y: b.y1 + 14 } });
    } else {
      panel.prefill('Explain this: ', [dataUrl]);
    }
  }

  // ---------- documents side by side ----------
  docsMenu(anchor) {
    const docs = this.nb.docs || [];
    popover(anchor, [
      { header: 'Documents in this notebook' },
      ...docs.map(d => ({ label: d.title, icon: 'file', checked: this.doc?.id === d.id, onClick: () => this.openDoc(d.id) })),
      ...(docs.length ? ['-'] : []),
      { label: 'Attach PDF / Word / image…', icon: 'paperclip', onClick: async () => this.attachFiles(await pickFiles({ accept: ACCEPT })) },
      { label: 'Insert file as pages here…', icon: 'insert', onClick: async () => this.insertFiles(await pickFiles({ accept: ACCEPT })) },
      ...(this.doc ? ['-', { label: 'Close side-by-side view', icon: 'x', onClick: () => this.closeDoc() }] : []),
    ]);
  }

  async attachFiles(files) {
    if (!files?.length) return;
    let last;
    for (const f of files) {
      const t = toast(`Opening ${f.name}…`, { timeout: 0 });
      try {
        const { title, pages } = await fileToPages(f, (d, n) => t.set(`Reading ${f.name}: page ${d} of ${n}`));
        const doc = { id: uid('d'), title, pages };
        this.nb.docs = [...(this.nb.docs || []), doc];
        last = doc;
      } catch (e) { errorToast(e); } finally { t.close(); }
    }
    if (last) { this.dirty(); this.openDoc(last.id); }
  }

  async insertFiles(files) {
    if (!files?.length) return;
    let at = this.mainPL.currentIndex() + 1;
    let added = 0;
    for (const f of files) {
      const t = toast(`Importing ${f.name}…`, { timeout: 0 });
      try {
        const { pages } = await fileToPages(f, (d, n) => t.set(`Reading ${f.name}: page ${d} of ${n}`), { temp: this.quick });
        this.nb.pages.splice(at, 0, ...pages);
        at += pages.length; added += pages.length;
      } catch (e) { errorToast(e); } finally { t.close(); }
    }
    if (added) {
      this.mainPL.build();
      this.mainPL.scrollToPage(at - added);
      this.dirty();
      toast(`Inserted ${added} page${added > 1 ? 's' : ''}`);
    }
  }

  openDoc(id) {
    const doc = (this.nb.docs || []).find(d => d.id === id);
    if (!doc) return;
    this.docPL?.destroy();
    this.doc = doc;
    this.nb.lastDoc = id;
    this.docPL = new PageList(this, doc, { side: 'doc' });
    const sel = h('select', { class: 'doc-select', onchange: e => this.openDoc(e.target.value) },
      this.nb.docs.map(d => h('option', { value: d.id, selected: d.id === id }, d.title)));
    this.docPane.textContent = '';
    this.docPane.append(
      h('div', { class: 'doc-head' },
        h('span', { html: icon('file', 16) }), sel,
        iconBtn('insert', 'Copy these pages into the notebook', () => this.copyDocIntoNotebook(doc)),
        iconBtn('swap', 'Swap sides', () => this.body.classList.toggle('swapped')),
        iconBtn('more', 'Document options', e => popover(e.currentTarget, [
          { label: 'Rename document', icon: 'edit', onClick: async () => { const t = await promptDialog('Document name', doc.title); if (t) { doc.title = t; this.dirty(); this.openDoc(doc.id); } } },
          { label: 'Export document with notes (PDF)', icon: 'download', onClick: () => this.exportDoc(doc) },
          { label: 'Remove from notebook', icon: 'trash', danger: true, onClick: async () => {
            if (!(await confirmDialog(`Remove "${doc.title}" and its annotations from this notebook?`, { ok: 'Remove', danger: true }))) return;
            this.nb.docs = this.nb.docs.filter(d => d.id !== doc.id); this.closeDoc(); this.dirty();
          } },
        ])),
        iconBtn('x', 'Close side view', () => this.closeDoc())),
      this.docPL.el);
    this.docPane.classList.remove('hidden');
    this.body.classList.add('split');
    requestAnimationFrame(() => { this.mainPL.fitWidth(); this.docPL.fitWidth(); });
  }

  closeDoc() {
    this.docPL?.destroy();
    this.docPL = null; this.doc = null; this.nb.lastDoc = null;
    this.docPane.classList.add('hidden');
    this.body.classList.remove('split');
    requestAnimationFrame(() => this.mainPL.fitWidth());
  }

  copyDocIntoNotebook(doc) {
    const at = this.mainPL.currentIndex() + 1;
    const pages = structuredClone(doc.pages).map(p => ({ ...p, id: uid('p') }));
    this.nb.pages.splice(at, 0, ...pages);
    this.mainPL.build();
    this.mainPL.scrollToPage(at);
    this.dirty();
    toast(`Copied ${pages.length} page(s) into the notebook`);
  }

  dropOverlay() {
    const ov = h('div', { class: 'drop-overlay' },
      h('div', { class: 'drop-zone', dataset: { act: 'attach' } }, h('div', { html: icon('columns', 40) }), h('b', null, 'Open side-by-side'), h('span', null, 'Annotate the document and take notes next to it')),
      h('div', { class: 'drop-zone', dataset: { act: 'insert' } }, h('div', { html: icon('insert', 40) }), h('b', null, 'Insert as pages'), h('span', null, 'Add its pages into this notebook')));
    let depth = 0;
    const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');
    this.el.addEventListener('dragenter', e => { if (!hasFiles(e)) return; depth++; if (!this.quick) ov.classList.add('show'); });
    this.el.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) ov.classList.remove('show'); });
    this.el.addEventListener('dragover', e => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      ov.querySelectorAll('.drop-zone').forEach(z => z.classList.toggle('hover', z.contains(e.target)));
    });
    this.el.addEventListener('drop', e => {
      if (!hasFiles(e)) return;
      e.preventDefault(); depth = 0; ov.classList.remove('show');
      const zone = e.target.closest?.('.drop-zone');
      const files = [...e.dataTransfer.files];
      if (this.quick || zone?.dataset.act === 'insert') this.insertFiles(files);
      else this.attachFiles(files);
    });
    return ov;
  }

  // ---------- panels ----------
  togglePanel(kind) {
    if (this.panel?.kind === kind) this.closePanel();
    else this.openPanel(kind);
  }
  openPanel(kind) {
    if (this.panel?.kind === kind) return this.panel;
    this.closePanel();
    let p;
    if (kind === 'ai') p = new AIPanel(this);
    else if (kind === 'rec') p = new RecordingsPanel(this);
    else if (kind === 'find') p = new FindPanel(this);
    p.kind = kind;
    this.panel = p;
    this.panelHost.textContent = '';
    this.panelHost.append(h('div', { class: 'panel-head' }, h('h3', null, p.title), iconBtn('x', 'Close panel', () => this.closePanel())), p.el);
    this.panelHost.classList.remove('hidden');
    this.body.classList.add('with-panel');
    requestAnimationFrame(() => { for (const pl of this.lists()) if (pl.fit) pl.fitWidth(); });
    p.onOpen?.();
    return p;
  }
  closePanel() {
    if (!this.panel) return;
    this.panel.destroy?.();
    this.panel = null;
    this.panelHost.classList.add('hidden');
    this.body.classList.remove('with-panel');
    requestAnimationFrame(() => { for (const pl of this.lists()) if (pl.fit) pl.fitWidth(); });
  }

  /** Text context for the AI assistant. */
  contextText(kind) {
    const pageText = p => [p.ptext, ...(p.texts || []).map(t => t.text)].filter(Boolean).join('\n');
    if (kind === 'page') return pageText(this.mainPL.currentPage());
    if (kind === 'doc' && this.doc) return this.doc.pages.map((p, i) => `--- ${this.doc.title}, page ${i + 1} ---\n${pageText(p)}`).join('\n');
    if (kind === 'transcript') {
      return (this.nb.recordings || []).map(r => `### ${r.title}\n` + (r.transcript || []).map(s => s.text).join(' ')).join('\n\n');
    }
    if (kind === 'notebook') {
      return this.nb.pages.map((p, i) => { const t = pageText(p); return t ? `--- page ${i + 1} ---\n${t}` : ''; }).filter(Boolean).join('\n');
    }
    return '';
  }

  async currentPageImage(which = 'main') {
    const pl = which === 'doc' && this.docPL ? this.docPL : this.mainPL;
    const page = pl.currentPage();
    const cv = await PageList.renderPageImage(page, 1.6);
    return cv.toDataURL('image/jpeg', 0.85);
  }

  insertAIText(text, target) {
    const pl = target?.pl || this.mainPL;
    const page = target?.page || pl.currentPage();
    let y = target?.y;
    if (y === undefined) {
      // below the lowest content on the page
      let maxY = 60;
      for (const s of page.strokes) maxY = Math.max(maxY, ink.strokeBBox(s).y1);
      for (const t of page.texts || []) maxY = Math.max(maxY, t.y + t.size * 1.5 * (t.text.split('\n').length));
      y = maxY + 16;
    }
    pl.addTextAt(page, target?.x ?? 70, Math.min(y, page.h - 40), text, { size: 13 });
    pl.scrollToPage(pl.holder.pages.indexOf(page));
    toast('Added to the page as typed text — use the Lasso to move it.');
  }

  // ---------- recording ----------
  async toggleRecording() {
    if (recorder.active) {
      if (!recorder.activeFor(this.nb.id)) { toast('A recording is running in another notebook.'); return; }
      await this.stopRecording();
      return;
    }
    try {
      await recorder.start(this.nb);
      toast('Recording… everything you write is linked to the audio.');
    } catch (e) { errorToast(e, 'Microphone'); }
  }
  async stopRecording() {
    const rec = await recorder.stop();
    if (!rec) return;
    this.nb.recordings = [...(this.nb.recordings || []), rec];
    await this.save();
    toast('Recording saved' + (rec.transcript?.length ? ' with transcript' : ''), { action: 'Open', onAction: () => this.openPanel('rec') });
    if (this.panel?.kind === 'rec') this.panel.render();
    if (settings.autoAiTranscribe && !rec.transcript?.length) {
      const p = this.openPanel('rec');
      p.transcribeWithAI(rec);
    }
  }
  updateRecUI() {
    const mine = recorder.activeFor(this.nb.id);
    this.recBtn.classList.toggle('recording', mine);
    this.recBtn.innerHTML = icon(mine ? 'stop' : 'mic');
    this.recBtn.title = mine ? 'Stop recording' : 'Record lecture';
    if (mine && !this.recBar) { this.recBar = new RecordingBar(this); this.recBarHost.append(this.recBar.el); }
    if (!mine && this.recBar) { this.recBar.destroy(); this.recBar = null; }
  }

  // ---------- export ----------
  async exportNotebook() {
    const t = toast('Creating PDF…', { timeout: 0 });
    try {
      const blob = await exportPdf(this.nb.pages, (d, n) => t.set(`Creating PDF: page ${d} of ${n}`));
      await shareOrDownload(blob, (this.quick ? `${this.nb.title} (edited)` : this.nb.title) + '.pdf');
      if (this.quick) this.downloadedAt = this.undoStack.length;
    } catch (e) { errorToast(e, 'Export failed'); } finally { t.close(); }
  }
  async exportWord() {
    const t = toast('Creating Word document…', { timeout: 0 });
    try {
      const { exportDocx } = await import('./docxexport.js');
      const blob = await exportDocx(this.nb.pages, (d, n) => t.set(`Creating Word document: page ${d} of ${n}`));
      await shareOrDownload(blob, (this.quick ? `${this.nb.title} (edited)` : this.nb.title) + '.docx');
      if (this.quick) this.downloadedAt = this.undoStack.length;
    } catch (e) { errorToast(e, 'Word export failed'); } finally { t.close(); }
  }
  async exportDoc(doc) {
    const t = toast('Creating PDF…', { timeout: 0 });
    try {
      const blob = await exportPdf(doc.pages, (d, n) => t.set(`Creating PDF: page ${d} of ${n}`));
      await shareOrDownload(blob, doc.title + ' (annotated).pdf');
    } catch (e) { errorToast(e, 'Export failed'); } finally { t.close(); }
  }

  moreMenu(anchor) {
    const pl = this.mainPL;
    popover(anchor, [
      { label: 'Add page', icon: 'filePlus', hint: '', onClick: () => this.addPage(pl, pl.currentIndex()) },
      { label: 'Insert image on this page…', icon: 'image', onClick: () => this.insertImage(pl.currentPage(), pl) },
      { label: 'Insert PDF / doc pages…', icon: 'insert', onClick: async () => this.insertFiles(await pickFiles({ accept: ACCEPT })) },
      { label: 'Pages: delete pages…', icon: 'pages', onClick: () => this.managePages() },
      '-',
      { label: 'Zoom in', icon: 'zoomIn', hint: 'Ctrl +', onClick: () => pl.setZoom(pl.zoom * 1.2) },
      { label: 'Zoom out', icon: 'zoomOut', hint: 'Ctrl −', onClick: () => pl.setZoom(pl.zoom / 1.2) },
      { label: 'Fit width', icon: 'fit', hint: 'Ctrl 0', onClick: () => { pl.fit = true; pl.fitWidth(); } },
      '-',
      { label: this.quick ? 'Download edited PDF' : 'Export / share as PDF', icon: this.quick ? 'download' : 'share', onClick: () => this.exportNotebook() },
      { label: this.quick ? 'Download as Word (.docx)' : 'Export as Word (.docx)', icon: 'file', onClick: () => this.exportWord() },
      { label: 'Keyboard shortcuts', icon: 'keyboard', onClick: () => showShortcuts() },
    ]);
  }

  // ---------- keyboard ----------
  onKey(e) {
    const t = e.target;
    if (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
    if (document.querySelector('.modal-backdrop')) return;
    const mod = e.ctrlKey || e.metaKey;
    const pl = this.activeList();
    const k = e.key.toLowerCase();
    if (mod && k === 'z' && !e.shiftKey) { e.preventDefault(); this.undo(); return; }
    if (mod && (k === 'y' || (k === 'z' && e.shiftKey))) { e.preventDefault(); this.redo(); return; }
    if (mod && (k === '=' || k === '+')) { e.preventDefault(); pl.setZoom(pl.zoom * 1.2); return; }
    if (mod && k === '-') { e.preventDefault(); pl.setZoom(pl.zoom / 1.2); return; }
    if (mod && k === '0') { e.preventDefault(); pl.fit = true; pl.fitWidth(); return; }
    if (mod && k === 'f') { e.preventDefault(); this.openPanel('find'); return; }
    if (mod && k === 'e') { e.preventDefault(); this.exportNotebook(); return; }
    if (mod && k === 'c') { if (pl.sel) { e.preventDefault(); this.copySel(pl); } return; }
    if (mod && k === 'x') { if (pl.sel) { e.preventDefault(); this.copySel(pl); pl.deleteSelection(); } return; }
    if (mod && k === 'v') { if (this.clipboard) { e.preventDefault(); this.paste(pl); } return; }
    if (mod || e.altKey) return;
    if (e.code === 'Space') { e.preventDefault(); this.spaceDown = true; this.el.classList.add('space'); return; }
    if ((e.key === 'Delete' || e.key === 'Backspace') && pl.sel) { e.preventDefault(); pl.deleteSelection(); return; }
    if (e.key === 'Escape') { if (pl.sel) pl.clearSelection(); else if (this.panel) this.closePanel(); return; }
    if (e.key === 'PageDown' || (e.key === 'ArrowRight' && pl.fit)) { e.preventDefault(); pl.scrollToPage(pl.currentIndex() + 1); return; }
    if (e.key === 'PageUp' || (e.key === 'ArrowLeft' && pl.fit)) { e.preventDefault(); pl.scrollToPage(pl.currentIndex() - 1); return; }
    const map = { p: 'pen', h: 'hl', e: 'eraser', l: 'lasso', s: 'lasso', t: 'text', v: 'hand', x: 'pdftext', r: 'area' };
    if (map[k]) { e.preventDefault(); this.setTool(map[k]); return; }
    if (/^[1-5]$/.test(k)) { const i = +k - 1; if (this.tool === 'hl') this.hlIdx = Math.min(i, settings.hlColors.length - 1); else this.colorIdx = i; this.renderSwatches(); return; }
    if (k === '[') { this.widthIdx = Math.max(0, this.widthIdx - 1); this.renderSwatches(); return; }
    if (k === ']') { this.widthIdx = Math.min(2, this.widthIdx + 1); this.renderSwatches(); return; }
    if (k === 'n') { e.preventDefault(); this.addPage(this.mainPL, this.mainPL.currentIndex()); return; }
    if (k === '?') { showShortcuts(); }
  }
  activeList() {
    const a = document.activeElement;
    if (this.docPL && this.docPL.el.contains(a)) return this.docPL;
    return this.mainPL;
  }

  // ---------- exit ----------
  /** Quick edit: true when there are edits that were not downloaded yet. */
  get unsavedQuick() { return this.quick && this.changed && this.downloadedAt !== this.undoStack.length; }

  async exit() {
    if (this.unsavedQuick && !(await confirmDialog('Close without downloading? Your edits are not saved anywhere and will be lost.', { ok: 'Close without saving' }))) return;
    if (recorder.activeFor(this.nb.id)) {
      if (!(await confirmDialog('A lecture recording is running. Stop and save it before leaving?', { ok: 'Stop & save' }))) return;
      await this.stopRecording();
    }
    this.saveSoon.cancel();
    await this.save();
    this.destroy();
    this.onExit?.();
  }
  destroy() {
    document.removeEventListener('keydown', this.keyHandler);
    document.removeEventListener('keyup', this.keyUpHandler);
    document.removeEventListener('visibilitychange', this.visHandler);
    if (this.unloadHandler) window.removeEventListener('beforeunload', this.unloadHandler);
    if (this.quick) store.clearTempAssets();
    this.recUnsub?.();
    this.closePanel();
    this.recBar?.destroy();
    for (const pl of this.lists()) pl.destroy();
    this.el.remove();
  }
}

// ---------- search inside a notebook ----------
class FindPanel {
  constructor(ed) {
    this.ed = ed;
    this.title = 'Search notebook';
    this.input = h('input', { class: 'input', placeholder: 'Search typed text, PDFs, transcripts…', type: 'search' });
    this.results = h('div', { class: 'find-results' });
    this.el = h('div', { class: 'panel-body' }, this.input, this.results);
    this.input.addEventListener('input', debounce(() => this.search(), 200));
    this.input.addEventListener('keydown', e => e.stopPropagation());
  }
  onOpen() { setTimeout(() => this.input.focus(), 30); }
  search() {
    const q = this.input.value.trim().toLowerCase();
    this.results.textContent = '';
    if (q.length < 2) return;
    const hits = [];
    const scanPages = (pages, where, docId) => pages.forEach((p, i) => {
      const txt = [p.ptext, ...(p.texts || []).map(t => t.text)].filter(Boolean).join(' ');
      const at = txt.toLowerCase().indexOf(q);
      if (at >= 0) hits.push({ where: `${where} · page ${i + 1}`, snippet: txt.slice(Math.max(0, at - 40), at + 80), go: () => {
        if (docId) { this.ed.openDoc(docId); setTimeout(() => this.ed.docPL?.scrollToPage(i), 80); }
        else this.ed.mainPL.scrollToPage(i);
      } });
    });
    scanPages(this.ed.nb.pages, 'Notebook');
    for (const d of this.ed.nb.docs || []) scanPages(d.pages, d.title, d.id);
    for (const r of this.ed.nb.recordings || []) for (const s of r.transcript || []) {
      if (s.text.toLowerCase().includes(q)) hits.push({ where: `${r.title} · ${Math.floor(s.t / 60)}:${String(Math.floor(s.t % 60)).padStart(2, '0')}`, snippet: s.text, go: () => { const p = this.ed.openPanel('rec'); p.play(r, s.t); } });
    }
    if (!hits.length) { this.results.append(h('p', { class: 'muted' }, 'No matches. (Handwriting isn\'t searchable — use "Aa → text" with the lasso to convert it.)')); return; }
    for (const hit of hits.slice(0, 200)) {
      const sn = hit.snippet;
      const i = sn.toLowerCase().indexOf(q);
      this.results.append(h('button', { class: 'find-hit', onclick: hit.go },
        h('small', null, hit.where),
        h('span', null, i >= 0 ? [sn.slice(0, i), h('mark', null, sn.slice(i, i + q.length)), sn.slice(i + q.length)] : sn)));
    }
  }
}

export function showShortcuts() {
  const rows = [
    ['P / H / E / L / T / V', 'Pen, highlighter, eraser, lasso, text, hand'],
    ['X', 'Edit PDF text (tap a word, type, Enter = done, Esc = cancel)'],
    ['R', 'Remove area of a PDF page (drag a box)'],
    ['Hold Space + drag', 'Scroll the page with the mouse'],
    ['1 – 5', 'Pick colour'], ['[  ]', 'Thinner / thicker'],
    ['Ctrl+Z / Ctrl+Y', 'Undo / redo'], ['Two-finger tap / three-finger tap', 'Undo / redo (touch)'],
    ['Ctrl+C / X / V', 'Copy / cut / paste selection'], ['Delete', 'Delete selection'],
    ['Ctrl + wheel, pinch', 'Zoom'], ['Ctrl+0', 'Fit to width'],
    ['PageUp / PageDown', 'Previous / next page'], ['N', 'New page'],
    ['Ctrl+F', 'Search'], ['Ctrl+E', 'Export PDF'], ['Esc', 'Clear selection / close panel'],
  ];
  modal({ title: 'Keyboard & gestures', body: h('table', { class: 'kbd-table' }, rows.map(([k, v]) => h('tr', null, h('td', null, h('kbd', null, k)), h('td', null, v)))) });
}

void clamp; void isTouchDevice;
