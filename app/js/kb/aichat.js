// Margin Board — AI chat that answers from your own cards.
// You choose what it may read: this board, the selected cards, this card, or "find the right cards"
// (a quick keyword search over everything, done on your device). The cards are sent with the
// question; the answer cites them as [1], [2]… and each number opens its card.
// Uses the AI provider and key from Settings → AI (Gemini or Claude). Nothing else leaves the device.
import { h, debounce } from '../util.js';
import { icon } from '../icons.js';
import { toast } from '../ui.js';
import { settings } from '../settings.js';
import { aiConfigured, chat, md } from '../ai.js';
import * as kb from './store.js';
import { highlightsOf, sourceLabel } from './reader.js';
import { escapeAttr } from './html.js';

const MAX_CHARS = 90000;      // about 25k tokens of notes per question
const PER_CARD = 6000;
const STOP = new Set('a an and are as at be but by can do does did for from had has have how i if in into is it its me my of on or our so that the their them then there these they this to was we were what when where which who why will with you your about would could should tell give show explain summarize summarise list find any all more most some cards card notes note board'.split(' '));

/** The text the AI reads for one card. */
function cardBlock(c) {
  let t = kb.cardText(c.id).trim();
  if (c.doc) t = `PDF document “${kb.cardTitle(c)}” (${c.doc.pages || '?'} pages). Its highlights:\n` + highlightsOf(c.id).map(x => `- p.${x.hl.page + 1}: ${x.hl.text || '(picture)'}${noteText(x)}`).join('\n');
  if (c.hl) t = `Highlight from ${sourceLabel(c)}:\n` + t;
  const tags = (c.tags || []).map(kb.getTag).filter(Boolean).map(x => '#' + x.name);
  if (tags.length) t += '\nTags: ' + tags.join(' ');
  if (c.journal) t = `Journal ${c.journal}:\n` + t;
  return t.length > PER_CARD ? t.slice(0, PER_CARD) + ' …(cut)' : t;
}
function noteText(x) {
  const all = kb.cardText(x.id).replace(/\s+/g, ' ').trim(), q = (x.hl.text || '').replace(/\s+/g, ' ').trim();
  const rest = all.replace(q, '').trim();
  return rest ? ` — note: ${rest.slice(0, 300)}` : '';
}

/** Keyword search over every card, best first. */
export function findCards(question, limit = 14) {
  const words = question.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, ' ').split(/\s+/).filter(w => w.length > 1 && !STOP.has(w));
  if (!words.length) return kb.allCards().sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
  const stems = words.map(w => (w.length > 5 ? w.replace(/(ing|ed|es|s|ly)$/, '') : w));
  const cards = kb.allCards().filter(c => !c.doc);
  const n = cards.length || 1;
  // how rare each word is (rare words matter more)
  const df = stems.map(s => cards.filter(c => kb.cardText(c.id).toLowerCase().includes(s)).length);
  const scored = [];
  for (const c of cards) {
    const body = kb.cardText(c.id).toLowerCase(), title = kb.cardTitle(c).toLowerCase();
    let s = 0;
    stems.forEach((st, i) => {
      if (!df[i]) return;
      const idf = Math.log(1 + n / df[i]);
      let tf = 0, at = body.indexOf(st);
      while (at >= 0 && tf < 8) { tf++; at = body.indexOf(st, at + st.length); }
      if (tf) s += idf * (1 + Math.log(tf)) + (title.includes(st) ? idf * 1.5 : 0);
    });
    if (s > 0) scored.push([s + c.updatedAt / 1e14, c]);
  }
  scored.sort((a, b) => b[0] - a[0]);
  return scored.slice(0, limit).map(x => x[1]);
}

export class AIChat {
  constructor(ws) {
    this.ws = ws;
    this.history = [];   // {role, text, sources:[cardId]}
    this.scope = 'auto';
    this.el = h('div', { class: 'kbai' });
  }

  /** Which cards the current scope covers (not counting "auto" search, which depends on the question). */
  scopeCards(scope = this.scope) {
    const cur = this.ws.current || {};
    const boardCards = id => { const b = kb.getBoard(id); return b ? [...new Set(b.items.filter(i => i.type === 'card').map(i => i.ref))].map(kb.getCard).filter(Boolean) : []; };
    if (scope === 'board' && cur.kind === 'b') return boardCards(cur.id);
    if (scope === 'selected' && cur.kind === 'b') return [...(this.ws.view?.sel || [])].map(id => this.ws.view.item(id)).filter(i => i?.type === 'card').map(i => kb.getCard(i.ref)).filter(Boolean);
    if (scope === 'card') { const id = this.ws.contextCard?.() || (cur.kind === 'r' ? cur.id : null); return id ? [kb.getCard(id)].filter(Boolean) : []; }
    if (scope === 'tag' && cur.kind === 't') return kb.cardsWithTag(cur.id);
    if (scope === 'doc' && cur.kind === 'r') return [kb.getCard(cur.id), ...highlightsOf(cur.id)].filter(Boolean);
    return null;
  }
  scopes() {
    const cur = this.ws.current || {};
    const out = [['auto', 'Find the right cards']];
    if (cur.kind === 'b') {
      out.push(['board', `This board (${this.scopeCards('board').length})`]);
      const n = this.scopeCards('selected').length;
      if (n) out.push(['selected', `Selected cards (${n})`]);
    }
    if (cur.kind === 'r') out.push(['doc', 'This document & its highlights']);
    if (cur.kind === 't') out.push(['tag', `Cards with #${kb.getTag(cur.id)?.name}`]);
    if (this.ws.contextCard?.()) out.push(['card', 'This card']);
    return out;
  }

  render() {
    this.el.textContent = '';
    if (!aiConfigured()) {
      this.el.append(h('div', { class: 'kbai-setup' },
        h('b', null, 'Connect an AI first'),
        h('p', { class: 'muted fine' }, 'Gemini has a free tier (get a key at aistudio.google.com); Claude uses a pay-as-you-go key from console.anthropic.com. The key is kept only on this device.'),
        h('button', { class: 'btn primary', onclick: async () => { const { openSettings } = await import('../settingsui.js'); openSettings('ai', () => this.render()); } }, 'Open AI settings')));
      return;
    }
    const scopes = this.scopes();
    if (!scopes.some(s => s[0] === this.scope)) this.scope = scopes.find(s => s[0] === 'board')?.[0] || 'auto';
    this.scopeSel = h('select', { class: 'mini-select', title: 'What the AI may read', onchange: e => { this.scope = e.target.value; } },
      scopes.map(([v, l]) => h('option', { value: v, selected: v === this.scope }, l)));
    this.msgs = h('div', { class: 'kbai-msgs' });
    this.input = h('textarea', { class: 'kbai-input', rows: 2, placeholder: 'Ask about your cards…' });
    this.input.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); this.send(); }
    });
    const quick = (label, prompt) => h('button', { class: 'chip-btn', onclick: () => this.send(prompt, label) }, label);
    this.sendBtn = h('button', { class: 'icon-btn primary-icon', title: 'Send (Enter)', html: icon('send', 18), onclick: () => (this.busy ? this.stop() : this.send()) });
    this.el.append(
      h('div', { class: 'kbai-top' }, h('small', { class: 'muted' }, 'Read:'), this.scopeSel, h('div', { class: 'grow' }),
        this.history.length ? h('button', { class: 'btn sm', title: 'Start a new conversation', onclick: () => { this.stop(); this.history = []; this.render(); } }, 'New chat') : null),
      h('div', { class: 'quick-row' },
        quick('Summarize', 'Summarize these cards as clear, structured notes. Group related ideas.'),
        quick('Connections', 'What connections, patterns or contradictions do you see between these cards? Suggest links I could add.'),
        quick('Gaps', 'What important questions are not answered by these cards yet? What should I research next?'),
        quick('Quiz me', 'Write 6 quiz questions based on these cards, then the answers at the end.'),
        quick('Outline', 'Turn these cards into an outline for an essay or report, with headings and the card numbers under each.')),
      this.msgs,
      h('div', { class: 'ai-compose' }, this.input, this.sendBtn),
      h('small', { class: 'muted fine' }, `${settings.aiProvider === 'gemini' ? 'Gemini' : 'Claude'} · answers cite your cards as [1], [2] — click a number to open the card.`));
    for (const m of this.history) this.renderMsg(m);
    this.msgs.scrollTop = this.msgs.scrollHeight;
  }

  renderMsg(m) {
    const body = h('div', { class: 'kbai-body' });
    if (m.role === 'user') body.textContent = m.label || m.text;
    else this.fillAnswer(body, m);
    const el = h('div', { class: 'ai-msg ' + m.role }, body);
    if (m.role === 'assistant' && !m.streaming) {
      el.append(h('div', { class: 'kbai-actions' },
        h('button', { class: 'chip-btn', title: 'Save this answer as a new card', onclick: () => this.saveAsCard(m) }, h('span', { html: icon('filePlus', 14) }), this.ws.current?.kind === 'b' ? 'Add as card to board' : 'Save as card'),
        h('button', { class: 'chip-btn', onclick: () => { navigator.clipboard?.writeText(m.text); toast('Copied.'); } }, h('span', { html: icon('copy', 14) }), 'Copy')));
    }
    this.msgs.append(el);
    m.el = body;
    return body;
  }
  fillAnswer(body, m) {
    body.innerHTML = md(m.text || '…');
    // [1] [2, 3] → buttons that open the cards
    const walk = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walk.nextNode()) if (/\[\d+(?:\s*,\s*\d+)*\]/.test(walk.currentNode.nodeValue)) nodes.push(walk.currentNode);
    for (const n of nodes) {
      const frag = document.createDocumentFragment();
      let last = 0;
      n.nodeValue.replace(/\[(\d+(?:\s*,\s*\d+)*)\]/g, (all, nums, at) => {
        frag.append(n.nodeValue.slice(last, at));
        for (const k of nums.split(',').map(x => +x.trim())) {
          const id = m.sources?.[k - 1];
          const c = id && kb.getCard(id);
          frag.append(c ? h('button', { class: 'kb-cite', title: kb.cardTitle(c), onclick: () => this.openSource(c) }, String(k)) : `[${k}]`);
        }
        last = at + all.length;
        return all;
      });
      frag.append(n.nodeValue.slice(last));
      n.replaceWith(frag);
    }
    if (m.sources?.length && !m.streaming) {
      body.append(h('details', { class: 'kbai-src' }, h('summary', null, `Read ${m.sources.length} card${m.sources.length > 1 ? 's' : ''}`),
        h('ol', null, m.sources.map(id => { const c = kb.getCard(id); return h('li', null, c ? h('a', { href: '#', onclick: e => { e.preventDefault(); this.openSource(c); } }, kb.cardTitle(c)) : 'deleted card'); }))));
    }
  }
  openSource(c) {
    if (c.hl && this.ws.current?.kind === 'r' && this.ws.current.id === c.hl.doc) this.ws.view.showHighlight(c.id);
    else if (c.doc) this.ws.go(`#/kb/r/${c.id}`);
    else if (this.ws.current?.kind === 'b' && this.ws.view?.items?.some(i => i.ref === c.id)) this.ws.view.focusRef(c.id);
    else this.ws.openCard(c.id, { side: true });
  }

  async send(text = this.input?.value.trim(), label) {
    if (!text || this.busy) return;
    if (!aiConfigured()) { this.render(); return; }
    this.input.value = '';
    let cards = this.scopeCards();
    if (!cards) {
      // search with this question plus the last one, so follow-ups keep their topic
      const lastQ = [...this.history].reverse().find(m => m.role === 'user')?.text || '';
      cards = findCards(text + ' ' + lastQ);
      const prev = [...this.history].reverse().find(m => m.sources)?.sources || [];
      for (const id of prev) if (!cards.some(c => c.id === id) && cards.length < 20) { const c = kb.getCard(id); if (c) cards.push(c); }
    }
    if (!cards.length) { toast(this.scope === 'selected' ? 'Select some cards on the board first.' : 'There are no cards to read yet.'); return; }
    // keep within budget
    const sources = [];
    let budget = MAX_CHARS, ctx = '';
    for (const c of cards) {
      const block = cardBlock(c);
      if (block.length > budget && sources.length) break;
      sources.push(c.id);
      ctx += `\n\n[${sources.length}] ${kb.cardTitle(c)}\n${block}`;
      budget -= block.length;
    }
    const user = { role: 'user', text, label };
    this.history.push(user);
    this.renderMsg(user);
    const ans = { role: 'assistant', text: '', sources, streaming: true };
    this.history.push(ans);
    this.renderMsg(ans);
    this.msgs.scrollTop = this.msgs.scrollHeight;
    const system = 'You are a thoughtful research assistant inside a note-taking app. Answer using the user\'s cards below. ' +
      'Cite the cards you use with their numbers in square brackets, like [2] or [1, 3], right after the sentence they support. ' +
      'If the cards do not contain the answer, say so plainly, then you may add general knowledge clearly marked as "(not from your cards)". ' +
      'Be concise; use short paragraphs, bullet points and headings where they help. Today is ' + new Date().toDateString() + '.\n\nTHE USER\'S CARDS:' + ctx;
    // earlier turns as plain text (only the latest turn carries the cards)
    const msgs = this.history.filter(m => m !== ans).map(m => ({ role: m.role, text: m.text }));
    this.busy = true;
    this.abort = new AbortController();
    this.sendBtn.innerHTML = icon('stop', 18); this.sendBtn.title = 'Stop';
    const paint = debounce(() => { if (!ans.el?.isConnected) return; this.fillAnswer(ans.el, ans); this.msgs.scrollTop = this.msgs.scrollHeight; }, 60);
    try {
      ans.text = await chat(msgs, { system, signal: this.abort.signal, onText: t => { ans.text = t; paint(); } });
    } catch (e) {
      if (e.name === 'AbortError') ans.text += '\n\n_(stopped)_';
      else ans.text = (ans.text ? ans.text + '\n\n' : '') + '⚠ ' + (e.message || e);
    } finally {
      paint.cancel?.();
      ans.streaming = false;
      this.busy = false;
      if (this.el.isConnected) {
        const at = this.msgs.scrollTop;
        this.msgs.textContent = '';
        for (const m of this.history) this.renderMsg(m);
        this.msgs.scrollTop = Math.max(at, this.msgs.scrollHeight - this.msgs.clientHeight - 400);
        this.sendBtn.innerHTML = icon('send', 18); this.sendBtn.title = 'Send (Enter)';
      }
    }
  }
  stop() { this.abort?.abort(); }

  saveAsCard(m) {
    // keep the citations as links to the cards
    const html = md(m.text).replace(/\[(\d+(?:\s*,\s*\d+)*)\]/g, (all, nums) => nums.split(',').map(x => {
      const id = m.sources?.[+x.trim() - 1];
      return id && kb.getCard(id) ? `<a class="kb-ref" data-ref="c:${id}" contenteditable="false">${escapeAttr(kb.cardTitle(kb.getCard(id)))}</a>` : `[${x.trim()}]`;
    }).join(' '));
    const q = [...this.history].reverse().find(x => x.role === 'user' && this.history.indexOf(x) < this.history.indexOf(m));
    const c = kb.createCard({ title: (q?.label || q?.text || 'AI answer').slice(0, 80), html: html.replace(/<b>/g, '<strong>').replace(/<\/b>/g, '</strong>').replace(/<i>/g, '<em>').replace(/<\/i>/g, '</em>') });
    if (this.ws.current?.kind === 'b') this.ws.view.addRefs([{ type: 'card', id: c.id }]);
    else toast('Saved as a card.', { action: 'Open', onAction: () => this.ws.openCard(c.id, { side: true }) });
  }
  destroy() { this.stop(); }
}
