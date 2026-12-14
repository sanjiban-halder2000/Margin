// Document handling: PDF rendering (pdf.js), Word/text/image import.
import * as store from './store.js';
import { loadScript, escapeHtml, uid } from './util.js';

// ---------- pdf.js ----------
let pdfjsP = null;
export function pdfjs() {
  if (!pdfjsP) {
    pdfjsP = import('../vendor/pdfjs/pdf.min.mjs').then(m => {
      m.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
      return m;
    });
  }
  return pdfjsP;
}

const pdfCache = new Map(); // assetId -> Promise<PDFDocumentProxy>
const MAX_PDFS = 4;
export function getPdf(assetId) {
  if (pdfCache.has(assetId)) {
    const p = pdfCache.get(assetId);
    pdfCache.delete(assetId); pdfCache.set(assetId, p); // LRU bump
    return p;
  }
  const p = (async () => {
    const lib = await pdfjs();
    const blob = await store.getAssetBlob(assetId);
    const data = new Uint8Array(await blob.arrayBuffer());
    return lib.getDocument({ data, isEvalSupported: false }).promise;
  })();
  p.catch(() => pdfCache.delete(assetId));
  pdfCache.set(assetId, p);
  while (pdfCache.size > MAX_PDFS) {
    const [k, old] = pdfCache.entries().next().value;
    pdfCache.delete(k);
    old.then(d => d.destroy()).catch(() => {});
  }
  return p;
}

/** Render one PDF page into ctx (already sized). Returns a cancel function. */
export function renderPdfInto(ctx, assetId, index, scale) {
  let task = null, cancelled = false;
  const promise = (async () => {
    const pdf = await getPdf(assetId);
    if (cancelled) return;
    const page = await pdf.getPage(index + 1);
    if (cancelled) return;
    const viewport = page.getViewport({ scale });
    task = page.render({ canvasContext: ctx, viewport });
    await task.promise;
  })().catch(e => { if (e?.name !== 'RenderingCancelledException' && !cancelled) console.warn('pdf render', e); });
  return { promise, cancel() { cancelled = true; task?.cancel(); } };
}

// ---------- images ----------
const bitmapCache = new Map();
export function getBitmap(assetId) {
  if (!bitmapCache.has(assetId)) {
    const p = (async () => {
      const blob = await store.getAssetBlob(assetId);
      return loadImage(blob);
    })();
    p.catch(() => bitmapCache.delete(assetId));
    bitmapCache.set(assetId, p);
    if (bitmapCache.size > 40) bitmapCache.delete(bitmapCache.keys().next().value);
  }
  return bitmapCache.get(assetId);
}
export function loadImage(blob) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => res(img); // keep URL alive while cached
    img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('This image format is not supported on this device.')); };
    img.src = url;
  });
}

// ---------- HTML documents (Word, text) ----------
const htmlCache = new Map();
export async function getHtml(assetId) {
  if (!htmlCache.has(assetId)) {
    const p = store.getAssetBlob(assetId).then(b => b.text());
    p.catch(() => htmlCache.delete(assetId));
    htmlCache.set(assetId, p);
  }
  return htmlCache.get(assetId);
}
export const DOC_MARGIN = 56;

async function paginateHtml(html, pageW = 595, pageH = 842) {
  const contentH = pageH - DOC_MARGIN * 2;
  const probe = document.createElement('div');
  probe.className = 'doc-html';
  probe.style.cssText = `position:fixed;left:-10000px;top:0;width:${pageW}px;padding:0 ${DOC_MARGIN}px;box-sizing:border-box;visibility:hidden`;
  probe.innerHTML = html;
  document.body.append(probe);
  await Promise.all([...probe.querySelectorAll('img')].map(im => im.complete ? 0 : new Promise(r => { im.onload = im.onerror = r; })));
  const total = probe.scrollHeight;
  const text = probe.innerText;
  probe.remove();
  const n = Math.max(1, Math.ceil(total / contentH));
  return { n, contentH, text };
}

// Draw an HTML (Word/text) page into a canvas, for thumbnails, AI and PDF export.
export async function drawHtmlPage(g, page, scale) {
  const html = await getHtml(page.bg.asset);
  const css = '.doc-html{font:11pt/1.5 Georgia,serif;color:#111}.doc-html img{max-width:100%}.doc-html table{border-collapse:collapse}.doc-html td,.doc-html th{border:1px solid #999;padding:2px 4px}.plain{white-space:pre-wrap;font:10pt/1.45 monospace;margin:0}';
  const inner = `<div xmlns="http://www.w3.org/1999/xhtml" style="width:${page.w}px;height:${page.h}px;position:relative;overflow:hidden;background:#fff"><style>${css}</style><div style="position:absolute;left:0;right:0;top:${DOC_MARGIN}px;height:${page.h - DOC_MARGIN * 2}px;overflow:hidden"><div class="doc-html" style="position:absolute;left:0;width:${page.w}px;box-sizing:border-box;padding:0 ${DOC_MARGIN}px;top:${-page.bg.offset}px">${toXhtml(html)}</div></div></div>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${page.w * scale}" height="${page.h * scale}"><foreignObject width="${page.w}" height="${page.h}" transform="scale(${scale})">${inner}</foreignObject></svg>`;
  try {
    const img = new Image();
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    await img.decode();
    g.drawImage(img, 0, 0);
    g.getImageData(0, 0, 1, 1); // throws if the browser marks the canvas as tainted
  } catch {
    // Fallback: plain text of the page.
    g.fillStyle = '#fff'; g.fillRect(0, 0, page.w * scale, page.h * scale);
    g.fillStyle = '#222'; g.font = `${10 * scale}px Georgia, serif`;
    let y = DOC_MARGIN * scale; const lh = 14 * scale, maxW = (page.w - DOC_MARGIN * 2) * scale;
    let line = '';
    for (const w of (page.ptext || '').split(/\s+/)) {
      const t = line ? line + ' ' + w : w;
      if (g.measureText(t).width > maxW) { g.fillText(line, DOC_MARGIN * scale, y); y += lh; line = w; if (y > (page.h - DOC_MARGIN) * scale) break; } else line = t;
    }
    g.fillText(line, DOC_MARGIN * scale, y);
  }
}

function toXhtml(html) {
  const d = document.implementation.createHTMLDocument('');
  d.body.innerHTML = html;
  return new XMLSerializer().serializeToString(d.body).replace(/^<body[^>]*>|<\/body>$/g, '');
}

// ---------- import ----------
const EXT = name => (name.split('.').pop() || '').toLowerCase();

export function kindOf(file) {
  const ext = EXT(file.name), t = file.type;
  if (t === 'application/pdf' || ext === 'pdf') return 'pdf';
  if (ext === 'docx' || t === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
  if (t.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'heic', 'heif', 'svg'].includes(ext)) return 'image';
  if (t.startsWith('text/') || ['txt', 'md', 'markdown', 'csv', 'json', 'log', 'tex', 'py', 'js', 'java', 'c', 'cpp', 'html', 'htm'].includes(ext)) return ext === 'html' || ext === 'htm' ? 'html' : 'text';
  if (['doc', 'ppt', 'pptx', 'xls', 'xlsx', 'odt', 'pages', 'key', 'numbers'].includes(ext)) return 'office';
  return 'unknown';
}

export const ACCEPT = '.pdf,.docx,.txt,.md,.csv,.json,.html,.htm,image/*,application/pdf';

/**
 * Turns a file into pages. Returns {title, pages}.
 * onProgress(done, total) is called for long PDFs.
 */
export async function fileToPages(file, onProgress, { temp = false } = {}) {
  const kind = kindOf(file);
  const title = file.name.replace(/\.[^.]+$/, '') || 'Document';
  if (kind === 'pdf') {
    const asset = await store.putAsset(file, { name: file.name, type: 'application/pdf', temp });
    const pdf = await getPdf(asset);
    const pages = [];
    for (let i = 0; i < pdf.numPages; i++) {
      const pg = await pdf.getPage(i + 1);
      const vp = pg.getViewport({ scale: 1 });
      let ptext = '';
      try { ptext = (await pg.getTextContent()).items.map(it => it.str).join(' ').replace(/\s+/g, ' ').slice(0, 12000); } catch { /* scanned page */ }
      pages.push({ id: uid('p'), w: Math.round(vp.width), h: Math.round(vp.height), template: 'blank', paper: 'white', bg: { type: 'pdf', asset, index: i }, ptext, strokes: [], texts: [], images: [] });
      pg.cleanup();
      if (onProgress && (i % 5 === 0 || i === pdf.numPages - 1)) onProgress(i + 1, pdf.numPages);
    }
    return { title, pages };
  }
  if (kind === 'image') {
    const img = await loadImage(file);
    const w = 595, h = Math.round(Math.min(2400, Math.max(200, 595 * img.naturalHeight / img.naturalWidth)));
    URL.revokeObjectURL(img.src);
    const asset = await store.putAsset(file, { name: file.name, temp });
    return { title, pages: [{ id: uid('p'), w, h, template: 'blank', paper: 'white', bg: { type: 'image', asset }, strokes: [], texts: [], images: [] }] };
  }
  if (kind === 'docx' || kind === 'text' || kind === 'html') {
    let html;
    if (kind === 'docx') {
      await loadScript(new URL('../vendor/mammoth/mammoth.browser.min.js', import.meta.url).href);
      const res = await window.mammoth.convertToHtml({ arrayBuffer: await file.arrayBuffer() });
      html = res.value || '<p>(empty document)</p>';
    } else if (kind === 'html') {
      const doc = new DOMParser().parseFromString(await file.text(), 'text/html');
      doc.querySelectorAll('script,style,link,iframe,object,embed').forEach(n => n.remove());
      doc.querySelectorAll('*').forEach(n => [...n.attributes].forEach(a => { if (a.name.startsWith('on')) n.removeAttribute(a.name); }));
      html = doc.body.innerHTML;
    } else {
      html = `<pre class="plain">${escapeHtml(await file.text())}</pre>`;
    }
    const blob = new Blob([html], { type: 'text/html' });
    const asset = await store.putAsset(blob, { name: title + '.html', type: 'text/html', temp });
    const { n, contentH, text } = await paginateHtml(html);
    const per = Math.ceil(text.length / n);
    const pages = [];
    for (let i = 0; i < n; i++) {
      pages.push({ id: uid('p'), w: 595, h: 842, template: 'blank', paper: 'white', bg: { type: 'html', asset, offset: i * contentH }, ptext: text.slice(i * per, (i + 1) * per).slice(0, 12000), strokes: [], texts: [], images: [] });
    }
    return { title, pages };
  }
  if (kind === 'office') throw new Error(`"${file.name}": PowerPoint, Excel and old .doc files can't be opened directly. Save/export it as PDF first, then drop the PDF in.`);
  throw new Error(`"${file.name}" is not a supported file type.`);
}
