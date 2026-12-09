// Data model + local persistence. Everything is stored on the device first
// (works offline); Google Drive sync mirrors it in the background.
import * as db from './db.js';
import { uid, Emitter } from './util.js';

export const bus = new Emitter();

export const PAGE_SIZES = {
  A4: [595, 842],
  Letter: [612, 792],
  A5: [420, 595],
  Widescreen: [960, 540],
  Square: [700, 700],
};
export const TEMPLATES = ['blank', 'lined', 'grid', 'dotted', 'cornell', 'music'];
export const PAPERS = { white: '#ffffff', cream: '#fbf6e9', gray: '#f0f1f3', dark: '#1f2227' };
export const COVERS = ['#4f46e5', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#ec4899', '#8b5cf6', '#334155', '#a16207', '#0f766e'];

const state = {
  index: {},       // id -> meta (lightweight, used by the library)
  folders: {},     // id -> {id, name, color, updatedAt, deleted}
  tombstones: {},  // deleted notebook id -> deletedAt
};

export async function init() {
  state.index = (await db.get('kv', 'index')) || {};
  state.folders = (await db.get('kv', 'folders')) || {};
  state.tombstones = (await db.get('kv', 'tombstones')) || {};
  // Repair: index entries whose notebook vanished (e.g. interrupted write)
  const ids = new Set(await db.keys('notebooks'));
  let fixed = false;
  for (const id of Object.keys(state.index)) if (!ids.has(id)) { delete state.index[id]; fixed = true; }
  for (const id of ids) if (!state.index[id]) {
    const nb = await db.get('notebooks', id);
    if (nb) { state.index[id] = metaOf(nb); fixed = true; }
  }
  if (fixed) await persistIndex();
}

const persistIndex = () => db.put('kv', 'index', state.index);
const persistFolders = () => db.put('kv', 'folders', state.folders);
const persistTombstones = () => db.put('kv', 'tombstones', state.tombstones);

function metaOf(nb, prev = {}) {
  const p = nb.pages[0];
  return {
    id: nb.id,
    title: nb.title,
    folderId: nb.folderId || null,
    cover: nb.cover,
    kind: nb.kind,
    createdAt: nb.createdAt,
    updatedAt: nb.updatedAt,
    pageCount: nb.pages.length,
    docCount: (nb.docs || []).length,
    recCount: (nb.recordings || []).length,
    starred: !!nb.starred,
    syncBase: nb.syncBase || 0,
    thumb: prev.thumb || null,
    first: p ? { w: p.w, h: p.h, template: p.template, paper: p.paper } : null,
    searchText: buildSearchText(nb),
  };
}

function buildSearchText(nb) {
  const parts = [];
  for (const p of nb.pages) {
    for (const t of p.texts || []) parts.push(t.text);
    if (p.ptext) parts.push(p.ptext);
  }
  for (const d of nb.docs || []) {
    parts.push(d.title);
    for (const p of d.pages) if (p.ptext) parts.push(p.ptext);
  }
  for (const r of nb.recordings || []) {
    parts.push(r.title || '');
    for (const s of r.transcript || []) parts.push(s.text);
  }
  return parts.join(' ').replace(/\s+/g, ' ').slice(0, 60000).toLowerCase();
}

// ---------- notebooks ----------
export const listMeta = () => Object.values(state.index);
export const getMeta = id => state.index[id];

export function newPage({ size = 'A4', w, h, template = 'lined', paper = 'white', landscape = false } = {}) {
  let [pw, ph] = PAGE_SIZES[size] || PAGE_SIZES.A4;
  if (landscape) [pw, ph] = [ph, pw];
  return { id: uid('p'), w: w || pw, h: h || ph, template, paper, bg: null, strokes: [], texts: [], images: [] };
}

export function createNotebookDoc({ title = 'Untitled notebook', folderId = null, cover, template = 'lined', paper = 'white', size = 'A4', landscape = false, pages, kind = 'notebook' } = {}) {
  const now = Date.now();
  return {
    id: uid('n'),
    v: 1,
    title, folderId, kind,
    cover: cover || COVERS[Math.floor(Math.random() * COVERS.length)],
    defaults: { template, paper, size, landscape },
    pages: pages && pages.length ? pages : [newPage({ size, template, paper, landscape })],
    docs: [],        // attached documents shown in split view: {id, title, pages}
    recordings: [],  // {id, asset, mime, duration, createdAt, title, transcript:[{t,text}]}
    createdAt: now,
    updatedAt: now,
  };
}

export async function createNotebook(opts) {
  const nb = createNotebookDoc(opts);
  await saveNotebook(nb);
  return nb;
}

export async function loadNotebook(id) {
  return db.get('notebooks', id);
}

/** Save a full notebook. `fromSync` keeps the remote timestamp (no re-upload). */
export async function saveNotebook(nb, { fromSync = false, touch = true } = {}) {
  if (!fromSync && touch) nb.updatedAt = Math.max(Date.now(), (nb.updatedAt || 0) + 1);
  await db.put('notebooks', nb.id, nb);
  state.index[nb.id] = metaOf(nb, state.index[nb.id]);
  await persistIndex();
  bus.emit('change', { type: 'notebook', id: nb.id });
  if (!fromSync) bus.emit('dirty');
}

export async function setThumb(id, dataUrl) {
  if (!state.index[id]) return;
  state.index[id].thumb = dataUrl;
  await persistIndex();
  bus.emit('change', { type: 'thumb', id });
}

export async function updateMeta(id, patch) {
  const nb = await loadNotebook(id);
  if (!nb) return;
  Object.assign(nb, patch);
  await saveNotebook(nb);
}

export async function deleteNotebook(id, { fromSync = false, at } = {}) {
  await db.del('notebooks', id);
  delete state.index[id];
  state.tombstones[id] = at || Date.now();
  await persistIndex();
  await persistTombstones();
  bus.emit('change', { type: 'delete', id });
  if (!fromSync) bus.emit('dirty');
}

export async function duplicateNotebook(id) {
  const nb = await loadNotebook(id);
  if (!nb) return null;
  const copy = structuredClone(nb);
  copy.id = uid('n');
  copy.title = nb.title + ' (copy)';
  copy.createdAt = Date.now();
  delete copy.syncBase;
  for (const p of copy.pages) p.id = uid('p');
  await saveNotebook(copy);
  if (state.index[id]?.thumb) await setThumb(copy.id, state.index[id].thumb);
  return copy;
}

export const getTombstones = () => state.tombstones;
export async function mergeTombstones(remote) {
  let changed = false;
  for (const [id, t] of Object.entries(remote || {})) {
    if (!state.tombstones[id] || state.tombstones[id] < t) { state.tombstones[id] = t; changed = true; }
  }
  if (changed) await persistTombstones();
}

// ---------- folders ----------
export const listFolders = () => Object.values(state.folders).filter(f => !f.deleted).sort((a, b) => a.name.localeCompare(b.name));
export const allFolders = () => state.folders;

export async function createFolder(name, color = '#64748b') {
  const f = { id: uid('f'), name, color, updatedAt: Date.now() };
  state.folders[f.id] = f;
  await persistFolders();
  bus.emit('change', { type: 'folders' });
  bus.emit('dirty');
  return f;
}
export async function renameFolder(id, name) {
  const f = state.folders[id];
  if (!f) return;
  f.name = name; f.updatedAt = Date.now();
  await persistFolders();
  bus.emit('change', { type: 'folders' });
  bus.emit('dirty');
}
export async function deleteFolder(id) {
  const f = state.folders[id];
  if (!f) return;
  f.deleted = true; f.updatedAt = Date.now();
  await persistFolders();
  for (const m of listMeta()) if (m.folderId === id) await updateMeta(m.id, { folderId: null });
  bus.emit('change', { type: 'folders' });
  bus.emit('dirty');
}
export async function mergeFolders(remote) {
  let changed = false;
  for (const f of Object.values(remote || {})) {
    const local = state.folders[f.id];
    if (!local || local.updatedAt < f.updatedAt) { state.folders[f.id] = f; changed = true; }
  }
  if (changed) { await persistFolders(); bus.emit('change', { type: 'folders' }); }
}

// ---------- assets (PDFs, images, documents, audio) ----------
// Quick edit: files that live only in memory. Never written to this device or synced to Drive.
const memAssets = new Map();
export function clearTempAssets() { memAssets.clear(); }

export async function putAsset(blob, { name = 'file', type, kind = 'file', id, temp = false } = {}) {
  id = id || uid('a');
  if (temp) { memAssets.set(id, { id, blob, name, type: type || blob.type, size: blob.size, kind }); return id; }
  await db.put('assets', id, { id, blob, name, type: type || blob.type || 'application/octet-stream', size: blob.size, kind, createdAt: Date.now() });
  bus.emit('dirty');
  return id;
}
export const getAssetRecord = id => db.get('assets', id);
export const listAssetIds = () => db.keys('assets');

/** Hook set by the Drive module: fetches an asset that only exists in the cloud. */
export let remoteAssetFetcher = null;
export function setRemoteAssetFetcher(fn) { remoteAssetFetcher = fn; }

const assetInflight = new Map();
export async function getAssetBlob(id) {
  const mem = memAssets.get(id);
  if (mem) return mem.blob;
  const rec = await db.get('assets', id);
  if (rec) return rec.blob;
  if (!remoteAssetFetcher) throw new Error('This file is not on this device yet. Connect Google Drive to download it.');
  if (!assetInflight.has(id)) {
    assetInflight.set(id, (async () => {
      const got = await remoteAssetFetcher(id);
      if (!got) throw new Error('File not found on this device or in Google Drive.');
      await db.put('assets', id, { id, blob: got.blob, name: got.name, type: got.blob.type, size: got.blob.size, kind: got.kind || 'file', createdAt: Date.now() });
      return got.blob;
    })().finally(() => assetInflight.delete(id)));
  }
  return assetInflight.get(id);
}

export async function deleteAsset(id) { await db.del('assets', id); }

/** Asset ids referenced by a notebook. */
export function assetsOf(nb) {
  const ids = new Set();
  const scan = pages => {
    for (const p of pages) {
      if (p.bg?.asset) ids.add(p.bg.asset);
      for (const im of p.images || []) ids.add(im.asset);
    }
  };
  scan(nb.pages);
  for (const d of nb.docs || []) scan(d.pages);
  for (const r of nb.recordings || []) if (r.asset) ids.add(r.asset);
  return ids;
}

// ---------- key/value ----------
export const kvGet = key => db.get('kv', key);
export const kvSet = (key, v) => db.put('kv', key, v);
export const kvDel = key => db.del('kv', key);
