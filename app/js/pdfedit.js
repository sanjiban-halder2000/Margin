// Edit the typed text of a PDF page so the change blends into the page.
//
// How it works
//   • pdf.js tells us, for every run of text, where it sits, its size and which font it uses.
//   • The PDF's own embedded font is registered in the browser while the page renders, so new
//     text is written with the very same font. PDFs usually keep only the letters they use, so a
//     missing letter falls back to the same font family installed on the device (same weight/italic).
//   • The text colour is sampled from the original glyphs, and the area behind the old text is
//     repainted from the surrounding background (solid colour, or a per-row blend for gradients
//     and lines), then the new text is drawn on top.
//   • Edits are stored in page.edits and re-applied whenever the page is drawn, so they stay
//     sharp at every zoom level, can be changed or undone, and are exported into the PDF.
import { getPdf, pdfjs } from './docs.js';

// ---------- text runs of a PDF page ----------
const runCache = new Map(); // "asset|index" -> { doc, promise }
const ready = new Map();    // "asset|index" -> resolved runs, for instant (same-tap) use

/** Runs of a page if they are already loaded (so the edit box can open within the same tap). */
export function peekRuns(asset, index) { return ready.get(asset + '|' + index) || null; }

/** Text runs of a PDF page in page units (scale 1): [{ idx, str, font, x, base, size, w, asc, desc }] */
export async function pageRuns(asset, index) {
  const key = asset + '|' + index;
  const doc = await getPdf(asset);
  const hit = runCache.get(key);
  if (hit && hit.doc === doc) return hit.promise;
  const promise = (async () => {
    const lib = await pdfjs();
    const page = await doc.getPage(index + 1);
    const vp = page.getViewport({ scale: 1 });
    const tc = await page.getTextContent();
    const items = tc.items.map((it, idx) => {
      if (!it.str || !it.str.trim() || !it.transform) return null;
      const m = lib.Util.transform(vp.transform, it.transform);
      const size = Math.hypot(m[2], m[3]);
      if (size < 2 || Math.abs(m[1]) > 0.02 * size || Math.abs(m[2]) > 0.02 * size || m[0] <= 0) return null; // horizontal text only
      const st = tc.styles[it.fontName] || {};
      return {
        idx, str: it.str, font: it.fontName, x: m[4], base: m[5], size, w: it.width,
        asc: Math.min(Math.max(st.ascent || 0.8, 0.6), 0.95),
        desc: Math.min(Math.max(-(st.descent ?? -0.2), 0.1), 0.3),
        generic: st.fontFamily || 'sans-serif',
      };
    });
    if (runCache.size > 30) runCache.delete(runCache.keys().next().value);
    const res = { page, items };
    ready.set(key, res);
    if (ready.size > 30) ready.delete(ready.keys().next().value);
    return res;
  })();
  runCache.set(key, { doc, promise });
  promise.catch(() => runCache.delete(key));
  return promise;
}

/** The text run under a point (page units), or null. */
export function runAt(items, x, y) {
  let best = null, bestArea = Infinity;
  for (const r of items) {
    if (!r) continue;
    const top = r.base - r.asc * r.size, bot = r.base + r.desc * r.size;
    const pad = r.size * 0.15;
    if (x < r.x - pad || x > r.x + r.w + pad || y < top - pad || y > bot + pad) continue;
    const area = (r.w + 1) * (bot - top);
    if (area < bestArea) { best = r; bestArea = area; }
  }
  return best;
}

// ---------- fonts ----------
const GENERIC = { serif: 'serif', 'sans-serif': 'sans-serif', monospace: 'monospace' };
const ALIASES = [
  [/^(helvetica|arial)/i, ['Arial', 'Helvetica', 'Liberation Sans']],
  [/^times/i, ['Times New Roman', 'Times', 'Liberation Serif']],
  [/^courier/i, ['Courier New', 'Courier', 'Liberation Mono']],
  [/^symbol/i, ['Symbol']],
];

/** Describe the font behind a run: its real name, the matching installed fonts, bold / italic. */
export function faceOf(pdfPage, fontName, generic) {
  let name = '';
  try { if (pdfPage.commonObjs.has(fontName)) name = pdfPage.commonObjs.get(fontName)?.name || ''; } catch { /* not loaded */ }
  const base = name.replace(/^[A-Z]{6}\+/, '');
  const [fam0, style = ''] = base.split(/[-,]/);
  const all = base.toLowerCase();
  const bold = /bold|black|heavy|semibold|demi/.test(all);
  const italic = /italic|oblique|-it$|kursiv/.test(all);
  const fam = (fam0 || '').replace(/(PSMT|PS|MT|Std|Pro|LT)$/g, '').replace(/(PSMT|PS|MT)$/g, '');
  const spaced = fam.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').trim();
  let sys = [...new Set([spaced, fam].filter(Boolean))];
  for (const [re, list] of ALIASES) if (re.test(fam)) sys = [...new Set([...list, ...sys])];
  void style;
  return { name: base, sys, generic: GENERIC[generic] || (/serif|times|georgia|garamond|roman|book/i.test(base) ? 'serif' : 'sans-serif'), bold, italic };
}

const glyphCache = new Map();
/** Does the embedded (loaded) font contain this character? */
function hasGlyph(g, fam, ch) {
  const key = fam + '\u0000' + ch;
  let v = glyphCache.get(key);
  if (v === undefined) {
    const save = g.font;
    g.font = `60px "${fam}", "Courier New", monospace`; const a = g.measureText(ch).width;
    g.font = `60px "${fam}", "Times New Roman", serif`; const b = g.measureText(ch).width;
    g.font = `60px "${fam}", Arial, sans-serif`; const c = g.measureText(ch).width;
    g.font = save;
    v = a === b && b === c && a > 0;
    glyphCache.set(key, v);
  }
  return v;
}

const q = s => `"${s.replace(/"/g, '')}"`;
function cssFonts(face, emb, px) {
  const sysList = [...face.sys.map(q), face.generic].join(', ');
  return {
    emb: emb ? `${px}px ${q(emb)}` : null,
    sys: `${face.italic ? 'italic ' : ''}${face.bold ? 'bold ' : ''}${px}px ${sysList}`,
    css: `${emb ? q(emb) + ', ' : ''}${sysList}`,
  };
}

/** Split text into pieces drawn with the embedded font where it has the glyph, else the system font. */
function pieces(g, text, f, embFam) {
  const out = [];
  for (const ch of text) {
    const font = f.emb && hasGlyph(g, embFam, ch) ? f.emb : f.sys;
    const last = out[out.length - 1];
    if (last && last.font === font) last.t += ch; else out.push({ t: ch, font });
  }
  return out;
}
function measure(g, ps) { let w = 0; for (const p of ps) { g.font = p.font; w += g.measureText(p.t).width; } return w; }
function drawPieces(g, ps, x, y, sx) {
  g.save(); g.translate(x, y); g.scale(sx, 1);
  let cx = 0;
  for (const p of ps) { g.font = p.font; g.fillText(p.t, cx, 0); cx += g.measureText(p.t).width; }
  g.restore();
}

// ---------- colours ----------
const hex = (r, g, b) => '#' + [r, g, b].map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
const parseHex = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
const dist = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
function median(vals) { const s = vals.slice().sort((a, b) => a - b); return s[s.length >> 1] ?? 255; }

function ringStats(data, W, H, ring) {
  const rs = [], gs = [], bs = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (x >= ring && x < W - ring && y >= ring && y < H - ring) continue;
    const i = (y * W + x) * 4; rs.push(data[i]); gs.push(data[i + 1]); bs.push(data[i + 2]);
  }
  const med = [median(rs), median(gs), median(bs)];
  let near = 0;
  for (let i = 0; i < rs.length; i++) if (dist([rs[i], gs[i], bs[i]], med) < 30) near++;
  return { med, uniform: near / Math.max(1, rs.length) > 0.92 };
}

/** Sample the text colour and the background colour of a run from the rendered page canvas. */
export function sampleColors(canvas, run, scale) {
  const g = canvas.getContext('2d', { willReadFrequently: true });
  const px = run.size * scale, ring = Math.max(2, Math.round(px * 0.12));
  const x0 = Math.floor(run.x * scale) - ring, x1 = Math.ceil((run.x + run.w) * scale) + ring;
  const y0 = Math.floor(run.base * scale - run.asc * px) - ring, y1 = Math.ceil(run.base * scale + run.desc * px) + ring;
  const W = Math.max(1, x1 - x0), H = Math.max(1, y1 - y0);
  let data;
  try { data = g.getImageData(x0, y0, W, H).data; } catch { return { color: '#111111', bg: '#ffffff' }; }
  const { med } = ringStats(data, W, H, ring);
  const cand = [];
  for (let y = ring; y < H - ring; y++) for (let x = ring; x < W - ring; x++) {
    const i = (y * W + x) * 4; const c = [data[i], data[i + 1], data[i + 2]];
    const d = dist(c, med); if (d > 60) cand.push([d, c]);
  }
  let color = med[0] + med[1] + med[2] > 380 ? [17, 17, 17] : [240, 240, 240];
  if (cand.length) {
    cand.sort((a, b) => b[0] - a[0]);
    const top = cand.slice(0, Math.max(1, Math.ceil(cand.length * 0.1)));
    color = [0, 1, 2].map(k => top.reduce((s, [, c]) => s + c[k], 0) / top.length);
  }
  return { color: hex(...color), bg: hex(...med) };
}

/** Repaint a rectangle from the background around it (handles flat colours, gradients and rules). */
function fillBackground(g, x0, y0, x1, y1, textRgb) {
  const ring = 2;
  const W = x1 - x0 + ring * 2, H = y1 - y0 + ring * 2;
  if (W <= ring * 2 || H <= ring * 2) return;
  let img;
  try { img = g.getImageData(x0 - ring, y0 - ring, W, H); } catch { g.fillStyle = '#fff'; g.fillRect(x0, y0, x1 - x0, y1 - y0); return; }
  const d = img.data;
  const { med, uniform } = ringStats(d, W, H, ring);
  // Uniform surroundings, or a removed area (no text colour): one flat fill in the main surrounding colour.
  if (uniform || !textRgb) { g.fillStyle = hex(...med); g.fillRect(x0, y0, x1 - x0, y1 - y0); return; }
  const at = (x, y) => { const i = (y * W + x) * 4; return [d[i], d[i + 1], d[i + 2]]; };
  const clean = c => (textRgb && dist(c, textRgb) < dist(c, med) ? med : c);
  for (let y = ring; y < H - ring; y++) {
    const L = clean(at(0, y)), R = clean(at(W - 1, y));
    for (let x = ring; x < W - ring; x++) {
      const t = (x - ring) / Math.max(1, W - ring * 2 - 1), i = (y * W + x) * 4;
      d[i] = L[0] + (R[0] - L[0]) * t; d[i + 1] = L[1] + (R[1] - L[1]) * t; d[i + 2] = L[2] + (R[2] - L[2]) * t; d[i + 3] = 255;
    }
  }
  g.putImageData(img, x0 - ring, y0 - ring);
}

// ---------- drawing edits ----------
function fontFor(items, e) {
  const r = items[e.idx];
  if (r && r.str === e.orig) return r.font;
  let best = null, bd = Infinity;
  for (const it of items) {
    if (!it || it.str !== e.orig) continue;
    const dd = Math.abs(it.x - e.x) + Math.abs(it.base - e.base);
    if (dd < bd) { bd = dd; best = it; }
  }
  return best && bd < 4 ? best.font : null;
}

/** Draw one edit onto a canvas that already shows the PDF page at `scale`. Returns the touched box (canvas px). */
export function drawEdit(g, e, embFam, scale) {
  const px = e.size * scale;
  const f = cssFonts(e.face, embFam, px);
  const X = e.x * scale, B = e.base * scale, W = e.w * scale;
  const orig = e.orig, text = e.text;
  let p = 0;
  while (p < orig.length && p < text.length && orig[p] === text[p]) p++;
  let s = 0;
  while (s < orig.length - p && s < text.length - p && orig[orig.length - 1 - s] === text[text.length - 1 - s]) s++;
  const mo = measure(g, pieces(g, orig, f, embFam));
  const ratio = mo > 0 ? Math.min(1.6, Math.max(0.6, W / mo)) : 1;
  const xAt = k => X + measure(g, pieces(g, orig.slice(0, k), f, embFam)) * ratio;
  const top = Math.floor(B - e.asc * px - px * 0.04), bot = Math.ceil(B + e.desc * px + px * 0.04);
  const edge = Math.max(1, px * 0.02);
  const startX = p ? xAt(p) : X;
  const oldMidEnd = xAt(orig.length - s);
  const newMid = text.slice(p, text.length - s);
  const newMidW = measure(g, pieces(g, newMid, f, embFam)) * ratio;
  const textRgb = parseHex(e.color);
  let box;
  if (s > 0 && Math.abs(newMidW - (oldMidEnd - startX)) < px * 0.18 && newMid.length) {
    // Same width (e.g. one number for another): replace just the changed letters.
    const l = Math.floor(startX - (p ? edge * 0.5 : edge)), r = Math.ceil(oldMidEnd + edge * 0.5);
    fillBackground(g, l, top, r, bot, textRgb);
    g.fillStyle = e.color;
    drawPieces(g, pieces(g, newMid, f, embFam), startX, B, ratio * ((oldMidEnd - startX) / (newMidW || 1)));
    box = [l, top, r, bot];
  } else {
    // Different length: repaint from the first changed letter to the end of the run.
    const tail = text.slice(p);
    const l = Math.floor(startX - (p ? edge * 0.5 : edge)), r = Math.ceil(X + W + edge);
    fillBackground(g, l, top, r, bot, textRgb);
    g.fillStyle = e.color;
    if (tail) drawPieces(g, pieces(g, tail, f, embFam), startX, B, ratio);
    box = [l, top, Math.max(r, Math.ceil(startX + measure(g, pieces(g, tail, f, embFam)) * ratio)), bot];
  }
  return box;
}

/** Apply all text edits of a PDF page onto a canvas showing that page at `scale`. */
/** Remove a rectangular section: repaint it from the background around it. */
export function drawArea(g, e, scale) {
  const x0 = Math.floor(e.x * scale), y0 = Math.floor(e.y * scale);
  const x1 = Math.ceil((e.x + e.w) * scale), y1 = Math.ceil((e.y + e.h) * scale);
  if (e.fill && e.fill !== 'auto') { g.fillStyle = e.fill; g.fillRect(x0, y0, x1 - x0, y1 - y0); }
  else fillBackground(g, x0, y0, x1, y1, null);
  return [x0, y0, x1, y1];
}

/** Apply all edits of a PDF page (changed text and removed areas) onto a canvas showing it at `scale`. */
export async function drawEdits(g, page, scale, { only } = {}) {
  if (!page.edits?.length || page.bg?.type !== 'pdf') return [];
  const needRuns = page.edits.some(e => e.type !== 'area' && (!only || only === 'text'));
  const items = needRuns ? (await pageRuns(page.bg.asset, page.bg.index)).items : [];
  const boxes = [];
  for (const e of page.edits) {
    const isArea = e.type === 'area';
    if (only && only !== (isArea ? 'area' : 'text')) continue;
    try { boxes.push({ e, box: isArea ? drawArea(g, e, scale) : drawEdit(g, e, fontFor(items, e), scale) }); } catch (err) { console.warn('pdf edit', err); }
  }
  return boxes;
}

/** CSS font-family list for the live edit box. */
export function cssFamily(face, emb) { return cssFonts(face, emb, 10).css; }
