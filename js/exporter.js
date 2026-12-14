// Export pages (with handwriting, typed text and images) to a real PDF using pdf-lib.
// Original PDF pages are copied as-is (text stays selectable) and ink is added as vectors.
import { loadScript, downloadBlob, isTouchDevice } from './util.js';
import * as store from './store.js';
import * as ink from './ink.js';
import { renderPdfInto, getBitmap, drawHtmlPage } from './docs.js';
import { drawEdits } from './pdfedit.js';

const hexToRgb = (hex, rgb) => {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(hex || '#000000') || [0, '00', '00', '00'];
  return rgb(parseInt(m[1], 16) / 255, parseInt(m[2], 16) / 255, parseInt(m[3], 16) / 255);
};

function svgPathOf(s) {
  const p = s.p, n = p.length / 3;
  if (n < 2) return null;
  let d = `M${p[0]} ${p[1]}`;
  if (n === 2) return d + ` L${p[3]} ${p[4]}`;
  for (let i = 1; i < n - 1; i++) {
    const cx = p[i * 3], cy = p[i * 3 + 1];
    const mx = (cx + p[(i + 1) * 3]) / 2, my = (cy + p[(i + 1) * 3 + 1]) / 2;
    d += ` Q${cx} ${cy} ${mx.toFixed(1)} ${my.toFixed(1)}`;
  }
  return d + ` L${p[(n - 1) * 3]} ${p[(n - 1) * 3 + 1]}`;
}

async function backgroundCanvas(page, scale) {
  const cv = document.createElement('canvas');
  cv.width = Math.round(page.w * scale); cv.height = Math.round(page.h * scale);
  const g = cv.getContext('2d');
  ink.drawTemplate(g, page, scale);
  const bg = page.bg;
  if (bg?.type === 'image') g.drawImage(await getBitmap(bg.asset), 0, 0, cv.width, cv.height);
  if (bg?.type === 'pdf') { await renderPdfInto(g, bg.asset, bg.index, scale).promise; await drawEdits(g, page, scale); }
  if (bg?.type === 'html') await drawHtmlPage(g, page, scale);
  return cv;
}

const winAnsi = s => String(s).replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/…/g, '...').replace(/[^\x20-\x7E\xA0-\xFF\n]/g, '?');

export async function exportPdf(pages, onProgress) {
  await loadScript(new URL('../vendor/pdf-lib/pdf-lib.min.js', import.meta.url).href);
  const { PDFDocument, rgb, StandardFonts, LineCapStyle, BlendMode, degrees } = window.PDFLib;
  void degrees;
  const out = await PDFDocument.create();
  out.setProducer('Margin notes');
  out.setCreator('Margin notes');
  const font = await out.embedFont(StandardFonts.Helvetica);
  const sources = new Map();

  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    let pg = null, ox = 0, oy = 0, k = 1, H = p.h, copied = false;
    if (p.bg?.type === 'pdf') {
      try {
        if (!sources.has(p.bg.asset)) {
          const bytes = await (await store.getAssetBlob(p.bg.asset)).arrayBuffer();
          sources.set(p.bg.asset, await PDFDocument.load(bytes, { ignoreEncryption: true }));
        }
        const src = sources.get(p.bg.asset);
        const srcPage = src.getPage(p.bg.index);
        const rot = ((srcPage.getRotation().angle % 360) + 360) % 360;
        if (rot === 0) {
          const [srcCopy] = await out.copyPages(src, [p.bg.index]);
          pg = out.addPage(srcCopy);
          copied = true;
          const box = pg.getCropBox();
          ox = box.x; k = box.width / p.w; oy = box.y; H = box.height;
        }
      } catch (e) { console.warn('copy pdf page failed, rasterizing', e); pg = null; copied = false; }
    }
    if (!pg) {
      pg = out.addPage([p.w, p.h]);
      const isPlainWhite = !p.bg && (p.template === 'blank') && (p.paper === 'white' || !p.paper);
      if (!isPlainWhite) {
        const cv = await backgroundCanvas(p, p.bg ? 2 : 1.5);
        const jpg = await out.embedJpg(await (await new Promise(r => cv.toBlob(r, 'image/jpeg', 0.85))).arrayBuffer());
        pg.drawImage(jpg, { x: 0, y: 0, width: p.w, height: p.h });
      }
    }
    const top = oy + H;

    // Edited PDF text: lay sharp patches over the original page (the rest stays real, selectable text).
    if (copied && p.edits?.length) {
      try {
        const S = p.w * p.h * 16 < 14e6 ? 4 : 3;
        const cv = document.createElement('canvas');
        cv.width = Math.round(p.w * S); cv.height = Math.round(p.h * S);
        const g = cv.getContext('2d', { willReadFrequently: true });
        g.fillStyle = '#fff'; g.fillRect(0, 0, cv.width, cv.height);
        await renderPdfInto(g, p.bg.asset, p.bg.index, S).promise;
        for (const { box } of await drawEdits(g, p, S)) {
          const [x0, y0, x1, y1] = [Math.max(0, box[0]), Math.max(0, box[1]), Math.min(cv.width, box[2]), Math.min(cv.height, box[3])];
          if (x1 <= x0 || y1 <= y0) continue;
          const patch = document.createElement('canvas');
          patch.width = x1 - x0; patch.height = y1 - y0;
          patch.getContext('2d').drawImage(cv, x0, y0, patch.width, patch.height, 0, 0, patch.width, patch.height);
          const png = await out.embedPng(await (await new Promise(r => patch.toBlob(r, 'image/png'))).arrayBuffer());
          pg.drawImage(png, { x: ox + (x0 / S) * k, y: top - (y1 / S) * k, width: (patch.width / S) * k, height: (patch.height / S) * k });
        }
        cv.width = cv.height = 0;
      } catch (e) { console.warn('pdf text edits export', e); }
    }

    // inserted images
    for (const im of p.images || []) {
      try {
        const blob = await store.getAssetBlob(im.asset);
        let emb;
        if (blob.type === 'image/png') emb = await out.embedPng(await blob.arrayBuffer());
        else if (blob.type === 'image/jpeg') emb = await out.embedJpg(await blob.arrayBuffer());
        else {
          const bmp = await getBitmap(im.asset);
          const c = document.createElement('canvas'); c.width = bmp.naturalWidth; c.height = bmp.naturalHeight;
          c.getContext('2d').drawImage(bmp, 0, 0);
          emb = await out.embedPng(await (await new Promise(r => c.toBlob(r, 'image/png'))).arrayBuffer());
        }
        pg.drawImage(emb, { x: ox + im.x * k, y: top - (im.y + im.h) * k, width: im.w * k, height: im.h * k });
      } catch (e) { console.warn('image export', e); }
    }

    // ink (highlighters first)
    const ordered = [...p.strokes.filter(s => s.t === 'hl'), ...p.strokes.filter(s => s.t !== 'hl')];
    for (const s of ordered) {
      const color = hexToRgb(s.c, rgb);
      let avgP = 0; for (let j = 2; j < s.p.length; j += 3) avgP += s.p[j]; avgP /= (s.p.length / 3) || 1;
      const width = s.t === 'pen' ? s.w * (0.35 + 1.3 * avgP) : s.w;
      const d = svgPathOf(s);
      const opts = { x: ox, y: top, scale: k, borderColor: color, borderWidth: width, borderLineCap: LineCapStyle.Round };
      if (s.t === 'hl') { opts.borderOpacity = 0.38; if (BlendMode) opts.blendMode = BlendMode.Multiply; }
      if (d) pg.drawSvgPath(d, opts);
      else pg.drawCircle({ x: ox + s.p[0] * k, y: top - s.p[1] * k, size: width * k / 2, color, opacity: s.t === 'hl' ? 0.38 : 1 });
    }

    // typed text
    for (const t of p.texts || []) {
      const size = t.size * k, lh = t.size * 1.35 * k;
      const maxW = (p.w - t.x - 12) * k;
      let y = top - (t.y + t.size * 1.02) * k;
      for (const para of winAnsi(t.text).split('\n')) {
        let line = '';
        const flush = () => { pg.drawText(line, { x: ox + t.x * k, y, size, font, color: hexToRgb(t.c, rgb) }); y -= lh; };
        for (const word of para.split(' ')) {
          const test = line ? line + ' ' + word : word;
          if (font.widthOfTextAtSize(test, size) > maxW && line) { flush(); line = word; } else line = test;
        }
        flush();
      }
    }
    onProgress?.(i + 1, pages.length);
    if (i % 10 === 9) await new Promise(r => setTimeout(r));
  }
  const bytes = await out.save();
  return new Blob([bytes], { type: 'application/pdf' });
}

export async function shareOrDownload(blob, filename) {
  const file = new File([blob], filename, { type: blob.type });
  if (isTouchDevice() && navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: filename }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  downloadBlob(blob, filename);
}
