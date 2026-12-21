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
          h('div', { class: 'lmain-head' }, this.heading, h('div', { class: 'grow' }), this.sortSel,
            h('button', { class: 'btn', title: 'Open a PDF or Word file, change its text, and download it. Nothing is saved in Margin or Google Drive.', onclick: async () => { const [f] = await pickFiles({ accept: ACCEPT, multiple: false }); this.quickEdit?.(f); } }, h('span', { html: icon('edit', 16) }), h('span', { class: 'hide-sm' }, 'Edit a PDF')),
            h('button', { class: 'btn', onclick: () => this.importDialog() }, h('span', { html: icon('upload', 16) }), h('span', { class: 'hide-sm' }, 'Import PDF / doc')),
            h('button', { class: 'btn primary', onclick: () => this.newNotebookDialog() }, h('span', { html: icon('plus', 16) }), h('span', { class: 'hide-sm' }, 'New notebook'))),
          this.grid,
          h('p', { class: 'drop-hint' }, 'Tip: drag & drop PDFs, Word documents or images anywhere here to open and write on them.'))));
    this.el.append(this.dropOverlay());
    this.root.append(this.el);
  }

  renderSync() {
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
    if (!store.listMeta().length && !this.query) {
      this.grid.append(h('div', { class: 'welcome' },
        h('h2', null, 'Welcome to Margin 👋'),
        h('p', null, 'Create a notebook and start writing with your Apple Pencil, stylus, mouse or keyboard — or drop a PDF / Word file here to annotate it.'),
        h('p', { class: 'muted' }, drive.connected ? '' : 'Connect Google Drive in Settings to back up and sync across your devices.')));
    }
    this.queueThumbs(list);
  }

  card(m) {
    const cover = h('div', { class: 'cover', style: { '--cover': m.cover } });
    if (m.thumb) cover.append(h('img', { src: m.thumb, alt: '', loading: 'lazy' }));
    else cover.append(h('div', { class: 'cover-title' }, m.title));
    if (m.kind !== 'document') cover.classList.add('spine');
    const badges = h('div', { class: 'badges' },
      m.starred ? h('span', { html: icon('star', 13) }) : null,
      m.recCount ? h('span', { title: `${m.recCount} recording(s)`, html: icon('headphones', 13) }) : null,
      m.docCount ? h('span', { title: `${m.docCount} attached document(s)`, html: icon('paperclip', 13) }) : null);
    const more = h('button', { class: 'icon-btn sm card-more', title: 'Options', html: icon('more', 16), onclick: e => { e.stopPropagation(); this.cardMenu(e.currentTarget, m); } });
    const el = h('div', { class: 'card', tabindex: '0', role: 'button', 'aria-label': m.title, onclick: () => this.openNotebook(m.id) },
      cover,
      h('div', { class: 'card-title' }, m.title),
      h('div', { class: 'card-sub' }, h('span', null, `${formatDate(m.updatedAt)} · ${m.pageCount} p.`), badges, more));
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
