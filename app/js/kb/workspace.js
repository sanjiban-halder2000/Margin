// Margin Board — the workspace: left sidebar, main view, right panel, search, keyboard.
// Lives at #/kb/... and is completely separate from the notebooks.
//   #/kb            last place you were (or a welcome page)
//   #/kb/b/ID       a whiteboard          #/kb/c/ID   a card as a page
//   #/kb/j[/DATE]   the journal           #/kb/lib    the card library
//   #/kb/t/ID       a tag (table / Kanban)
import { h, debounce } from '../util.js';
import { icon } from '../icons.js';
import { modal, popover, confirmDialog, promptDialog, toast, closeMenu } from '../ui.js';
import * as kb from './store.js';
import { BoardView } from './board.js';
import { CardEditor } from './cardeditor.js';
import { CardPage, LibraryView, JournalView, TagView, infoPanel, cardActions } from './views.js';
import { ReaderView, DocsView, allDocs, highlightsOf, HL_RGB } from './reader.js';
import { AIChat } from './aichat.js';
import { drive } from '../drive.js';

const isMac = /Mac|iPhone|iPad/.test(navigator.platform) || navigator.userAgent.includes('Mac');
const MOD = isMac ? '⌘' : 'Ctrl';

export class Workspace {
  constructor(root, { exit }) {
    this.root = root;
    this.exit = exit;
    this.view = null;        // main view object
    this.side = null;        // { cardId, ed } shown on top of the right panel
    this.rightTab = kb.kvGet('rightTab', 'info');
    this.rightOpen = kb.kvGet('rightOpen', window.innerWidth > 1100);
    this.leftOpen = window.innerWidth > 860;
    this.collapsed = new Set(kb.kvGet('collapsed', []));
    this.build();
    this.unsubs = [
      kb.bus.on('any', debounce(() => { this.renderLeft(); this.renderCrumbs(); }, 150)),
      drive.bus.on('status', () => this.showSync()),
      kb.bus.on('card', debounce(id => { if (this.rightTab !== 'outline' && this.rightTab !== 'ai' && (!this.side || this.side.cardId !== id || !this.rightEl.contains(document.activeElement))) this.renderRight(); }, 400)),
    ];
    this.keyHandler = e => this.onKey(e);
    document.addEventListener('keydown', this.keyHandler);
    this.resizeHandler = debounce(() => this.applyPanels(), 150);
    window.addEventListener('resize', this.resizeHandler);
  }

  // ---------- layout ----------
  build() {
    this.crumbs = h('div', { class: 'kbw-crumbs' });
    this.leftEl = h('nav', { class: 'kbw-left' });
    this.mainEl = h('main', { class: 'kbw-main' });
    this.rightEl = h('aside', { class: 'kbw-right' });
    this.rightBtn = h('button', { class: 'icon-btn', title: `Right panel: card info, outline, cards (${MOD}+\\)`, html: icon('columns'), onclick: () => this.toggleRight() });
    this.el = h('div', { class: 'kbw' },
      h('header', { class: 'kbw-top' },
        h('button', { class: 'icon-btn', title: 'Sidebar', html: icon('menu'), onclick: () => this.toggleLeft() }),
        h('button', { class: 'icon-btn', title: 'Back to notebooks', html: icon('back'), onclick: () => this.exit() }),
        this.crumbs,
        h('div', { class: 'grow' }),
        h('button', { class: 'kbw-searchbtn', title: `Search everything (${MOD}+K)`, onclick: () => this.palette() }, h('span', { html: icon('search', 16) }), h('span', { class: 'hide-sm' }, 'Search'), h('kbd', { class: 'hide-sm' }, `${MOD} K`)),
        h('button', { class: 'icon-btn', title: 'Keyboard shortcuts (?)', html: icon('keyboard'), onclick: () => this.shortcuts() }),
        this.rightBtn),
      h('div', { class: 'kbw-body' }, this.leftEl, h('div', { class: 'kbw-scrim', onclick: () => this.toggleLeft(false) }), this.mainEl, this.rightEl));
    this.root.append(this.el);
    this.applyPanels();
    this.renderLeft();
    this.renderRight();
  }
  applyPanels() {
    this.el.classList.toggle('left-open', this.leftOpen);
    this.el.classList.toggle('right-open', this.rightOpen);
    this.rightBtn.classList.toggle('on', this.rightOpen);
    const cover = this.coverRight();
    this.mainEl.style.setProperty('--cover', cover + 'px');
    this.mainEl.classList.toggle('covered', cover > 0);
  }
  /** Width of the right panel when it floats over the main view (small screens), else 0. */
  coverRight() { return this.rightOpen && window.innerWidth <= 1200 ? Math.min(380, window.innerWidth * 0.92) : 0; } // matches kb.css
  toggleLeft(v = !this.leftOpen) { this.leftOpen = v; this.applyPanels(); }
  toggleRight(v = !this.rightOpen) { this.rightOpen = v; kb.kvSet('rightOpen', v); this.applyPanels(); if (v) this.renderRight(); }

  // ---------- routing ----------
  go(hash) { if (location.hash !== hash) location.hash = hash; else this.route(hash); }
  back() { history.length > 1 ? history.back() : this.go('#/kb'); }

  route(hash) {
    const [path, query] = hash.split('?');
    const parts = path.replace(/^#\/kb\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
    const params = new URLSearchParams(query || '');
    if (!parts.length) {
      const last = kb.kvGet('lastRoute');
      if (last && last !== '#/kb' && this.validRoute(last)) { location.replace(last); return; }
      return this.show('home', null, () => this.homeView());
    }
    const [kind, id] = parts;
    kb.kvSet('lastRoute', path);
    if (window.innerWidth <= 860) this.toggleLeft(false);
    if (kind === 'b') {
      if (!kb.getBoard(id)) { toast('That board no longer exists.'); return this.go('#/kb/lib'); }
      if (this.current?.kind === 'b' && this.current.id === id) { if (params.get('focus')) this.view.focusRef(params.get('focus')); return; }
      this.show('b', id, () => new BoardView(this, id));
      kb.kvSet('lastBoard', id);
      if (params.get('focus')) setTimeout(() => this.view?.focusRef?.(params.get('focus')), 300);
      setTimeout(() => this.view?.el?.focus({ preventScroll: true }), 50);
    } else if (kind === 'c') {
      this.show('c', id, () => new CardPage(this, id));
    } else if (kind === 'j') {
      this.show('j', id || 'today', () => new JournalView(this, id || null));
    } else if (kind === 'r') {
      const d = kb.getCard(id);
      if (!d?.doc) { toast('That document no longer exists.'); return this.go('#/kb/docs'); }
      if (this.current?.kind === 'r' && this.current.id === id) { if (params.get('h')) this.view.showHighlight(params.get('h')); else if (params.get('p')) this.view.goPage(+params.get('p') - 1); return; }
      const page = params.get('p') ? +params.get('p') - 1 : kb.kvGet('readerPos:' + id, 0);
      this.show('r', id, () => new ReaderView(this, id, { page, hl: params.get('h') }));
    } else if (kind === 'docs') {
      this.show('docs', null, () => new DocsView(this));
    } else if (kind === 'lib') {
      this.show('lib', null, () => new LibraryView(this));
    } else if (kind === 't') {
      if (!kb.getTag(id)) return this.go('#/kb/lib');
      this.show('t', id, () => new TagView(this, id));
    } else this.go('#/kb');
  }
  validRoute(r) {
    const m = /^#\/kb\/(b|c|t|r)\/([^/?]+)/.exec(r);
    if (!m) return /^#\/kb\/(lib|j|docs)/.test(r);
    return m[1] === 'b' ? !!kb.getBoard(m[2]) : m[1] === 'c' ? !!kb.getCard(m[2]) : m[1] === 'r' ? !!kb.getCard(m[2])?.doc : !!kb.getTag(m[2]);
  }
  show(kind, id, make) {
    if (this.current?.kind === kind && this.current?.id === id && this.view) return;
    this.view?.destroy();
    this.mainEl.textContent = '';
    this.current = { kind, id };
    this.view = make();
    this.mainEl.append(this.view.el);
    this.mainEl.dataset.kind = kind;
    this.renderLeft();
    this.renderCrumbs();
    this.renderRight();
    document.title = this.titleFor() + ' — Margin';
  }
  titleFor() {
    const { kind, id } = this.current || {};
    if (kind === 'b') return kb.getBoard(id)?.title || 'Board';
    if (kind === 'c') return kb.cardTitle(kb.getCard(id));
    if (kind === 't') return '#' + (kb.getTag(id)?.name || 'tag');
    if (kind === 'j') return 'Journal';
    if (kind === 'lib') return 'Card library';
    if (kind === 'docs') return 'Documents';
    if (kind === 'r') return kb.cardTitle(kb.getCard(id));
    return 'Margin Board';
  }

  homeView() {
    const el = h('div', { class: 'kb-home' },
      h('div', { class: 'kb-home-art', html: '<svg viewBox="0 0 520 220" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><g stroke="#ffb61f" stroke-width="3"><path d="M318 104c44 0 22-52 62-54m-9-8 10 8-10 8M318 116c44 0 22 52 62 54m-9-8 10 8-10 8M134 74c30 0 24 34 56 35m-9-8 10 8-10 8"/></g><rect x="26" y="38" width="108" height="72" rx="12" fill="#fff"/><path d="M38 38h4v72h-4a12 12 0 0 1-12-12V50a12 12 0 0 1 12-12z" fill="#ffb61f"/><rect x="196" y="76" width="122" height="68" rx="12" fill="#ff6b78"/><rect x="386" y="18" width="108" height="64" rx="12" fill="#fff"/><rect x="386" y="138" width="108" height="64" rx="12" fill="#fff"/><rect x="58" y="142" width="100" height="54" rx="12" fill="#43378a"/><g stroke-width="6"><path d="M214 100h84M214 118h56" stroke="#221a4a"/><path d="M56 62h60M56 78h46M404 42h70M404 58h44M404 162h70M404 178h52" stroke="#a49fbd"/><path d="M76 162h62M76 176h38" stroke="#8d82cf"/></g></svg>' }),
      h('h1', null, 'See how it all connects'),
      h('p', { class: 'muted' }, 'Put each idea on a card, then link and group the cards on an endless board. A card can sit on several boards at once: change it in one place and it changes in all of them.'),
      h('div', { class: 'btn-row', style: 'flex-wrap:wrap' },
        h('button', { class: 'btn primary', onclick: () => this.newBoard() }, h('span', { html: icon('plus', 16) }), 'New board'),
        h('button', { class: 'btn', onclick: () => this.claude() }, h('span', { html: icon('sparkles', 16) }), 'Create from Claude'),
        h('button', { class: 'btn', onclick: () => this.go(`#/kb/j/${kb.todayKey()}`) }, h('span', { html: icon('book', 16) }), 'Today’s journal'),
        h('button', { class: 'btn', onclick: () => this.go('#/kb/lib') }, h('span', { html: icon('grid', 16) }), 'Card library')),
      h('p', { class: 'muted fine' }, `Tip: press ${MOD}+K to find anything, and ? for all keyboard shortcuts.`));
    return { el, destroy() { el.remove(); } };
  }

  // ---------- breadcrumbs ----------
  renderCrumbs() {
    const c = this.crumbs;
    c.textContent = '';
    const { kind, id } = this.current || {};
    const crumb = (label, onclick, cls = '') => h('button', { class: 'kbw-crumb ' + cls, onclick }, label);
    const sep = () => h('span', { class: 'kbw-crumb-sep', html: icon('chevronRight', 14) });
    if (kind === 'b') {
      const path = kb.boardPath(id);
      path.forEach((b, i) => {
        if (i) c.append(sep());
        const last = i === path.length - 1;
        c.append(crumb(b.title, last ? () => this.renameBoard(id) : () => this.go(`#/kb/b/${b.id}`), last ? 'last' : ''));
      });
      if (path.length) c.lastChild.title = 'Rename board';
    } else c.append(crumb(this.titleFor(), null, 'last'));
  }

  // ---------- left sidebar ----------
  renderLeft() {
    const L = this.leftEl;
    const scroll = L.scrollTop;
    L.textContent = '';
    const cur = this.current || {};
    const item = (ic, label, hash, { active, count, menu, cls = '', drag, indent = 0, toggle } = {}) => {
      const b = h('button', { class: 'kbw-item ' + cls + (active ? ' active' : ''), style: indent ? { paddingLeft: 10 + indent * 16 + 'px' } : null, onclick: () => this.go(hash) },
        toggle || h('span', { class: 'kbw-ic', html: icon(ic, 17) }), h('span', { class: 'kbw-label' }, label), count != null ? h('small', null, count) : null);
      if (menu) {
        b.append(h('span', { class: 'kbw-more', title: 'More', html: icon('more', 14), onclick: e => { e.stopPropagation(); menu(e.currentTarget); } }));
        b.addEventListener('contextmenu', e => { e.preventDefault(); menu(b); });
      }
      if (drag) this.makeDraggable(b, drag, () => this.go(hash));
      return b;
    };
    const head = (label, key, add) => h('div', { class: 'kbw-head' },
      h('button', { class: 'kbw-head-btn', onclick: () => { this.collapsed.has(key) ? this.collapsed.delete(key) : this.collapsed.add(key); kb.kvSet('collapsed', [...this.collapsed]); this.renderLeft(); } },
        h('span', { html: icon(this.collapsed.has(key) ? 'chevronRight' : 'chevronDown', 13) }), label),
      add ? h('button', { class: 'icon-btn sm', title: add.title, html: icon('plus', 15), onclick: add.fn }) : null);

    L.append(
      h('button', { class: 'kbw-search', onclick: () => this.palette() }, h('span', { html: icon('search', 16) }), h('span', { class: 'grow' }, 'Search'), h('kbd', null, `${MOD} K`)),
      item('book', 'Journal', `#/kb/j/${kb.todayKey()}`, { active: cur.kind === 'j' }),
      item('grid', 'Card library', '#/kb/lib', { active: cur.kind === 'lib', count: kb.allCards().filter(c => !c.journal).length }),
      item('file', 'Documents', '#/kb/docs', { active: cur.kind === 'docs' || cur.kind === 'r', count: kb.allCards().filter(c => c.doc).length }));

    const pins = kb.pins().filter(p => (p.type === 'board' ? kb.getBoard(p.id) : p.type === 'tag' ? kb.getTag(p.id) : kb.getCard(p.id)));
    if (pins.length) {
      L.append(head('Pinned', 'pins'));
      if (!this.collapsed.has('pins')) for (const p of pins) {
        const unpin = a => popover(a, [{ label: 'Unpin', icon: 'star', onClick: () => kb.togglePin(p.type, p.id) }]);
        if (p.type === 'board') L.append(item('layers', kb.getBoard(p.id).title, `#/kb/b/${p.id}`, { active: cur.kind === 'b' && cur.id === p.id, menu: unpin, drag: { type: 'board', id: p.id } }));
        else if (p.type === 'tag') L.append(item('star', '#' + kb.getTag(p.id).name, `#/kb/t/${p.id}`, { active: cur.kind === 't' && cur.id === p.id, menu: unpin }));
        else L.append(item('file', kb.cardTitle(kb.getCard(p.id)), `#/kb/c/${p.id}`, { active: cur.kind === 'c' && cur.id === p.id, menu: unpin, drag: { type: 'card', id: p.id } }));
      }
    }

    L.append(head('Boards', 'boards', { title: 'New board', fn: () => this.newBoard() }));
    if (!this.collapsed.has('boards')) {
      const boards = kb.allBoards();
      const kids = new Map();
      for (const b of boards) { const p = b.parent && kb.getBoard(b.parent) ? b.parent : ''; if (!kids.has(p)) kids.set(p, []); kids.get(p).push(b); }
      for (const l of kids.values()) l.sort((a, b) => a.title.localeCompare(b.title));
      const openPath = cur.kind === 'b' ? new Set(kb.boardPath(cur.id).map(b => b.id)) : new Set();
      const walk = (pid, depth, seen) => {
        for (const b of kids.get(pid) || []) {
          if (seen.has(b.id)) continue;
          const has = (kids.get(b.id) || []).length;
          const key = 'b:' + b.id;
          const open = openPath.has(b.id) ? !this.collapsed.has(key + ':closed') : this.collapsed.has(key + ':open');
          const tog = has ? h('span', { class: 'kbw-tog', html: icon(open ? 'chevronDown' : 'chevronRight', 13), onclick: e => {
            e.stopPropagation();
            if (openPath.has(b.id)) { this.collapsed.has(key + ':closed') ? this.collapsed.delete(key + ':closed') : this.collapsed.add(key + ':closed'); } else { this.collapsed.has(key + ':open') ? this.collapsed.delete(key + ':open') : this.collapsed.add(key + ':open'); }
            kb.kvSet('collapsed', [...this.collapsed]); this.renderLeft();
          } }) : h('span', { class: 'kbw-ic', html: icon('layers', 16) });
          const bi = item('layers', b.title, `#/kb/b/${b.id}`, { active: cur.kind === 'b' && cur.id === b.id, indent: depth, toggle: tog, menu: a => this.boardMenu(a, b), drag: { type: 'board', id: b.id } });
          bi.dataset.dropBoard = b.id;
          L.append(bi);
          if (has && open) walk(b.id, depth + 1, new Set([...seen, b.id]));
        }
      };
      walk('', 0, new Set());
      if (!boards.length) L.append(h('button', { class: 'kbw-item muted', onclick: () => this.newBoard() }, h('span', { class: 'kbw-ic', html: icon('plus', 16) }), 'Create your first board'));
    }

    L.append(head('Tags', 'tags', { title: 'New tag', fn: async () => { const n = await promptDialog('Tag name', '', { title: 'New tag', ok: 'Create', placeholder: 'e.g. literature, meeting, task' }); if (n) { const t = kb.tagByName(n) || kb.createTag(n.replace(/^#/, '')); this.go(`#/kb/t/${t.id}`); } } }));
    if (!this.collapsed.has('tags')) {
      for (const t of kb.allTags()) L.append(item('', '#' + t.name, `#/kb/t/${t.id}`, { active: cur.kind === 't' && cur.id === t.id, count: kb.cardsWithTag(t.id).length, toggle: h('span', { class: 'kbw-ic' }, h('span', { class: `kb-dot c-${t.color}` })), cls: 'tag' }));
      if (!kb.allTags().length) L.append(h('p', { class: 'muted fine kbw-note' }, 'Tags group cards of one kind (literature, meetings, tasks…) and give them properties, a table and a Kanban board.'));
    }
    L.append(h('div', { class: 'kbw-foot' },
      h('button', { class: 'kbw-item', onclick: () => this.claude() }, h('span', { class: 'kbw-ic', html: icon('sparkles', 17) }), h('span', { class: 'kbw-label' }, 'Create from Claude')),
      h('button', { class: 'kbw-item', onclick: () => this.port() }, h('span', { class: 'kbw-ic', html: icon('swap', 17) }), h('span', { class: 'kbw-label' }, 'Import & export')),
      this.syncEl = h('div', { class: 'kbw-sync muted fine' })));
    this.showSync?.();
    L.scrollTop = scroll;
  }

  /** One line under the sidebar: is the board data backed up? */
  showSync() {
    const el = this.syncEl;
    if (!el) return;
    const st = drive.status;
    const ago = drive.lastSync ? Math.round((Date.now() - drive.lastSync) / 60000) : null;
    el.textContent = !drive.connected ? 'Only on this device. Connect Google Drive (Settings, on the notebooks screen) to back up and sync.'
      : st === 'syncing' ? (drive.message || 'Syncing…')
      : st === 'needs-auth' ? 'Google Drive needs you to sign in again (on the notebooks screen).'
      : st === 'offline' ? 'Offline: changes sync when you are back online.'
      : st === 'error' ? 'Sync problem: ' + (drive.message || 'see Settings → Google Drive')
      : 'Synced with Google Drive' + (ago != null ? (ago < 1 ? ' just now' : ago < 90 ? ` ${ago} min ago` : ago < 2880 ? ` ${Math.round(ago / 60)} h ago` : ` ${Math.round(ago / 1440)} days ago`) : '') + '.';
  }

  async claude() { const { openClaudeDialog } = await import('./claude.js'); openClaudeDialog(this); }
  async port() { const { openPortDialog } = await import('./portable.js'); openPortDialog(this); }

  boardMenu(anchor, b) {
    popover(anchor, [
      { label: 'Open', icon: 'chevronRight', onClick: () => this.go(`#/kb/b/${b.id}`) },
      { label: 'Rename…', icon: 'edit', onClick: () => this.renameBoard(b.id) },
      { label: kb.isPinned(b.id) ? 'Unpin' : 'Pin to top', icon: 'star', onClick: () => kb.togglePin('board', b.id) },
      { label: 'New board inside', icon: 'plus', onClick: () => this.newBoard(b.id) },
      { label: 'Copy for Claude', icon: 'sparkles', onClick: async () => (await import('./claude.js')).copyBoard(b.id) },
      { label: 'Move to top level', icon: 'upload', disabled: !b.parent, onClick: () => kb.updateBoard(b.id, { parent: null }) },
      '-',
      { label: 'Delete board…', icon: 'trash', danger: true, onClick: async () => {
        if (await confirmDialog(`Delete the board “${b.title}”? The cards on it are kept in your card library. Boards inside it move up a level.`, { ok: 'Delete board', danger: true })) {
          kb.deleteBoard(b.id);
          if (this.current?.kind === 'b' && this.current.id === b.id) this.go(b.parent && kb.getBoard(b.parent) ? `#/kb/b/${b.parent}` : '#/kb/lib');
        }
      } },
    ]);
  }
  async newBoard(parent = null) {
    const n = await promptDialog('Board name', '', { title: parent ? 'New board inside' : 'New board', ok: 'Create', placeholder: 'e.g. Thesis, Biology revision, Story ideas' });
    if (n == null) return;
    const b = kb.createBoard({ title: n || 'Untitled board', parent });
    if (parent) {
      const p = kb.getBoard(parent);
      const maxY = p.items.reduce((m, i) => Math.max(m, i.y + (i.h || 120)), 0);
      kb.updateBoard(parent, { items: [...p.items, { id: 'i' + Date.now().toString(36), type: 'board', ref: b.id, x: 0, y: maxY + 60, w: 240 }] });
    }
    this.go(`#/kb/b/${b.id}`);
  }
  async renameBoard(id) {
    const b = kb.getBoard(id);
    const n = await promptDialog('Board name', b.title, { title: 'Rename board', ok: 'Save' });
    if (n) kb.updateBoard(id, { title: n });
  }

  // ---------- right panel ----------
  renderRight() {
    if (!this.rightOpen) return;
    const R = this.rightEl;
    // keep the side editor alive across re-renders
    const sideEl = this.side?.wrap;
    R.textContent = '';
    if (sideEl) R.append(sideEl);
    const tabs = h('div', { class: 'kbw-tabs' },
      ...[['info', 'Info'], ['outline', 'Outline'], ['cards', 'Cards'], ['hls', 'Highlights'], ['ai', 'AI']].map(([k, label]) => h('button', { class: 'kbw-tab' + (this.rightTab === k ? ' on' : ''), onclick: () => { this.rightTab = k; kb.kvSet('rightTab', k); this.renderRight(); } }, label)),
      h('div', { class: 'grow' }),
      h('button', { class: 'icon-btn sm', title: 'Close panel', html: icon('x', 16), onclick: () => this.toggleRight(false) }));
    const body = h('div', { class: 'kbw-rbody' });
    R.append(tabs, body);
    this.cardsList?.destroy(); this.cardsList = null;
    if (this.rightTab === 'cards') {
      this.cardsList = new LibraryView(this, { compact: true });
      body.append(this.cardsList.el);
    } else if (this.rightTab === 'outline') body.append(this.outlineEl());
    else if (this.rightTab === 'hls') body.append(this.highlightsEl());
    else if (this.rightTab === 'ai') { this.ai ||= new AIChat(this); this.ai.render(); body.append(this.ai.el); body.classList.add('ai'); }
    else {
      const cid = this.contextCard();
      if (cid) {
        if (!this.side || this.side.cardId !== cid) body.append(h('div', { class: 'kbw-ctx-title' }, h('span', { class: 'muted fine' }, 'Selected card'), h('div', null, kb.cardTitle(kb.getCard(cid)))));
        body.append(infoPanel(cid, this));
      } else body.append(this.contextInfo());
    }
  }
  /** Every highlight from every document, to drag onto boards. */
  highlightsEl() {
    const wrap = h('div', { class: 'kbw-hls' });
    const q = h('input', { class: 'input', type: 'search', placeholder: 'Filter highlights', value: this.hlFilter || '' });
    const list = h('div');
    const draw = () => {
      this.hlFilter = q.value;
      const words = q.value.toLowerCase().split(/\s+/).filter(Boolean);
      list.textContent = '';
      const docs = allDocs().sort((a, b) => b.updatedAt - a.updatedAt);
      let any = false;
      for (const d of docs) {
        const hs = highlightsOf(d.id).filter(c => { const t = kb.cardText(c.id).toLowerCase() + ' ' + (c.hl.text || '').toLowerCase(); return words.every(w => t.includes(w)); });
        if (!hs.length) continue;
        any = true;
        list.append(h('div', { class: 'kbr-side-page' }, h('span', null, kb.cardTitle(d)), ` · ${hs.length}`));
        for (const c of hs) {
          const row = h('div', { class: 'kbr-item', style: { '--hl': HL_RGB[c.hl.color] || HL_RGB.yellow }, title: 'Drag onto a board · click to open in the document' },
            h('div', { class: 'kbr-item-text' }, c.hl.area ? h('span', { class: 'muted' }, '▣ ') : null, (c.hl.text || (c.hl.area ? 'Area' : '')).slice(0, 200)),
            h('div', { class: 'muted fine' }, `p. ${c.hl.page + 1}`));
          this.makeDraggable(row, { type: 'card', id: c.id }, () => this.go(`#/kb/r/${d.id}?h=${c.id}`));
          list.append(row);
        }
      }
      if (!any) list.append(h('p', { class: 'muted fine', style: { padding: '8px 4px' } }, docs.length ? 'No highlights match.' : 'No highlights yet. Open Documents in the left panel, import a PDF and highlight text in it.'));
    };
    q.addEventListener('input', debounce(draw, 150));
    draw();
    wrap.append(q, list);
    return wrap;
  }
  contextCard() {
    if (this.side && kb.getCard(this.side.cardId)) return this.side.cardId;
    if (this.current?.kind === 'c') return this.current.id;
    if (this.current?.kind === 'b' && this.view?.selectedCardId) return this.view.selectedCardId();
    return null;
  }
  contextInfo() {
    const { kind, id } = this.current || {};
    if (kind === 'b') {
      const b = kb.getBoard(id);
      if (!b) return h('div');
      const n = b.items.filter(i => i.type === 'card').length;
      const parentsOn = kb.boardsWith(id);
      return h('div', { class: 'kb-info' },
        h('section', { class: 'kb-info-sec' }, h('h4', null, 'This board'), h('p', { class: 'muted fine' }, `${n} card${n === 1 ? '' : 's'} · ${b.items.filter(i => i.type === 'section').length} sections · ${b.edges.length} arrows`),
          h('p', { class: 'muted fine' }, 'Select a card to see where else it is used and what links to it.')),
        parentsOn.length ? h('section', { class: 'kb-info-sec' }, h('h4', null, 'Shown on'), parentsOn.map(p => h('button', { class: 'kb-info-row', onclick: () => this.go(`#/kb/b/${p.id}?focus=${id}`) }, h('span', { html: icon('layers', 15) }), p.title))) : null,
        (() => { const back = kb.backlinks('b:' + id); return back.length ? h('section', { class: 'kb-info-sec' }, h('h4', null, 'Linked from'), back.map(c => h('button', { class: 'kb-info-row', onclick: () => this.openCard(c.id, { side: true }) }, h('span', { html: icon('file', 15) }), kb.cardTitle(c)))) : null; })());
    }
    return h('p', { class: 'muted fine kb-info' }, 'Open or select a card to see its links and the boards it is on.');
  }
  outlineEl() {
    const el = h('div', { class: 'kb-outline' });
    const { kind } = this.current || {};
    const headingsOf = ed => [...(ed?.body.querySelectorAll('h1,h2,h3') || [])];
    const sideH = this.side ? headingsOf(this.side.ed) : [];
    const pageH = kind === 'c' ? headingsOf(this.view.ed) : [];
    const hs = sideH.length ? sideH : pageH;
    if (hs.length) {
      el.append(h('h4', null, 'Headings'));
      for (const x of hs) el.append(h('button', { class: `kb-out-row lvl-${x.tagName[1]}`, onclick: () => x.scrollIntoView({ behavior: 'smooth', block: 'start' }) }, x.textContent || '(empty heading)'));
    }
    if (kind === 'b' && this.view?.outline) {
      const o = this.view.outline();
      el.append(h('h4', null, 'On this board'));
      const row = (it, lvl) => h('button', { class: `kb-out-row lvl-${lvl}`, onclick: () => this.view.focusItem(it.id) }, h('span', { html: icon(it.type === 'board' ? 'layers' : it.type === 'section' ? 'grid' : 'file', 14) }), it.label);
      for (const s of o.sections) { el.append(row({ ...s, type: 'section' }, 1)); for (const it of s.items) el.append(row(it, 2)); }
      for (const it of o.loose) el.append(row(it, 1));
      if (!o.sections.length && !o.loose.length) el.append(h('p', { class: 'muted fine' }, 'The board is empty.'));
    }
    if (!el.children.length) el.append(h('p', { class: 'muted fine' }, 'Headings in the open card, or the sections and cards of the open board, are listed here.'));
    return el;
  }
  onBoardSelection() { if (this.rightOpen && this.rightTab === 'info' && !this.side) this.renderRight(); }

  /** Open a card beside the main view (right panel), or as a full page. */
  openCard(cardId, { side = true, focusTitle = false } = {}) {
    if (!kb.getCard(cardId)) { toast('That card was deleted.'); return; }
    if (!side || window.innerWidth < 700) { this.go(`#/kb/c/${cardId}`); return; }
    this.closeSide();
    const c = kb.getCard(cardId);
    const ed = new CardEditor(c, { ws: this, onEscape: () => this.closeSide() });
    const wrap = h('div', { class: `kbw-side c-${c.color || 'none'}` },
      h('div', { class: 'kbw-side-bar' },
        h('span', { class: 'muted fine grow' }, 'Card'),
        this.current?.kind === 'b' && !kb.getBoard(this.current.id)?.items.some(i => i.ref === cardId) ? h('button', { class: 'btn sm', title: 'Put this card on the open board', onclick: () => { this.view.addRefs([{ type: 'card', id: cardId }]); this.renderRight(); } }, 'Add to board') : null,
        h('button', { class: 'icon-btn sm', title: 'Open as a page', html: icon('file', 16), onclick: () => this.go(`#/kb/c/${cardId}`) }),
        h('button', { class: 'icon-btn sm', title: 'More', html: icon('more', 16), onclick: e => cardActions(e.currentTarget, cardId, this, { onDeleted: () => this.closeSide() }) }),
        h('button', { class: 'icon-btn sm', title: 'Close (Esc)', html: icon('x', 16), onclick: () => this.closeSide() })),
      ed.el);
    this.side = { cardId, ed, wrap };
    if (!this.rightOpen) { this.rightOpen = true; this.applyPanels(); }
    if (this.rightTab === 'cards') this.rightTab = 'info';
    this.renderRight();
    setTimeout(() => (focusTitle || (!c.title && !c.html) ? ed.focusTitle() : null), 30);
  }
  closeSide() {
    if (!this.side) return;
    this.side.ed.destroy();
    this.side.wrap.remove();
    this.side = null;
    this.renderRight();
  }
  openRef(ref, { side = true } = {}) {
    const [t, id] = [ref.slice(0, 1), ref.slice(2)];
    if (t === 'b') return kb.getBoard(id) ? this.go(`#/kb/b/${id}`) : toast('That board was deleted.');
    if (this.current?.kind === 'b' && this.view?.items?.some(i => i.ref === id) && !side) return this.view.focusRef(id);
    this.openCard(id, { side });
  }

  /** Choose cards / boards (to add to a board). */
  pickRefs({ title = 'Choose', multi = true, types = ['card', 'board'], onPick }) {
    const chosen = new Map();
    const input = h('input', { class: 'input', type: 'search', placeholder: 'Search cards and boards…' });
    const list = h('div', { class: 'kb-pick-list big' });
    const curBoard = this.current?.kind === 'b' ? kb.getBoard(this.current.id) : null;
    const onBoard = new Set(curBoard?.items.map(i => i.ref) || []);
    const render = () => {
      const q = input.value.trim();
      let res = q ? kb.search(q, { limit: 80, types: [...types, 'journal'] })
        : kb.allCards().filter(c => !c.journal).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 60).map(c => ({ type: 'card', id: c.id, title: kb.cardTitle(c) }));
      res = res.filter(r => r.type !== 'tag').map(r => ({ ...r, type: r.type === 'journal' ? 'card' : r.type }));
      list.textContent = '';
      for (const r of res) {
        const on = chosen.has(r.id), already = onBoard.has(r.id);
        list.append(h('button', { class: 'kb-pick-item' + (on ? ' on' : '') + (already ? ' muted' : ''), disabled: already, onclick: () => {
          if (!multi) { m.close(); onPick([{ type: r.type, id: r.id }]); return; }
          on ? chosen.delete(r.id) : chosen.set(r.id, { type: r.type, id: r.id }); render(); updateBtn();
        } }, h('span', { class: 'mi-icon', html: on ? icon('check', 15) : icon(r.type === 'board' ? 'layers' : 'file', 15) }), h('span', { class: 'grow' }, r.title), already ? h('small', null, 'on this board') : null));
      }
      if (!res.length) list.append(h('p', { class: 'muted fine kb-pick-empty' }, q ? 'Nothing found.' : 'No cards yet.'));
    };
    const addBtn = h('button', { class: 'btn primary', disabled: true, onclick: () => { m.close(); onPick([...chosen.values()]); } }, 'Add');
    const updateBtn = () => { addBtn.disabled = !chosen.size; addBtn.textContent = chosen.size ? `Add ${chosen.size}` : 'Add'; };
    input.addEventListener('input', debounce(render, 100));
    input.addEventListener('keydown', e => { if (e.key === 'Enter') { const first = list.querySelector('.kb-pick-item:not([disabled])'); first?.click(); } });
    const m = modal({ title, body: h('div', null, input, list, multi ? h('div', { class: 'btn-row', style: 'justify-content:flex-end' }, addBtn) : null) });
    render();
    setTimeout(() => input.focus(), 50);
  }
  /** "Add to a board…" from a card menu. */
  addToBoard(refs) {
    const boards = kb.allBoards().sort((a, b) => b.updatedAt - a.updatedAt);
    if (!boards.length) { toast('Create a board first.'); return; }
    const m = modal({ title: 'Add to which board?', body: h('div', { class: 'kb-pick-list big' }, boards.map(b => h('button', { class: 'kb-pick-item', onclick: () => {
      m.close();
      this.appendToBoard(b.id, refs);
    } }, h('span', { class: 'mi-icon', html: icon('layers', 15) }), h('span', { class: 'grow' }, kb.boardPath(b.id).map(x => x.title).join(' › ')), h('small', null, `${b.items.filter(i => i.type === 'card').length} cards`)))) });
  }

  /** Put cards/boards on a board (at the bottom, in a neat grid), without opening it. */
  appendToBoard(boardId, refs) {
    if (this.current?.kind === 'b' && this.current.id === boardId) { this.view.addRefs(refs); return; }
    const bb = kb.getBoard(boardId);
    if (!bb) return;
    if (refs.some(r => r.id === boardId)) { toast('A board cannot be put inside itself.'); return; }
    const maxY = bb.items.reduce((mm, i) => Math.max(mm, i.y + (i.h || 160)), -60);
    const minX = bb.items.length ? Math.min(...bb.items.map(i => i.x)) : 0;
    const add = refs.filter(r => !bb.items.some(i => i.ref === r.id)).map((r, k) => ({ id: 'i' + Date.now().toString(36) + k, type: r.type === 'board' ? 'board' : 'card', ref: r.id, x: minX + (k % 4) * 330, y: maxY + 60 + Math.floor(k / 4) * 240, w: r.type === 'board' ? 240 : 300 }));
    if (add.length) kb.updateBoard(boardId, { items: [...bb.items, ...add] });
    toast(add.length ? `Added ${add.length > 1 ? add.length + ' cards ' : ''}to “${bb.title}”.` : `Already on “${bb.title}”.`, { action: 'Open', onAction: () => this.go(`#/kb/b/${boardId}?focus=${refs[0].id}`) });
  }

  /** Make a list row draggable onto the open board (mouse, finger, pencil). A tap opens it. */
  makeDraggable(el, ref, onTap) {
    el.addEventListener('pointerdown', e => {
      if (e.button !== 0 || e.target.closest('.kbw-more, .kbw-tog, .kb-row-more')) return;
      const sx = e.clientX, sy = e.clientY;
      let ghost = null;
      const isTouch = e.pointerType === 'touch';
      const t0 = performance.now();
      const move = ev => {
        if (!ghost) {
          if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 8) return;
          // a finger scrolling the list vertically is not a drag, unless it held still first
          if (isTouch && performance.now() - t0 < 250 && Math.abs(ev.clientY - sy) > Math.abs(ev.clientX - sx)) { cleanup(); return; }
          ghost = h('div', { class: 'kb-drag-ghost' }, ref.type === 'board' ? '▦ ' : '', ref.type === 'board' ? kb.getBoard(ref.id)?.title : kb.cardTitle(kb.getCard(ref.id)));
          document.body.append(ghost);
          document.body.classList.add('kb-dragging');
        }
        ev.preventDefault();
        ghost.style.left = ev.clientX + 12 + 'px'; ghost.style.top = ev.clientY + 8 + 'px';
        const o = document.elementFromPoint(ev.clientX, ev.clientY);
        const overBoard = (this.current?.kind === 'b' && this.view?.el.contains(o)) || o?.closest?.('[data-drop-board]');
        ghost.classList.toggle('ok', !!overBoard);
        this.leftEl.querySelectorAll('.drop-over').forEach(x => x.classList.remove('drop-over'));
        o?.closest?.('[data-drop-board]')?.classList.add('drop-over');
      };
      const up = ev => {
        cleanup();
        if (!ghost) { if (ev.type === 'pointerup') onTap?.(); return; }
        ghost.remove();
        document.body.classList.remove('kb-dragging');
        this.leftEl.querySelectorAll('.drop-over').forEach(x => x.classList.remove('drop-over'));
        const over = document.elementFromPoint(ev.clientX, ev.clientY);
        const side = over?.closest?.('[data-drop-board]');
        if (side && ev.type === 'pointerup') this.appendToBoard(side.dataset.dropBoard, [ref]);
        else if (this.current?.kind === 'b' && this.view?.el.contains(over)) this.view.dropRef(ev.clientX, ev.clientY, ref);
        else if (ev.type === 'pointerup') toast('Drop it on an open board, or on a board in the left panel.');
      };
      const cleanup = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up); };
      addEventListener('pointermove', move, { passive: false }); addEventListener('pointerup', up); addEventListener('pointercancel', up);
    });
    el.addEventListener('click', e => e.preventDefault());
  }

  // ---------- search palette ----------
  palette() {
    if (this.pal) { this.pal.input.focus(); return; }
    closeMenu();
    const input = h('input', { class: 'kbp-input', type: 'search', placeholder: 'Search cards, boards, tags, journal… or type a command', autocomplete: 'off', spellcheck: 'false' });
    const list = h('div', { class: 'kbp-list' });
    const foot = h('div', { class: 'kbp-foot muted fine' }, 'Enter: open · Shift+Enter: open beside · Alt+Enter: add to this board · Esc: close');
    const box = h('div', { class: 'kbp' }, h('div', { class: 'kbp-head' }, h('span', { html: icon('search', 18) }), input), list, foot);
    const back = h('div', { class: 'kbp-back' }, box);
    document.body.append(back);
    let items = [], sel = 0;
    const cmds = [
      { label: 'New card', ic: 'plus', run: () => this.newCard() },
      { label: 'New board', ic: 'layers', run: () => this.newBoard() },
      { label: 'Today’s journal', ic: 'book', run: () => this.go(`#/kb/j/${kb.todayKey()}`) },
      { label: 'Card library', ic: 'grid', run: () => this.go('#/kb/lib') },
      { label: 'Documents (PDFs)', ic: 'file', run: () => this.go('#/kb/docs') },
      { label: 'Create from Claude', ic: 'sparkles', run: () => this.claude() },
      { label: 'Import & export', ic: 'swap', run: () => this.port() },
      { label: 'Keyboard shortcuts', ic: 'keyboard', run: () => this.shortcuts() },
      { label: 'Back to notebooks', ic: 'back', run: () => this.exit() },
    ];
    const render = () => {
      const q = input.value.trim();
      const t0 = performance.now();
      if (!q) {
        const recent = kb.allCards().filter(c => !c.journal).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 6).map(c => ({ type: 'card', id: c.id, title: kb.cardTitle(c) }));
        const boards = kb.allBoards().sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 4).map(b => ({ type: 'board', id: b.id, title: b.title }));
        items = [...boards, ...recent, ...cmds.map(c => ({ type: 'cmd', ...c, title: c.label }))];
      } else {
        const res = kb.search(q, { limit: 40 });
        const ql = q.toLowerCase();
        items = [...res, ...cmds.filter(c => c.label.toLowerCase().includes(ql)).map(c => ({ type: 'cmd', ...c, title: c.label })), { type: 'create', title: `Create card “${q}”`, q }];
      }
      const ms = performance.now() - t0;
      sel = Math.min(sel, items.length - 1);
      list.textContent = '';
      let lastType = null;
      const groupName = { board: 'Boards', card: 'Cards', journal: 'Journal', tag: 'Tags', cmd: 'Actions', create: '' };
      items.forEach((it, i) => {
        if (it.type !== lastType && groupName[it.type]) list.append(h('div', { class: 'kbp-group' }, groupName[it.type]));
        lastType = it.type;
        const ic = it.type === 'board' ? 'layers' : it.type === 'tag' ? 'star' : it.type === 'journal' ? 'book' : it.type === 'cmd' ? it.ic : it.type === 'create' ? 'plus' : 'file';
        list.append(h('button', { class: 'kbp-item' + (i === sel ? ' sel' : ''), onmousemove: () => { if (sel !== i) { sel = i; mark(); } }, onclick: ev => pick(i, ev) },
          h('span', { html: icon(ic, 16) }), h('span', { class: 'kbp-main' }, h('span', { class: 'kbp-title' }, it.title), it.snippet ? h('span', { class: 'kbp-snip' }, it.snippet) : null)));
      });
      foot.firstChild.textContent = q ? `${items.length - 1} result${items.length === 2 ? '' : 's'} in ${ms < 1 ? '<1' : Math.round(ms)} ms · Enter: open · Shift+Enter: beside · Alt+Enter: add to board` : 'Enter: open · Shift+Enter: open beside · Alt+Enter: add to this board · Esc: close';
    };
    const mark = () => list.querySelectorAll('.kbp-item').forEach((el, i) => el.classList.toggle('sel', i === sel));
    const close = () => { back.remove(); this.pal = null; };
    const pick = (i, ev) => {
      const it = items[i];
      if (!it) return;
      close();
      const side = ev?.shiftKey, add = ev?.altKey;
      if (it.type === 'cmd') return it.run();
      if (it.type === 'create') { const c = kb.createCard({ title: it.q }); if (add && this.current?.kind === 'b') this.view.addRefs([{ type: 'card', id: c.id }]); else this.openCard(c.id, { side: true }); return; }
      if (it.type === 'board') { if (add && this.current?.kind === 'b') return this.view.addRefs([{ type: 'board', id: it.id }]); return this.go(`#/kb/b/${it.id}`); }
      if (it.type === 'tag') return this.go(`#/kb/t/${it.id}`);
      if (it.type === 'journal') { const c = kb.getCard(it.id); return this.go(`#/kb/j/${c.journal}`); }
      if (add && this.current?.kind === 'b') return this.view.addRefs([{ type: 'card', id: it.id }]);
      if (!side && kb.getCard(it.id)?.doc) return this.go(`#/kb/r/${it.id}`);
      if (!side && this.current?.kind === 'b' && this.view.items.some(x => x.ref === it.id)) return this.view.focusRef(it.id);
      this.openCard(it.id, { side: side || this.current?.kind === 'b' || this.current?.kind === 't' });
    };
    input.addEventListener('input', () => { sel = 0; render(); });
    input.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown') { e.preventDefault(); sel = Math.min(items.length - 1, sel + 1); mark(); list.querySelector('.sel')?.scrollIntoView({ block: 'nearest' }); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); sel = Math.max(0, sel - 1); mark(); list.querySelector('.sel')?.scrollIntoView({ block: 'nearest' }); }
      else if (e.key === 'Enter') { e.preventDefault(); pick(sel, e); }
      else if (e.key === 'Escape') { e.preventDefault(); close(); }
    });
    back.addEventListener('pointerdown', e => { if (e.target === back) close(); });
    this.pal = { input, close };
    render();
    setTimeout(() => input.focus(), 10);
  }

  newCard() {
    if (this.current?.kind === 'b') return this.view.newCardAtCenter();
    if (this.current?.kind === 't') return this.view.newCard();
    const c = kb.createCard({});
    this.go(`#/kb/c/${c.id}`);
  }

  shortcuts() {
    const rows = [
      ['Anywhere', [[`${MOD} K`, 'Search everything / run a command'], [`${MOD} J`, 'Today’s journal'], [`${MOD} Shift N`, 'New card'], [`${MOD} \\`, 'Show / hide the right panel'], [`${MOD} Shift \\`, 'Show / hide the sidebar'], ['Alt ← / →', 'Back / forward'], ['?', 'This list']]],
      ['On a board', [['Double-click', 'New card (on empty space) · edit (on a card) · open (on a board)'], ['N', 'New card'], ['S', 'New section (or group the selected cards)'], ['B', 'New board inside'], ['A', 'Add existing cards'], ['Enter', 'Edit the selected card'], ['Esc', 'Stop editing / clear selection'], ['Arrow keys', 'Jump to the nearest card that way'], ['Alt + arrows', 'Nudge the selection (Shift: further)'], ['Delete', 'Remove from the board'], [`${MOD} G`, 'Group into a section'], [`${MOD} D`, 'Duplicate'], [`${MOD} C / X / V`, 'Copy / cut / paste (cards stay linked)'], [`${MOD} A`, 'Select all'], [`${MOD} Z / ${MOD} Shift Z`, 'Undo / redo'], [`${MOD} 0`, 'Fit everything'], [`${MOD} 1`, 'Zoom 100%'], [`${MOD} + / −`, 'Zoom'], ['F', 'Zoom to the selection'], ['H or hold Space', 'Hand tool (drag to move around)'], ['Drag a dot', 'Draw an arrow (let go on empty space for a new card)'], ['Tab', 'New card branching from the selected one'], ['Shift Tab', 'New sibling card'], ['M', 'Mind-map layout from the selected card']]],
      ['Reading a PDF', [['Select text', 'Pick a colour to highlight (each highlight becomes a card)'], ['A', 'Area highlight (pictures, tables, scans)'], [`${MOD} + / − / 0`, 'Zoom / fit width']]],
      ['Writing in a card', [['/', 'Blocks: headings, lists, to-dos, tables, pictures, video, audio, files'], ['[[', 'Link another card'], ['# ## ###', 'Headings (type then space)'], ['- or *', 'Bulleted list'], ['1.', 'Numbered list'], ['[]', 'To-do'], ['>', 'Quote'], ['```', 'Code block'], ['---', 'Divider'], ['**b** *i* `c` ~~s~~ ==h==', 'Bold, italic, code, strike, highlight'], [`${MOD} B / I / U`, 'Bold / italic / underline'], [`${MOD} Shift H`, 'Highlight'], [`${MOD} K`, 'Web link'], [`${MOD} Shift K`, 'Link a card'], [`${MOD} Enter`, 'To-do on / off'], [`${MOD} Alt 1/2/3/0`, 'Heading 1/2/3 / normal text'], ['Tab / Shift Tab', 'Indent lists, next table cell']]],
    ];
    modal({ title: 'Keyboard shortcuts', wide: true, body: h('div', { class: 'kb-keys' }, rows.map(([title, list]) => h('section', null, h('h4', null, title), h('table', { class: 'keys-table' }, list.map(([k, d]) => h('tr', null, h('td', null, h('kbd', null, k)), h('td', null, d))))))) });
  }

  onKey(e) {
    if (document.querySelector('.modal-backdrop')) return;
    const mod = isMac ? e.metaKey : e.ctrlKey;
    const k = e.key.toLowerCase();
    const typing = e.target.closest?.('input, textarea, select, [contenteditable="true"]');
    if (mod && k === 'k' && !(typing && e.target.closest('.kbe-body'))) { e.preventDefault(); this.palette(); return; }
    if (mod && k === 'j') { e.preventDefault(); this.go(`#/kb/j/${kb.todayKey()}`); return; }
    if (mod && e.shiftKey && k === 'n') { e.preventDefault(); this.newCard(); return; }
    if (mod && e.key === '\\') { e.preventDefault(); e.shiftKey ? this.toggleLeft() : this.toggleRight(); return; }
    if (e.altKey && !mod && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !typing) { e.preventDefault(); e.key === 'ArrowLeft' ? history.back() : history.forward(); return; }
    if (typing) return;
    if (e.key === '?') { e.preventDefault(); this.shortcuts(); return; }
    if (e.key === 'Escape' && this.side) { this.closeSide(); return; }
  }

  destroy() {
    this.closeSide();
    this.view?.destroy();
    this.cardsList?.destroy();
    this.ai?.destroy();
    this.pal?.close();
    this.unsubs.forEach(u => u());
    document.removeEventListener('keydown', this.keyHandler);
    window.removeEventListener('resize', this.resizeHandler);
    kb.flush().catch(() => {});
    this.el.remove();
  }
}
