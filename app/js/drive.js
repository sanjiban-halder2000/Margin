// Google Drive sync. Everything lives on the device first; Drive is the backup + the way
// your devices share notebooks. The app can only see files it created itself (drive.file scope).
//
// Folder layout in your Drive (created automatically):
//   Margin Notes/
//     README.txt          what this folder is
//     library.json        folders + deleted-notebook list
//     board.json          Margin Board: cards, boards, tags (each merged separately; newer wins)
//     Notebooks/          one "<title>.margin.json" per notebook (pages, ink, text)
//     Files/              original PDFs, Word docs, images you imported
//     Recordings/         lecture audio
import { loadScript, Emitter, debounce, safeFileName, sleep } from './util.js';
import * as store from './store.js';
import { settings, googleClientId } from './settings.js';

const SCOPES = 'https://www.googleapis.com/auth/drive.file openid email';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const TOKEN_KEY = 'margin-drive-token';
const README = `This folder is managed automatically by the Margin notes app.

Notebooks/   your notebooks (handwriting, typed text, page layout) as .margin.json files
Files/       the original PDFs, Word documents and images you imported
Recordings/  lecture audio recordings
board.json   Margin Board (cards, boards, tags, arrows)

Please don't rename or move things inside this folder - the app keeps it organised.
To use a different Google account, open Margin > Settings > Google Drive > Switch account.
`;

class NeedsAuth extends Error { constructor() { super('Google sign-in needed'); this.needsAuth = true; } }

class Drive {
  constructor() {
    this.bus = new Emitter();
    this.status = 'off';
    this.message = '';
    this.account = null;
    this.token = null;
    this.folderIds = null;
    this.syncSoon = debounce(() => this.sync().catch(() => {}), 15000);
  }

  async init() {
    this.account = (await store.kvGet('drive-account')) || null;
    this.folderIds = (await store.kvGet('drive-folders')) || null;
    this.lastSync = (await store.kvGet('drive-last-sync')) || 0;
    try {
      const t = JSON.parse(localStorage.getItem(TOKEN_KEY) || 'null');
      if (t && t.expires_at > Date.now() + 60000) this.token = t;
    } catch { /* ignore */ }
    store.setRemoteAssetFetcher(id => this.fetchAsset(id));
    store.bus.on('dirty', () => { if (this.account && settings.autoSync) this.syncSoon(); });
    window.addEventListener('online', () => this.autoSync());
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && Date.now() - this.lastSync > 60000) this.autoSync();
      if (document.visibilityState === 'hidden' && this.dirtySinceSync) this.syncSoon.flush();
    });
    setInterval(() => this.autoSync(), 5 * 60 * 1000);
    store.bus.on('dirty', () => { this.dirtySinceSync = true; });
    if (!this.account) this.setStatus('off');
    else if (!this.token) this.setStatus('needs-auth');
    else { this.setStatus('idle'); this.autoSync(); }
  }

  get connected() { return !!this.account; }

  /** Margin Board changes sync like notebook changes. Called once the board data is loaded. */
  watchKb(kb) {
    if (this.kbWatched) return;
    this.kbWatched = true;
    kb.bus.on('any', () => { if (this.kbMerging) return; this.dirtySinceSync = true; if (this.account && settings.autoSync) this.syncSoon(); });
  }

  setStatus(status, message = '') {
    this.status = status;
    this.message = message;
    this.bus.emit('status', this);
  }

  autoSync() {
    if (this.account && settings.autoSync && this.token && navigator.onLine !== false) this.sync().catch(() => {});
  }

  // ---------- auth ----------
  async requestToken(prompt) {
    const clientId = googleClientId();
    if (!clientId) throw new Error('Google Drive is not set up yet: paste your OAuth Client ID in Settings → Google Drive (see the setup guide).');
    await loadScript('https://accounts.google.com/gsi/client');
    return new Promise((resolve, reject) => {
      const client = window.google.accounts.oauth2.initTokenClient({
        client_id: clientId,
        scope: SCOPES,
        prompt,
        login_hint: this.account?.email,
        callback: resp => {
          if (resp.error) { reject(new Error(resp.error_description || resp.error)); return; }
          this.token = { access_token: resp.access_token, expires_at: Date.now() + (resp.expires_in - 60) * 1000 };
          localStorage.setItem(TOKEN_KEY, JSON.stringify(this.token));
          resolve(this.token);
        },
        error_callback: err => reject(new Error(err?.message || err?.type || 'Sign-in was cancelled')),
      });
      client.requestAccessToken({ prompt });
    });
  }

  /** Connect (or switch to) a Google account chosen by the user. */
  async connect({ switching = false } = {}) {
    if (switching) await this.disconnect({ keepStatus: true });
    await this.requestToken('select_account');
    const info = await (await this.raw('https://www.googleapis.com/oauth2/v3/userinfo')).json();
    const email = info.email || 'Google account';
    if (this.account?.email !== email) { this.folderIds = null; await store.kvDel('drive-folders'); }
    this.account = { email, connectedAt: Date.now() };
    await store.kvSet('drive-account', this.account);
    this.setStatus('idle');
    await this.sync({ full: true });
  }

  async disconnect({ keepStatus = false } = {}) {
    try { if (this.token && window.google?.accounts?.oauth2) window.google.accounts.oauth2.revoke(this.token.access_token, () => {}); } catch { /* ignore */ }
    this.token = null; this.account = null; this.folderIds = null;
    localStorage.removeItem(TOKEN_KEY);
    await store.kvDel('drive-account');
    await store.kvDel('drive-folders');
    if (!keepStatus) this.setStatus('off');
  }

  async ensureToken(interactive) {
    if (this.token && this.token.expires_at > Date.now()) return;
    this.token = null;
    if (!interactive) { this.setStatus('needs-auth'); throw new NeedsAuth(); }
    await this.requestToken('');
  }

  async raw(url, opts = {}, retry = 0) {
    const res = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: `Bearer ${this.token?.access_token}` } });
    if (res.status === 401) { this.token = null; localStorage.removeItem(TOKEN_KEY); this.setStatus('needs-auth'); throw new NeedsAuth(); }
    if ((res.status === 429 || res.status >= 500 || (res.status === 403 && /rate/i.test(res.statusText))) && retry < 4) {
      await sleep(1000 * 2 ** retry + Math.random() * 500);
      return this.raw(url, opts, retry + 1);
    }
    if (!res.ok) {
      let msg = `Google Drive error ${res.status}`;
      try { msg = (await res.json()).error?.message || msg; } catch { /* ignore */ }
      throw new Error(msg);
    }
    return res;
  }
  json(url, opts) { return this.raw(url, opts).then(r => r.json()); }

  async listAll(q, fields = 'id,name,appProperties,modifiedTime,size') {
    const out = [];
    let pageToken = '';
    do {
      const u = `${API}/files?q=${encodeURIComponent(q)}&spaces=drive&pageSize=1000&fields=${encodeURIComponent(`nextPageToken,files(${fields})`)}${pageToken ? '&pageToken=' + pageToken : ''}`;
      const j = await this.json(u);
      out.push(...(j.files || []));
      pageToken = j.nextPageToken || '';
    } while (pageToken);
    return out;
  }

  // ---------- folders ----------
  async folder(role, name, parent) {
    const q = `appProperties has { key='margin' and value='${role}' } and mimeType='application/vnd.google-apps.folder' and trashed=false`;
    const found = await this.listAll(q, 'id,name');
    if (found.length) return found[0].id;
    const meta = { name, mimeType: 'application/vnd.google-apps.folder', appProperties: { margin: role } };
    if (parent) meta.parents = [parent];
    const f = await this.json(`${API}/files?fields=id`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(meta) });
    return f.id;
  }

  async folders() {
    if (this.folderIds) {
      // Make sure the root still exists (user may have deleted it).
      try {
        const f = await this.json(`${API}/files/${this.folderIds.root}?fields=id,trashed`);
        if (!f.trashed) return this.folderIds;
      } catch { /* recreate */ }
    }
    const root = await this.folder('root', 'Margin Notes');
    const ids = {
      root,
      notebooks: await this.folder('notebooks', 'Notebooks', root),
      files: await this.folder('files', 'Files', root),
      recordings: await this.folder('recordings', 'Recordings', root),
    };
    const readme = await this.listAll(`'${root}' in parents and appProperties has { key='margin' and value='readme' } and trashed=false`, 'id');
    if (!readme.length) await this.upload({ meta: { name: 'README.txt', parents: [root], appProperties: { margin: 'readme' } }, blob: new Blob([README], { type: 'text/plain' }) });
    this.folderIds = ids;
    await store.kvSet('drive-folders', ids);
    return ids;
  }

  // ---------- upload / download ----------
  async upload({ fileId, meta, blob }) {
    const type = blob.type || 'application/octet-stream';
    if (blob.size > 4 * 1024 * 1024) {
      try {
        const start = await this.raw(`${UPLOAD}/files${fileId ? '/' + fileId : ''}?uploadType=resumable&fields=id`, {
          method: fileId ? 'PATCH' : 'POST',
          headers: { 'content-type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': type, 'X-Upload-Content-Length': String(blob.size) },
          body: JSON.stringify(fileId ? { ...meta, parents: undefined } : meta),
        });
        const loc = start.headers.get('Location');
        if (loc) {
          const r = await this.raw(loc, { method: 'PUT', headers: { 'content-type': type }, body: blob });
          return r.json();
        }
      } catch (e) { if (e.needsAuth) throw e; console.warn('resumable upload failed, trying multipart', e); }
    }
    const boundary = 'margin' + Math.random().toString(36).slice(2);
    const body = new Blob([
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(fileId ? { ...meta, parents: undefined } : meta)}\r\n--${boundary}\r\nContent-Type: ${type}\r\n\r\n`,
      blob,
      `\r\n--${boundary}--`,
    ]);
    return this.json(`${UPLOAD}/files${fileId ? '/' + fileId : ''}?uploadType=multipart&fields=id`, {
      method: fileId ? 'PATCH' : 'POST',
      headers: { 'content-type': `multipart/related; boundary=${boundary}` },
      body,
    });
  }

  download(fileId) { return this.raw(`${API}/files/${fileId}?alt=media`); }

  async trash(fileId) {
    await this.raw(`${API}/files/${fileId}?fields=id`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ trashed: true }) });
  }

  async fetchAsset(id) {
    if (!this.account) return null;
    await this.ensureToken(false);
    const files = await this.listAll(`appProperties has { key='aid' and value='${id}' } and trashed=false`, 'id,name,appProperties');
    if (!files.length) return null;
    const res = await this.download(files[0].id);
    return { blob: await res.blob(), name: files[0].name, kind: files[0].appProperties?.kind || 'file' };
  }

  // ---------- the sync ----------
  async sync({ interactive = false } = {}) {
    if (!this.account) return;
    if (this.running) { this.again = true; return this.running; }
    this.running = (async () => {
      try {
        await this.ensureToken(interactive);
        this.setStatus('syncing', 'Syncing…');
        this.dirtySinceSync = false;
        await this.doSync();
        this.lastSync = Date.now();
        await store.kvSet('drive-last-sync', this.lastSync);
        this.setStatus('idle');
      } catch (e) {
        if (e.needsAuth) this.setStatus('needs-auth');
        else if (navigator.onLine === false || e instanceof TypeError) this.setStatus('offline', 'Offline — will sync when back online');
        else { console.error(e); this.setStatus('error', e.message); }
        throw e;
      } finally {
        this.running = null;
        if (this.again) { this.again = false; setTimeout(() => this.sync().catch(() => {}), 500); }
      }
    })();
    return this.running;
  }

  async doSync() {
    const f = await this.folders();

    // 1) library: folders + tombstones
    const libFiles = await this.listAll(`'${f.root}' in parents and appProperties has { key='margin' and value='library' } and trashed=false`, 'id');
    const libId = libFiles[0]?.id;
    if (libId) {
      try {
        const lib = await (await this.download(libId)).json();
        await store.mergeFolders(lib.folders);
        await store.mergeTombstones(lib.tombstones);
      } catch (e) { console.warn('library.json unreadable', e); }
    }

    // 2) notebooks
    const remote = await this.listAll(`'${f.notebooks}' in parents and trashed=false`);
    const rmap = new Map();
    for (const r of remote) {
      const id = r.appProperties?.mid;
      if (!id) continue;
      const prev = rmap.get(id);
      if (prev) { // duplicate from an interrupted sync: keep the newest
        const keep = +(prev.appProperties.mup || 0) >= +(r.appProperties.mup || 0) ? prev : r;
        await this.trash((keep === prev ? r : prev).id).catch(() => {});
        rmap.set(id, keep);
      } else rmap.set(id, r);
    }
    const tomb = store.getTombstones();
    for (const [id, at] of Object.entries(tomb)) {
      const r = rmap.get(id);
      if (r && +(r.appProperties.mup || 0) <= at) { await this.trash(r.id).catch(() => {}); rmap.delete(id); }
      const lm = store.getMeta(id);
      if (lm && lm.updatedAt <= at) await store.deleteNotebook(id, { fromSync: true, at });
    }

    const ids = new Set([...store.listMeta().map(m => m.id), ...rmap.keys()]);
    let done = 0;
    for (const id of ids) {
      if (tomb[id] && !store.getMeta(id) && !(rmap.get(id) && +(rmap.get(id).appProperties.mup || 0) > tomb[id])) continue;
      done++;
      if (ids.size > 5) this.setStatus('syncing', `Syncing notebooks ${done}/${ids.size}`);
      const lm = store.getMeta(id);
      const r = rmap.get(id);
      const rUp = r ? +(r.appProperties.mup || 0) : 0;
      if (lm && !r) await this.pushNotebook(id, null, f);
      else if (!lm && r) await this.pullNotebook(r);
      else if (lm && r) {
        const base = lm.syncBase || 0;
        const localChanged = lm.updatedAt > base, remoteChanged = rUp > base;
        if (lm.updatedAt === rUp) { if (base !== rUp) await this.setBase(id, rUp); continue; }
        if (localChanged && remoteChanged && base) {
          // Edited on two devices since the last sync: keep both versions.
          const mine = await store.loadNotebook(id);
          const copy = { ...mine, id: store.createNotebookDoc().id, title: mine.title + ' (conflict copy)', syncBase: 0 };
          await store.saveNotebook(copy);
          await this.pullNotebook(r);
        } else if (lm.updatedAt > rUp) await this.pushNotebook(id, r.id, f);
        else await this.pullNotebook(r);
      }
    }

    // 2b) Margin Board (cards, boards, tags) — one file, merged record by record
    const kbNeeded = await this.syncKb(f).catch(e => { console.warn('board sync', e); return new Set(); });

    // 3) assets (PDFs, images, audio): upload missing, download referenced-but-missing
    const rAssets = await this.listAll(`('${f.files}' in parents or '${f.recordings}' in parents) and trashed=false`, 'id,name,appProperties,size');
    const ramap = new Map(rAssets.filter(a => a.appProperties?.aid).map(a => [a.appProperties.aid, a]));
    const local = new Set(await store.listAssetIds());
    const toUpload = [...local].filter(id => !ramap.has(id));
    let n = 0;
    for (const id of toUpload) {
      const rec = await store.getAssetRecord(id);
      if (!rec) continue;
      this.setStatus('syncing', `Uploading files ${++n}/${toUpload.length}`);
      const parent = rec.kind === 'recording' ? f.recordings : f.files;
      await this.upload({ meta: { name: rec.name || id, parents: [parent], appProperties: { margin: 'asset', aid: id, kind: rec.kind || 'file' } }, blob: rec.blob });
    }
    // prefetch files referenced by notebooks so they work offline
    const needed = new Set();
    for (const m of store.listMeta()) {
      const nb = await store.loadNotebook(m.id);
      if (nb) for (const a of store.assetsOf(nb)) if (!local.has(a) && ramap.has(a)) needed.add(a);
    }
    for (const a of kbNeeded) if (!local.has(a) && ramap.has(a)) needed.add(a);
    n = 0;
    for (const id of needed) {
      this.setStatus('syncing', `Downloading files ${++n}/${needed.size}`);
      try {
        const r = ramap.get(id);
        const blob = await (await this.download(r.id)).blob();
        await store.putAsset(blob, { id, name: r.name, kind: r.appProperties.kind || 'file', type: blob.type });
      } catch (e) { console.warn('asset download', e); }
    }

    // 4) write library.json
    const lib = { v: 1, app: 'margin', updatedAt: Date.now(), folders: store.allFolders(), tombstones: store.getTombstones() };
    await this.upload({ fileId: libId, meta: { name: 'library.json', parents: [f.root], appProperties: { margin: 'library' } }, blob: new Blob([JSON.stringify(lib)], { type: 'application/json' }) });
  }

  /** Board data: download board.json, merge (newer record wins, deletions included), upload if this device had anything newer. */
  async syncKb(f) {
    const kb = await import('./kb/store.js');
    await kb.load();
    this.watchKb(kb);
    const found = await this.listAll(`'${f.root}' in parents and appProperties has { key='margin' and value='kb' } and trashed=false`, 'id,modifiedTime');
    found.sort((a, b) => (a.modifiedTime < b.modifiedTime ? 1 : -1));
    for (const extra of found.slice(1)) await this.trash(extra.id).catch(() => {}); // left over from an interrupted first sync
    const fileId = found[0]?.id;
    let remote = null;
    if (fileId) {
      try { remote = await (await this.download(fileId)).json(); } catch (e) { console.warn('board.json unreadable', e); }
      if (remote?.app === 'margin-board') {
        this.kbMerging = true;
        try {
          kb.mergeRecords(remote);
          if ((remote.pinsAt || 0) > kb.kvGet('pinsAt', 0)) { kb.kvSet('pins', remote.pins || []); kb.kvSet('pinsAt', remote.pinsAt); kb.bus.emit('pins'); kb.bus.emit('any'); }
        } finally { this.kbMerging = false; }
      }
    }
    const all = kb.snapshotAll();
    // deleted things only need their id and time to pass the deletion on
    const slim = r => (r.deleted ? { id: r.id, deleted: r.deleted, updatedAt: r.updatedAt, ...(r.journal ? { journal: r.journal } : {}) } : r);
    const data = { app: 'margin-board', v: 1, updatedAt: Date.now(), cards: all.cards.map(slim), boards: all.boards.map(slim), tags: all.tags.map(slim), pins: all.pins, pinsAt: kb.kvGet('pinsAt', 0) };
    const empty = !data.cards.length && !data.boards.length && !data.tags.length;
    let changed = !remote;
    if (remote && !changed) {
      const seen = new Map();
      for (const k of ['cards', 'boards', 'tags']) for (const r of remote[k] || []) seen.set(k + r.id, r.updatedAt || 0);
      changed = ['cards', 'boards', 'tags'].some(k => data[k].some(r => seen.get(k + r.id) !== (r.updatedAt || 0))) || (data.pinsAt || 0) > (remote.pinsAt || 0);
    }
    if (changed && !(empty && !fileId)) {
      this.setStatus('syncing', 'Syncing boards…');
      await this.upload({ fileId, meta: { name: 'board.json', parents: [f.root], appProperties: { margin: 'kb' } }, blob: new Blob([JSON.stringify(data)], { type: 'application/json' }) });
    }
    // files that cards use (pictures, PDFs…) are fetched so they work offline
    const needed = new Set();
    for (const c of kb.allCards()) {
      if (c.doc?.asset) needed.add(c.doc.asset);
      for (const m of (c.html || '').matchAll(/data-asset="([^"]+)"/g)) needed.add(m[1]);
    }
    return needed;
  }

  async setBase(id, base) {
    const nb = await store.loadNotebook(id);
    if (!nb) return;
    nb.syncBase = base;
    await store.saveNotebook(nb, { fromSync: true });
  }

  async pushNotebook(id, fileId, f) {
    const nb = await store.loadNotebook(id);
    if (!nb) return;
    const json = JSON.stringify({ ...nb, syncBase: undefined });
    await this.upload({
      fileId,
      meta: { name: safeFileName(nb.title) + '.margin.json', parents: [f.notebooks], appProperties: { margin: 'nb', mid: nb.id, mup: String(nb.updatedAt) } },
      blob: new Blob([json], { type: 'application/json' }),
    });
    nb.syncBase = nb.updatedAt;
    await store.saveNotebook(nb, { fromSync: true });
  }

  async pullNotebook(r) {
    const nb = await (await this.download(r.id)).json();
    if (!nb?.id || !Array.isArray(nb.pages)) return;
    nb.updatedAt = +(r.appProperties.mup || nb.updatedAt);
    nb.syncBase = nb.updatedAt;
    await store.saveNotebook(nb, { fromSync: true });
  }
}

export const drive = new Drive();
