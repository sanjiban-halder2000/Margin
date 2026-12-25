// Margin Board — "Create from Claude".
// You give Claude a short instruction once. It then writes a board as plain text, you paste that text
// here, and Margin draws it: cards, colours, groups and labelled arrows. Pasting a newer version of the
// same board updates it and leaves your own changes alone. A board can also be copied out for Claude.
// Plain text rather than JSON, because research notes are full of quotes and backslashes.
import { h, pickFiles } from '../util.js';
import { icon } from '../icons.js';
import { toast, modal } from '../ui.js';
import * as kb from './store.js';
import { sanitize, htmlToText } from './html.js';
import { markdownToHtml, htmlToMarkdown } from './portable.js';
import * as L from './layout.js';

const W = 300, LABEL_ROOM = 70, PAD = 28, HEAD = 48;
const KINDS = { question: 'purple', theme: 'blue', finding: 'green', evidence: 'teal', source: 'gray', method: 'yellow', gap: 'orange', idea: 'pink', note: '' };
const uid = p => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

export const INSTRUCTION = `HOW TO WRITE A MARGIN BOARD

When I ask for a "Margin board", turn the work in this conversation into a map I can paste into my notes app, Margin. Reply with one code block in exactly this format, and nothing else inside the block:

\`\`\`
MARGIN BOARD
id: short-name-for-this-board
title: Title of the board
layout: map

## Question
### q1 | The main research question | question
One or two sentences of context.

## Themes
### t1 | A theme that groups several findings | theme

## Findings
### f1 | The finding, said as a full statement | finding
What it means, in two to four short sentences. **Bold** and - lists are fine.
Source: Author, year, page

## Links
t1 -> q1 : part of
f1 -> t1 : supports
END
\`\`\`

Rules:
- Every card starts with: ### id | title | kind. Ids are short, unique and have no spaces.
- Kinds: question, theme, finding, evidence, source, method, gap, idea, note.
- Put the main question first. Every card must lead back to the main question by following links, so no card or small group is left on its own.
- Links are: from -> to : label. Keep labels to one to three words, such as supports, contradicts, explains, leads to, part of.
- "layout: map" draws a mind map. "layout: groups" draws each ## heading as a box. Use map unless I ask for groups.
- One idea per card. Never mention ids such as f1 in the text of a card; I can't see them. Do not use # headings or code fences inside a card.
- Use only what is in our conversation and my files. Never invent a finding, number, quote or source. If something is uncertain or missing, make it a "gap" card.
- When I ask you to update a board, send the whole board again with the same board id and the same card ids. Give new cards new ids.
- Always finish with the line END.`;

// =====================================================================================
// Reading Claude's text
// =====================================================================================
const plain = s => s.replace(/\*\*|__|`/g, '').trim();

/** -> { id, title, layout, cards: [{key,title,kind,group,body}], links: [{from,to,label}], cut, skipped } */
export function parseBoard(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').replace(/[\u00a0\u202f]/g, ' ').replace(/[\u200b\ufeff]/g, '').split('\n');
  let start = -1;
  lines.forEach((l, i) => { if (/^\W*margin board\W*$/i.test(l)) start = i; });
  if (start < 0) {
    if (!text.trim()) throw new Error('');
    throw new Error('This doesn’t contain a Margin board. Copy Claude’s whole code block, starting with the line MARGIN BOARD.');
  }
  if (/HOW TO WRITE A MARGIN BOARD/i.test(text)) throw new Error('This is the instruction for Claude. Paste it into Claude, then paste Claude’s answer here.');
  const out = { id: '', title: '', layout: '', cards: [], links: [], cut: true, skipped: 0 };
  const seen = new Set();
  let group = '', card = null, links = false;
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*END\s*$/.test(l)) { out.cut = false; break; }
    if (/^\s*```/.test(l)) break;
    let m;
    if (!card && !group && !links && (m = /^\s*(id|title|layout)\s*:\s*(.+?)\s*$/i.exec(l))) { out[m[1].toLowerCase()] = plain(m[2]); continue; }
    if ((m = /^\s*###\s+(.+)$/.exec(l)) && m[1].includes('|')) {
      const p = m[1].split('|').map(x => x.trim());
      const key = p.shift().replace(/^[[(]|[\])]$/g, '').toLowerCase();
      let kind = p.length > 1 ? plain(p.pop()).toLowerCase().slice(0, 30) : 'note';
      if (!/^[\w.-]+$/.test(key) || seen.has(key)) { out.skipped++; card = { body: [] }; continue; }
      seen.add(key);
      links = false;
      out.cards.push(card = { key, title: plain(p.join(' | ')), kind: kind || 'note', group, body: [] });
      continue;
    }
    if ((m = /^\s*##\s+([^#].*?)\s*$/.exec(l))) {
      card = null;
      links = /^(links?|connections?|arrows?)\W*$/i.test(m[1]);
      if (!links) group = plain(m[1]);
      continue;
    }
    if (links) {
      if (!l.trim()) continue;
      m = /^\s*(?:[-*•]\s+)?([\w.-]+)\s*(?:[-–—=]+>|→|⟶)\s*([\w.-]+)\s*(?:[:|]\s*(.*?))?\s*$/.exec(l);
      if (m) out.links.push({ from: m[1].toLowerCase(), to: m[2].toLowerCase(), label: plain(m[3] || '').slice(0, 60) }); else out.skipped++;
      continue;
    }
    if (card) card.body.push(l);
  }
  for (const c of out.cards) c.body = c.body.join('\n').trim();
  const pairs = new Set();
  out.links = out.links.filter(l => {
    const k = l.from + '>' + l.to;
    if (!seen.has(l.from) || !seen.has(l.to) || l.from === l.to) { out.skipped++; return false; }
    if (pairs.has(k)) return false;
    pairs.add(k); return true;
  });
  if (!out.cards.length) throw new Error('This board has no cards. Ask Claude to send it again in the Margin board format.');
  out.title = out.title || 'Board from Claude';
  out.id = (out.id || out.title).toLowerCase().trim();
  const groups = new Set(out.cards.map(c => c.group).filter(Boolean));
  const wants = /group|column|section/i.test(out.layout) ? 'groups' : 'map';
  out.layout = !out.links.length && groups.size ? 'groups' : wants;
  return out;
}

// =====================================================================================
// Comparing with a board that is already here
// =====================================================================================
// A board made here remembers, in board.ai: which card each id became, what Claude last said (src) and
// how the card then looked (seen). That is how an update can tell your edits from Claude's.
const hash = s => { let a = 5381, b = 52711; for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = (a * 33) ^ c; b = (b * 31) ^ c; } return (a >>> 0).toString(36) + (b >>> 0).toString(36); };
const textHash = (title, html) => hash(((title || '') + ' ' + htmlToText(html || '')).replace(/\s+/g, ' ').trim());
const htmlOf = body => sanitize(markdownToHtml(body));
/** Pictures, PDFs, highlights and card links can't travel through plain text, so such cards are never overwritten. */
const isRich = c => !!(c.doc || c.hl || c.journal || /<figure|<img|data-ref=/.test(c.html || ''));

export function boardFor(id) {
  return kb.allBoards().filter(b => b.ai?.key === id).sort((a, b) => (b.ai.at || 0) - (a.ai.at || 0))[0] || null;
}

export function compare(p, board) {
  const d = { add: [], change: [], kept: [], removed: [], linkAdd: [], linkLabel: [] };
  const ai = board?.ai || { cards: {}, links: {} };
  const itemOf = new Map();
  for (const c of p.cards) {
    const html = htmlOf(c.body), src = textHash(c.title, html);
    const was = ai.cards[c.key];
    const entry = { ...c, html, src };
    if (!was) { d.add.push(entry); continue; }
    const cur = kb.getCard(was.id), it = board.items.find(i => i.ref === was.id);
    if (!cur || !it) { d.removed.push(entry); continue; }
    itemOf.set(c.key, it.id);
    if (src === was.src) continue;
    if (isRich(cur) || textHash(cur.title, cur.html) !== was.seen) d.kept.push(entry);
    else d.change.push({ ...entry, id: was.id });
  }
  const gone = new Set(d.removed.map(c => c.key));
  for (const l of p.links) {
    if (gone.has(l.from) || gone.has(l.to)) continue;
    const k = l.from + '>' + l.to;
    const a = itemOf.get(l.from), b = itemOf.get(l.to);
    const edge = a && b && board.edges.find(e => e.from === a && e.to === b);
    if (!(k in ai.links)) { if (!edge) d.linkAdd.push(l); }
    else if (edge && l.label !== ai.links[k] && (edge.label || '') === ai.links[k]) d.linkLabel.push({ ...l, edge: edge.id });
  }
  return d;
}

// =====================================================================================
// Drawing it
// =====================================================================================
/** Real heights, measured with the same styles the board uses. list: [{id, title, html, tag, w}] */
function measure(list) {
  const host = h('div', { style: { position: 'absolute', left: '-9999px', top: '0', visibility: 'hidden' } });
  const els = list.map(c => {
    const body = h('div', { class: 'bv-card-body kb-content', html: c.html || '' });
    const el = h('div', { class: 'bv-card', style: { width: (c.w || W) + 'px' } }, h('div', { class: 'bv-card-inner' },
      c.title ? h('div', { class: 'bv-card-title' }, c.title) : null,
      c.tag ? h('div', { class: 'bv-card-tags' }, h('span', { class: 'kb-tag sm' }, '#' + c.tag)) : null, body));
    host.append(el);
    return el;
  });
  document.body.append(host);
  const out = new Map(list.map((c, i) => [c.id, Math.ceil(els[i].getBoundingClientRect().height)]));
  host.remove();
  return out;
}

/** Mind map around the first question; anything not connected to it goes underneath. */
function layMap(nodes, links) {
  const pos = new Map(), left = new Map(nodes.map(n => [n.key, n]));
  const order = [...nodes].sort((a, b) => (b.kind === 'question') - (a.kind === 'question'));
  const wide = window.innerWidth > window.innerHeight; // an upright iPad reads a one-way map better
  let y = 0;
  const loose = [];
  for (const root of order) {
    if (!left.has(root.key)) continue;
    // extra width leaves room for the words on the arrows
    const rects = new Map([...left.values()].map((n, i) => [n.key, { x: 0, y: i, w: W + (n === root ? 2 : 1) * LABEL_ROOM, h: n.h }]));
    const near = links.filter(l => l.from === root.key || l.to === root.key).length;
    const m = L.mindMap(root.key, rects, links, { dir: near >= 3 && wide ? 'both' : 'right' });
    if (!m) { loose.push(root); left.delete(root.key); continue; }
    const rx = m.get(root.key).x;
    const part = [...m].map(([k, p]) => ({ k, x: k === root.key ? p.x + LABEL_ROOM : p.x, y: p.y, h: left.get(k).h }));
    const top = Math.min(...part.map(q => q.y)), bottom = Math.max(...part.map(q => q.y + q.h));
    for (const q of part) { pos.set(q.k, { x: Math.round(q.x - rx), y: Math.round(y + q.y - top) }); left.delete(q.k); }
    y += bottom - top + 120;
  }
  const cols = Math.min(4, Math.ceil(Math.sqrt(loose.length)) || 1), at = Array(cols).fill(y);
  loose.forEach((n, i) => { const c = i % cols; pos.set(n.key, { x: c * (W + PAD), y: at[c] }); at[c] += n.h + PAD; });
  return pos;
}

/** One box per group, side by side. Returns the positions and the boxes. */
function layGroups(nodes, x0 = 0, y0 = 0) {
  const pos = new Map(), boxes = [];
  const groups = new Map();
  for (const n of nodes) { if (!groups.has(n.group)) groups.set(n.group, []); groups.get(n.group).push(n); }
  let x = x0;
  for (const [title, list] of groups) {
    const cols = list.length > 14 ? 3 : list.length > 5 ? 2 : 1;
    const at = Array(cols).fill(y0 + HEAD + PAD);
    for (const n of list) {
      const c = at.indexOf(Math.min(...at));
      pos.set(n.key, { x: x + PAD + c * (W + PAD), y: at[c] });
      at[c] += n.h + PAD;
    }
    const w = cols * (W + PAD) + PAD;
    if (title) boxes.push({ title, x, y: y0, w, h: Math.max(...at) - y0 });
    x += w + LABEL_ROOM + 40;
  }
  return { pos, boxes };
}

const edgeColor = l => (/contradict|against|conflict|challenge|refute|weaken|disagree/i.test(l) ? 'red' : /support|confirm|strengthen|agree/i.test(l) ? 'green' : 'gray');
const newEdge = (from, to, label) => ({ id: uid('e'), from, to, style: 'curve', head: 'end', color: edgeColor(label), dash: 'solid', ...(label ? { label } : {}) });
const section = b => ({ id: uid('i'), type: 'section', title: b.title, color: 'gray', x: b.x, y: b.y, w: b.w, h: b.h });

/** Draw the board, or update one. Returns { board, undo }. */
export function apply(p, board = null, layout = p.layout) {
  const d = compare(p, board);
  const isNew = !board;
  const madeCards = [], madeTags = [], oldCards = [];
  const before = board && { items: structuredClone(board.items), edges: structuredClone(board.edges), ai: structuredClone(board.ai) };
  const tagFor = kind => {
    const t = kb.tagByName(kind);
    if (t) return t.id;
    const n = kb.createTag(kind[0].toUpperCase() + kind.slice(1), KINDS[kind] || undefined);
    madeTags.push(n.id);
    return n.id;
  };
  board ||= kb.createBoard({ title: p.title });
  const ai = before ? structuredClone(before.ai) : { key: p.id, cards: {}, links: {}, groups: {}, layout };
  ai.groups ||= {};
  ai.at = Date.now();

  for (const c of d.change) {
    const cur = kb.getCard(c.id);
    oldCards.push({ id: c.id, title: cur.title, html: cur.html });
    kb.updateCard(c.id, { title: c.title, html: c.html });
    Object.assign(ai.cards[c.key], { src: c.src, seen: textHash(c.title, c.html) });
  }

  const items = structuredClone(board.items), edges = structuredClone(board.edges);
  const heights = measure(d.add.map(c => ({ id: c.key, title: c.title, html: c.html, tag: c.kind === 'note' ? '' : c.kind })));
  const nodes = d.add.map(c => ({ key: c.key, kind: c.kind, group: c.group, h: heights.get(c.key) }));
  let pos, boxes = [];
  if (isNew) {
    if (layout === 'groups') ({ pos, boxes } = layGroups(nodes)); else pos = layMap(nodes, p.links);
  } else pos = placeNew(nodes, p.links, items, ai, boxes);

  const itemOf = k => items.find(i => i.type === 'card' && i.ref === ai.cards[k]?.id)?.id;
  for (const b of boxes) { const s = section(b); items.unshift(s); ai.groups[b.title] = s.id; }
  for (const c of d.add) {
    const card = kb.createCard({ title: c.title, html: c.html, color: KINDS[c.kind] || '', tags: c.kind === 'note' ? [] : [tagFor(c.kind)] });
    madeCards.push(card.id);
    ai.cards[c.key] = { id: card.id, kind: c.kind, src: c.src, seen: textHash(card.title, card.html) };
    items.push({ id: uid('i'), type: 'card', ref: card.id, ...pos.get(c.key), w: W });
  }
  for (const l of d.linkLabel) { const e = edges.find(x => x.id === l.edge); e.label = l.label; e.color = edgeColor(l.label); }
  for (const l of d.linkAdd) { const a = itemOf(l.from), b = itemOf(l.to); if (a && b) edges.push(newEdge(a, b, l.label)); }
  for (const l of p.links) if (itemOf(l.from) && itemOf(l.to)) ai.links[l.from + '>' + l.to] = l.label;
  kb.updateBoard(board.id, { items, edges, ai });

  const undo = () => {
    if (isNew) kb.deleteBoard(board.id);
    else kb.updateBoard(board.id, before);
    for (const id of madeCards) kb.deleteCard(id);
    for (const c of oldCards) kb.updateCard(c.id, { title: c.title, html: c.html });
    for (const id of madeTags) if (!kb.cardsWithTag(id).length) kb.deleteTag(id);
  };
  return { board: kb.getBoard(board.id), undo, before, diff: d };
}

/** Where new cards go on a board you may have rearranged: nothing already there moves. */
function placeNew(nodes, links, items, ai, boxes) {
  const pos = new Map();
  if (!nodes.length) return pos;
  const cards = items.filter(i => i.type === 'card').map(i => ({ i, c: kb.getCard(i.ref) }));
  const hs = measure(cards.map(({ i, c }) => ({ id: i.id, title: c ? kb.cardTitle(c) : '', html: c?.html, w: i.w, tag: c?.tags?.length ? 'tag' : '' })));
  const rects = new Map(items.map(i => [i.id, { x: i.x, y: i.y, w: i.w || (i.type === 'board' ? 240 : W), h: i.h || hs.get(i.id) || 96 }]));
  const secs = items.filter(i => i.type === 'section');
  const inSec = s => [...rects].filter(([id, r]) => { const it = items.find(x => x.id === id); return it.type !== 'section' && r.x + r.w / 2 > s.x && r.x + r.w / 2 < s.x + s.w && r.y + 40 > s.y && r.y + 40 < s.y + s.h; }).map(([, r]) => r);
  const rest = [];
  const fresh = [];
  for (const n of nodes) {
    const s = secs.find(x => x.id === ai.groups[n.group]);
    if (s) {
      const y = Math.max(s.y + HEAD + PAD, ...inSec(s).map(r => r.y + r.h + PAD));
      pos.set(n.key, { x: s.x + PAD, y });
      rects.set('new:' + n.key, { x: s.x + PAD, y, w: W, h: n.h });
      items.push({ id: 'new:' + n.key, type: 'card' });
      s.h = Math.max(s.h, y + n.h + PAD - s.y);
      s.w = Math.max(s.w, W + PAD * 2);
      rects.set(s.id, { x: s.x, y: s.y, w: s.w, h: s.h });
    } else if (ai.layout === 'groups' && n.group) fresh.push(n);
    else rest.push(n);
  }
  const all = [...rects.values()];
  if (fresh.length) {
    const g = layGroups(fresh, all.length ? Math.max(...all.map(r => r.x + r.w)) + LABEL_ROOM + 40 : 0, all.length ? Math.min(...all.map(r => r.y)) : 0);
    g.pos.forEach((v, k) => pos.set(k, v));
    boxes.push(...g.boxes);
  }
  // the others sit beside the card they are linked to, on its outer side
  const mid = all.length ? (Math.min(...all.map(r => r.x)) + Math.max(...all.map(r => r.x + r.w))) / 2 : 0;
  const rectOf = k => { const it = items.find(i => i.ref && i.ref === ai.cards[k]?.id); return it ? rects.get(it.id) : null; };
  const fixed = new Set([...rects.keys()]), free = new Map();
  for (let left = rest, moved = true; left.length;) {
    const next = [];
    for (const n of left) {
      const l = links.find(x => (x.from === n.key && (rectOf(x.to) || free.get(x.to))) || (x.to === n.key && (rectOf(x.from) || free.get(x.from))));
      if (!l && moved) { next.push(n); continue; }
      const k = l && (l.from === n.key ? l.to : l.from), a = l && (rectOf(k) || free.get(k));
      const low = Math.max(0, ...[...rects.values(), ...free.values()].map(r => r.y + r.h));
      free.set(n.key, a ? { x: a.x + a.w / 2 < mid ? a.x - W - 90 - LABEL_ROOM : a.x + a.w + 90 + LABEL_ROOM, y: a.y + free.size, w: W, h: n.h } : { x: Math.round(mid - W / 2), y: low + 80, w: W, h: n.h });
    }
    moved = next.length < left.length;
    left = next;
  }
  if (free.size) {
    // slide each new card down past whatever is in its way
    const taken = [...rects].filter(([id]) => fixed.has(id)).map(([, r]) => r);
    for (const [k, r] of free) {
      for (let hit; (hit = taken.find(o => r.x < o.x + o.w + 12 && r.x + r.w + 12 > o.x && r.y < o.y + o.h + PAD && r.y + r.h + PAD > o.y));) r.y = hit.y + hit.h + PAD;
      taken.push(r);
      pos.set(k, { x: Math.round(r.x), y: Math.round(r.y) });
    }
  }
  // the stand-ins used while measuring are not real cards
  for (let i = items.length - 1; i >= 0; i--) if (String(items[i].id).startsWith('new:')) items.splice(i, 1);
  return pos;
}

// =====================================================================================
// A board as text for Claude
// =====================================================================================
export function boardText(id) {
  const b = kb.getBoard(id);
  const old = b.ai || { key: b.id, cards: {}, links: {}, groups: {}, layout: b.items.some(i => i.type === 'section') ? 'groups' : 'map' };
  const ai = { ...structuredClone(old), at: Date.now(), links: {}, cards: {}, groups: {} };
  const secs = b.items.filter(i => i.type === 'section');
  const keyOf = new Map(Object.entries(old.cards).map(([k, v]) => [v.id, k]));
  const used = new Set(Object.keys(old.cards));
  // cards you took off the board stay off it when Claude sends the board back
  for (const [k, v] of Object.entries(old.cards)) if (!b.items.some(i => i.ref === v.id)) ai.cards[k] = v;
  let n = 1;
  const groups = new Map(), itemKey = new Map();
  for (const it of b.items) {
    const c = it.type === 'card' && kb.getCard(it.ref);
    if (!c) continue;
    let key = keyOf.get(c.id);
    if (!key) { while (used.has('c' + n)) n++; key = 'c' + n; used.add(key); }
    itemKey.set(it.id, key);
    const kind = old.cards[key]?.kind || (kb.getTag(c.tags?.[0])?.name.toLowerCase() || 'note').replace(/\|/g, ' ');
    const title = kb.cardTitle(c).replace(/\s*\|\s*/g, ' / ');
    // headings inside a card would read as new cards or groups
    const body = htmlToMarkdown(c.html || '', { refName: r => { const x = kb.getCard(r.slice(2)); return x ? kb.cardTitle(x) : null; } }).replace(/^\s*#{1,6}\s+(.+)$/gm, '**$1**').replace(/^\s*(```|~~~).*$/gm, '').trim();
    ai.cards[key] = { id: c.id, kind, src: textHash(plain(title), htmlOf(body)), seen: textHash(c.title, c.html) };
    const sec = secs.filter(s => it.x + (it.w || W) / 2 > s.x && it.x + (it.w || W) / 2 < s.x + s.w && it.y + 40 > s.y && it.y + 40 < s.y + s.h).sort((x, y) => x.w * x.h - y.w * y.h)[0];
    const g = sec?.title || 'Cards';
    if (sec) ai.groups[plain(g)] = sec.id;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(`### ${key} | ${title} | ${kind}${body ? '\n' + body : ''}`);
  }
  const links = [];
  for (const e of b.edges) {
    const f = itemKey.get(e.from), t = itemKey.get(e.to);
    if (!f || !t) continue;
    ai.links[f + '>' + t] = e.label || '';
    links.push(`${f} -> ${t}${e.label ? ' : ' + e.label.replace(/\s+/g, ' ') : ''}`);
  }
  // arrows you deleted stay deleted, too
  for (const [k, label] of Object.entries(old.links)) if (!(k in ai.links)) ai.links[k] = label;
  kb.updateBoard(id, { ai }, { silent: true });
  return `This is my Margin board. If I ask you to change it, send the whole board back in the same format, with the same ids.\n\n\`\`\`\nMARGIN BOARD\nid: ${ai.key}\ntitle: ${b.title.replace(/\s+/g, ' ')}\nlayout: ${ai.layout}\n\n${[...groups].map(([g, list]) => `## ${g}\n${list.join('\n\n')}`).join('\n\n')}\n\n## Links\n${links.join('\n')}\nEND\n\`\`\`\n`;
}

async function copy(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* older browsers: below */ }
  const ta = h('textarea', { style: { position: 'fixed', opacity: '0' }, value: text });
  (document.querySelector('.modal') || document.body).append(ta);
  ta.select();
  const ok = document.execCommand('copy');
  ta.remove();
  return ok;
}
export async function copyBoard(id) {
  const b = kb.getBoard(id);
  if (!b.items.some(i => i.type === 'card' && kb.getCard(i.ref))) { toast('This board has no cards to copy yet.'); return; }
  if (await copy(boardText(id))) toast(`Copied “${b.title}”. Paste it into Claude and say what you want changed.`);
  else toast('Your browser blocked copying. Try again from the Create from Claude window.', { kind: 'error' });
}

// =====================================================================================
// The window
// =====================================================================================
const many = (n, one, more = one + 's') => `${n} ${n === 1 ? one : more}`;

export function openClaudeDialog(ws) {
  const here = ws.current?.kind === 'b' ? kb.getBoard(ws.current.id) : null;
  let parsed = null, layout = 'map', target = null;
  const area = h('textarea', { class: 'input kb-cl-area', placeholder: 'Paste Claude’s answer here', 'aria-label': 'Claude’s answer', spellcheck: 'false' });
  const info = h('div', { class: 'kb-cl-info', 'aria-live': 'polite' });
  const go = h('button', { class: 'btn primary', disabled: true, onclick: () => run() }, 'Create board');

  const seg = (opts, cur, set) => h('div', { class: 'kb-cl-seg' }, opts.map(([v, label]) => h('button', { 'aria-pressed': String(v === cur), onclick: () => { set(v); show(); } }, label)));
  const read = () => {
    parsed = null; target = null;
    try { parsed = parseBoard(area.value); layout = parsed.layout; target = boardFor(parsed.id); show(); }
    catch (e) { info.replaceChildren(e.message ? h('p', { class: 'warn' }, e.message) : ''); go.disabled = true; go.textContent = 'Create board'; }
  };
  const show = () => {
    const found = boardFor(parsed.id);
    const d = compare(parsed, target);
    const out = [];
    if (found) out.push(seg([['u', `Update “${found.title}”`], ['n', 'Make a new board']], target ? 'u' : 'n', v => { target = v === 'u' ? found : null; }));
    if (target) {
      const did = [d.add.length && many(d.add.length, 'new card'), d.change.length && `${many(d.change.length, 'card')} rewritten`, d.linkAdd.length && many(d.linkAdd.length, 'new link'), d.linkLabel.length && many(d.linkLabel.length, 'changed link')].filter(Boolean);
      out.push(h('p', null, h('b', null, did.length ? did.join(', ') : 'Nothing new. This board is already up to date.')));
      if (d.kept.length) out.push(h('p', { class: 'muted' }, `Keeping your own version of ${many(d.kept.length, 'card')}: ${d.kept.slice(0, 3).map(c => `“${c.title}”`).join(', ')}${d.kept.length > 3 ? '…' : ''}`));
      if (d.removed.length) out.push(h('p', { class: 'muted' }, `Leaving out ${many(d.removed.length, 'card')} you took off this board.`));
      go.disabled = !did.length;
    } else {
      out.push(h('p', null, h('b', null, `“${parsed.title}”`), `, ${many(parsed.cards.length, 'card')} and ${many(parsed.links.length, 'link')}`));
      out.push(seg([['map', 'Mind map'], ['groups', 'Groups']], layout, v => { layout = v; }));
      go.disabled = false;
    }
    if (parsed.cut) out.push(h('p', { class: 'warn' }, 'The end is missing, so Claude’s answer may have been cut off. Ask Claude to continue, or use what is here.'));
    if (parsed.skipped) out.push(h('p', { class: 'warn' }, `${many(parsed.skipped, 'line')} couldn’t be used and will be left out.`));
    info.replaceChildren(...out);
    go.textContent = target ? 'Update board' : 'Create board';
  };
  const run = () => {
    let r;
    try { r = apply(parsed, target, layout); } catch (e) { console.error(e); toast('The board could not be made: ' + e.message, { kind: 'error' }); return; }
    m.close();
    const open = ws.current?.kind === 'b' && ws.current.id === r.board.id ? ws.view : null;
    if (open?.undoStack && r.before) { open.undoStack.push(JSON.stringify({ items: r.before.items, edges: r.before.edges })); open.redoStack = []; }
    ws.go(`#/kb/b/${r.board.id}`);
    if (open) requestAnimationFrame(() => open.fit());
    toast(target ? `Updated “${r.board.title}”.` : `Created “${r.board.title}”.`, { timeout: 9000, action: 'Undo', onAction: () => { r.undo(); if (!r.before) ws.go('#/kb/lib'); } });
  };
  area.addEventListener('input', read);
  const copied = (btn, label) => { const was = btn.textContent; btn.textContent = label; setTimeout(() => { btn.textContent = was; }, 2200); };

  const body = h('div', { class: 'kb-cl' },
    h('ol', null,
      h('li', null, h('b', null, 'Teach Claude the format, once'),
        h('p', { class: 'muted' }, 'Paste this into your chat. If your paper is in a Claude project, add it to the project’s instructions and you never have to paste it again.'),
        h('button', { class: 'btn', onclick: async e => { const b = e.currentTarget; copied(b, await copy(INSTRUCTION) ? 'Copied' : 'Copying was blocked'); } }, 'Copy the instruction'),
        h('details', null, h('summary', null, 'Read it first'), h('pre', null, INSTRUCTION))),
      h('li', null, h('b', null, 'Ask for the board'),
        h('p', { class: 'muted' }, 'For example: “Make a Margin board of my findings so far.” Then copy the block Claude gives you.')),
      h('li', null, h('b', null, 'Paste the answer'),
        area,
        h('div', { class: 'btn-row wrap' },
          navigator.clipboard?.readText ? h('button', { class: 'btn sm', onclick: async () => { try { area.value = await navigator.clipboard.readText(); read(); } catch { area.focus(); toast('Your browser needs you to paste it yourself: tap the box, then Paste.'); } } }, 'Paste') : null,
          h('button', { class: 'btn sm', onclick: async () => { const [f] = await pickFiles({ accept: '.txt,.md,text/plain,text/markdown', multiple: false }); if (f) { area.value = await f.text(); read(); } } }, 'Open a text file')),
        info)),
    here ? h('div', { class: 'kb-cl-out' }, h('p', null, h('b', null, 'Want Claude to work on this board?'), ` Copy “${here.title}” and paste it into your chat.`), h('button', { class: 'btn sm', onclick: () => copyBoard(here.id) }, 'Copy this board')) : null,
    h('div', { class: 'kb-cl-go' }, h('span', { class: 'muted fine' }, 'Check the cards against your sources. Claude can get details wrong.'), go));
  const m = modal({ title: 'Create from Claude', body, wide: true });
}
