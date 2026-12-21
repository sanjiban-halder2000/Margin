// Margin Board — the card editor.
// A rich text editor built on the browser's own editing (so typing, selection, spell-check, IME,
// and Apple Pencil Scribble behave natively; undo is the editor's own) plus:
//   • Markdown shortcuts:  # / ## / ###  ·  - or *  ·  1.  ·  [] (to-do)  ·  >  ·  ```  ·  ---
//                          **bold**  *italic*  `code`  ~~strike~~  ==highlight==
//   • "/" menu for blocks, tables, pictures, video, audio, files, links to cards
//   • "[[" to link another card (or create it)
//   • floating toolbar on selected text: bold, italic, underline, strike, code, highlight colours, text colour, links
import { h, pickFiles, debounce, uid } from '../util.js';
import { icon } from '../icons.js';
import { toast, promptDialog, closeMenu } from '../ui.js';
import { putAsset } from '../store.js';
import * as kb from './store.js';
import { sanitize, hydrate, serialize, HL_COLORS, TEXT_COLORS, escapeAttr, embedSrc } from './html.js';
import { cardMeta } from './props.js';
import { sourceLabel } from './reader.js';

try { document.execCommand('defaultParagraphSeparator', false, 'p'); } catch { /* old browser */ }

const LINE_SEL = 'p,h1,h2,h3,li,blockquote,pre,td,th';
const isMac = /Mac|iPhone|iPad/.test(navigator.platform) || navigator.userAgent.includes('Mac');

export function titleOfRef(ref) {
  const [t, id] = [ref.slice(0, 1), ref.slice(2)];
  if (t === 'c') { const c = kb.getCard(id); return c ? kb.cardTitle(c) : null; }
  if (t === 'b') { const b = kb.getBoard(id); return b ? b.title : null; }
  return null;
}

/** Render card HTML read-only into an element (board previews, journal lists…). */
export function renderCardHTML(el, html) {
  el.innerHTML = html || '';
  hydrate(el, { titleOf: titleOfRef });
}

const SLASH = [
  { k: 'text', label: 'Text', hint: '', ic: 'text', run: ed => ed.block('p') },
  { k: 'h1', label: 'Heading 1', hint: '#', ic: 'text', run: ed => ed.block('h1') },
  { k: 'h2', label: 'Heading 2', hint: '##', ic: 'text', run: ed => ed.block('h2') },
  { k: 'h3', label: 'Heading 3', hint: '###', ic: 'text', run: ed => ed.block('h3') },
  { k: 'bullet', label: 'Bulleted list', hint: '-', ic: 'menu', run: ed => ed.list('ul') },
  { k: 'number', label: 'Numbered list', hint: '1.', ic: 'menu', run: ed => ed.list('ol') },
  { k: 'todo', label: 'To-do list', hint: '[]', ic: 'check', run: ed => ed.list('todo') },
  { k: 'quote', label: 'Quote', hint: '>', ic: 'text', run: ed => ed.block('blockquote') },
  { k: 'code', label: 'Code block', hint: '```', ic: 'keyboard', run: ed => ed.block('pre') },
  { k: 'table', label: 'Table', hint: '', ic: 'grid', run: ed => ed.insertTable(3, 3) },
  { k: 'divider', label: 'Divider', hint: '---', ic: 'menu', run: ed => ed.insertDivider() },
  { k: 'card', label: 'Link to a card', hint: '[[', ic: 'layers', run: ed => ed.openLinkPicker() },
  { k: 'image', label: 'Picture', hint: '', ic: 'image', run: ed => ed.pickMedia('image/*') },
  { k: 'video', label: 'Video file', hint: '', ic: 'play', run: ed => ed.pickMedia('video/*') },
  { k: 'audio', label: 'Audio file', hint: '', ic: 'mic', run: ed => ed.pickMedia('audio/*') },
  { k: 'file', label: 'Any file', hint: '', ic: 'paperclip', run: ed => ed.pickMedia('') },
  { k: 'embed', label: 'YouTube / Vimeo video', hint: '', ic: 'play', run: ed => ed.embedVideo() },
];

let fmtBar = null;     // one floating toolbar shared by all editors
let activeEd = null;

export class CardEditor {
  /**
   * @param {object} card  a card from kb.getCard
   * @param {object} o     { ws, title=true, meta=true, compact=false, placeholder, onEscape, autofocus }
   */
  constructor(card, o = {}) {
    this.id = card.id;
    this.o = o;
    this.ws = o.ws;
    this.lastSaved = card.html || '';
    this.save = debounce(() => this.saveNow(), 300);
    this.build(card);
    this.unsub = kb.bus.on('card', id => this.onExternal(id));
  }

  get card() { return kb.getCard(this.id); }

  build(card) {
    const o = this.o;
    this.el = h('div', { class: 'kbe' + (o.compact ? ' compact' : '') });
    if (o.title !== false) {
      this.titleEl = h('div', { class: 'kbe-title', contenteditable: 'true', spellcheck: 'true', 'data-ph': card.journal ? kb.formatJournalDate(card.journal) : 'Untitled' });
      this.titleEl.textContent = card.title || '';
      this.titleEl.addEventListener('input', () => {
        if (this.titleEl.querySelector('*')) this.titleEl.textContent = this.titleEl.textContent; // plain text only
        this.saveTitle();
      });
      this.titleEl.addEventListener('paste', e => { e.preventDefault(); document.execCommand('insertText', false, (e.clipboardData.getData('text/plain') || '').replace(/\s+/g, ' ')); });
      this.titleEl.addEventListener('keydown', e => {
        if (e.key === 'Enter' || (e.key === 'ArrowDown' && atEnd(this.titleEl))) { e.preventDefault(); this.focus(false); }
        else if (e.key === 'Escape') { e.preventDefault(); this.o.onEscape?.(); }
      });
      this.saveTitle = debounce(() => kb.updateCard(this.id, { title: this.titleEl.textContent.trim() }), 250);
      this.el.append(this.titleEl);
    }
    if (card.hl) this.el.append(h('button', { class: 'kbe-src', title: 'Show it in the document', onclick: () => this.ws?.go(`#/kb/r/${card.hl.doc}?h=${card.id}`) }, h('span', { html: icon('file', 14) }), 'From ' + sourceLabel(card)));
    if (card.doc) this.el.append(h('button', { class: 'kbe-src doc', onclick: () => this.ws?.go(`#/kb/r/${card.id}`) }, h('span', { html: icon('file', 14) }), `Read the PDF (${card.doc.pages || '?'} pages)`));
    if (o.meta !== false) { this.meta = cardMeta(card, { ws: this.ws }); this.el.append(this.meta); }
    this.body = h('div', { class: 'kbe-body', contenteditable: 'true', spellcheck: 'true', 'data-ph': o.placeholder || "Write something, or type '/' for blocks, '[[' to link a card" });
    this.render(card.html || '');
    this.el.append(this.body);
    this.bind();
  }

  render(html) {
    this.body.innerHTML = html || '';
    hydrate(this.body, { titleOf: titleOfRef });
    for (const a of this.body.querySelectorAll('a.kb-ref')) a.contentEditable = 'false';
  }

  onExternal(id) {
    if (id !== this.id || this.saving) return;
    const c = this.card;
    if (!c) return;
    if (this.titleEl && document.activeElement !== this.titleEl && this.titleEl.textContent !== (c.title || '')) this.titleEl.textContent = c.title || '';
    if (c.html !== this.lastSaved && !this.body.contains(document.activeElement)) { this.lastSaved = c.html; this.render(c.html); }
  }

  saveNow() {
    if (!this.card) return;
    const html = serialize(this.body);
    if (html === this.lastSaved) return;
    this.lastSaved = html;
    this.saving = true;
    try { kb.updateCard(this.id, { html }); } finally { this.saving = false; }
  }

  focus(atEndOfBody = true) {
    this.body.focus();
    const r = document.createRange();
    r.selectNodeContents(this.body);
    r.collapse(!atEndOfBody);
    const s = getSelection(); s.removeAllRanges(); s.addRange(r);
  }
  focusTitle() { if (!this.titleEl) return this.focus(); this.titleEl.focus(); const r = document.createRange(); r.selectNodeContents(this.titleEl); r.collapse(false); const s = getSelection(); s.removeAllRanges(); s.addRange(r); }

  destroy() {
    this.save.flush?.();
    this.saveNow();
    this.titleEl && this.saveTitle.flush?.();
    this.unsub();
    this.meta?.destroy();
    this.closePopups();
    if (activeEd === this) { activeEd = null; hideFmt(); }
    this.el.remove();
  }

  // ---------- events ----------
  bind() {
    const b = this.body;
    b.addEventListener('beforeinput', e => {
      const t = e.inputType;
      if (t === 'historyUndo' || t === 'historyRedo') { e.preventDefault(); t === 'historyUndo' ? this.undo() : this.redo(); return; }
      // typing is grouped into one undo step per burst; anything else is its own step
      this.snap(t === 'insertText' || t === 'insertCompositionText' ? (e.data === ' ' ? 'space' : 'type') : t.startsWith('delete') && getSelection().isCollapsed ? 'delete' : null);
    });
    b.addEventListener('input', e => this.onInput(e));
    b.addEventListener('keydown', e => this.onKey(e));
    b.addEventListener('paste', e => this.onPaste(e));
    b.addEventListener('drop', e => this.onDrop(e));
    b.addEventListener('dragover', e => { if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault(); });
    b.addEventListener('focus', () => {
      activeEd = this;
      // an empty card starts with a paragraph, so typing and the Markdown shortcuts have a line to work on
      if (!b.firstChild || (!b.textContent.trim() && !b.querySelector('*'))) {
        b.innerHTML = '<p><br></p>';
        setTimeout(() => { if (document.activeElement === b) placeCaret(b.firstChild, 0); });
      }
    });
    b.addEventListener('blur', () => {
      // show the placeholder again when nothing was written
      if (b.childNodes.length === 1 && b.firstChild.nodeName === 'P' && !b.textContent.trim() && !b.querySelector('img,figure,a,hr,table')) b.innerHTML = '';
      this.save.flush(); setTimeout(() => { if (activeEd === this && !fmtBar?.contains(document.activeElement)) hideFmt(); }, 150); });
    b.addEventListener('click', e => this.onClick(e));
    b.addEventListener('pointerdown', e => {
      // tick a to-do by tapping its box (the space left of the text)
      const li = e.target.closest?.('ul[data-type="todo"] > li');
      if (li && e.target === li && e.clientX - li.getBoundingClientRect().left < 24) {
        e.preventDefault();
        this.snap();
        li.dataset.done = li.dataset.done === '1' ? '0' : '1';
        this.save();
      }
    });
    this.selHandler = () => { if (document.activeElement === b || b.contains(getSelection().anchorNode)) { activeEd = this; this.onSelection(); } };
    document.addEventListener('selectionchange', this.selHandler);
    const prevDestroy = this.destroy.bind(this);
    this.destroy = () => { document.removeEventListener('selectionchange', this.selHandler); prevDestroy(); };
  }

  onClick(e) {
    const a = e.target.closest('a');
    if (a?.dataset.ref) { e.preventDefault(); this.ws?.openRef(a.dataset.ref, { side: !e.shiftKey }); return; }
    if (a?.href && (e.ctrlKey || e.metaKey)) { e.preventDefault(); window.open(a.href, '_blank', 'noopener'); return; }
    const fig = e.target.closest('figure[data-kind]');
    if (fig) this.selectFigure(fig);
  }

  /** Text typed straight into the editor (not inside a line) is put into a paragraph. */
  normalizeTop() {
    const b = this.body;
    const INLINE = /^(#text|STRONG|B|EM|I|U|S|CODE|MARK|SPAN|A|BR)$/;
    if (![...b.childNodes].some(n => INLINE.test(n.nodeName) && (n.nodeName !== '#text' || n.data.trim()))) return;
    const pos = this.caretPos();
    let p = null;
    for (const n of [...b.childNodes]) {
      if (INLINE.test(n.nodeName)) { if (!p) { p = h('p'); n.before(p); } p.append(n); } else p = null;
    }
    for (const q of b.querySelectorAll(':scope > p')) if (!q.firstChild) q.append(h('br'));
    if (pos != null) placeCaret(b, pos);
  }

  onInput(e) {
    this.normalizeTop();
    this.save();
    if (this.slash) this.updateSlash();
    if (this.linkPick) this.updateLinkPicker();
    if (e.inputType !== 'insertText' || !e.data) return;
    const ch = e.data.slice(-1);
    // run after the browser has finished its own edit (editing commands can't nest)
    queueMicrotask(() => {
      if (ch === ' ') this.blockShortcut();
      else if (ch === '`' || ch === '-') { if (!this.blockShortcut()) this.inlineShortcut(); }
      else if ('*_~='.includes(ch)) this.inlineShortcut();
      if (ch === '/') this.maybeSlash();
      if (ch === '[') this.maybeLinkPicker();
    });
  }

  onKey(e) {
    const mod = isMac ? e.metaKey : e.ctrlKey;
    if (this.slash && this.menuKey(e, this.slash)) return;
    if (this.linkPick && this.menuKey(e, this.linkPick)) return;
    const line = this.line();
    if (mod && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'z') { e.preventDefault(); e.shiftKey ? this.redo() : this.undo(); return; }
      if (k === 'y') { e.preventDefault(); this.redo(); return; }
      if (k === 'k') { e.preventDefault(); e.shiftKey ? this.openLinkPicker({ fromSelection: true }) : this.makeLink(); return; }
      if (k === 'e' && !e.shiftKey) { e.preventDefault(); this.inlineWrap('code'); return; }
      if (e.shiftKey && k === 'x') { e.preventDefault(); this.cmd('strikeThrough'); return; }
      if (e.shiftKey && k === 'h') { e.preventDefault(); this.highlight('yellow'); return; }
      if (e.shiftKey && (k === '7' || e.code === 'Digit7')) { e.preventDefault(); this.list('ol'); return; }
      if (e.shiftKey && (k === '8' || e.code === 'Digit8')) { e.preventDefault(); this.list('ul'); return; }
      if (e.shiftKey && (k === '9' || e.code === 'Digit9')) { e.preventDefault(); this.list('todo'); return; }
      if (k === 'enter') { e.preventDefault(); this.toggleTodo(); return; }
    }
    if (mod && e.altKey && ['1', '2', '3', '0'].includes(e.key)) { e.preventDefault(); this.block(e.key === '0' ? 'p' : 'h' + e.key); return; }
    if (e.key === 'Escape') { if (this.figSel) { this.selectFigure(null); return; } e.preventDefault(); this.save.flush(); this.o.onEscape?.(); return; }
    if (e.key === 'Tab') {
      const cell = line?.closest('td,th');
      if (cell) { e.preventDefault(); this.moveCell(cell, e.shiftKey ? -1 : 1); return; }
      if (line?.tagName === 'LI') { e.preventDefault(); this.cmd(e.shiftKey ? 'outdent' : 'indent'); return; }
      if (line?.tagName === 'PRE') { e.preventDefault(); this.cmd('insertText', '  '); return; }
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      if (line?.tagName === 'PRE') { e.preventDefault(); this.preEnter(line); return; }
      if (line?.tagName === 'LI' && !line.textContent.replace(/\u200B/g, '').trim() && !line.querySelector('img,figure,a')) {
        // Enter on an empty item leaves the list (or goes up a level)
        e.preventDefault();
        if (line.parentElement.parentElement?.closest('li')) this.cmd('outdent'); else this.setLine('p');
        return;
      }
      if (line?.tagName === 'LI' && line.parentElement?.dataset.type === 'todo') {
        setTimeout(() => { const nl = this.line(); if (nl?.tagName === 'LI') nl.dataset.done = '0'; this.save(); });
        return;
      }
      if (line && /^H[123]$/.test(line.tagName) && caretAtEndOf(line)) {
        e.preventDefault();
        const p = h('p', null, h('br'));
        line.after(p); placeCaret(p, 0); this.save();
        return;
      }
      if ((line?.tagName === 'BLOCKQUOTE' || (line?.tagName === 'P' && line.parentElement?.tagName === 'BLOCKQUOTE')) && !line.textContent.trim()) {
        e.preventDefault(); this.block('p'); return;
      }
    }
    if (e.key === 'Backspace' && line && caretAtStartOf(line) && getSelection().isCollapsed) {
      if (/^(H[123]|BLOCKQUOTE|PRE)$/.test(line.tagName) || (line.tagName === 'P' && line.parentElement?.tagName === 'BLOCKQUOTE')) { e.preventDefault(); this.block('p'); return; }
      if (line.tagName === 'LI') { e.preventDefault(); if (line.parentElement.parentElement?.closest('li')) this.cmd('outdent'); else this.setLine('p'); return; }
    }
    if ((e.key === 'Backspace' || e.key === 'Delete') && this.figSel) { e.preventDefault(); this.snap(); this.figSel.remove(); this.selectFigure(null); this.save(); return; }
    if (e.key === 'ArrowDown' && line?.tagName === 'PRE' && caretAtEndOf(line) && !line.nextElementSibling) {
      e.preventDefault(); const p = h('p', null, h('br')); line.after(p); placeCaret(p, 0);
    }
    if (e.key === 'ArrowUp' && this.titleEl && this.body.firstElementChild && caretAtStartOf(this.body.firstElementChild) && line === firstLine(this.body)) { e.preventDefault(); this.focusTitle(); }
  }

  // ---------- helpers ----------
  line() {
    const s = getSelection();
    if (!s.rangeCount) return null;
    let n = s.anchorNode;
    if (!n || !this.body.contains(n)) return null;
    if (n.nodeType === 3) n = n.parentElement;
    const l = n.closest(LINE_SEL);
    return l && this.body.contains(l) ? l : null;
  }
  cmd(name, arg = null) { this.snap(); this.body.focus(); document.execCommand(name, false, arg); this.save(); }

  // ---------- undo / redo ----------
  // The editor keeps its own history: the browser's undo skips every change made by code
  // (Markdown shortcuts, links, tables, block types), so it would undo the wrong things.
  snap(group = null) {
    const now = performance.now();
    if (group && this.histGroup === group && now - this.histAt < 1200) { this.histAt = now; return; }
    this.histGroup = group; this.histAt = now;
    const html = this.body.innerHTML;
    this.hist ||= []; this.fut = [];
    if (this.hist.at(-1)?.html === html) return;
    this.hist.push({ html, caret: this.caretPos() });
    if (this.hist.length > 300) this.hist.shift();
  }
  caretPos() {
    const s = getSelection();
    if (!s.rangeCount || !this.body.contains(s.anchorNode)) return null;
    const r = document.createRange(); r.selectNodeContents(this.body); r.setEnd(s.anchorNode, s.anchorOffset);
    return r.toString().length;
  }
  undo() { this.travel(this.hist ||= [], this.fut ||= []); }
  redo() { this.travel(this.fut ||= [], this.hist ||= []); }
  travel(from, to) {
    const html = this.body.innerHTML;
    let st = from.pop();
    while (st && st.html === html) st = from.pop();
    if (!st) return;
    to.push({ html, caret: this.caretPos() });
    this.closePopups(); this.selectFigure(null);
    this.body.innerHTML = st.html;
    for (const el of this.body.querySelectorAll('.kb-ui')) el.remove();
    for (const el of this.body.querySelectorAll('figure.sel')) el.classList.remove('sel');
    this.histGroup = null;
    this.body.focus();
    if (st.caret != null) placeCaret(this.body, st.caret);
    this.save();
  }

  // ---------- block types ----------
  // Done on the DOM rather than with the browser's commands, which merge neighbouring lists,
  // nest paragraphs and differ between Safari and Chrome.
  selLines() {
    const s = getSelection();
    if (!s.rangeCount || !this.body.contains(s.anchorNode)) return [];
    const r = s.getRangeAt(0);
    const SEL = 'p,h1,h2,h3,li,blockquote,pre';
    let ls;
    if (r.collapsed) { const l = this.line(); ls = l ? [l] : []; }
    else ls = [...this.body.querySelectorAll(SEL)].filter(l => r.intersectsNode(l));
    ls = ls.filter(l => !l.closest('td,th') && (l.tagName === 'LI' || !l.querySelector(SEL)));
    return ls.filter(l => !ls.some(o => o !== l && l.contains(o)));
  }
  kindOf(el) {
    if (el.tagName === 'LI') return el.parentElement.dataset.type === 'todo' ? 'todo' : el.parentElement.tagName.toLowerCase();
    if (el.tagName === 'P' && el.parentElement.tagName === 'BLOCKQUOTE') return 'blockquote';
    return el.tagName.toLowerCase();
  }
  /** Turn the selected lines into kind: p h1 h2 h3 blockquote pre ul ol todo (again = back to text). */
  setLine(kind) {
    let lines = this.selLines();
    if (this.line()?.closest('td,th')) return;
    this.snap();
    if (!lines.length) {
      const p = h('p', null, h('br'));
      this.body.append(p); placeCaret(p, 0); lines = [p];
    }
    const target = kind !== 'p' && lines.every(l => this.kindOf(l) === kind) ? 'p' : kind;
    // remember where the caret is, as (line, offset in it)
    const cl = this.line(), co = cl ? textBeforeCaret(cl, true)?.length ?? 0 : 0;
    let caretEl = null;
    for (const l of lines) { const n = this.convertLine(l, target); if (l === cl) caretEl = n; }
    for (const x of this.body.querySelectorAll('ul:empty,ol:empty,blockquote:empty')) x.remove();
    this.body.focus();
    if (caretEl?.isConnected) placeCaret(caretEl, co);
    this.save();
  }
  convertLine(l, target) {
    const isList = k => k === 'ul' || k === 'ol' || k === 'todo';
    if (this.kindOf(l) === target) return l;
    // what goes inside the new line
    const nested = l.tagName === 'LI' ? [...l.children].filter(n => /^(UL|OL)$/.test(n.tagName)) : [];
    let nodes;
    if (target === 'pre') nodes = [document.createTextNode(l.textContent.replace(/\u200B/g, ''))];
    else if (l.tagName === 'PRE') nodes = [document.createTextNode(l.textContent.replace(/\n+$/, '').replace(/\n/g, ' '))];
    else nodes = [...l.childNodes].filter(n => !nested.includes(n));
    let el;
    if (isList(target)) { el = h('li'); if (target === 'todo') el.dataset.done = l.dataset?.done === '1' ? '1' : '0'; }
    else el = h(target);
    el.append(...nodes);
    if (!el.textContent && !el.querySelector('br,img,figure,a')) el.append(h('br'));
    // take the old line out of its list / quote, splitting that in two if needed
    const parent = l.parentElement;
    const inContainer = l.tagName === 'LI' || (l.tagName === 'P' && parent.tagName === 'BLOCKQUOTE');
    if (inContainer) {
      const after = [];
      for (let n = l.nextSibling; n; n = n.nextSibling) after.push(n);
      if (after.some(n => n.nodeType === 1 || n.textContent.trim())) { const rest = parent.cloneNode(false); rest.append(...after); parent.after(rest); }
      parent.after(el);
      l.remove();
      if (!parent.children.length && !parent.textContent.trim()) parent.remove();
    } else l.replaceWith(el);
    // put a list item into a list (joining a list of the same kind right before or after it)
    if (isList(target)) {
      const same = x => x && x.tagName === (target === 'ol' ? 'OL' : 'UL') && (x.dataset.type === 'todo') === (target === 'todo');
      const prev = el.previousElementSibling, next = el.nextElementSibling;
      if (same(prev)) { prev.append(el); if (same(next)) { prev.append(...next.childNodes); next.remove(); } }
      else if (same(next)) next.prepend(el);
      else { const list = h(target === 'ol' ? 'ol' : 'ul'); if (target === 'todo') list.dataset.type = 'todo'; el.replaceWith(list); list.append(el); }
      el.append(...nested);
    } else if (nested.length) el.after(...nested);
    return el;
  }
  block(tag) { this.setLine(tag); }
  list(kind) { this.setLine(kind); }
  insertDivider() {
    const l = this.line();
    this.snap();
    const hr = h('hr');
    if (l && !l.closest('td,th') && l.parentElement === this.body) {
      if (!l.textContent.trim()) l.before(hr); else { const p = h('p', null, h('br')); l.after(hr, p); placeCaret(p, 0); }
    } else this.body.append(hr, h('p', null, h('br')));
    this.save();
  }

  toggleTodo() {
    const li = this.line()?.closest('li');
    if (li?.parentElement?.dataset.type === 'todo') { this.snap(); li.dataset.done = li.dataset.done === '1' ? '0' : '1'; this.save(); }
    else this.setLine('todo');
  }

  preEnter(pre) {
    // A code block is plain text with "\n" line breaks. When the last line is empty, one extra "\n"
    // at the very end lets the browser show it.
    this.snap();
    if (pre.lastChild?.nodeName === 'BR') pre.lastChild.remove(); // the browser's placeholder, not a line
    for (const br of pre.querySelectorAll('br')) br.replaceWith('\n');
    const s = getSelection();
    if (!s.isCollapsed) s.getRangeAt(0).deleteContents();
    const t = pre.textContent;
    if (!t) { pre.append(h('br')); placeCaret(pre, 0); return; } // already in an empty code block: nothing to add
    const caret = textBeforeCaret(pre, true)?.length ?? t.length;
    const atEnd = !t.slice(caret).replace(/\n$/, '').length;
    if (atEnd && caret > 0 && t[caret - 1] === '\n') {
      // Enter on an empty last line leaves the code block
      const rest = t.slice(0, caret - 1);
      const p = h('p', null, h('br'));
      if (!rest) pre.replaceWith(p); else { pre.textContent = rest; pre.after(p); }
      placeCaret(p, 0); this.save();
      return;
    }
    let nt = t.slice(0, caret) + '\n' + t.slice(caret);
    if (caret + 1 === nt.length) nt += '\n';
    pre.textContent = nt;
    placeCaret(pre.firstChild, caret + 1);
    this.save();
  }

  /** "# " → heading, "- " → list, "[] " → to-do, "> " → quote, "```" → code, "---" → divider */
  blockShortcut() {
    const line = this.line();
    if (!line || !['P', 'H1', 'H2', 'H3'].includes(line.tagName)) return false;
    const before = textBeforeCaret(line);
    if (before == null) return false;
    const m = /^(#{1,3}|[-*]|1[.)]|\[[ xX]?\]|>)[\s\u00a0]$/.exec(before) || /^(```|---)$/.exec(before);
    if (!m) return false;
    const token = m[1];
    const done = /x/i.test(token);
    this.snap();
    deleteBeforeCaret(line, before.length);
    if (token.startsWith('#')) this.block('h' + token.length);
    else if (token === '-' || token === '*') this.list('ul');
    else if (/^1/.test(token)) this.list('ol');
    else if (token.startsWith('[')) { this.list('todo'); if (done) { const li = this.line()?.closest('li'); if (li) li.dataset.done = '1'; } }
    else if (token === '>') this.block('blockquote');
    else if (token === '```') this.block('pre');
    else if (token === '---') { this.insertDivider(); }
    this.save();
    return true;
  }

  /** **bold**  *italic*  `code`  ~~strike~~  ==highlight== */
  inlineShortcut() {
    const s = getSelection();
    if (!s.isCollapsed) return;
    const node = s.anchorNode, off = s.anchorOffset;
    if (!node || node.nodeType !== 3 || node.parentElement.closest('pre,code')) return;
    const t = node.data.slice(0, off);
    const rules = [
      [/\*\*([^*\s](?:[^*]*[^*\s])?)\*\*$/, 'strong', '**'], [/__([^_\s](?:[^_]*[^_\s])?)__$/, 'strong', '__'],
      [/(?:^|[^*\w])\*([^*\s](?:[^*]*[^*\s])?)\*$/, 'em', '*'], [/(?:^|[^_\w])_([^_\s](?:[^_]*[^_\s])?)_$/, 'em', '_'],
      [/`([^`]+)`$/, 'code', '`'], [/~~([^~\s](?:[^~]*[^~\s])?)~~$/, 's', '~~'], [/==([^=\s](?:[^=]*[^=\s])?)==$/, 'mark', '=='],
    ];
    for (const [re, tag, delim] of rules) {
      const m = re.exec(t);
      if (!m) continue;
      const inner = m[1];
      this.snap();
      const start = off - (delim.length * 2 + inner.length);
      const r = document.createRange();
      r.setStart(node, start); r.setEnd(node, off);
      r.deleteContents();
      const el = document.createElement(tag);
      if (tag === 'mark') el.dataset.c = 'yellow';
      el.textContent = inner;
      r.insertNode(el);
      const zw = document.createTextNode('\u200B');
      el.after(zw);
      placeCaret(zw, 1);
      this.save();
      return;
    }
  }

  inlineWrap(tag) {
    const s = getSelection();
    if (!s.rangeCount) return;
    const r = s.getRangeAt(0);
    if (r.collapsed) return;
    this.snap();
    const anc = (r.commonAncestorContainer.nodeType === 3 ? r.commonAncestorContainer.parentElement : r.commonAncestorContainer).closest(tag);
    if (anc && this.body.contains(anc)) { unwrap(anc); this.save(); return; }
    const frag = r.extractContents();
    const el = document.createElement(tag);
    el.append(frag);
    r.insertNode(el);
    s.removeAllRanges(); const nr = document.createRange(); nr.selectNodeContents(el); s.addRange(nr);
    this.save();
  }

  highlight(color) {
    const s = getSelection();
    if (!s.rangeCount || s.isCollapsed) return;
    const r = s.getRangeAt(0);
    this.snap();
    // remove existing marks inside the selection first
    const marks = [...this.body.querySelectorAll('mark')].filter(m => r.intersectsNode(m));
    if (color === 'none') { marks.forEach(unwrap); this.save(); return; }
    if (marks.length === 1 && marks[0].contains(r.startContainer) && marks[0].contains(r.endContainer)) { marks[0].dataset.c = color; this.save(); return; }
    this.wrapEachLine(r, () => { const m = document.createElement('mark'); m.dataset.c = color; return m; });
    this.save();
  }

  textColor(color) {
    const s = getSelection();
    if (!s.rangeCount || s.isCollapsed) return;
    const r = s.getRangeAt(0);
    this.snap();
    const spans = [...this.body.querySelectorAll('span[data-tc]')].filter(m => r.intersectsNode(m));
    if (color === 'none') { spans.forEach(unwrap); this.save(); return; }
    this.wrapEachLine(r, () => { const m = document.createElement('span'); m.dataset.tc = color; return m; });
    this.save();
  }

  /** Wrap the selected text in an inline element, one per paragraph (never across blocks). */
  wrapEachLine(range, make) {
    const lines = [...this.body.querySelectorAll(LINE_SEL)].filter(l => range.intersectsNode(l) && !l.querySelector(LINE_SEL));
    const targets = lines.length ? lines : [null];
    let first = null, last = null;
    for (const l of targets) {
      const r = range.cloneRange();
      if (l) {
        const lr = document.createRange(); lr.selectNodeContents(l);
        if (r.compareBoundaryPoints(Range.START_TO_START, lr) < 0) r.setStart(lr.startContainer, lr.startOffset);
        if (r.compareBoundaryPoints(Range.END_TO_END, lr) > 0) r.setEnd(lr.endContainer, lr.endOffset);
      }
      if (r.collapsed) continue;
      const el = make();
      el.append(r.extractContents());
      r.insertNode(el);
      first ||= el; last = el;
    }
    if (first) { const s = getSelection(); s.removeAllRanges(); const nr = document.createRange(); nr.setStartBefore(first); nr.setEndAfter(last); s.addRange(nr); }
  }

  async makeLink() {
    const s = getSelection();
    const range = s.rangeCount ? s.getRangeAt(0).cloneRange() : null;
    const existing = (s.anchorNode?.nodeType === 3 ? s.anchorNode.parentElement : s.anchorNode)?.closest?.('a[href]');
    const url = await promptDialog('Web address', existing?.getAttribute('href') || 'https://', { title: 'Link', ok: 'Link' });
    if (url == null) return;
    this.body.focus();
    if (range) { s.removeAllRanges(); s.addRange(range); }
    if (!url || url === 'https://') { if (existing) unwrap(existing); else this.cmd('unlink'); this.save(); return; }
    const href = /^(https?:|mailto:|tel:)/i.test(url) ? url : 'https://' + url;
    if (s.isCollapsed) this.cmd('insertHTML', `<a href="${escapeAttr(href)}" target="_blank" rel="noopener">${escapeAttr(url)}</a>&nbsp;`);
    else this.cmd('createLink', href);
    for (const a of this.body.querySelectorAll('a[href]:not([target])')) { a.target = '_blank'; a.rel = 'noopener'; }
    this.save();
  }

  // ---------- tables ----------
  insertTable(rows, cols) {
    const row = '<tr>' + '<td><br></td>'.repeat(cols) + '</tr>';
    const head = '<tr>' + '<th><br></th>'.repeat(cols) + '</tr>';
    this.cmd('insertHTML', `<table><tbody>${head}${row.repeat(rows - 1)}</tbody></table><p><br></p>`);
    const t = [...this.body.querySelectorAll('table')].pop();
    if (t) placeCaret(t.querySelector('th,td'), 0);
  }
  moveCell(cell, dir) {
    const cells = [...cell.closest('table').querySelectorAll('th,td')];
    let i = cells.indexOf(cell) + dir;
    if (i >= cells.length) { this.tableOp('row+', cells[cells.length - 1]); return this.moveCell(cell, dir); }
    i = Math.max(0, i);
    selectContents(cells[i]);
  }
  tableOp(op, cell = this.line()?.closest('td,th')) {
    if (!cell) return;
    this.snap();
    const table = cell.closest('table'), tr = cell.parentElement;
    const rows = [...table.querySelectorAll('tr')];
    const col = [...tr.children].indexOf(cell);
    if (op === 'row+') {
      const n = h('tr'); for (let i = 0; i < tr.children.length; i++) n.append(h('td', null, h('br')));
      tr.after(n); placeCaret(n.children[col] || n.firstChild, 0);
    } else if (op === 'col+') {
      for (const r of rows) { const ref = r.children[col]; const c = h(ref?.tagName === 'TH' ? 'th' : 'td', null, h('br')); ref ? ref.after(c) : r.append(c); }
      placeCaret(tr.children[col + 1], 0);
    } else if (op === 'row-') {
      if (rows.length <= 1) { this.tableOp('delete', cell); return; }
      const next = tr.nextElementSibling || tr.previousElementSibling; tr.remove(); placeCaret(next.children[Math.min(col, next.children.length - 1)], 0);
    } else if (op === 'col-') {
      if (tr.children.length <= 1) { this.tableOp('delete', cell); return; }
      for (const r of rows) r.children[col]?.remove();
      placeCaret(tr.children[Math.max(0, col - 1)], 0);
    } else if (op === 'head') {
      const first = rows[0];
      const toTag = first.firstElementChild?.tagName === 'TH' ? 'td' : 'th';
      for (const c of [...first.children]) { const n = h(toTag); n.append(...c.childNodes); c.replaceWith(n); }
    } else if (op === 'delete') {
      const p = h('p', null, h('br')); table.replaceWith(p); placeCaret(p, 0);
    }
    this.save();
    this.onSelection();
  }

  // ---------- media ----------
  async pickMedia(accept) {
    const range = this.saveRange();
    const files = await pickFiles({ accept, multiple: true });
    if (!files.length) return;
    this.restoreRange(range);
    await this.insertFiles(files);
  }
  async insertFiles(files) {
    const t = files.length > 1 || files.some(f => f.size > 5e6) ? toast(`Adding ${files.length} file${files.length > 1 ? 's' : ''}…`, { timeout: 0 }) : null;
    try {
      let html = '';
      for (const f of files) {
        if (f.size > 200e6) { toast(`${f.name} is larger than 200 MB and was skipped.`); continue; }
        const kind = f.type.startsWith('image/') ? 'image' : f.type.startsWith('video/') ? 'video' : f.type.startsWith('audio/') ? 'audio' : 'file';
        const id = await putAsset(f, { name: f.name, type: f.type, kind: 'kb-' + kind });
        html += `<figure data-kind="${kind}" data-asset="${id}" data-name="${escapeAttr(f.name)}" contenteditable="false"></figure>`;
      }
      if (!html) return;
      this.cmd('insertHTML', html + '<p><br></p>');
      hydrate(this.body, { titleOf: titleOfRef });
      this.save();
    } catch (e) { toast('Could not add the file: ' + (e.message || e), { kind: 'error' }); } finally { t?.close(); }
  }
  async embedVideo() {
    const range = this.saveRange();
    const url = await promptDialog('Video address (YouTube or Vimeo)', '', { title: 'Embed a video', ok: 'Embed', placeholder: 'https://www.youtube.com/watch?v=…' });
    if (!url) return;
    if (!embedSrc(url)) { toast('Only YouTube and Vimeo links can be embedded.'); return; }
    this.restoreRange(range);
    this.cmd('insertHTML', `<figure data-kind="embed" data-src="${escapeAttr(url)}" contenteditable="false"></figure><p><br></p>`);
    hydrate(this.body, { titleOf: titleOfRef });
    this.save();
  }
  selectFigure(fig) {
    this.figSel?.classList.remove('sel');
    this.figBar?.remove();
    this.figSel = fig;
    if (!fig) return;
    fig.classList.add('sel');
    const setW = w => { this.snap(); fig.dataset.w = w; this.save(); };
    this.figBar = h('div', { class: 'kbe-figbar kb-ui', contenteditable: 'false' },
      fig.dataset.kind === 'image' || fig.dataset.kind === 'video' || fig.dataset.kind === 'embed' ? [
        h('button', { onclick: () => setW('33') }, 'S'), h('button', { onclick: () => setW('60') }, 'M'), h('button', { onclick: () => setW('100') }, 'L')] : null,
      h('button', { title: 'Remove', html: icon('trash', 14), onclick: () => { this.snap(); fig.remove(); this.selectFigure(null); this.save(); } }));
    fig.prepend(this.figBar);
    const off = e => { if (!fig.contains(e.target)) { document.removeEventListener('pointerdown', off, true); if (this.figSel === fig) this.selectFigure(null); } };
    setTimeout(() => document.addEventListener('pointerdown', off, true));
  }

  // ---------- paste & drop ----------
  async onPaste(e) {
    const cd = e.clipboardData;
    if (!cd) return;
    const files = [...cd.files];
    if (files.length) { e.preventDefault(); await this.insertFiles(files); return; }
    const line = this.line();
    const text = cd.getData('text/plain');
    if (line?.closest('pre') || line?.closest('td,th')) { e.preventDefault(); this.cmd('insertText', text); return; }
    const html = cd.getData('text/html');
    e.preventDefault();
    if (html) { this.cmd('insertHTML', sanitize(html)); hydrate(this.body, { titleOf: titleOfRef }); return; }
    if (/^https?:\/\/\S+$/.test(text.trim())) {
      const u = text.trim();
      if (!getSelection().isCollapsed) { this.cmd('createLink', u); return; }
      this.cmd('insertHTML', `<a href="${escapeAttr(u)}" target="_blank" rel="noopener">${escapeAttr(u)}</a>&nbsp;`);
      return;
    }
    const lines = text.replace(/\r/g, '').split('\n');
    if (lines.length === 1) { this.cmd('insertText', text); return; }
    this.cmd('insertHTML', lines.map(l => `<p>${l ? escapeAttr(l).replace(/>/g, '&gt;') : '<br>'}</p>`).join(''));
  }
  async onDrop(e) {
    const files = [...(e.dataTransfer?.files || [])];
    if (!files.length) return;
    e.preventDefault();
    const pos = document.caretRangeFromPoint?.(e.clientX, e.clientY);
    if (pos) { const s = getSelection(); s.removeAllRanges(); s.addRange(pos); }
    await this.insertFiles(files);
  }

  saveRange() { const s = getSelection(); return s.rangeCount && this.body.contains(s.anchorNode) ? s.getRangeAt(0).cloneRange() : null; }
  restoreRange(r) { this.body.focus(); if (!r) return; const s = getSelection(); s.removeAllRanges(); s.addRange(r); }

  // ---------- "/" menu and "[[" link picker ----------
  maybeSlash() {
    const s = getSelection(), n = s.anchorNode, o = s.anchorOffset;
    if (!n || n.nodeType !== 3) return;
    const prev = n.data[o - 2];
    if (o > 1 && prev && !/\s|\u00a0|\u200B/.test(prev)) return;
    if (this.line()?.closest('pre')) return;
    this.slash = this.openMenu({ node: n, start: o - 1, kind: 'slash' });
    this.updateSlash();
  }
  updateSlash() {
    const m = this.slash;
    const q = this.menuQuery(m);
    if (q == null || q.length > 24 || /\s\s/.test(q)) { this.closePopups(); return; }
    const ql = q.toLowerCase().trim();
    m.items = SLASH.filter(it => !ql || it.label.toLowerCase().includes(ql) || it.k.includes(ql)).map(it => ({ label: it.label, hint: it.hint, ic: it.ic, run: () => it.run(this) }));
    if (!m.items.length && q.length > 3) { this.closePopups(); return; }
    this.renderMenu(m);
  }

  maybeLinkPicker() {
    const s = getSelection(), n = s.anchorNode, o = s.anchorOffset;
    if (!n || n.nodeType !== 3 || n.data[o - 2] !== '[') return;
    this.linkPick = this.openMenu({ node: n, start: o - 2, kind: 'link' });
    this.updateLinkPicker();
  }
  openLinkPicker({ fromSelection = false } = {}) {
    // from the "/" menu or Ctrl+Shift+K: insert "[[" and open the picker there
    if (fromSelection) {
      const s = getSelection();
      const sel = s.toString().trim();
      if (sel) { this.cmd('insertText', '[[' + sel); }
      else this.cmd('insertText', '[[');
    } else this.cmd('insertText', '[[');
    const s = getSelection();
    const n = s.anchorNode;
    if (n?.nodeType !== 3) return;
    const i = n.data.lastIndexOf('[[', s.anchorOffset);
    this.linkPick = this.openMenu({ node: n, start: i, kind: 'link' });
    this.updateLinkPicker();
  }
  updateLinkPicker() {
    const m = this.linkPick;
    let q = this.menuQuery(m);
    if (q == null || !q.startsWith('[') || q.length > 80 || q.includes(']]')) { this.closePopups(); return; }
    q = q.slice(1).trim();
    const self = this.id;
    const res = q ? kb.search(q, { limit: 8, types: ['card', 'board', 'journal'] }).filter(r => r.id !== self)
      : kb.allCards().filter(c => c.id !== self && !c.journal).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 8).map(c => ({ type: 'card', id: c.id, title: kb.cardTitle(c) }));
    m.items = res.map(r => ({ label: r.title, hint: r.type === 'board' ? 'board' : r.type === 'journal' ? 'journal' : '', ic: r.type === 'board' ? 'grid' : 'layers', run: () => this.insertRef((r.type === 'board' ? 'b:' : 'c:') + r.id) }));
    if (q) m.items.push({ label: `New card “${q}”`, ic: 'plus', run: () => { const c = kb.createCard({ title: q }); this.insertRef('c:' + c.id); } });
    if (!m.items.length) m.items.push({ label: 'Type to find a card…', ic: 'search', run: () => {} });
    this.renderMenu(m);
  }
  insertRef(ref) {
    const title = titleOfRef(ref) || 'Untitled';
    this.snap();
    this.body.focus();
    const s = getSelection();
    let r = s.rangeCount && this.body.contains(s.anchorNode) ? s.getRangeAt(0) : null;
    if (!r) { const p = this.body.lastElementChild?.matches?.('p') ? this.body.lastElementChild : this.body.appendChild(h('p')); r = document.createRange(); r.selectNodeContents(p); r.collapse(false); }
    r.deleteContents();
    const a = h('a', { class: 'kb-ref', 'data-ref': ref, contenteditable: 'false' }, title);
    const after = document.createTextNode('\u00a0');
    r.insertNode(after); r.insertNode(a);
    // a lone <br> placeholder next to it is no longer needed
    const br = after.nextSibling;
    if (br?.nodeName === 'BR' && !br.nextSibling) br.remove();
    placeCaret(after, 1);
    this.save();
  }

  openMenu({ node, start, kind }) {
    const el = h('div', { class: 'kbe-menu kb-ui' });
    document.body.append(el);
    const m = { el, node, start, kind, items: [], sel: 0 };
    return m;
  }
  /** Text typed since the menu opened (after the "/" or "[["), or null if the caret left. */
  menuQuery(m) {
    const s = getSelection();
    if (!s.isCollapsed || s.anchorNode !== m.node || !m.node.isConnected) return null;
    const o = s.anchorOffset;
    if (o <= m.start) return null;
    const t = m.node.data.slice(m.start, o);
    return m.kind === 'slash' ? (t[0] === '/' ? t.slice(1) : null) : (t.startsWith('[[') ? t.slice(1) : null);
  }
  renderMenu(m) {
    m.sel = Math.min(m.sel, Math.max(0, m.items.length - 1));
    m.el.textContent = '';
    m.items.forEach((it, i) => m.el.append(h('button', { class: 'kbe-menu-item' + (i === m.sel ? ' sel' : ''), onmousedown: e => e.preventDefault(), onclick: () => this.pickMenu(m, i) },
      h('span', { html: icon(it.ic || 'text', 16) }), h('span', { class: 'grow' }, it.label), it.hint ? h('small', null, it.hint) : null)));
    const r = caretRect();
    if (r) {
      const W = 260, H = m.el.offsetHeight || 300;
      let left = Math.min(window.innerWidth - W - 8, r.left), top = r.bottom + 6;
      if (top + H > window.innerHeight - 8) top = Math.max(8, r.top - H - 6);
      m.el.style.left = Math.max(8, left) + 'px'; m.el.style.top = top + 'px';
    }
    m.el.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
  }
  menuKey(e, m) {
    if (e.key === 'ArrowDown') { e.preventDefault(); m.sel = (m.sel + 1) % Math.max(1, m.items.length); this.renderMenu(m); return true; }
    if (e.key === 'ArrowUp') { e.preventDefault(); m.sel = (m.sel - 1 + m.items.length) % Math.max(1, m.items.length); this.renderMenu(m); return true; }
    if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); this.pickMenu(m, m.sel); return true; }
    if (e.key === 'Escape') { e.preventDefault(); this.closePopups(); return true; }
    return false;
  }
  pickMenu(m, i) {
    const it = m.items[i];
    if (!it) return;
    // remove the "/query" or "[[query" text, then run
    this.snap();
    const s = getSelection();
    const end = s.anchorNode === m.node ? s.anchorOffset : m.node.data.length;
    const r = document.createRange();
    r.setStart(m.node, m.start); r.setEnd(m.node, Math.max(m.start, end));
    r.deleteContents();
    s.removeAllRanges(); s.addRange(r);
    this.closePopups();
    this.body.focus();
    it.run();
    this.save();
  }
  closePopups() {
    for (const k of ['slash', 'linkPick']) { this[k]?.el.remove(); this[k] = null; }
  }

  // ---------- selection toolbar ----------
  onSelection() {
    const s = getSelection();
    const inBody = s.rangeCount && this.body.contains(s.anchorNode);
    if (!inBody) return;
    const cell = this.line()?.closest('td,th');
    this.showTableBar(cell);
    if (s.isCollapsed || !s.toString().trim()) { hideFmt(); return; }
    showFmt(this);
  }
  showTableBar(cell) {
    const table = cell?.closest('table');
    if (this.tableBar && this.tableBar.table === table) return;
    this.tableBar?.remove(); this.tableBar = null;
    if (!table) return;
    const btn = (label, op, title) => h('button', { title, onmousedown: e => e.preventDefault(), onclick: () => this.tableOp(op) }, label);
    const bar = h('div', { class: 'kbe-tablebar kb-ui' },
      btn('+ Row', 'row+', 'Add a row below'), btn('+ Column', 'col+', 'Add a column to the right'),
      btn('− Row', 'row-', 'Delete this row'), btn('− Column', 'col-', 'Delete this column'),
      btn('Header', 'head', 'Bold first row on/off'), btn('Delete table', 'delete', 'Delete the table'));
    bar.table = table;
    document.body.append(bar);
    const r = table.getBoundingClientRect();
    bar.style.left = Math.max(8, Math.min(window.innerWidth - bar.offsetWidth - 8, r.left)) + 'px';
    bar.style.top = Math.max(8, r.top - bar.offsetHeight - 6) + 'px';
    this.tableBar = bar;
    const off = () => { if (!this.line()?.closest('table')) { bar.remove(); if (this.tableBar === bar) this.tableBar = null; document.removeEventListener('selectionchange', off); } };
    document.addEventListener('selectionchange', off);
  }
}

// ---------- the floating format bar ----------
function showFmt(ed) {
  if (!fmtBar) {
    const b = (ic, title, fn, label) => h('button', { class: 'kbe-fmt-btn', title, onmousedown: e => e.preventDefault(), onclick: e => fn(activeEd, e.currentTarget), html: label ? undefined : ic }, label || null);
    fmtBar = h('div', { class: 'kbe-fmt kb-ui' },
      b('', 'Bold (Ctrl+B)', e => e.cmd('bold'), 'B'),
      b('', 'Italic (Ctrl+I)', e => e.cmd('italic'), 'I'),
      b('', 'Underline (Ctrl+U)', e => e.cmd('underline'), 'U'),
      b('', 'Strikethrough (Ctrl+Shift+X)', e => e.cmd('strikeThrough'), 'S'),
      b('', 'Code (Ctrl+E)', e => e.inlineWrap('code'), '</>'),
      h('span', { class: 'kbe-fmt-sep' }),
      ...HL_COLORS.slice(0, 5).map(c => h('button', { class: `kbe-hl hl-${c}`, title: `Highlight ${c}`, onmousedown: e => e.preventDefault(), onclick: () => activeEd.highlight(c) })),
      b(icon('x', 14), 'Remove highlight', e => e.highlight('none')),
      h('span', { class: 'kbe-fmt-sep' }),
      b('', 'Text colour', (e, el) => colorMenu(el), 'A'),
      b(icon('share', 15), 'Web link (Ctrl+K)', e => e.makeLink()),
      b(icon('layers', 15), 'Link to a card (Ctrl+Shift+K)', e => e.openLinkPicker({ fromSelection: true })),
      b(icon('eraser', 15), 'Clear formatting', e => { e.cmd('removeFormat'); e.highlight('none'); e.textColor('none'); }));
    fmtBar.style.display = 'none';
    document.body.append(fmtBar);
  }
  const s = getSelection();
  const r = s.getRangeAt(0).getBoundingClientRect();
  if (!r.width && !r.height) { hideFmt(); return; }
  fmtBar.style.display = 'flex';
  const w = fmtBar.offsetWidth, hgt = fmtBar.offsetHeight;
  let top = r.top - hgt - 8;
  if (top < 8) top = r.bottom + 8;
  fmtBar.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left + r.width / 2 - w / 2)) + 'px';
  fmtBar.style.top = top + 'px';
}
function hideFmt() { if (fmtBar) fmtBar.style.display = 'none'; }
function colorMenu(anchor) {
  const box = h('div', { class: 'kbe-colors' },
    TEXT_COLORS.map(c => h('button', { class: `kbe-tc tc-${c}`, title: c, onmousedown: e => e.preventDefault(), onclick: () => { closeMenu(); activeEd?.textColor(c); } }, 'A')),
    h('button', { class: 'kbe-tc', title: 'Default colour', onmousedown: e => e.preventDefault(), onclick: () => { closeMenu(); activeEd?.textColor('none'); } }, '⦸'));
  import('../ui.js').then(({ popover }) => popover(anchor, box, { align: 'center' }));
}

// ---------- caret utilities ----------
function caretRect() {
  const s = getSelection();
  if (!s.rangeCount) return null;
  const r = s.getRangeAt(0).cloneRange();
  let rect = r.getClientRects()[0];
  if (!rect) {
    const span = document.createElement('span'); span.textContent = '\u200B';
    r.insertNode(span); rect = span.getBoundingClientRect(); span.remove();
  }
  return rect;
}
function textBeforeCaret(line, raw = false) {
  const s = getSelection();
  if (!s.rangeCount || !line.contains(s.anchorNode)) return null;
  const r = document.createRange();
  r.selectNodeContents(line);
  r.setEnd(s.anchorNode, s.anchorOffset);
  return raw ? r.toString() : r.toString().replace(/\u200B/g, '');
}
function deleteBeforeCaret(line) {
  const s = getSelection();
  const r = document.createRange();
  r.selectNodeContents(line);
  r.setEnd(s.anchorNode, s.anchorOffset);
  r.deleteContents();
  if (!line.textContent && !line.querySelector('br,img,figure')) line.append(document.createElement('br'));
  placeCaret(line, 0);
}
function caretAtStartOf(el) {
  const s = getSelection();
  if (!s.rangeCount || !el.contains(s.anchorNode)) return false;
  const r = document.createRange(); r.selectNodeContents(el); r.setEnd(s.anchorNode, s.anchorOffset);
  return !r.toString().replace(/\u200B/g, '').length;
}
function caretAtEndOf(el) {
  const s = getSelection();
  if (!s.rangeCount || !el.contains(s.focusNode)) return false;
  const r = document.createRange(); r.selectNodeContents(el); r.setStart(s.focusNode, s.focusOffset);
  return !r.toString().replace(/\u200B/g, '').length;
}
const atEnd = caretAtEndOf;
function firstLine(body) { return body.querySelector(LINE_SEL); }
export function placeCaret(node, offset) {
  if (!node) return;
  const s = getSelection(), r = document.createRange();
  if (node.nodeType === 3) r.setStart(node, Math.min(offset, node.data.length));
  else {
    // find a text position inside an element
    const w = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    let left = offset, t, last = null;
    while ((t = w.nextNode())) { last = t; if (left <= t.data.length) { r.setStart(t, left); break; } left -= t.data.length; }
    if (!t) { if (last) r.setStart(last, last.data.length); else r.setStart(node, 0); }
  }
  r.collapse(true);
  s.removeAllRanges(); s.addRange(r);
}
function selectContents(el) { const s = getSelection(), r = document.createRange(); r.selectNodeContents(el); s.removeAllRanges(); s.addRange(r); }
function unwrap(el) { el.replaceWith(...el.childNodes); }
export const newId = () => uid('x');
