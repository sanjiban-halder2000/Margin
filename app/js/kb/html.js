// Margin Board — card content (rich text kept as a small, safe subset of HTML).
//   sanitize()  — keeps only the formatting the editor knows (anything pasted is cleaned)
//   htmlToText() — plain text for search
//   refsIn()    — links to other cards / boards
//   hydrate()   — turns stored media placeholders into real pictures / players, refreshes link titles
import { getAssetBlob } from '../store.js';

const BLOCK = new Set(['P', 'H1', 'H2', 'H3', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'HR', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'FIGURE']);
const INLINE = new Set(['STRONG', 'B', 'EM', 'I', 'U', 'S', 'STRIKE', 'DEL', 'CODE', 'MARK', 'A', 'BR', 'SUB', 'SUP', 'SPAN']);
const RENAME = { B: 'strong', I: 'em', STRIKE: 's', DEL: 's', DIV: 'p', H4: 'h3', H5: 'h3', H6: 'h3' };
export const HL_COLORS = ['yellow', 'green', 'blue', 'pink', 'red', 'purple', 'orange'];
export const TEXT_COLORS = ['red', 'orange', 'green', 'blue', 'purple', 'gray'];
const ATTRS = {
  A: ['href', 'data-ref'],
  MARK: ['data-c'],
  SPAN: ['data-tc'],
  UL: ['data-type'],
  LI: ['data-done'],
  TD: ['colspan', 'rowspan'], TH: ['colspan', 'rowspan'],
  FIGURE: ['data-asset', 'data-kind', 'data-name', 'data-w', 'data-src', 'data-type'],
  PRE: ['data-lang'],
};
const SAFE_URL = /^(https?:|mailto:|tel:|#)/i;
const EMBED_URL = /^https:\/\/(www\.)?(youtube\.com|youtube-nocookie\.com|youtu\.be|player\.vimeo\.com|vimeo\.com)\//i;

/** Clean any HTML (pasted, synced, typed) down to what cards may contain. */
export function sanitize(html) {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  const out = document.createElement('div');
  copyKids(doc.body, out);
  // stray inline content at the top level goes into paragraphs
  wrapLoose(out);
  return out.innerHTML;
}

function copyKids(src, dst) {
  for (const n of [...src.childNodes]) {
    if (n.nodeType === 3) { dst.append(n.data.replace(/\u200B/g, '')); continue; }
    if (n.nodeType !== 1) continue;
    let tag = n.tagName;
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'IFRAME' || tag === 'OBJECT' || tag === 'TEMPLATE' || tag === 'NOSCRIPT' || tag === 'HEAD' || tag === 'META' || tag === 'LINK' || tag === 'SVG' || tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') continue;
    if (tag === 'IMG' || tag === 'VIDEO' || tag === 'AUDIO') {
      // pasted pictures from the web are kept as links (they may disappear later); our own media live in <figure>
      const src = n.getAttribute('src') || '';
      if (/^https?:/i.test(src)) { const a = document.createElement('a'); a.href = src; a.textContent = n.getAttribute('alt') || src; dst.append(a); }
      continue;
    }
    if (RENAME[tag]) tag = RENAME[tag].toUpperCase();
    if (!BLOCK.has(tag) && !INLINE.has(tag) && tag !== 'P') { copyKids(n, dst); continue; }
    // bold/italic written as styles (Google Docs, Word)
    const el = document.createElement(tag.toLowerCase());
    for (const a of ATTRS[tag] || []) {
      const v = n.getAttribute(a);
      if (v == null) continue;
      if (a === 'href' && !SAFE_URL.test(v.trim())) continue;
      if (a === 'data-src' && !EMBED_URL.test(v.trim())) continue;
      el.setAttribute(a, v.slice(0, 2000));
    }
    if (tag === 'A') { if (el.getAttribute('data-ref')) el.className = 'kb-ref'; else if (el.getAttribute('href')) { el.target = '_blank'; el.rel = 'noopener'; } }
    if (tag === 'MARK' && !HL_COLORS.includes(el.dataset.c)) el.dataset.c = 'yellow';
    if (tag === 'SPAN') {
      const st = n.getAttribute('style') || '';
      let inner = el;
      if (!TEXT_COLORS.includes(el.dataset.tc)) el.removeAttribute('data-tc');
      if (/font-weight:\s*(bold|[6-9]00)/i.test(st)) { const b = document.createElement('strong'); inner.append(b); inner = b; }
      if (/font-style:\s*italic/i.test(st)) { const i = document.createElement('em'); inner.append(i); inner = i; }
      if (!el.dataset.tc && el === inner) { copyKids(n, dst); continue; }
      copyKids(n, inner);
      dst.append(el);
      continue;
    }
    if (tag === 'FIGURE') { if (!el.dataset.kind) continue; el.setAttribute('contenteditable', 'false'); dst.append(el); continue; }
    if (tag !== 'HR' && tag !== 'BR') copyKids(n, el);
    dst.append(el);
  }
}

function wrapLoose(root) {
  let p = null;
  for (const n of [...root.childNodes]) {
    const isBlock = n.nodeType === 1 && BLOCK.has(n.tagName) || (n.nodeType === 1 && n.tagName === 'P');
    if (isBlock) { p = null; continue; }
    if (n.nodeType === 3 && !n.data.trim() && !p) { n.remove(); continue; }
    if (!p) { p = document.createElement('p'); root.insertBefore(p, n); }
    p.append(n);
  }
}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' };
/** Plain text of card HTML (for search & snippets). Fast: no DOM. */
export function htmlToText(html) {
  return html
    .replace(/<(br|hr)\b[^>]*>/gi, '\n')
    .replace(/<\/(p|h[1-6]|li|blockquote|pre|tr|figure)>/gi, '\n')
    .replace(/<\/(td|th)>/gi, ' \t ')
    .replace(/<figure\b[^>]*data-name="([^"]*)"[^>]*>/gi, ' $1 ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, e) => ENT[e])
    .replace(/\u200B/g, '')
    .replace(/\n{3,}/g, '\n\n');
}

/** Links to other cards / boards inside card HTML, as "c:ID" / "b:ID". */
export function refsIn(html) {
  const out = [];
  const re = /data-ref="([cb]:[^"]+)"/g;
  let m;
  while ((m = re.exec(html))) out.push(m[1]);
  return out;
}

const urlCache = new Map();
async function assetUrl(id) {
  if (!urlCache.has(id)) urlCache.set(id, getAssetBlob(id).then(b => URL.createObjectURL(b)).catch(e => { urlCache.delete(id); throw e; }));
  return urlCache.get(id);
}

export function embedSrc(url) {
  let m = /(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/embed\/|youtube-nocookie\.com\/embed\/)([\w-]{6,})/.exec(url);
  if (m) return `https://www.youtube-nocookie.com/embed/${m[1]}`;
  m = /vimeo\.com\/(?:video\/)?(\d+)/.exec(url);
  if (m) return `https://player.vimeo.com/video/${m[1]}`;
  return null;
}

const fmtSize = n => (n > 1e6 ? (n / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1e3)) + ' KB');

/** Fill media placeholders and refresh link titles inside a rendered card. */
export function hydrate(root, { titleOf } = {}) {
  for (const f of root.querySelectorAll('figure[data-kind]')) {
    if (f.dataset.ready) continue;
    f.dataset.ready = '1';
    f.setAttribute('contenteditable', 'false');
    const kind = f.dataset.kind, id = f.dataset.asset, name = f.dataset.name || 'file';
    f.textContent = '';
    if (kind === 'embed') {
      const src = embedSrc(f.dataset.src || '');
      if (src) f.append(Object.assign(document.createElement('iframe'), { src, allow: 'fullscreen; picture-in-picture', loading: 'lazy', referrerPolicy: 'strict-origin-when-cross-origin' }));
      continue;
    }
    if (!id) continue;
    if (kind === 'image') {
      const img = document.createElement('img'); img.alt = name; img.draggable = false;
      f.append(img);
      assetUrl(id).then(u => { img.src = u; }).catch(() => { f.classList.add('missing'); f.textContent = 'Picture not on this device yet'; });
    } else if (kind === 'video' || kind === 'audio') {
      const m = document.createElement(kind); m.controls = true; m.preload = 'metadata';
      f.append(m);
      assetUrl(id).then(u => { m.src = u; }).catch(() => { f.classList.add('missing'); f.textContent = `${name} — not on this device yet`; });
    } else {
      const a = document.createElement('a'); a.className = 'kb-file'; a.textContent = '📎 ' + name; a.download = name;
      f.append(a);
      assetUrl(id).then(u => { a.href = u; }).catch(() => { f.classList.add('missing'); });
      getAssetBlob(id).then(b => { a.title = fmtSize(b.size); }).catch(() => {});
    }
  }
  if (titleOf) for (const a of root.querySelectorAll('a[data-ref]')) {
    a.className = 'kb-ref';
    const t = titleOf(a.dataset.ref);
    if (t == null) a.classList.add('broken');
    else if (a.textContent !== t) a.textContent = t;
  }
}

/** HTML as it is stored: media placeholders emptied, editing helpers removed. */
export function serialize(root) {
  const c = root.cloneNode(true);
  for (const f of c.querySelectorAll('figure[data-kind]')) { f.textContent = ''; f.removeAttribute('data-ready'); f.removeAttribute('class'); }
  for (const n of c.querySelectorAll('.kb-ui')) n.remove();
  for (const a of c.querySelectorAll('a[data-ref]')) a.classList.remove('broken');
  let html = c.innerHTML.replace(/\u200B/g, '');
  if (/^(<p><br><\/p>|<br>|\s)*$/.test(html)) html = '';
  return html;
}

export const escapeAttr = s => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
