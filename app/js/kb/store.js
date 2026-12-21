// Margin Board — data layer.
// Everything lives in its own IndexedDB database ("margin-kb"), separate from notebooks:
//   cards  — the notes themselves (title + rich text + tags + properties)
//   boards — whiteboards: where cards / sections / other boards sit, and the arrows between them
//   tags   — tag name, colour, and the properties cards with that tag have
//   kv     — small things: pinned items, last opened place
// All data is loaded into memory at start (fast search & backlinks) and written back in the background.
// Deleted things keep a "deleted" time instead of vanishing, so sync (day 4) can pass deletions on.
import { uid, Emitter } from '../util.js';
import { htmlToText, refsIn } from './html.js';

const DB_NAME = 'margin-kb', DB_VERSION = 1, STORES = ['cards', 'boards', 'tags', 'kv'];
let dbp = null;
function db() {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, DB_VERSION);
    r.onupgradeneeded = () => { for (const s of STORES) if (!r.result.objectStoreNames.contains(s)) r.result.createObjectStore(s); };
    r.onsuccess = () => { r.result.onversionchange = () => { r.result.close(); location.reload(); }; res(r.result); };
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

export const bus = new Emitter(); // events: 'card' (id), 'board' (id), 'tag' (id), 'pins', 'any'

const S = { cards: new Map(), boards: new Map(), tags: new Map(), kv: {}, loaded: null };
const text = new Map();      // card id -> plain text, lower case (for search)
const rawText = new Map();   // card id -> plain text as written
const linksOut = new Map();  // card id -> Set of refs ("c:ID" / "b:ID")
const linksIn = new Map();   // ref -> Set of card ids that link to it
const journalIdx = new Map(); // "YYYY-MM-DD" -> card id

// ---------- loading & saving ----------
export function load() {
  if (!S.loaded) S.loaded = (async () => {
    const d = await db();
    for (const s of ['cards', 'boards', 'tags']) {
      const all = await req(d.transaction(s).objectStore(s).getAll());
      for (const o of all) S[s].set(o.id, o);
    }
    const kvKeys = await req(d.transaction('kv').objectStore('kv').getAllKeys());
    for (const k of kvKeys) S.kv[k] = await req(d.transaction('kv').objectStore('kv').get(k));
    for (const c of S.cards.values()) indexCard(c);
  })();
  return S.loaded;
}

const pending = { cards: new Set(), boards: new Set(), tags: new Set(), kv: new Set() };
let flushTimer = null;
function markDirty(store, id) {
  pending[store].add(id);
  clearTimeout(flushTimer);
  flushTimer = setTimeout(flush, 400);
}
export async function flush() {
  clearTimeout(flushTimer);
  const d = await db();
  const t = d.transaction(STORES, 'readwrite');
  for (const s of STORES) {
    for (const id of pending[s]) {
      const v = s === 'kv' ? S.kv[id] : S[s].get(id);
      if (v === undefined) t.objectStore(s).delete(id); else t.objectStore(s).put(v, id);
    }
    pending[s].clear();
  }
  await new Promise((res, rej) => { t.oncomplete = res; t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); });
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush().catch(() => {}); });
window.addEventListener('pagehide', () => { flush().catch(() => {}); });

// ---------- small key/value things ----------
export const kvGet = (k, dflt) => (k in S.kv ? S.kv[k] : dflt);
export function kvSet(k, v) { S.kv[k] = v; markDirty('kv', k); }

// ---------- cards ----------
function indexCard(c) {
  const id = c.id;
  for (const r of linksOut.get(id) || []) linksIn.get(r)?.delete(id);
  linksOut.delete(id); text.delete(id); rawText.delete(id);
  if (c.journal) journalIdx.set(c.journal, id);
  if (c.deleted) { if (c.journal && journalIdx.get(c.journal) === id) journalIdx.delete(c.journal); return; }
  const raw = (c.title || '') + '\n' + htmlToText(c.html || '');
  rawText.set(id, raw);
  text.set(id, raw.toLowerCase());
  const refs = new Set(refsIn(c.html || ''));
  linksOut.set(id, refs);
  for (const r of refs) { if (!linksIn.has(r)) linksIn.set(r, new Set()); linksIn.get(r).add(id); }
}

export const getCard = id => { const c = S.cards.get(id); return c && !c.deleted ? c : null; };
export const allCards = () => [...S.cards.values()].filter(c => !c.deleted);
export const cardText = id => rawText.get(id) || '';

export function createCard({ title = '', html = '', tags = [], props = {}, color = '', journal = null, ...extra } = {}) {
  const now = Date.now();
  const c = { id: uid('c'), title, html, tags: [...tags], props: { ...props }, color, journal, ...extra, createdAt: now, updatedAt: now };
  S.cards.set(c.id, c);
  indexCard(c);
  markDirty('cards', c.id);
  bus.emit('card', c.id); bus.emit('any');
  return c;
}

export function updateCard(id, patch, { silent = false } = {}) {
  const c = S.cards.get(id);
  if (!c) return null;
  Object.assign(c, patch, { updatedAt: Date.now() });
  if ('html' in patch || 'title' in patch || 'deleted' in patch || 'journal' in patch) indexCard(c);
  markDirty('cards', id);
  if (!silent) { bus.emit('card', id); bus.emit('any'); }
  return c;
}

/** Delete a card everywhere (it is also taken off every board). */
export function deleteCard(id) {
  const c = S.cards.get(id);
  if (!c) return;
  for (const b of S.boards.values()) {
    if (b.deleted || !b.items.some(i => i.ref === id)) continue;
    const gone = new Set(b.items.filter(i => i.ref === id).map(i => i.id));
    updateBoard(b.id, { items: b.items.filter(i => !gone.has(i.id)), edges: b.edges.filter(e => !gone.has(e.from) && !gone.has(e.to)) });
  }
  updateCard(id, { deleted: Date.now() });
}

export function cardTitle(c) {
  if (!c) return 'Deleted card';
  if (c.title?.trim()) return c.title.trim();
  if (c.journal) return formatJournalDate(c.journal);
  if (c.hl) return (c.hl.text || 'Area highlight').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Area highlight';
  const t = (rawText.get(c.id) || '').trim().split('\n').find(l => l.trim());
  return t ? t.trim().slice(0, 80) : 'Untitled';
}

// ---------- links between things ----------
/** Cards that link to a ref ("c:ID" or "b:ID"). */
export const backlinks = ref => [...(linksIn.get(ref) || [])].map(getCard).filter(Boolean);
export const linksFrom = id => [...(linksOut.get(id) || [])];
/** Boards a card (or board) is placed on. */
export function boardsWith(refId) {
  return allBoards().filter(b => b.items.some(i => i.ref === refId));
}

// ---------- boards ----------
export const getBoard = id => { const b = S.boards.get(id); return b && !b.deleted ? b : null; };
export const allBoards = () => [...S.boards.values()].filter(b => !b.deleted);

export function createBoard({ title = 'Untitled board', parent = null } = {}) {
  const now = Date.now();
  const b = { id: uid('b'), title, parent, items: [], edges: [], view: { x: 0, y: 0, z: 1 }, createdAt: now, updatedAt: now };
  S.boards.set(b.id, b);
  markDirty('boards', b.id);
  bus.emit('board', b.id); bus.emit('any');
  return b;
}

export function updateBoard(id, patch, { silent = false, touch = true } = {}) {
  const b = S.boards.get(id);
  if (!b) return null;
  Object.assign(b, patch);
  if (touch) b.updatedAt = Date.now();
  markDirty('boards', id);
  if (!silent) { bus.emit('board', id); bus.emit('any'); }
  return b;
}

export function deleteBoard(id) {
  const b = S.boards.get(id);
  if (!b) return;
  // take it off boards that show it, and move its child boards up one level
  for (const o of S.boards.values()) {
    if (o.deleted || o.id === id) continue;
    if (o.items.some(i => i.ref === id)) {
      const gone = new Set(o.items.filter(i => i.ref === id).map(i => i.id));
      updateBoard(o.id, { items: o.items.filter(i => !gone.has(i.id)), edges: o.edges.filter(e => !gone.has(e.from) && !gone.has(e.to)) }, { silent: true });
    }
    if (o.parent === id) updateBoard(o.id, { parent: b.parent || null }, { silent: true });
  }
  setPins(pins().filter(p => p.id !== id));
  updateBoard(id, { deleted: Date.now() });
}

/** The chain of parent boards, outermost first. */
export function boardPath(id) {
  const out = [], seen = new Set();
  let b = getBoard(id);
  while (b && !seen.has(b.id)) { out.unshift(b); seen.add(b.id); b = b.parent ? getBoard(b.parent) : null; }
  return out;
}

// ---------- tags & properties ----------
export const TAG_COLORS = ['gray', 'red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink'];
export const PROP_TYPES = [['text', 'Text'], ['number', 'Number'], ['select', 'Select'], ['multi', 'Multi-select'], ['date', 'Date'], ['checkbox', 'Checkbox'], ['url', 'Link']];
export const getTag = id => { const t = S.tags.get(id); return t && !t.deleted ? t : null; };
export const allTags = () => [...S.tags.values()].filter(t => !t.deleted).sort((a, b) => a.name.localeCompare(b.name));
export const tagByName = name => allTags().find(t => t.name.toLowerCase() === name.trim().toLowerCase()) || null;

export function createTag(name, color) {
  const now = Date.now();
  const t = { id: uid('t'), name: name.trim(), color: color || TAG_COLORS[(S.tags.size + 4) % TAG_COLORS.length], props: [], order: [], groupBy: null, view: 'table', createdAt: now, updatedAt: now };
  S.tags.set(t.id, t);
  markDirty('tags', t.id);
  bus.emit('tag', t.id); bus.emit('any');
  return t;
}
export function updateTag(id, patch) {
  const t = S.tags.get(id);
  if (!t) return null;
  Object.assign(t, patch, { updatedAt: Date.now() });
  markDirty('tags', id);
  bus.emit('tag', id); bus.emit('any');
  return t;
}
export function deleteTag(id) {
  for (const c of allCards()) if (c.tags?.includes(id)) updateCard(c.id, { tags: c.tags.filter(x => x !== id) }, { silent: true });
  updateTag(id, { deleted: Date.now() });
}
export const cardsWithTag = id => allCards().filter(c => c.tags?.includes(id));

export function addProp(tagId, { name, type }) {
  const t = getTag(tagId);
  const p = { id: uid('p'), name: name.trim() || 'Property', type, options: [] };
  if (type === 'select' || type === 'multi') p.options = [];
  updateTag(tagId, { props: [...t.props, p] });
  return p;
}
export function updateProp(tagId, propId, patch) {
  const t = getTag(tagId);
  updateTag(tagId, { props: t.props.map(p => (p.id === propId ? { ...p, ...patch } : p)) });
}
export function deleteProp(tagId, propId) {
  const t = getTag(tagId);
  updateTag(tagId, { props: t.props.filter(p => p.id !== propId), groupBy: t.groupBy === propId ? null : t.groupBy });
  for (const c of cardsWithTag(tagId)) if (c.props && propId in c.props) { const props = { ...c.props }; delete props[propId]; updateCard(c.id, { props }, { silent: true }); }
}
export function addOption(tagId, propId, name, color) {
  const t = getTag(tagId), p = t.props.find(x => x.id === propId);
  const o = { id: uid('o'), name: name.trim(), color: color || TAG_COLORS[(p.options.length + 1) % TAG_COLORS.length] };
  updateProp(tagId, propId, { options: [...p.options, o] });
  return o;
}
export function setProp(cardId, propId, value) {
  const c = getCard(cardId);
  const props = { ...(c.props || {}) };
  if (value === '' || value == null || (Array.isArray(value) && !value.length)) delete props[propId]; else props[propId] = value;
  updateCard(cardId, { props });
}

// ---------- journal ----------
export const todayKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export function formatJournalDate(key, opts = { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString([], opts);
}
export const journalCard = key => getCard(journalIdx.get(key)) || null;
export function ensureJournal(key) { return journalCard(key) || createCard({ journal: key }); }
export const journalKeys = () => [...journalIdx.keys()].filter(k => journalCard(k)).sort().reverse();

// ---------- pins & recents ----------
export const pins = () => kvGet('pins', []);
export function setPins(p) { kvSet('pins', p); kvSet('pinsAt', Date.now()); bus.emit('pins'); bus.emit('any'); }
export const isPinned = id => pins().some(p => p.id === id);
export function togglePin(type, id) {
  setPins(isPinned(id) ? pins().filter(p => p.id !== id) : [...pins(), { type, id }]);
}

// ---------- search ----------
/** Fast search over cards, boards and tags. Every word must match; titles rank first. */
export function search(q, { limit = 60, types = ['card', 'board', 'tag', 'journal'] } = {}) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const out = [];
  const score = (title, body) => {
    let s = 0;
    for (const w of words) {
      const ti = title.indexOf(w);
      if (ti >= 0) s += ti === 0 ? 30 : 20;
      else if (body.indexOf(w) >= 0) s += 5;
      else return 0;
    }
    return s;
  };
  if (types.includes('card') || types.includes('journal')) {
    for (const [id, body] of text) {
      const c = S.cards.get(id);
      if (!c || c.deleted) continue;
      if (c.journal ? !types.includes('journal') : !types.includes('card')) continue;
      const title = cardTitle(c).toLowerCase();
      const s = score(title, body);
      if (s) out.push({ type: c.journal ? 'journal' : 'card', id, title: cardTitle(c), score: s + (c.updatedAt / 1e13), snippet: snippet(body, words[0], rawText.get(id)) });
    }
  }
  if (types.includes('board')) for (const b of allBoards()) { const s = score(b.title.toLowerCase(), ''); if (s) out.push({ type: 'board', id: b.id, title: b.title, score: s + 10 }); }
  if (types.includes('tag')) for (const t of allTags()) { const s = score(t.name.toLowerCase(), ''); if (s) out.push({ type: 'tag', id: t.id, title: '#' + t.name, score: s + 8 }); }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, limit);
}
function snippet(body, w, raw = body) {
  const i = body.indexOf(w);
  if (i < 0) return '';
  const src = raw.length === body.length ? raw : body;
  const s = Math.max(0, i - 40);
  return (s ? '…' : '') + src.slice(s, i + 80).replace(/\s+/g, ' ').trim() + '…';
}

// ---------- merging (backup restore & Google Drive sync) ----------
/** Merge records from elsewhere: per record the newer copy wins, deletions included. Returns how many changed. */
export function mergeRecords(d) {
  let n = 0;
  const changed = { cards: [], boards: [], tags: [] };
  for (const key of ['tags', 'cards', 'boards']) {
    for (const r of d[key] || []) {
      if (!r?.id || typeof r.id !== 'string') continue;
      const mine = S[key].get(r.id);
      if (mine && (mine.updatedAt || 0) >= (r.updatedAt || 0)) continue;
      S[key].set(r.id, r);
      markDirty(key, r.id);
      changed[key].push(r.id);
      n++;
    }
  }
  if (!n) return 0;
  for (const id of changed.cards) indexCard(S.cards.get(id));
  dedupeJournals();
  for (const id of changed.cards) bus.emit('card', id);
  for (const id of changed.boards) bus.emit('board', id);
  for (const id of changed.tags) bus.emit('tag', id);
  bus.emit('any');
  return n;
}
/** Two devices may each start the same day's journal: keep one (the same one on every device), with both texts. */
function dedupeJournals() {
  const byDay = new Map();
  for (const c of S.cards.values()) if (c.journal && !c.deleted) { if (!byDay.has(c.journal)) byDay.set(c.journal, []); byDay.get(c.journal).push(c); }
  for (const [day, list] of byDay) {
    if (list.length < 2) continue;
    list.sort((a, b) => (a.id < b.id ? -1 : 1));
    const keep = list[0];
    let html = keep.html || '';
    for (const other of list.slice(1)) {
      if (other.html && !html.includes(other.html)) html = html ? html + '<hr>' + other.html : other.html;
      Object.assign(other, { deleted: Date.now(), updatedAt: Date.now() });
      markDirty('cards', other.id);
      indexCard(other);
    }
    if (html !== keep.html) Object.assign(keep, { html, updatedAt: Date.now() });
    markDirty('cards', keep.id);
    indexCard(keep);
    journalIdx.set(day, keep.id);
  }
}
/** Everything, deletions included (for sync). */
export function snapshotAll() {
  return { cards: [...S.cards.values()], boards: [...S.boards.values()], tags: [...S.tags.values()], pins: pins() };
}

/** For tests. */
export const _state = S;
