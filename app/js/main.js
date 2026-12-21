// App entry: start-up, routing between library and editor, offline support.
import { applyTheme, settings } from './settings.js';
import * as store from './store.js';
import { drive } from './drive.js';
import { Library } from './library.js';
import { Editor } from './editor.js';
import { recorder, recoverRecording } from './recorder.js';
import { toast, errorToast } from './ui.js';
import { fileToPages } from './docs.js';

applyTheme();
const app = document.getElementById('app');
let view = null;
let routing = Promise.resolve();
let quickNb = null; // the file open in "Edit a PDF" (kept only in memory)

function openNotebook(id) { location.hash = '#/nb/' + encodeURIComponent(id); }

/** "Edit a PDF": open a file without adding it to the library, Drive or this device. */
async function quickEdit(file) {
  if (!file) return;
  const t = toast(`Opening ${file.name}…`, { timeout: 0 });
  try {
    const { title, pages } = await fileToPages(file, (d, n) => t.set(`Reading ${file.name}: page ${d} of ${n}`), { temp: true });
    quickNb = store.createNotebookDoc({ title, pages, kind: 'document' });
    location.hash = '#/edit';
  } catch (e) { store.clearTempAssets(); errorToast(e, 'Could not open the file'); } finally { t.close(); }
}

async function leaveEditor() {
  if (!(view instanceof Editor)) return;
  const ed = view;
  if (ed.quick && ed.unsavedQuick && !confirm('Close without downloading? Your edits are not saved anywhere and will be lost.')) {
    history.pushState(null, '', '#/edit');
    return false;
  }
  view = null;
  if (ed.quick) { quickNb = null; ed.destroy(); return; }
  if (recorder.activeFor(ed.nb.id)) await ed.stopRecording();
  ed.saveSoon.cancel();
  await ed.save();
  ed.destroy();
}

let kbWorkspace = null; // Margin Board (loaded only when opened)
async function route() {
  if (location.hash.startsWith('#/kb')) {
    if (view && view === kbWorkspace) { view.route(location.hash); return; }
    if ((await leaveEditor()) === false) return;
    view?.destroy?.();
    view = null;
    const [{ Workspace }, kb] = await Promise.all([import('./kb/workspace.js'), import('./kb/store.js')]);
    await kb.load();
    drive.watchKb(kb);
    view = kbWorkspace = new Workspace(app, { exit: () => { location.hash = '#/'; } });
    view.route(location.hash);
    return;
  }
  if (view && view === kbWorkspace) { view.destroy(); view = kbWorkspace = null; }
  if (location.hash === '#/edit') {
    if (view instanceof Editor && view.quick) return;
    if (!quickNb) { location.replace('#/'); return; }
    if ((await leaveEditor()) === false) return;
    view?.destroy?.();
    view = new Editor(app, quickNb, { quick: true, onExit: () => { view = null; quickNb = null; location.hash = '#/'; } });
    document.title = quickNb.title + ' (editing) — Margin';
    return;
  }
  const m = /^#\/nb\/(.+)$/.exec(location.hash);
  if (m) {
    const id = decodeURIComponent(m[1]);
    if (view instanceof Editor && view.nb.id === id) return;
    const nb = await store.loadNotebook(id);
    if (!nb) { toast('That notebook no longer exists.'); location.replace('#/'); return; }
    if ((await leaveEditor()) === false) return;
    view?.destroy?.();
    view = new Editor(app, nb, { onExit: () => { view = null; location.hash = '#/'; } });
    document.title = nb.title + ' — Margin';
  } else {
    if (view instanceof Library) return;
    if ((await leaveEditor()) === false) return;
    view?.destroy?.();
    view = new Library(app, { openNotebook, quickEdit });
    document.title = 'Margin';
  }
}
const queueRoute = () => { routing = routing.then(route).catch(e => errorToast(e)); };

async function boot() {
  try {
    await store.init();
  } catch (e) {
    app.innerHTML = '<div class="fatal"><h2>Storage is not available</h2><p>This browser is blocking local storage (private mode?). Please open the app in a normal window.</p></div>';
    console.error(e);
    return;
  }
  app.querySelector('.boot')?.remove();
  navigator.storage?.persist?.().catch(() => {});
  await drive.init().catch(e => console.warn('drive init', e));
  await recoverRecording().catch(e => console.warn('recover', e));
  window.addEventListener('hashchange', queueRoute);
  queueRoute();

  // Opened with a file (Windows/Mac/ChromeOS "Open with" / file handler)
  if ('launchQueue' in window) {
    window.launchQueue.setConsumer(async params => {
      if (!params.files?.length) return;
      const files = await Promise.all(params.files.map(f => f.getFile()));
      await routing;
      if (view instanceof Editor) await view.attachFiles(files);
      else if (view instanceof Library) view.importFiles(files);
    });
  }

  // Google sign-in tokens last 1 hour. When it expired, re-connect quietly on the next button tap.
  let triedReconnect = false;
  document.addEventListener('click', e => {
    if (triedReconnect || drive.status !== 'needs-auth' || !settings.autoSync || !e.target.closest('button')) return;
    triedReconnect = true;
    drive.sync({ interactive: true }).catch(() => {});
  }, true);
}

// iOS Safari: stop page-level pinch zoom (the notebook has its own zoom).
document.addEventListener('gesturestart', e => e.preventDefault());
document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop', e => e.preventDefault());
window.addEventListener('unhandledrejection', e => console.warn('Unhandled:', e.reason));

// Offline support + updates
const devHost = /^(localhost|127\.0\.0\.1)$/.test(location.hostname) && !location.search.includes('sw=1');
if ('serviceWorker' in navigator && location.protocol !== 'file:' && !devHost) {
  navigator.serviceWorker.register('sw.js').then(reg => {
    reg.addEventListener('updatefound', () => {
      const nw = reg.installing;
      nw?.addEventListener('statechange', () => {
        if (nw.state === 'installed' && navigator.serviceWorker.controller) {
          toast('A new version of Margin is ready.', { action: 'Update', timeout: 0, onAction: () => nw.postMessage('skipWaiting') });
        }
      });
    });
    setInterval(() => reg.update().catch(() => {}), 6 * 60 * 60 * 1000);
  }).catch(e => console.warn('SW', e));
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', async () => {
    if (reloaded) return;
    reloaded = true;
    if (view instanceof Editor) { await view.save(); }
    location.reload();
  });
}

boot();
