// Library (home screen): folders, notebook grid, search, import by drag & drop.
import { h, formatDate, pickFiles, debounce, escapeHtml } from './util.js';
import { icon } from './icons.js';
import { toast, errorToast, popover, confirmDialog, promptDialog, modal, iconBtn } from './ui.js';
import * as store from './store.js';
import { settings } from './settings.js';
import { drive } from './drive.js';
import { fileToPages, ACCEPT } from './docs.js';
import { PageList } from './pageview.js';
import { openSettings } from './settingsui.js';
import { exportPdf, shareOrDownload } from './exporter.js';
import * as ink from './ink.js';

// little drawings for the first-visit screen
const RULES = '<rect width="240" height="120" fill="#f0eef8"/>';
const ART = {
  write: `<svg viewBox="0 0 240 120" preserveAspectRatio="xMidYMid slice" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${RULES}<rect x="38" y="18" width="164" height="110" rx="8" fill="#fff"/><path d="M38 46h164M38 70h164M38 94h164" stroke="#dfe3f5" stroke-width="1.5"/><path d="M62 18v102" stroke="#ff6b78" stroke-width="2"/><path d="M76 62c12-26 20-24 16-4s10 10 18-6 12 14 24 2 14-12 28-4" stroke="#5b35d5" stroke-width="4.5"/><path d="m166 48 26-30 12 10-26 30-14 4z" fill="#ffb61f" stroke="#221a4a" stroke-width="3"/></svg>`,
  pdf: `<svg viewBox="0 0 240 120" preserveAspectRatio="xMidYMid slice" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${RULES}<rect x="72" y="16" width="98" height="112" rx="8" fill="#fff"/><path d="M86 40h58M86 100h50" stroke="#cfcbe2" stroke-width="6"/><path d="M86 60h68" stroke="#ffd34d" stroke-width="13"/><path d="M86 60h64M86 80h70" stroke="#a49fbd" stroke-width="6"/><path d="M80 80c20-13 70-13 82 0s-20 15-48 14-46-5-34-14z" stroke="#ff6b78" stroke-width="3.5"/></svg>`,
  board: `<svg viewBox="0 0 240 120" preserveAspectRatio="xMidYMid slice" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="240" height="120" fill="#221a4a"/><path d="M92 60c26 0 22-28 50-28M92 60c26 0 22 28 50 28" stroke="#ffb61f" stroke-width="3"/><rect x="28" y="42" width="64" height="36" rx="8" fill="#ff6b78"/><rect x="142" y="16" width="66" height="32" rx="8" fill="#fff"/><rect x="142" y="72" width="66" height="32" rx="8" fill="#fff"/><path d="M40 56h38M40 66h24" stroke="#221a4a" stroke-width="4"/><path d="M154 28h40M154 38h24M154 84h40M154 94h30" stroke="#a49fbd" stroke-width="4"/></svg>`,
};

const TEMPLATES = [['blank', 'Blank'], ['lined', 'Lined'], ['grid', 'Grid'], ['dotted', 'Dotted'], ['cornell', 'Cornell'], ['music', 'Music']];

export class Library {
  constructor(root, { openNotebook, quickEdit }) {
    this.quickEdit = quickEdit;
    this.root = root;
    this.openNotebook = openNotebook;
    this.folder = sessionStorage.getItem('margin-folder') || 'all';
    this.query = '';
    this.build();
    this.unsubs = [
      store.bus.on('change', debounce(() => this.render(), 60)),
      drive.bus.on('status', () => this.renderSync()),
    ];
    this.render();
    this.renderSync();
  }

  destroy() { this.unsubs.forEach(u => u()); this.el.remove(); }

  build() {
    this.search = h('input', { class: 'search-input', type: 'search', placeholder: 'Search notebooks, typed notes, PDFs, transcripts…' });
    this.search.addEventListener('input', debounce(() => { this.query = this.search.value.trim().toLowerCase(); this.render(); }, 150));
    this.syncChip = h('button', { class: 'sync-chip', onclick: () => this.onSyncClick() });
    this.side = h('nav', { class: 'lside' });
    this.grid = h('div', { class: 'grid' });
    this.heading = h('h1', { class: 'lhead' });
    this.sortSel = h('select', { class: 'mini-select', title: 'Sort', onchange: () => { settings.librarySort = this.sortSel.value; this.render(); } },
      h('option', { value: 'updated' }, 'Last edited'), h('option', { value: 'created' }, 'Created'), h('option', { value: 'title' }, 'Name'));
    this.sortSel.value = settings.librarySort;
    this.el = h('div', { class: 'library' },
      h('header', { class: 'ltop' },
        h('div', { class: 'brand' }, h('img', { src: 'icons/icon.svg', alt: '', width: 28, height: 28 }), h('span', null, 'Margin')),
        h('div', { class: 'search-wrap' }, h('span', { html: icon('search', 18) }), this.search),
        this.syncChip,
        iconBtn('settings', 'Settings', () => openSettings(drive.connected ? 'drive' : 'drive'))),
      h('div', { class: 'lbody' },
        this.side,
        h('main', { class: 'lmain' },
          this.chips = h('div', { class: 'folder-chips' }),
          this.top = h('div', { class: 'ltop-slot' }),
          h('div', { class: 'lmain-head' }, this.heading, h('div', { class: 'grow' }), this.sortSel,
            h('button', { class: 'btn', 'aria-label': 'Edit a PDF', title: 'Open a PDF or Word file, change its text, and download it. Nothing is saved in Margin or Google Drive.', onclick: async () => { const [f] = await pickFiles({ accept: ACCEPT, multiple: false }); this.quickEdit?.(f); } }, h('span', { html: icon('edit', 16) }), h('span', { class: 'hide-sm' }, 'Edit a PDF')),
            h('button', { class: 'btn', 'aria-label': 'Import', title: 'Import a PDF, Word document or images as a notebook', onclick: () => this.importDialog() }, h('span', { html: icon('upload', 16) }), h('span', { class: 'hide-sm' }, 'Import')),
            h('button', { class: 'btn primary', 'aria-label': 'New notebook', onclick: () => this.newNotebookDialog() }, h('span', { html: icon('plus', 16) }), h('span', { class: 'hide-sm' }, 'New notebook'))),
          this.grid,
          h('p', { class: 'drop-hint' }, 'You can also drop PDFs, Word documents or images anywhere on this page.'))));
    this.el.append(this.dropOverlay());
    this.root.append(this.el);
  }

  renderSync() {
    if (this.el.isConnected && this.wasConnected !== drive.connected) { this.wasConnected = drive.connected; this.renderSide(); }
    const s = drive.status;
    const map = {
      off: ['cloudOff', 'Connect Drive'], idle: ['cloudCheck', 'Synced'], syncing: ['refresh', 'Syncing'],
      'needs-auth': ['cloud', 'Tap to sync'], error: ['cloudOff', 'Sync error'], offline: ['cloudOff', 'Offline'],
    };
    const [ic, label] = map[s] || map.off;
    this.syncChip.className = 'sync-chip ' + s;
    this.syncChip.innerHTML = icon(ic, 16) + `<span>${escapeHtml(label)}</span>`;
    this.syncChip.title = drive.connected ? `${drive.account.email} — ${drive.message || label}` : 'Back up to Google Drive';
  }

  onSyncClick() {
    if (!drive.connected) { openSettings('drive'); return; }
    if (drive.status === 'error') { toast(drive.message, { action: 'Settings', onAction: () => openSettings('drive') }); }
    drive.sync({ interactive: true }).catch(e => { if (!e.needsAuth) errorToast(e, 'Sync'); });
  }

  // ---------- sidebar ----------
  renderSide() {
    const metas = store.listMeta();
    const count = f => metas.filter(f).length;
    const item = (id, label, ic, n, menu) => {
      const b = h('button', { class: 'side-item' + (this.folder === id ? ' active' : ''), onclick: () => this.setFolder(id) },
        h('span', { html: icon(ic, 18) }), h('span', { class: 'grow' }, label), h('small', null, n));
      if (menu) {
        b.addEventListener('contextmenu', e => { e.preventDefault(); menu(b); });
        b.append(h('span', { class: 'side-more', html: icon('more', 14), onclick: e => { e.stopPropagation(); menu(b); } }));
      }
      return b;
    };
    this.side.textContent = '';
    // Margin Board: the visual board, on its own screen
    this.side.append(
      h('button', { class: 'side-item side-board', title: 'Margin Board: cards, links and whiteboards', onclick: () => { location.hash = '#/kb'; } },
        h('span', { html: icon('layers', 18) }), h('span', { class: 'grow' }, 'Margin Board'), h('span', { html: icon('chevronRight', 14) })),
      h('div', { class: 'side-sep' }));
    this.side.append(
      item('all', 'All notebooks', 'book', count(() => true)),
      item('starred', 'Starred', 'star', count(m => m.starred)),
      item('docs', 'Imported documents', 'file', count(m => m.kind === 'document')),
      h('div', { class: 'side-title' }, h('span', null, 'Folders'), iconBtn('folderPlus', 'New folder', () => this.newFolder(), 'sm')),
      store.listFolders().map(f => item(f.id, f.name, 'folder', count(m => m.folderId === f.id), anchor => popover(anchor, [
        { label: 'Rename', icon: 'edit', onClick: async () => { const n = await promptDialog('Folder name', f.name); if (n) store.renameFolder(f.id, n); } },
        { label: 'Delete folder', icon: 'trash', danger: true, onClick: async () => {
          if (await confirmDialog(`Delete the folder "${f.name}"? Notebooks inside are kept and moved to "All notebooks".`, { ok: 'Delete folder', danger: true })) {
            await store.deleteFolder(f.id); if (this.folder === f.id) this.setFolder('all');
          }
        } },
      ]))));
    if (!drive.connected && metas.length) this.side.append(h('div', { class: 'side-note' }, 'Your notes are only on this device.',
      h('div', null, h('button', { class: 'link-btn', onclick: () => openSettings('drive') }, 'Back up to Google Drive'))));
  }

  renderChips() {
    const chip = (id, label) => h('button', { class: 'chip-btn' + (this.folder === id ? ' active' : ''), onclick: () => this.setFolder(id) }, label);
    this.chips.textContent = '';
    this.chips.append(h('button', { class: 'chip-btn board', onclick: () => { location.hash = '#/kb'; } }, '▦ Board'));
    this.chips.append(chip('all', 'All'), chip('starred', '★ Starred'), chip('docs', 'Documents'),
      ...store.listFolders().map(f => chip(f.id, f.name)),
      h('button', { class: 'chip-btn', onclick: () => this.newFolder() }, '+ Folder'));
  }

  setFolder(id) { this.folder = id; sessionStorage.setItem('margin-folder', id); this.render(); }

  async newFolder() {
    const name = await promptDialog('Folder name', '', { title: 'New folder', ok: 'Create', placeholder: 'e.g. Semester 3 — Physics' });
    if (name) { const f = await store.createFolder(name); this.setFolder(f.id); }
  }

  // ---------- grid ----------
  visible() {
    let list = store.listMeta();
    const f = this.folder;
    if (f === 'starred') list = list.filter(m => m.starred);
    else if (f === 'docs') list = list.filter(m => m.kind === 'document');
    else if (f !== 'all') list = list.filter(m => m.folderId === f);
    if (this.query) list = list.filter(m => m.title.toLowerCase().includes(this.query) || (m.searchText || '').includes(this.query));
    const s = settings.librarySort;
    list.sort((a, b) => s === 'title' ? a.title.localeCompare(b.title) : s === 'created' ? b.createdAt - a.createdAt : b.updatedAt - a.updatedAt);
    return list;
  }

  render() {
    if (!this.el.isConnected) return;
    this.renderSide();
    this.renderChips();
    const f = this.folder;
    const folderName = f === 'all' ? 'All notebooks' : f === 'starred' ? 'Starred' : f === 'docs' ? 'Imported documents' : store.allFolders()[f]?.name || 'Notebooks';
    this.heading.textContent = this.query ? `Search: “${this.search.value.trim()}”` : folderName;
    const list = this.visible();
    this.grid.textContent = '';
    if (!this.query) this.grid.append(h('button', { class: 'card new-card', onclick: () => this.newNotebookDialog() },
      h('div', { class: 'cover new' }, h('span', { html: icon('plus', 34) })), h('div', { class: 'card-title' }, 'New notebook')));
    for (const m of list) this.grid.append(this.card(m));
    if (!list.length && this.query) this.grid.append(h('p', { class: 'muted' }, 'Nothing found. Handwriting isn\'t searchable — typed text, PDF text, titles and transcripts are.'));
    const all = store.listMeta();
    const first = !all.length && !this.query;
    this.el.classList.toggle('first', first);
    this.top.textContent = '';
    if (first) this.top.append(this.welcome());
    else if (f === 'all' && !this.query) this.top.append(this.resume(all));
    this.queueThumbs(list);
  }

  // The notebook you touched last, one tap away.
  resume(all) {
    const m = all.reduce((a, b) => b.updatedAt > a.updatedAt ? b : a);
    return h('button', { class: 'resume', onclick: () => this.openNotebook(m.id) },
      h('span', { class: 'resume-text' },
        h('span', null, 'Pick up where you left off'),
        h('b', null, m.title),
        h('span', null, `Edited ${formatDate(m.updatedAt)}, ${m.pageCount} ${m.pageCount === 1 ? 'page' : 'pages'}`),
        h('span', { class: 'resume-go' }, 'Keep writing', h('span', { html: icon('chevronRight', 16) }))),
      m.thumb ? h('span', { class: 'resume-page' }, h('img', { src: m.thumb, alt: '' })) : h('span'));
  }

  // First visit: three ways to begin, each one tap from a real page.
  welcome() {
    const start = (art, title, text, onclick) => {
      const b = h('button', { class: 'start', onclick, html: ART[art] });
      b.append(h('b', null, title), h('span', null, text));
      return b;
    };
    return h('section', { class: 'welcome' },
      h('h2', null, 'Your first page is ready'),
      h('p', null, 'Pick a way to begin. Everything you make is saved on this device as you go.'),
      h('div', { class: 'starts' },
        start('write', 'Write by hand', 'A ruled page for your pencil, mouse or keyboard', () => this.quickNotebook()),
        start('pdf', 'Mark up a PDF', 'Open a PDF, Word file or image and write on it', () => this.importDialog()),
        start('board', 'Map out ideas', 'Cards and links on an endless board', () => { location.hash = '#/kb'; })),
      h('p', { class: 'fineprint' },
        drive.connected ? 'Google Drive is connected. Notebooks from your other devices will appear here.'
          : ['Already use Margin on another device? ', h('button', { onclick: () => openSettings('drive') }, 'Connect Google Drive'), ' to bring your notebooks here.'],
        ' ', h('a', { href: 'about.html' }, 'About Margin')));
  }

  async quickNotebook() {
    const nb = await store.createNotebook({ title: 'My first notebook', ...settings.newDefaults, template: 'lined', cover: store.COVERS[0], folderId: null });
    this.openNotebook(nb.id);
  }

  card(m) {
    const cover = h('div', { class: 'cover', style: { '--cover': m.cover } });
    if (m.thumb) cover.append(h('img', { src: m.thumb, alt: '', loading: 'lazy' }));
    else cover.append(h('div', { class: 'cover-title' }, m.title));
    if (m.kind !== 'document') cover.classList.add('spine');
    if (m.starred) cover.classList.add('starred');
    const badges = h('div', { class: 'badges' },
      m.starred ? h('span', { html: icon('star', 13) }) : null,
      m.recCount ? h('span', { title: `${m.recCount} recording(s)`, html: icon('headphones', 13) }) : null,
      m.docCount ? h('span', { title: `${m.docCount} attached document(s)`, html: icon('paperclip', 13) }) : null);
    const more = h('button', { class: 'icon-btn sm card-more', title: 'Options', html: icon('more', 16), onclick: e => { e.stopPropagation(); this.cardMenu(e.currentTarget, m); } });
    const el = h('div', { class: 'card', tabindex: '0', role: 'button', 'aria-label': m.title, onclick: () => this.openNotebook(m.id) },
      cover,
      h('div', { class: 'card-title' }, m.title),
      h('div', { class: 'card-sub' }, h('span', null, `${formatDate(m.updatedAt)}, ${m.pageCount} ${m.pageCount === 1 ? 'page' : 'pages'}`), badges, more));
    el.addEventListener('keydown', e => { if (e.key === 'Enter') this.openNotebook(m.id); });
    el.addEventListener('contextmenu', e => { e.preventDefault(); this.cardMenu(more, m); });
    return el;
  }

  cardMenu(anchor, m) {
    popover(anchor, [
      { label: 'Open', icon: 'book', onClick: () => this.openNotebook(m.id) },
      { label: 'Rename', icon: 'edit', onClick: async () => { const t = await promptDialog('Notebook name', m.title); if (t) await store.updateMeta(m.id, { title: t }); } },
      { label: m.starred ? 'Unstar' : 'Star', icon: 'star', onClick: () => store.updateMeta(m.id, { starred: !m.starred }) },
      { label: 'Move to folder…', icon: 'folder', onClick: () => this.moveDialog(m) },
      { label: 'Cover colour…', icon: 'sun', onClick: () => popover(anchor, h('div', { class: 'preset-grid' }, store.COVERS.map(c => h('button', { class: 'swatch', style: { '--c': c }, onclick: () => { store.updateMeta(m.id, { cover: c }); document.querySelector('.popover')?.remove(); } })))) },
      { label: 'Duplicate', icon: 'copy', onClick: () => store.duplicateNotebook(m.id) },
      { label: 'Export as PDF', icon: 'share', onClick: async () => {
        const t = toast('Creating PDF…', { timeout: 0 });
        try { const nb = await store.loadNotebook(m.id); const blob = await exportPdf(nb.pages, (d, n) => t.set(`Creating PDF: ${d}/${n}`)); await shareOrDownload(blob, nb.title + '.pdf'); }
        catch (e) { errorToast(e, 'Export'); } finally { t.close(); }
      } },
      '-',
      { label: 'Delete', icon: 'trash', danger: true, onClick: async () => {
        if (await confirmDialog(`Delete "${m.title}"? It will also be removed from Google Drive on your next sync.`, { ok: 'Delete', danger: true })) {
          await store.deleteNotebook(m.id);
          toast('Notebook deleted');
        }
      } },
    ]);
  }

  moveDialog(m) {
    const folders = store.listFolders();
    const list = h('div', { class: 'move-list' },
      h('button', { class: 'side-item' + (!m.folderId ? ' active' : ''), onclick: () => { store.updateMeta(m.id, { folderId: null }); dlg.close(); } }, h('span', { html: icon('book', 16) }), 'No folder'),
      folders.map(f => h('button', { class: 'side-item' + (m.folderId === f.id ? ' active' : ''), onclick: () => { store.updateMeta(m.id, { folderId: f.id }); dlg.close(); } }, h('span', { html: icon('folder', 16) }), f.name)),
      h('button', { class: 'side-item', onclick: async () => { dlg.close(); const n = await promptDialog('Folder name', '', { title: 'New folder', ok: 'Create' }); if (n) { const f = await store.createFolder(n); store.updateMeta(m.id, { folderId: f.id }); } } }, h('span', { html: icon('folderPlus', 16) }), 'New folder…'));
    const dlg = modal({ title: `Move “${m.title}”`, body: list });
  }

  // thumbnails for notebooks synced from other devices
  queueThumbs(list) {
    const missing = list.filter(m => !m.thumb).map(m => m.id);
    if (!missing.length || this.thumbing) return;
    this.thumbing = true;
    (async () => {
      for (const id of missing.slice(0, 30)) {
        try {
          const nb = await store.loadNotebook(id);
          if (!nb?.pages[0]) continue;
          const cv = await PageList.renderPageImage(nb.pages[0], 0.45);
          await store.setThumb(id, cv.toDataURL('image/jpeg', 0.72));
        } catch (e) { console.warn('thumb', e); }
      }
      this.thumbing = false;
    })();
  }

  // ---------- create / import ----------
  newNotebookDialog() {
    const d = { ...settings.newDefaults, cover: store.COVERS[Math.floor(Math.random() * store.COVERS.length)] };
    const title = h('input', { class: 'input', value: '', placeholder: 'e.g. Thermodynamics — Lecture notes' });
    const covers = h('div', { class: 'cover-pick' });
    const renderCovers = () => { covers.textContent = ''; store.COVERS.forEach(c => covers.append(h('button', { class: 'swatch' + (c === d.cover ? ' active' : ''), style: { '--c': c }, onclick: () => { d.cover = c; renderCovers(); } }))); };
    renderCovers();
    const tpl = h('div', { class: 'tpl-pick' });
    const renderTpl = () => {
      tpl.textContent = '';
      for (const [k, label] of TEMPLATES) {
        const cv = h('canvas', { width: 84, height: 112 });
        ink.drawTemplate(cv.getContext('2d'), { w: 595, h: 842, template: k, paper: d.paper }, 84 / 595);
        tpl.append(h('button', { class: 'tpl' + (d.template === k ? ' active' : ''), onclick: () => { d.template = k; renderTpl(); } }, cv, h('span', null, label)));
      }
    };
    renderTpl();
    const paper = h('select', { class: 'input', onchange: () => { d.paper = paper.value; renderTpl(); } }, Object.keys(store.PAPERS).map(k => h('option', { value: k, selected: d.paper === k }, k[0].toUpperCase() + k.slice(1))));
    const size = h('select', { class: 'input', onchange: () => { d.size = size.value; } }, Object.keys(store.PAGE_SIZES).map(k => h('option', { value: k, selected: d.size === k }, k)));
    const orient = h('select', { class: 'input', onchange: () => { d.landscape = orient.value === 'l'; } }, h('option', { value: 'p', selected: !d.landscape }, 'Portrait'), h('option', { value: 'l', selected: d.landscape }, 'Landscape'));
    const folderSel = h('select', { class: 'input' }, h('option', { value: '' }, 'No folder'), store.listFolders().map(f => h('option', { value: f.id, selected: this.folder === f.id }, f.name)));
    const create = async () => {
      settings.newDefaults = { template: d.template, paper: d.paper, size: d.size, landscape: d.landscape };
      const nb = await store.createNotebook({ title: title.value.trim() || 'Untitled notebook', cover: d.cover, template: d.template, paper: d.paper, size: d.size, landscape: d.landscape, folderId: folderSel.value || null });
      this.openNotebook(nb.id);
    };
    const m = modal({
      title: 'New notebook', wide: true,
      body: h('div', { class: 'new-nb' },
        h('label', { class: 'field' }, h('span', null, 'Title'), title),
        h('div', { class: 'field' }, h('span', null, 'Cover'), covers),
        h('div', { class: 'field' }, h('span', null, 'Paper'), tpl),
        h('div', { class: 'row-3' }, h('label', { class: 'field' }, h('span', null, 'Paper colour'), paper), h('label', { class: 'field' }, h('span', null, 'Page size'), size), h('label', { class: 'field' }, h('span', null, 'Orientation'), orient)),
        h('label', { class: 'field' }, h('span', null, 'Folder'), folderSel)),
      actions: [{ label: 'Cancel' }, { label: 'Create', primary: true, onClick: create }],
    });
    title.addEventListener('keydown', e => { if (e.key === 'Enter') { m.close(); create(); } });
    setTimeout(() => title.focus(), 60);
  }

  async importDialog() {
    const files = await pickFiles({ accept: ACCEPT });
    this.importFiles(files);
  }

  async importFiles(files) {
    if (!files?.length) return;
    let lastId = null, count = 0;
    for (const f of files) {
      const t = toast(`Importing ${f.name}…`, { timeout: 0 });
      try {
        const { title, pages } = await fileToPages(f, (d, n) => t.set(`Reading ${f.name}: page ${d} of ${n}`));
        const folderId = store.allFolders()[this.folder] ? this.folder : null;
        const nb = await store.createNotebook({ title, pages, kind: 'document', folderId, cover: '#334155' });
        lastId = nb.id; count++;
      } catch (e) { errorToast(e, 'Import'); } finally { t.close(); }
    }
    if (count === 1 && lastId) this.openNotebook(lastId);
    else if (count > 1) toast(`Imported ${count} documents`);
  }

  dropOverlay() {
    const ov = h('div', { class: 'drop-overlay single' }, h('div', { class: 'drop-zone hover' }, h('div', { html: icon('upload', 44) }), h('b', null, 'Drop to import'), h('span', null, 'PDF, Word (.docx), images, text files')));
    let depth = 0;
    const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');
    this.el.addEventListener('dragenter', e => { if (!hasFiles(e)) return; depth++; ov.classList.add('show'); });
    this.el.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) ov.classList.remove('show'); });
    this.el.addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
    this.el.addEventListener('drop', e => {
      if (!hasFiles(e)) return;
      e.preventDefault(); depth = 0; ov.classList.remove('show');
      this.importFiles([...e.dataTransfer.files]);
    });
    return ov;
  }
}
