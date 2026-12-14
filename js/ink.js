// Stroke model, rendering and geometry.
// A stroke: { id, t: 'pen'|'ball'|'hl', c: color, w: width (page units), p: [x,y,pressure, x,y,pressure, ...], rec?: {id, t} }
import { PAPERS } from './store.js';

const bboxCache = new WeakMap();

export function strokeBBox(s) {
  let b = bboxCache.get(s);
  if (b) return b;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const p = s.p;
  for (let i = 0; i < p.length; i += 3) {
    if (p[i] < x0) x0 = p[i]; if (p[i] > x1) x1 = p[i];
    if (p[i + 1] < y0) y0 = p[i + 1]; if (p[i + 1] > y1) y1 = p[i + 1];
  }
  const pad = s.w;
  b = { x0: x0 - pad, y0: y0 - pad, x1: x1 + pad, y1: y1 + pad };
  bboxCache.set(s, b);
  return b;
}

const widthFactor = p => 0.35 + 1.3 * p; // pressure 0.5 => ~1.0

export function drawStroke(ctx, s, scale, alpha = 1) {
  const p = s.p;
  const n = p.length / 3;
  if (!n) return;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = ctx.fillStyle = s.c;
  if (s.t === 'hl') {
    ctx.globalAlpha = 0.38 * alpha;
    ctx.globalCompositeOperation = 'multiply';
    ctx.lineWidth = s.w * scale;
    tracePath(ctx, p, scale);
    if (n === 1) ctx.lineTo(p[0] * scale + 0.1, p[1] * scale);
    ctx.stroke();
  } else if (s.t === 'ball' || n < 3) {
    ctx.globalAlpha = alpha;
    ctx.lineWidth = s.w * scale * (s.t === 'ball' ? 1 : widthFactor(p[2]));
    if (n === 1) {
      ctx.beginPath();
      ctx.arc(p[0] * scale, p[1] * scale, ctx.lineWidth / 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      tracePath(ctx, p, scale);
      ctx.stroke();
    }
  } else {
    // Variable width "fountain pen": one short quadratic segment per point.
    ctx.globalAlpha = alpha;
    let px = p[0] * scale, py = p[1] * scale;
    for (let i = 1; i < n - 1; i++) {
      const cx = p[i * 3] * scale, cy = p[i * 3 + 1] * scale;
      const mx = (cx + p[(i + 1) * 3] * scale) / 2, my = (cy + p[(i + 1) * 3 + 1] * scale) / 2;
      ctx.lineWidth = Math.max(0.6, s.w * scale * widthFactor(p[i * 3 + 2]));
      ctx.beginPath();
      ctx.moveTo(px, py);
      ctx.quadraticCurveTo(cx, cy, mx, my);
      ctx.stroke();
      px = mx; py = my;
    }
    const li = (n - 1) * 3;
    ctx.lineWidth = Math.max(0.6, s.w * scale * widthFactor(p[li + 2]));
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.lineTo(p[li] * scale, p[li + 1] * scale);
    ctx.stroke();
  }
  ctx.restore();
}

function tracePath(ctx, p, scale) {
  const n = p.length / 3;
  ctx.beginPath();
  ctx.moveTo(p[0] * scale, p[1] * scale);
  if (n === 2) { ctx.lineTo(p[3] * scale, p[4] * scale); return; }
  for (let i = 1; i < n - 1; i++) {
    const cx = p[i * 3] * scale, cy = p[i * 3 + 1] * scale;
    const mx = (cx + p[(i + 1) * 3] * scale) / 2, my = (cy + p[(i + 1) * 3 + 1] * scale) / 2;
    ctx.quadraticCurveTo(cx, cy, mx, my);
  }
  const li = (n - 1) * 3;
  ctx.lineTo(p[li] * scale, p[li + 1] * scale);
}

/** Draw all strokes of a page (highlighters first so ink stays crisp on top). */
export function drawStrokes(ctx, strokes, scale, { dim } = {}) {
  for (const s of strokes) if (s.t === 'hl') drawStroke(ctx, s, scale, dim?.(s) ? 0.25 : 1);
  for (const s of strokes) if (s.t !== 'hl') drawStroke(ctx, s, scale, dim?.(s) ? 0.2 : 1);
}

function distToSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  const x = ax + t * dx - px, y = ay + t * dy - py;
  return Math.sqrt(x * x + y * y);
}

export function hitStroke(s, x, y, r) {
  const b = strokeBBox(s);
  if (x < b.x0 - r || x > b.x1 + r || y < b.y0 - r || y > b.y1 + r) return false;
  const p = s.p, lim = r + s.w / 2;
  if (p.length === 3) return Math.hypot(p[0] - x, p[1] - y) <= lim;
  for (let i = 3; i < p.length; i += 3) {
    if (distToSeg(x, y, p[i - 3], p[i - 2], p[i], p[i + 1]) <= lim) return true;
  }
  return false;
}

export function pointInPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 2; i < poly.length; j = i, i += 2) {
    const xi = poly[i], yi = poly[i + 1], xj = poly[j], yj = poly[j + 1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function strokeInPoly(s, poly) {
  const p = s.p;
  let inside = 0, total = 0;
  const step = Math.max(1, Math.floor(p.length / 3 / 40)) * 3;
  for (let i = 0; i < p.length; i += step) { total++; if (pointInPoly(p[i], p[i + 1], poly)) inside++; }
  return total && inside / total >= 0.5;
}

export function translateStroke(s, dx, dy) {
  const p = s.p.slice();
  for (let i = 0; i < p.length; i += 3) { p[i] = round(p[i] + dx); p[i + 1] = round(p[i + 1] + dy); }
  return { ...s, p };
}
export function scaleStroke(s, ox, oy, k) {
  const p = s.p.slice();
  for (let i = 0; i < p.length; i += 3) { p[i] = round(ox + (p[i] - ox) * k); p[i + 1] = round(oy + (p[i + 1] - oy) * k); }
  return { ...s, p, w: round(s.w * k) };
}
export const round = v => Math.round(v * 10) / 10;

/** Remove nearly-duplicate points to keep notebooks small. */
export function simplify(p, minDist = 0.35) {
  if (p.length <= 6) return p;
  const out = [p[0], p[1], p[2]];
  for (let i = 3; i < p.length - 3; i += 3) {
    const lx = out[out.length - 3], ly = out[out.length - 2];
    if (Math.hypot(p[i] - lx, p[i + 1] - ly) >= minDist) out.push(p[i], p[i + 1], p[i + 2]);
  }
  out.push(p[p.length - 3], p[p.length - 2], p[p.length - 1]);
  return out.map((v, i) => (i % 3 === 2 ? Math.round(v * 100) / 100 : round(v)));
}

// ---------- paper templates ----------
export function drawTemplate(ctx, page, scale) {
  const W = page.w * scale, H = page.h * scale;
  const paper = PAPERS[page.paper] || PAPERS.white;
  const dark = page.paper === 'dark';
  ctx.fillStyle = paper;
  ctx.fillRect(0, 0, W, H);
  if (page.bg) return; // documents provide their own background
  const line = dark ? 'rgba(255,255,255,0.16)' : 'rgba(80,110,160,0.22)';
  const accent = dark ? 'rgba(255,120,120,0.35)' : 'rgba(230,90,90,0.45)';
  ctx.lineWidth = Math.max(1, 0.6 * scale);
  ctx.strokeStyle = line;
  const t = page.template;
  if (t === 'lined' || t === 'cornell') {
    const gap = 28, top = 72;
    ctx.beginPath();
    const right = t === 'cornell' ? page.w : page.w;
    const bottom = t === 'cornell' ? page.h - 150 : page.h - 30;
    for (let y = top; y < bottom; y += gap) { ctx.moveTo(0, y * scale); ctx.lineTo(right * scale, y * scale); }
    ctx.stroke();
    ctx.strokeStyle = accent;
    ctx.beginPath();
    const mx = t === 'cornell' ? 170 : 64;
    ctx.moveTo(mx * scale, 0); ctx.lineTo(mx * scale, (t === 'cornell' ? page.h - 150 : page.h) * scale);
    if (t === 'cornell') { ctx.moveTo(0, (page.h - 150) * scale); ctx.lineTo(page.w * scale, (page.h - 150) * scale); }
    ctx.stroke();
    if (t === 'cornell') {
      ctx.fillStyle = dark ? 'rgba(255,255,255,0.35)' : 'rgba(80,110,160,0.55)';
      ctx.font = `${9 * scale}px system-ui, sans-serif`;
      ctx.fillText('CUES', 12 * scale, 62 * scale);
      ctx.fillText('NOTES', 182 * scale, 62 * scale);
      ctx.fillText('SUMMARY', 12 * scale, (page.h - 134) * scale);
    }
  } else if (t === 'grid') {
    const gap = 20;
    ctx.beginPath();
    for (let x = gap; x < page.w; x += gap) { ctx.moveTo(x * scale, 0); ctx.lineTo(x * scale, H); }
    for (let y = gap; y < page.h; y += gap) { ctx.moveTo(0, y * scale); ctx.lineTo(W, y * scale); }
    ctx.stroke();
  } else if (t === 'dotted') {
    const gap = 20, r = Math.max(0.8, 0.9 * scale);
    ctx.fillStyle = dark ? 'rgba(255,255,255,0.3)' : 'rgba(80,110,160,0.45)';
    for (let x = gap; x < page.w; x += gap)
      for (let y = gap; y < page.h; y += gap) { ctx.beginPath(); ctx.arc(x * scale, y * scale, r, 0, 6.283); ctx.fill(); }
  } else if (t === 'music') {
    ctx.beginPath();
    for (let y = 70; y + 32 < page.h - 30; y += 70)
      for (let k = 0; k < 5; k++) { const yy = (y + k * 8) * scale; ctx.moveTo(40 * scale, yy); ctx.lineTo((page.w - 40) * scale, yy); }
    ctx.stroke();
  }
}
