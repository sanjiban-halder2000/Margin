// Minimal promise wrapper around IndexedDB (no dependencies).
// Stores: notebooks (full documents), assets (binary files), kv (settings, index, misc).
const DB_NAME = 'margin';
const VERSION = 1;
const STORES = ['notebooks', 'assets', 'kv'];
let dbp = null;

function open() {
  if (!dbp) {
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open(DB_NAME, VERSION);
      r.onupgradeneeded = () => {
        const db = r.result;
        for (const s of STORES) if (!db.objectStoreNames.contains(s)) db.createObjectStore(s);
      };
      r.onsuccess = () => {
        const db = r.result;
        db.onversionchange = () => { db.close(); location.reload(); };
        res(db);
      };
      r.onerror = () => rej(r.error);
      r.onblocked = () => console.warn('IndexedDB upgrade blocked by another tab');
    });
  }
  return dbp;
}

const wrap = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const done = t => new Promise((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); });

export async function get(store, key) {
  const db = await open();
  return wrap(db.transaction(store).objectStore(store).get(key));
}
export async function put(store, key, value) {
  const db = await open();
  const t = db.transaction(store, 'readwrite');
  t.objectStore(store).put(value, key);
  return done(t);
}
export async function del(store, key) {
  const db = await open();
  const t = db.transaction(store, 'readwrite');
  t.objectStore(store).delete(key);
  return done(t);
}
export async function keys(store) {
  const db = await open();
  return wrap(db.transaction(store).objectStore(store).getAllKeys());
}
export async function all(store) {
  const db = await open();
  return wrap(db.transaction(store).objectStore(store).getAll());
}
