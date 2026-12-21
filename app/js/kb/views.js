// Margin Board — the views that are not the whiteboard:
//   CardPage (one card, full width) · LibraryView (all cards) · JournalView (daily notes)
//   TagView (every card with a tag, as a table or a Kanban board) · infoPanel (backlinks, boards, links)
import { h, debounce, formatDate } from '../util.js';
import { icon } from '../icons.js';
import { popover, confirmDialog, promptDialog, toast, closeMenu } from '../ui.js';
import * as kb from './store.js';
import { CardEditor } from './cardeditor.js';
import { CARD_COLORS } from './board.js';
import { tagChip, propValue, propMenu, addPropDialog, pickOption } from './props.js';
import { escapeAttr } from './html.js';

// ---------- shared bits ----------
export function colorMenu(anchor, cardId) {
  const c = kb.getCard(cardId);
  popover(anchor, h('div', { class: 'bv-sb-colors pad' }, CARD_COLORS.map(col => h('button', { class: `bv-sw c-${col || 'none'}` + ((c.color || '') === col ? ' on' : ''), title: col || 'No colour', onclick: () => { kb.updateCard(cardId, { color: col }); closeMenu(); } }))), { align: 'start' });
}

export function cardActions(anchor, cardId, ws, { onDeleted } = {}) {
  const c = kb.getCard(cardId);
  if (!c) return;
  popover(anchor, [
    { label: 'Open as a page', icon: 'file', onClick: () => ws.go(`#/kb/c/${cardId}`) },
    { label: kb.isPinned(cardId) ? 'Unpin from sidebar' : 'Pin to sidebar', icon: 'star', onClick: () => kb.togglePin('card', cardId) },
    { label: 'Add to a board…', icon: 'layers', onClick: () => ws.addToBoard([{ type: 'card', id: cardId }]) },
    { label: 'Card colour…', icon: 'sun', onClick: () => colorMenu(anchor, cardId) },
    { label: 'Duplicate', icon: 'copy', onClick: () => { const n = kb.createCard({ title: c.title ? c.title + ' (copy)' : '', html: c.html, tags: c.tags, props: c.props, color: c.color }); ws.openCard(n.id, { side: true }); } },
    '-',
    { label: 'Delete card…', icon: 'trash', danger: true, onClick: async () => {
      const n = kb.boardsWith(cardId).length;
      if (await confirmDialog(`Delete “${kb.cardTitle(c)}”${n ? ` — it is on ${n} board${n > 1 ? 's' : ''} and will be removed from ${n > 1 ? 'them' : 'it'}` : ''}? This cannot be undone.`, { ok: 'Delete', danger: true })) { kb.deleteCard(cardId); onDeleted?.(); }
    } },
  ]);
}

/** The text around a link to `ref` inside a card (for "Linked from"). */
function contextOf(card, ref) {
  const doc = new DOMParser().parseFromString(card.html || '', 'text/html');
  const a = doc.querySelector(`a[data-ref="${CSS.escape(ref)}"]`);
  if (!a) return '';
  const block = a.closest('p,li,h1,h2,h3,blockquote,td,th') || a.parentElement;
  const title = ref.startsWith('c:') ? kb.cardTitle(kb.getCard(ref.slice(2))) : (kb.getBoard(ref.slice(2))?.title || '');
  a.textContent = `⟦${title}⟧`;
  let t = (block?.textContent || '').replace(/\s+/g, ' ').trim();
  const i = t.indexOf('⟦');
  if (t.length > 220) t = (i > 90 ? '…' : '') + t.slice(Math.max(0, i - 90), i + 130) + '…';
  return t;
}

/** Backlinks, boards and outgoing links of a card. */
export function infoPanel(cardId, ws) {
  const el = h('div', { class: 'kb-info' });
  const c = kb.getCard(cardId);
  if (!c) return el;
  const ref = 'c:' + cardId;
  const sec = (title, n, ...kids) => h('section', { class: 'kb-info-sec' }, h('h4', null, title, n != null ? h('small', null, ` ${n}`) : null), ...kids);
  const boards = kb.boardsWith(cardId);
  el.append(sec('On boards', boards.length, boards.length ? boards.map(b => h('button', { class: 'kb-info-row', onclick: () => ws.go(`#/kb/b/${b.id}?focus=${cardId}`) }, h('span', { html: icon('layers', 15) }), h('span', null, b.title)))
    : h('p', { class: 'muted fine' }, 'Not on any board yet.'), h('button', { class: 'link-btn', onclick: () => ws.addToBoard([{ type: 'card', id: cardId }]) }, h('span', { html: icon('plus', 14) }), 'Add to a board')));
  const back = kb.backlinks(ref).filter(x => x.id !== cardId);
  el.append(sec('Linked from', back.length, back.length ? back.map(src => h('button', { class: 'kb-info-ctx', onclick: () => ws.openCard(src.id, { side: true }) },
    h('div', { class: 'kb-info-ctx-title' }, kb.cardTitle(src)), h('div', { class: 'kb-info-ctx-text', html: escapeAttr(contextOf(src, ref)).replace(/⟦(.*?)⟧/g, '<mark>$1</mark>') })))
    : h('p', { class: 'muted fine' }, 'No other card links here yet. Type [[ in any card to link one.')));
  const out = kb.linksFrom(cardId);
  if (out.length) el.append(sec('Links to', out.length, out.map(r => {
    const isB = r.startsWith('b:');
    const t = isB ? kb.getBoard(r.slice(2))?.title : kb.cardTitle(kb.getCard(r.slice(2)));
    return h('button', { class: 'kb-info-row' + (t ? '' : ' muted'), onclick: () => t && ws.openRef(r, { side: !isB }) }, h('span', { html: icon(isB ? 'layers' : 'file', 15) }), h('span', null, t || 'Deleted'));
  })));
  el.append(h('p', { class: 'muted fine kb-info-dates' }, `Created ${new Date(c.createdAt).toLocaleString()} · Edited ${new Date(c.updatedAt).toLocaleString()}`));
  return el;
}

// ---------- one card as a page ----------
export class CardPage {
  constructor(ws, cardId) {
    this.ws = ws; this.id = cardId;
    const c = kb.getCard(cardId);
    this.el = h('div', { class: 'kb-page' });
    if (!c) { this.el.append(h('div', { class: 'kb-missing' }, h('h3', null, 'This card no longer exists.'), h('button', { class: 'btn', onclick: () => ws.go('#/kb/lib') }, 'Open the card library'))); return; }
    this.colorBtn = h('button', { class: 'icon-btn sm', title: 'Card colour', html: icon('sun', 18), onclick: e => colorMenu(e.currentTarget, cardId) });
    this.ed = new CardEditor(c, { ws, onEscape: () => this.ed.body.blur() });
    this.info = h('div', { class: 'kb-page-info' });
    this.el.append(h('div', { class: `kb-page-sheet c-${c.color || 'none'}` },
      h('div', { class: 'kb-page-actions' }, this.colorBtn,
        h('button', { class: 'icon-btn sm', title: 'Add to a board', html: icon('layers', 18), onclick: () => ws.addToBoard([{ type: 'card', id: cardId }]) }),
        h('button', { class: 'icon-btn sm', title: 'More', html: icon('more', 18), onclick: e => cardActions(e.currentTarget, cardId, ws, { onDeleted: () => ws.back() }) })),
      this.ed.el), this.info);
    this.renderInfo();
    this.unsub = kb.bus.on('any', debounce(() => { const cc = kb.getCard(cardId); if (!cc) return; this.el.querySelector('.kb-page-sheet').className = `kb-page-sheet c-${cc.color || 'none'}`; this.renderInfo(); }, 300));
    setTimeout(() => (c.title || c.html ? null : this.ed.focusTitle()), 30);
  }
  renderInfo() { this.info.textContent = ''; this.info.append(infoPanel(this.id, this.ws)); }
  headings() { return [...this.ed?.body.querySelectorAll('h1,h2,h3') || []]; }
  destroy() { this.ed?.destroy(); this.unsub?.(); this.el.remove(); }
}

// ---------- list of cards (used by the library view and the side panel) ----------
export function cardRow(c, ws, { compact = false, onOpen } = {}) {
  const tags = (c.tags || []).map(kb.getTag).filter(Boolean);
  const snip = kb.cardText(c.id).replace(/\s+/g, ' ').slice((c.title || '').length, (c.title || '').length + 140).trim();
  const row = h('div', { class: `kb-row c-${c.color || 'none'}` + (compact ? ' compact' : ''), tabindex: '0', title: 'Click to open · drag onto a board' },
    h('div', { class: 'kb-row-main' },
      h('div', { class: 'kb-row-title' }, kb.cardTitle(c)),
      snip && !compact ? h('div', { class: 'kb-row-snip' }, snip) : null,
      h('div', { class: 'kb-row-meta' }, tags.slice(0, 4).map(t => h('span', { class: `kb-tag sm c-${t.color}` }, '#' + t.name)), h('small', { class: 'muted' }, formatDate(c.updatedAt)))),
    compact ? null : h('button', { class: 'icon-btn sm kb-row-more', title: 'More', html: icon('more', 16), onclick: e => { e.stopPropagation(); cardActions(e.currentTarget, c.id, ws); } }));
  ws.makeDraggable(row, { type: 'card', id: c.id }, () => (onOpen ? onOpen(c) : ws.openCard(c.id, { side: true })));
  row.addEventListener('keydown', e => { if (e.key === 'Enter') ws.openCard(c.id, { side: !e.shiftKey }); });
  row.addEventListener('dblclick', () => ws.go(`#/kb/c/${c.id}`));
  return row;
}

export class LibraryView {
  constructor(ws, { compact = false } = {}) {
    this.ws = ws; this.compact = compact;
    this.q = ''; this.sort = kb.kvGet('libSort', 'updated'); this.tag = null; this.journal = false; this.limit = 200;
    this.search = h('input', { class: 'input', type: 'search', placeholder: compact ? 'Filter cards…' : 'Filter cards by words…' });
    this.search.addEventListener('input', debounce(() => { this.q = this.search.value.trim(); this.limit = 200; this.render(); }, 120));
    this.list = h('div', { class: 'kb-list' });
    this.head = h('div', { class: 'kb-lib-head' });
    this.el = h('div', { class: 'kb-lib' + (compact ? ' compact' : '') }, this.head, this.list);
    this.renderHead();
    this.render();
    this.unsub = kb.bus.on('any', debounce(() => this.render(), 200));
  }
  renderHead() {
    this.head.textContent = '';
    const sortSel = h('select', { class: 'mini-select', title: 'Sort', onchange: () => { this.sort = sortSel.value; kb.kvSet('libSort', this.sort); this.render(); } },
      h('option', { value: 'updated' }, 'Last edited'), h('option', { value: 'created' }, 'Newest'), h('option', { value: 'title' }, 'A → Z'));
    sortSel.value = this.sort;
    const tagSel = h('select', { class: 'mini-select', title: 'Only cards with this tag', onchange: () => { this.tag = tagSel.value || null; this.render(); } },
      h('option', { value: '' }, 'All tags'), kb.allTags().map(t => h('option', { value: t.id }, '#' + t.name)));
    tagSel.value = this.tag || '';
    if (this.compact) {
      this.head.append(h('div', { class: 'row-inline' }, this.search, h('button', { class: 'icon-btn sm', title: 'New card', html: icon('plus', 18), onclick: () => this.newCard() })), h('p', { class: 'muted fine kb-hint' }, 'Drag a card onto the board.'));
      return;
    }
    const jBox = h('label', { class: 'kb-check-label' }, h('input', { type: 'checkbox', checked: this.journal, onchange: e => { this.journal = e.target.checked; this.render(); } }), 'Show journal days');
    this.count = h('span', { class: 'muted' });
    this.head.append(
      h('div', { class: 'kb-view-title' }, h('h1', null, 'Card library'), this.count, h('div', { class: 'grow' }),
        h('button', { class: 'btn primary', onclick: () => this.newCard() }, h('span', { html: icon('plus', 16) }), 'New card')),
      h('div', { class: 'kb-lib-filters' }, this.search, tagSel, sortSel, jBox));
  }
  newCard() { const c = kb.createCard({ tags: this.tag ? [this.tag] : [] }); this.compact ? this.ws.openCard(c.id, { side: true }) : this.ws.go(`#/kb/c/${c.id}`); }
  cards() {
    let list;
    if (this.q) list = kb.search(this.q, { limit: 5000, types: this.journal ? ['card', 'journal'] : ['card'] }).map(r => kb.getCard(r.id)).filter(Boolean);
    else {
      list = kb.allCards().filter(c => this.journal || !c.journal);
      const k = this.sort;
      list.sort(k === 'title' ? (a, b) => kb.cardTitle(a).localeCompare(kb.cardTitle(b)) : k === 'created' ? (a, b) => b.createdAt - a.createdAt : (a, b) => b.updatedAt - a.updatedAt);
    }
    if (this.tag) list = list.filter(c => c.tags?.includes(this.tag));
    return list.filter(c => !(c.journal && !c.html && !c.title));
  }
  render() {
    if (this.el.contains(document.activeElement) && document.activeElement !== this.search && this.list.contains(document.activeElement)) return;
    const list = this.cards();
    if (this.count) this.count.textContent = `${list.length} card${list.length === 1 ? '' : 's'}`;
    this.list.textContent = '';
    for (const c of list.slice(0, this.limit)) this.list.append(cardRow(c, this.ws, { compact: this.compact }));
    if (list.length > this.limit) this.list.append(h('button', { class: 'btn block', onclick: () => { this.limit += 400; this.render(); } }, `Show more (${list.length - this.limit} more)`));
    if (!list.length) this.list.append(h('div', { class: 'kb-empty-note muted' }, this.q ? 'No card matches.' : 'No cards yet. Double-click on a board, or press “New card”.'));
  }
  destroy() { this.unsub(); this.el.remove(); }
}

// ---------- daily journal ----------
export class JournalView {
  constructor(ws, focusKey = null) {
    this.ws = ws;
    this.editors = [];
    this.shown = 10;
    this.list = h('div', { class: 'kb-journal-list' });
    const date = h('input', { class: 'input sm', type: 'date', value: focusKey || kb.todayKey(), title: 'Go to a day', onchange: () => { if (date.value) this.openDay(date.value); } });
    this.el = h('div', { class: 'kb-journal' },
      h('div', { class: 'kb-view-title' }, h('h1', null, 'Journal'), h('div', { class: 'grow' }), date,
        h('button', { class: 'btn', onclick: () => this.openDay(kb.todayKey()) }, 'Today')),
      this.list);
    this.focusKey = focusKey;
    this.render();
  }
  keys() {
    const today = kb.todayKey();
    const ks = kb.journalKeys().filter(k => k !== today && (kb.journalCard(k)?.html || kb.journalCard(k)?.title));
    const all = [today, ...ks];
    if (this.focusKey && !all.includes(this.focusKey)) all.push(this.focusKey);
    return all.sort().reverse();
  }
  render() {
    for (const e of this.editors) e.destroy();
    this.editors = [];
    this.list.textContent = '';
    const keys = this.keys();
    for (const k of keys.slice(0, Math.max(this.shown, keys.indexOf(this.focusKey) + 1))) {
      const card = kb.ensureJournal(k);
      const ed = new CardEditor(card, { ws: this.ws, title: false, meta: true, placeholder: k === kb.todayKey() ? 'What is on your mind today? Ideas, to-dos, meeting notes…' : 'Nothing written this day.' });
      this.editors.push(ed);
      const isToday = k === kb.todayKey();
      this.list.append(h('article', { class: 'kb-day' + (isToday ? ' today' : ''), dataset: { key: k } },
        h('header', { class: 'kb-day-head' },
          h('h2', null, kb.formatJournalDate(k)), isToday ? h('span', { class: 'kb-today-pill' }, 'Today') : null, h('div', { class: 'grow' }),
          h('button', { class: 'icon-btn sm', title: 'More', html: icon('more', 16), onclick: e => cardActions(e.currentTarget, card.id, this.ws, { onDeleted: () => this.render() }) })),
        ed.el));
    }
    if (keys.length > this.shown) this.list.append(h('button', { class: 'btn block', onclick: () => { this.shown += 14; this.render(); } }, 'Older days'));
    if (this.focusKey) setTimeout(() => this.list.querySelector(`[data-key="${this.focusKey}"]`)?.scrollIntoView({ block: 'start' }), 30);
  }
  openDay(k) { this.ws.go(`#/kb/j/${k}`); }
  destroy() { for (const e of this.editors) e.destroy(); this.el.remove(); }
}

// ---------- a tag: table and Kanban ----------
export class TagView {
  constructor(ws, tagId) {
    this.ws = ws; this.id = tagId;
    this.sortBy = null; this.sortDir = 1; this.q = '';
    this.el = h('div', { class: 'kb-tagview' });
    this.head = h('div', { class: 'kb-tag-head' });
    this.body = h('div', { class: 'kb-tag-body' });
    this.el.append(this.head, this.body);
    this.render();
    this.unsub = kb.bus.on('any', debounce(() => this.render(), 120));
  }
  get tag() { return kb.getTag(this.id); }
  render() {
    const t = this.tag;
    if (!t) { this.el.textContent = ''; this.el.append(h('div', { class: 'kb-missing' }, h('h3', null, 'This tag was deleted.'))); return; }
    // don't redraw under the user's fingers
    if (this.body.contains(document.activeElement) && document.activeElement.matches('input, [contenteditable]')) { this.pending = true; document.activeElement.addEventListener('blur', () => { if (this.pending) { this.pending = false; setTimeout(() => this.render(), 50); } }, { once: true }); return; }
    if (this.drag) return;
    this.renderHead(t);
    this.body.textContent = '';
    if ((t.view || 'table') === 'kanban') this.renderKanban(t); else this.renderTable(t);
  }
  renderHead(t) {
    this.head.textContent = '';
    const viewBtn = (k, label, ic) => h('button', { class: 'kb-seg' + ((t.view || 'table') === k ? ' on' : ''), onclick: () => kb.updateTag(t.id, { view: k }) }, h('span', { html: icon(ic, 15) }), label);
    const search = h('input', { class: 'input sm', type: 'search', placeholder: 'Filter…', value: this.q });
    search.addEventListener('input', debounce(() => { this.q = search.value.trim(); this.render(); setTimeout(() => { const s = this.head.querySelector('input[type=search]'); s?.focus(); s?.setSelectionRange(s.value.length, s.value.length); }); }, 200));
    const n = kb.cardsWithTag(t.id).length;
    this.head.append(
      h('div', { class: 'kb-view-title' },
        h('button', { class: `kb-tag big c-${t.color}`, title: 'Rename / colour', onclick: e => this.tagMenu(e.currentTarget) }, '#' + t.name),
        h('span', { class: 'muted' }, `${n} card${n === 1 ? '' : 's'}`), h('div', { class: 'grow' }),
        h('div', { class: 'kb-segs' }, viewBtn('table', 'Table', 'grid'), viewBtn('kanban', 'Kanban', 'columns')),
        h('button', { class: 'btn primary', onclick: () => this.newCard() }, h('span', { html: icon('plus', 16) }), 'New card')),
      h('div', { class: 'kb-lib-filters' }, search,
        h('button', { class: 'btn sm', onclick: e => addPropDialog(e.currentTarget, t) }, h('span', { html: icon('plus', 14) }), 'Property'),
        (t.view === 'kanban') ? this.groupPicker(t) : null));
  }
  tagMenu(anchor) {
    const t = this.tag;
    popover(anchor, [
      { label: 'Rename tag…', icon: 'edit', onClick: async () => { const n = await promptDialog('Tag name', t.name); if (n) kb.updateTag(t.id, { name: n.replace(/^#/, '') }); } },
      { header: 'Colour' },
      ...kb.TAG_COLORS.map(c => ({ label: c[0].toUpperCase() + c.slice(1), checked: t.color === c, onClick: () => kb.updateTag(t.id, { color: c }) })),
      '-',
      { label: kb.isPinned(t.id) ? 'Unpin from sidebar' : 'Pin to sidebar', icon: 'star', onClick: () => kb.togglePin('tag', t.id) },
      { label: 'Delete tag…', icon: 'trash', danger: true, onClick: async () => { if (await confirmDialog(`Delete #${t.name}? Cards keep their text; only the tag and its properties are removed.`, { ok: 'Delete tag', danger: true })) { kb.deleteTag(t.id); this.ws.go('#/kb/lib'); } } },
    ]);
  }
  cards() {
    const t = this.tag;
    let list = kb.cardsWithTag(t.id);
    if (this.q) { const q = this.q.toLowerCase(); list = list.filter(c => kb.cardText(c.id).toLowerCase().includes(q)); }
    const order = new Map((t.order || []).map((id, i) => [id, i]));
    list.sort((a, b) => (order.get(a.id) ?? 1e9) - (order.get(b.id) ?? 1e9) || a.createdAt - b.createdAt);
    if (this.sortBy) {
      const p = t.props.find(x => x.id === this.sortBy);
      const val = c => {
        if (this.sortBy === '_title') return kb.cardTitle(c).toLowerCase();
        if (this.sortBy === '_updated') return c.updatedAt;
        const v = c.props?.[this.sortBy];
        if (p?.type === 'select') return p.options.findIndex(o => o.id === v);
        if (p?.type === 'multi') return (v || []).length;
        return v ?? '';
      };
      list.sort((a, b) => { const x = val(a), y = val(b); return (x > y ? 1 : x < y ? -1 : 0) * this.sortDir; });
    }
    return list;
  }
  newCard(props = {}) {
    const c = kb.createCard({ tags: [this.id], props });
    this.ws.openCard(c.id, { side: true, focusTitle: true });
    return c;
  }

  renderTable(t) {
    const cards = this.cards();
    const sortHead = (id, label, extra) => {
      const th = h('th', null, h('button', { class: 'kb-th', onclick: e => (extra ? extra(e.currentTarget) : this.setSort(id)) }, label, this.sortBy === id ? h('span', { class: 'muted' }, this.sortDir > 0 ? ' ↑' : ' ↓') : null));
      return th;
    };
    const table = h('table', { class: 'kb-table' },
      h('thead', null, h('tr', null,
        sortHead('_title', 'Title'),
        t.props.map(p => sortHead(p.id, p.name, a => propMenu(a, t, p, { onSort: (id, dir) => { this.sortBy = id; this.sortDir = dir; this.render(); } }))),
        sortHead('_updated', 'Edited'),
        h('th', { class: 'kb-th-add' }, h('button', { class: 'icon-btn sm', title: 'Add a property', html: icon('plus', 16), onclick: e => addPropDialog(e.currentTarget, t) })))),
      h('tbody', null, cards.map(c => {
        const title = h('input', { class: 'kb-pv-input title', value: c.title || '', placeholder: kb.cardTitle(c) === 'Untitled' ? 'Untitled' : kb.cardTitle(c) });
        title.addEventListener('change', () => kb.updateCard(c.id, { title: title.value.trim() }));
        title.addEventListener('keydown', e => { if (e.key === 'Enter') title.blur(); });
        return h('tr', { class: `c-${c.color || 'none'}` },
          h('td', { class: 'kb-td-title' }, h('div', { class: 'row-inline' }, title, h('button', { class: 'icon-btn sm kb-open', title: 'Open card', html: icon('columns', 15), onclick: () => this.ws.openCard(c.id, { side: true }) }))),
          t.props.map(p => h('td', null, propValue(c, t, p, { compact: true }))),
          h('td', { class: 'muted fine' }, formatDate(c.updatedAt)),
          h('td', null, h('button', { class: 'icon-btn sm', title: 'More', html: icon('more', 15), onclick: e => this.rowMenu(e.currentTarget, c) })));
      })));
    this.body.append(h('div', { class: 'kb-table-wrap' }, table,
      h('button', { class: 'kb-table-add', onclick: () => this.newCard() }, h('span', { html: icon('plus', 15) }), 'New row')));
    if (!cards.length && !this.q) this.body.append(h('p', { class: 'muted kb-empty-note' }, `No card has #${t.name} yet. Add the tag to any card (the “+” under its title), or press “New row”.`));
  }
  setSort(id) { if (this.sortBy === id) { if (this.sortDir > 0) this.sortDir = -1; else this.sortBy = null; } else { this.sortBy = id; this.sortDir = 1; } this.render(); }
  rowMenu(anchor, c) {
    popover(anchor, [
      { label: 'Open', icon: 'columns', onClick: () => this.ws.openCard(c.id, { side: true }) },
      { label: 'Open as a page', icon: 'file', onClick: () => this.ws.go(`#/kb/c/${c.id}`) },
      { label: `Remove #${this.tag.name}`, icon: 'x', onClick: () => kb.updateCard(c.id, { tags: c.tags.filter(x => x !== this.id) }) },
      '-',
      { label: 'Delete card…', icon: 'trash', danger: true, onClick: async () => { if (await confirmDialog(`Delete “${kb.cardTitle(c)}” everywhere? This cannot be undone.`, { ok: 'Delete', danger: true })) kb.deleteCard(c.id); } },
    ]);
  }

  groupPicker(t) {
    const selects = t.props.filter(p => p.type === 'select');
    if (!selects.length) return null;
    const sel = h('select', { class: 'mini-select', title: 'Columns come from', onchange: () => kb.updateTag(t.id, { groupBy: sel.value }) }, selects.map(p => h('option', { value: p.id }, 'Group by ' + p.name)));
    sel.value = t.groupBy && selects.some(p => p.id === t.groupBy) ? t.groupBy : selects[0].id;
    return sel;
  }
  renderKanban(t) {
    const selects = t.props.filter(p => p.type === 'select');
    if (!selects.length) {
      this.body.append(h('div', { class: 'kb-empty-note' },
        h('p', null, 'A Kanban board needs a “select” property to make columns from, like Status: To do · Doing · Done.'),
        h('button', { class: 'btn primary', onclick: () => {
          const p = kb.addProp(t.id, { name: 'Status', type: 'select' });
          for (const [n, c] of [['To do', 'gray'], ['Doing', 'blue'], ['Done', 'green']]) kb.addOption(t.id, p.id, n, c);
          kb.updateTag(t.id, { groupBy: p.id });
        } }, 'Add a Status property')));
      return;
    }
    const prop = selects.find(p => p.id === t.groupBy) || selects[0];
    const cards = this.cards();
    const cols = [...prop.options.map(o => ({ id: o.id, name: o.name, color: o.color })), { id: null, name: `No ${prop.name}`, color: 'gray' }];
    const board = h('div', { class: 'kb-kanban' });
    for (const col of cols) {
      const inCol = cards.filter(c => (c.props?.[prop.id] || null) === col.id);
      if (col.id === null && !inCol.length && prop.options.length) continue;
      const list = h('div', { class: 'kb-kcol-list', dataset: { col: col.id ?? '' } }, inCol.map(c => this.kcard(c, t, prop)));
      const head = h('div', { class: 'kb-kcol-head' }, h('span', { class: `kb-opt c-${col.color}` }, col.name), h('small', { class: 'muted' }, inCol.length), h('div', { class: 'grow' }),
        col.id ? h('button', { class: 'icon-btn sm', title: 'Column options', html: icon('more', 15), onclick: e => this.colMenu(e.currentTarget, t, prop, col) }) : null);
      board.append(h('div', { class: 'kb-kcol', dataset: { col: col.id ?? '' } }, head, list,
        h('button', { class: 'kb-kadd', onclick: () => this.newCard(col.id ? { [prop.id]: col.id } : {}) }, h('span', { html: icon('plus', 14) }), 'Add card')));
    }
    board.append(h('button', { class: 'kb-kcol add', onclick: async () => { const n = await promptDialog('Column name', '', { title: `New ${prop.name}`, ok: 'Add' }); if (n) kb.addOption(t.id, prop.id, n); } }, h('span', { html: icon('plus', 16) }), 'Add column'));
    this.body.append(board);
    this.kprop = prop;
  }
  kcard(c, t, prop) {
    const others = t.props.filter(p => p.id !== prop.id && c.props?.[p.id] != null && c.props[p.id] !== '');
    const el = h('div', { class: `kb-kcard c-${c.color || 'none'}`, dataset: { id: c.id }, tabindex: '0' },
      h('div', { class: 'kb-kcard-title' }, kb.cardTitle(c)),
      others.length ? h('div', { class: 'kb-kcard-props' }, others.slice(0, 4).map(p => {
        const v = c.props[p.id];
        if (p.type === 'select') { const o = p.options.find(x => x.id === v); return o ? h('span', { class: `kb-opt sm c-${o.color}` }, o.name) : null; }
        if (p.type === 'multi') return (v || []).map(id => p.options.find(x => x.id === id)).filter(Boolean).map(o => h('span', { class: `kb-opt sm c-${o.color}` }, o.name));
        if (p.type === 'checkbox') return h('span', { class: 'kb-kprop' }, (v ? '☑ ' : '☐ ') + p.name);
        return h('span', { class: 'kb-kprop' }, `${p.name}: ${v}`);
      })) : null);
    el.addEventListener('pointerdown', e => this.kDown(e, el, c));
    el.addEventListener('keydown', e => { if (e.key === 'Enter') this.ws.openCard(c.id, { side: true }); });
    return el;
  }
  colMenu(anchor, t, prop, col) {
    popover(anchor, [
      { label: 'Rename…', icon: 'edit', onClick: async () => { const n = await promptDialog('Column name', col.name); if (n) kb.updateProp(t.id, prop.id, { options: prop.options.map(o => (o.id === col.id ? { ...o, name: n } : o)) }); } },
      { label: 'Colour…', icon: 'sun', onClick: () => popover(anchor, kb.TAG_COLORS.map(c => ({ label: c, checked: col.color === c, onClick: () => kb.updateProp(t.id, prop.id, { options: prop.options.map(o => (o.id === col.id ? { ...o, color: c } : o)) }) }))) },
      { label: 'Move left', icon: 'back', onClick: () => this.moveCol(t, prop, col.id, -1) },
      { label: 'Move right', icon: 'chevronRight', onClick: () => this.moveCol(t, prop, col.id, 1) },
      '-',
      { label: 'Delete column', icon: 'trash', danger: true, onClick: async () => {
        if (!(await confirmDialog(`Delete the column “${col.name}”? Its cards move to “No ${prop.name}”.`, { ok: 'Delete', danger: true }))) return;
        kb.updateProp(t.id, prop.id, { options: prop.options.filter(o => o.id !== col.id) });
        for (const c of kb.cardsWithTag(t.id)) if (c.props?.[prop.id] === col.id) kb.setProp(c.id, prop.id, null);
      } },
    ]);
  }
  moveCol(t, prop, id, d) {
    const o = [...prop.options], i = o.findIndex(x => x.id === id), j = i + d;
    if (j < 0 || j >= o.length) return;
    [o[i], o[j]] = [o[j], o[i]];
    kb.updateProp(t.id, prop.id, { options: o });
  }

  // Kanban drag (mouse, finger or pencil)
  kDown(e, el, c) {
    if (e.button !== 0) return;
    const start = { x: e.clientX, y: e.clientY };
    let ghost = null, ph = null;
    const move = ev => {
      if (!ghost && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 6) return;
      if (!ghost) {
        this.drag = true;
        const r = el.getBoundingClientRect();
        ghost = el.cloneNode(true); ghost.classList.add('kb-kghost');
        Object.assign(ghost.style, { width: r.width + 'px', left: r.left + 'px', top: r.top + 'px' });
        ghost.dx = start.x - r.left; ghost.dy = start.y - r.top;
        document.body.append(ghost);
        ph = h('div', { class: 'kb-kph', style: { height: r.height + 'px' } });
        el.replaceWith(ph);
      }
      ghost.style.left = ev.clientX - ghost.dx + 'px'; ghost.style.top = ev.clientY - ghost.dy + 'px';
      const under = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('.kb-kcol');
      const list = under?.querySelector('.kb-kcol-list');
      if (list) {
        const after = [...list.querySelectorAll('.kb-kcard')].find(k => { const r = k.getBoundingClientRect(); return ev.clientY < r.top + r.height / 2; });
        if (after) list.insertBefore(ph, after); else list.append(ph);
      }
    };
    const up = () => {
      removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up);
      if (!ghost) { this.ws.openCard(c.id, { side: true }); return; }
      ghost.remove();
      const list = ph.parentElement;
      const col = list?.dataset.col;
      // new order: read the DOM
      const t = this.tag;
      if (list && col !== undefined) {
        const idsInCol = [...list.children].map(n => (n === ph ? c.id : n.dataset.id)).filter(Boolean);
        const order = (t.order || []).filter(id => !idsInCol.includes(id));
        // place this column's cards together, in their new order, where the column's first card was
        const firstIdx = (t.order || []).findIndex(id => idsInCol.includes(id));
        order.splice(firstIdx < 0 ? order.length : Math.min(firstIdx, order.length), 0, ...idsInCol);
        for (const k of kb.cardsWithTag(t.id)) if (!order.includes(k.id)) order.push(k.id);
        kb.updateTag(t.id, { order });
        if ((c.props?.[this.kprop.id] || '') !== (col || '')) kb.setProp(c.id, this.kprop.id, col || null);
      }
      this.drag = false;
      this.render();
    };
    addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', up);
  }

  destroy() { this.unsub(); this.el.remove(); }
}

export { pickOption, tagChip };
export const _toast = toast;
