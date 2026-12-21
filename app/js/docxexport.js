// PDF → Word (.docx) that keeps the page looking the same.
//
// Each page becomes one Word page of the same size:
//   • Background: the PDF page drawn WITHOUT its text, so tables, cell colours, lines, shapes
//     and pictures are exactly as in the PDF (a picture placed behind the text).
//   • Text: every line of the PDF becomes a real, editable Word text box at the same position,
//     in the same font, size, colour, bold/italic, squeezed or stretched to the same width.
// Text edits and removed areas made in Margin are included. No library needed: the .docx
// (a zip of XML files) is written here.
import * as ink from './ink.js';
import { getPdf, getBitmap } from './docs.js';
import { pageRuns, faceOf, sampleColors, drawEdits } from './pdfedit.js';
import { PageList } from './pageview.js';

const EMU = 12700;          // per point
const TW = 20;              // twips per point
const BG_SCALE = 2.5;       // background picture resolution (180 dpi)

// ---------- tiny zip writer (stored, no compression needed: pictures are already compressed) ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(buf) { let c = 0xFFFFFFFF; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }

async function deflate(data) {
  if (typeof CompressionStream === 'undefined') return null;
  try {
    const cs = new CompressionStream('deflate-raw');
    const out = new Response(new Blob([data]).stream().pipeThrough(cs)).arrayBuffer();
    return new Uint8Array(await out);
  } catch { return null; }
}

async function zip(files) { // files: [{ name, data: Uint8Array, compress }]
  const enc = new TextEncoder();
  const parts = [], central = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const crc = crc32(f.data);
    let body = f.data, method = 0;
    if (f.compress) { const z = await deflate(f.data); if (z && z.length < f.data.length) { body = z; method = 8; } }
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, method, true);
    lh.setUint16(10, 0, true); lh.setUint16(12, 0x21, true); lh.setUint32(14, crc, true);
    lh.setUint32(18, body.length, true); lh.setUint32(22, f.data.length, true); lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
    parts.push(new Uint8Array(lh.buffer), name, body);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true); ch.setUint16(10, method, true);
    ch.setUint16(12, 0, true); ch.setUint16(14, 0x21, true); ch.setUint32(16, crc, true); ch.setUint32(20, body.length, true); ch.setUint32(24, f.data.length, true);
    ch.setUint16(28, name.length, true); ch.setUint32(42, offset, true);
    central.push(new Uint8Array(ch.buffer), name);
    offset += 30 + name.length + body.length;
  }
  const csize = central.reduce((s, p) => s + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, csize, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
}

// ---------- page pictures ----------
/** A canvas context that ignores text drawing, so pdf.js paints only graphics. */
function withoutText(ctx) {
  return new Proxy(ctx, {
    get(t, p) {
      if (p === 'fillText' || p === 'strokeText') return () => {};
      const v = Reflect.get(t, p);
      return typeof v === 'function' ? v.bind(t) : v;
    },
    set(t, p, v) { return Reflect.set(t, p, v); },
  });
}

function newCanvas(page, scale) {
  const cv = document.createElement('canvas');
  cv.width = Math.round(page.w * scale); cv.height = Math.round(page.h * scale);
  const g = cv.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#fff'; g.fillRect(0, 0, cv.width, cv.height);
  return [cv, g];
}

async function drawOverlays(g, page, scale) {
  for (const im of page.images || []) {
    try { g.drawImage(await getBitmap(im.asset), im.x * scale, im.y * scale, im.w * scale, im.h * scale); } catch { /* skip */ }
  }
  ink.drawStrokes(g, page.strokes || [], scale);
}

const toPng = cv => new Promise(r => cv.toBlob(b => b.arrayBuffer().then(a => r(new Uint8Array(a))), 'image/png'));

// ---------- XML helpers ----------
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  // strip characters XML 1.0 does not allow
  // eslint-disable-next-line no-control-regex
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '');
const GENERIC_FONT = { serif: 'Times New Roman', 'sans-serif': 'Arial', monospace: 'Courier New' };

let docPrId = 1;
function anchor({ x, y, w, h, z, behind = false, inner }) {
  const id = docPrId++;
  return `<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${z}" behindDoc="${behind ? 1 : 0}" locked="0" layoutInCell="1" allowOverlap="1">`
    + `<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>${Math.round(x * EMU)}</wp:posOffset></wp:positionH>`
    + `<wp:positionV relativeFrom="page"><wp:posOffset>${Math.round(y * EMU)}</wp:posOffset></wp:positionV>`
    + `<wp:extent cx="${Math.max(1, Math.round(w * EMU))}" cy="${Math.max(1, Math.round(h * EMU))}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/>`
    + `<wp:docPr id="${id}" name="${behind ? 'Page' : 'Text'} ${id}"/><wp:cNvGraphicFramePr/>${inner(id)}</wp:anchor></w:drawing></w:r>`;
}

function pictureXml(rid, w, h) {
  return anchor({
    x: 0, y: 0, w, h, z: 1, behind: true,
    inner: id => `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">`
      + `<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${id}" name="page${id}.png"/><pic:cNvPicPr/></pic:nvPicPr>`
      + `<pic:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>`
      + `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${Math.round(w * EMU)}" cy="${Math.round(h * EMU)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic>`,
  });
}

function textBoxXml(t, z) {
  const lineTw = Math.max(1, Math.round(t.lh * TW));
  const rPr = `<w:rPr><w:rFonts w:ascii="${esc(t.font)}" w:hAnsi="${esc(t.font)}" w:cs="${esc(t.font)}" w:eastAsia="${esc(t.font)}"/>`
    + (t.bold ? '<w:b/><w:bCs/>' : '') + (t.italic ? '<w:i/><w:iCs/>' : '')
    + `<w:color w:val="${t.color.replace('#', '').toUpperCase()}"/>`
    + (t.scale !== 100 ? `<w:w w:val="${t.scale}"/>` : '')
    + `<w:sz w:val="${t.half}"/><w:szCs w:val="${t.half}"/></w:rPr>`;
  return anchor({
    x: t.x, y: t.y, w: t.w, h: t.lh, z,
    inner: () => `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">`
      + `<wps:wsp><wps:cNvSpPr txBox="1"/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${Math.round(t.w * EMU)}" cy="${Math.round(t.lh * EMU)}"/></a:xfrm>`
      + `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></wps:spPr>`
      + `<wps:txbx><w:txbxContent><w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="${lineTw}" w:lineRule="exact"/><w:ind w:left="0" w:right="0"/></w:pPr>`
      + `<w:r>${rPr}<w:t xml:space="preserve">${esc(t.text)}</w:t></w:r></w:p></w:txbxContent></wps:txbx>`
      + `<wps:bodyPr rot="0" vert="horz" wrap="none" lIns="0" tIns="0" rIns="0" bIns="0" anchor="t" anchorCtr="0" upright="1"><a:noAutofit/></wps:bodyPr></wps:wsp></a:graphicData></a:graphic>`,
  });
}

// ---------- measuring, to match each line's width exactly ----------
const mctx = document.createElement('canvas').getContext('2d');
function widthScale(text, font, bold, italic, size, targetW) {
  mctx.font = `${italic ? 'italic ' : ''}${bold ? 'bold ' : ''}100px "${font}"`;
  const w = mctx.measureText(text).width / 100 * size;
  if (!(w > 0) || !(targetW > 0)) return 100;
  const s = Math.round(targetW / w * 100);
  return s >= 75 && s <= 133 ? (Math.abs(s - 100) <= 1 ? 100 : s) : 100;
}

// ---------- one page ----------
async function convertPage(page, media) {
  const texts = [];
  let png;
  if (page.bg?.type === 'pdf') {
    const doc = await getPdf(page.bg.asset);
    const pdfPage = await doc.getPage(page.bg.index + 1);
    const vp = pdfPage.getViewport({ scale: BG_SCALE });
    // 1) Normal render, used to read the colour of each line of text.
    const [full, gFull] = newCanvas(page, BG_SCALE);
    await pdfPage.render({ canvasContext: gFull, viewport: vp }).promise;
    // 2) Graphics only (no text) → the page picture.
    const [bg, gBg] = newCanvas(page, BG_SCALE);
    await pdfPage.render({ canvasContext: withoutText(gBg), viewport: vp }).promise;
    await drawEdits(gBg, page, BG_SCALE, { only: 'area' });
    await drawOverlays(gBg, page, BG_SCALE);
    png = await toPng(bg);

    const { items } = await pageRuns(page.bg.asset, page.bg.index);
    const areas = (page.edits || []).filter(e => e.type === 'area');
    const edited = new Map((page.edits || []).filter(e => e.type !== 'area').map(e => [e.idx + '|' + e.orig, e]));
    for (const r of items) {
      if (!r) continue;
      const top = r.base - r.asc * r.size, lh = (r.asc + r.desc) * r.size;
      const cx = r.x + r.w / 2, cy = top + lh / 2;
      if (areas.some(a => cx >= a.x && cx <= a.x + a.w && cy >= a.y && cy <= a.y + a.h)) continue;
      const e = edited.get(r.idx + '|' + r.str);
      const text = e ? e.text : r.str;
      if (!text) continue;
      const fresh = faceOf(pdfPage, r.font, r.generic); // fonts are loaded now (the page was just drawn)
      const face = fresh.sys.length || !e?.face ? fresh : e.face;
      const font = face.sys[0] || GENERIC_FONT[face.generic] || 'Arial';
      const color = e?.color || sampleColors(full, r, BG_SCALE).color;
      texts.push({ text, x: r.x, y: top, rw: r.w, base: r.base, size: r.size, lh, font, bold: face.bold, italic: face.italic, color, half: Math.max(2, Math.round(r.size * 2)), edited: !!(e && e.text !== e.orig) });
    }
    // PDFs often split one line into many pieces (words, ligatures like "fi"). Join pieces that sit on the
    // same line, in the same font/size/colour, with at most a word gap between them, so the line is one text box.
    const lines = [];
    for (const t of texts.sort((a, b) => a.base - b.base || a.x - b.x)) {
      const p = lines[lines.length - 1];
      const gap = p ? t.x - (p.x + p.rw) : 0;
      if (p && Math.abs(p.base - t.base) < t.size * 0.2 && p.font === t.font && p.bold === t.bold && p.italic === t.italic
        && p.half === t.half && p.color === t.color && gap > -t.size * 0.3 && gap < t.size * 0.6) {
        p.text += (gap > t.size * 0.12 && !p.text.endsWith(' ') && !t.text.startsWith(' ') ? ' ' : '') + t.text;
        p.rw = t.x + t.rw - p.x; p.edited ||= t.edited;
      } else lines.push(t);
    }
    texts.length = 0;
    for (const t of lines) {
      t.scale = t.edited ? 100 : widthScale(t.text, t.font, t.bold, t.italic, t.size, t.rw);
      t.w = Math.max(t.rw * 1.15 + t.size, 4);
      texts.push(t);
    }
    full.width = full.height = 0;
  } else {
    // Notebook / Word / image pages: the page as one picture.
    const cv = await PageList.renderPageImage(page, BG_SCALE);
    png = await toPng(cv);
  }
  // Typed text boxes added in Margin.
  for (const t of page.texts || []) {
    for (const [i, line] of String(t.text).split('\n').entries()) {
      texts.push({ text: line, x: t.x, y: t.y + i * t.size * 1.35, w: Math.max(40, page.w - t.x - 12), lh: t.size * 1.35, font: 'Segoe UI', bold: false, italic: false, color: t.c || '#111111', half: Math.round(t.size * 2), scale: 100 });
    }
  }
  const n = media.length + 1;
  media.push({ name: `word/media/page${n}.png`, data: png, rid: `rIdImg${n}` });
  return { rid: `rIdImg${n}`, texts };
}

/** Convert pages to a .docx Blob. onProgress(done, total) */
export async function exportDocx(pages, onProgress) {
  docPrId = 1;
  const media = [];
  const body = [];
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    const { rid, texts } = await convertPage(p, media);
    let z = 10;
    const runs = pictureXml(rid, p.w, p.h) + texts.map(t => textBoxXml(t, z++)).join('');
    const sect = `<w:sectPr><w:pgSz w:w="${Math.round(p.w * TW)}" w:h="${Math.round(p.h * TW)}"${p.w > p.h ? ' w:orient="landscape"' : ''}/>`
      + `<w:pgMar w:top="0" w:right="0" w:bottom="0" w:left="0" w:header="0" w:footer="0" w:gutter="0"/></w:sectPr>`;
    const last = i === pages.length - 1;
    // One paragraph holds everything on the page; each page is its own section (its own page size).
    body.push(`<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/>${last ? '' : sect}</w:pPr>${runs}</w:p>`);
    if (last) body.push(sect);
    onProgress?.(i + 1, pages.length);
    await new Promise(r => setTimeout(r));
  }

  const document = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
    + ' xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
    + ' xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"'
    + ' xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="wps">'
    + `<w:body>${body.join('')}</w:body></w:document>`;
  const styles = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults>'
    + '<w:rPrDefault><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial" w:eastAsia="Arial"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-US"/></w:rPr></w:rPrDefault>'
    + '<w:pPrDefault><w:pPr><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>'
    + '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style></w:styles>';
  const settings = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>';
  const types = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'
    + '<Default Extension="png" ContentType="image/png"/>'
    + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
    + '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
    + '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/></Types>';
  const rootRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>';
  const docRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
    + '<Relationship Id="rIdSettings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>'
    + media.map(m => `<Relationship Id="${m.rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="${m.name.replace('word/', '')}"/>`).join('')
    + '</Relationships>';
  const enc = new TextEncoder();
  const xml = (name, s) => ({ name, data: enc.encode(s), compress: true });
  return zip([
    xml('[Content_Types].xml', types), xml('_rels/.rels', rootRels),
    xml('word/document.xml', document), xml('word/styles.xml', styles), xml('word/settings.xml', settings),
    xml('word/_rels/document.xml.rels', docRels),
    ...media.map(m => ({ name: m.name, data: m.data, compress: false })),
  ]);
}
