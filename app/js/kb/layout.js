// Margin Board — automatic layouts. Pure functions: they get rectangles and arrows and return new
// positions ({ id: {x, y} }); the board applies them as one undoable step.
//   mindMap  — a tree that grows from one card along its arrows (right, both sides, or down)
//   tidy     — a neat grid, keeping the rough reading order
//   spaceOut — pushes overlapping things apart, moving them as little as possible
//   align / distribute — line things up
const HGAP = 90, VGAP = 28, GRID_GAP = 36, PAD = 28;

/** rects: Map id -> {x,y,w,h}; edges: [{from,to}]. Returns Map id -> {x,y}, or null if the root has no arrows. */
export function mindMap(rootId, rects, edges, { dir = 'right' } = {}) {
  const nb = new Map();
  for (const e of edges) {
    if (!rects.has(e.from) || !rects.has(e.to) || e.from === e.to) continue;
    if (!nb.has(e.from)) nb.set(e.from, []); if (!nb.has(e.to)) nb.set(e.to, []);
    nb.get(e.from).push(e.to); nb.get(e.to).push(e.from);
  }
  if (!nb.get(rootId)?.length) return null;
  // spanning tree by breadth-first search; children keep their current top-to-bottom (or left-to-right) order
  const kids = new Map(), seen = new Set([rootId]), queue = [rootId];
  while (queue.length) {
    const id = queue.shift();
    const list = [...new Set(nb.get(id) || [])].filter(k => !seen.has(k));
    list.forEach(k => seen.add(k));
    list.sort((a, b) => (dir === 'down' ? rects.get(a).x - rects.get(b).x : rects.get(a).y - rects.get(b).y));
    kids.set(id, list);
    queue.push(...list);
  }
  const out = new Map();
  const root = rects.get(rootId);
  out.set(rootId, { x: root.x, y: root.y });

  if (dir === 'down') {
    const span = memo(id => Math.max(rects.get(id).w, sum(kids.get(id).map(span)) + GRID_GAP * Math.max(0, kids.get(id).length - 1)));
    const place = (id, left, top) => {
      const r = rects.get(id), s = span(id);
      out.set(id, { x: Math.round(left + (s - r.w) / 2), y: Math.round(top) });
      const ks = kids.get(id);
      const total = sum(ks.map(span)) + GRID_GAP * Math.max(0, ks.length - 1);
      let x = left + (s - total) / 2;
      for (const k of ks) { place(k, x, top + r.h + HGAP * 0.8); x += span(k) + GRID_GAP; }
    };
    const s = span(rootId);
    place(rootId, root.x + root.w / 2 - s / 2, root.y);
    return out;
  }

  const span = memo(id => Math.max(rects.get(id).h, sum(kids.get(id).map(span)) + VGAP * Math.max(0, kids.get(id).length - 1)));
  // side: +1 grows to the right, -1 to the left
  const place = (id, edgeX, top, side) => {
    const r = rects.get(id), s = span(id);
    const x = side > 0 ? edgeX : edgeX - r.w;
    out.set(id, { x: Math.round(x), y: Math.round(top + (s - r.h) / 2) });
    placeKids(kids.get(id), side > 0 ? x + r.w + HGAP : x - HGAP, top + s / 2, side);
  };
  const placeKids = (ks, edgeX, midY, side) => {
    const total = sum(ks.map(span)) + VGAP * Math.max(0, ks.length - 1);
    let y = midY - total / 2;
    for (const k of ks) { place(k, edgeX, y, side); y += span(k) + VGAP; }
  };
  const top = kids.get(rootId);
  const mid = root.y + root.h / 2;
  if (dir === 'both' && top.length > 1) {
    // split the branches so both sides are about as tall; branches already left of the root prefer the left
    const right = [], left = [];
    let hr = 0, hl = 0;
    const order = [...top].sort((a, b) => span(b) - span(a));
    for (const k of order) {
      const wantsLeft = rects.get(k).x + rects.get(k).w / 2 < root.x + root.w / 2;
      if ((wantsLeft && hl <= hr + span(k)) || hl + span(k) <= hr) { left.push(k); hl += span(k) + VGAP; } else { right.push(k); hr += span(k) + VGAP; }
    }
    const byY = (a, b) => rects.get(a).y - rects.get(b).y;
    placeKids(right.sort(byY), root.x + root.w + HGAP, mid, 1);
    placeKids(left.sort(byY), root.x - HGAP, mid, -1);
  } else placeKids(top, root.x + root.w + HGAP, mid, 1);
  return out;
}

/** A neat grid in reading order. */
export function tidy(ids, rects) {
  if (ids.length < 2) return new Map();
  const list = ids.map(id => ({ id, ...rects.get(id) }));
  const x0 = Math.min(...list.map(r => r.x)), y0 = Math.min(...list.map(r => r.y));
  // reading order: group into rows by vertical position, then left to right
  const avgH = sum(list.map(r => r.h)) / list.length;
  list.sort((a, b) => a.y - b.y);
  const rows = [];
  for (const r of list) {
    const row = rows[rows.length - 1];
    if (row && r.y < row.y + avgH * 0.6) row.items.push(r); else rows.push({ y: r.y, items: [r] });
  }
  const ordered = rows.flatMap(rw => rw.items.sort((a, b) => a.x - b.x));
  const cols = Math.max(1, Math.min(ordered.length, Math.round(Math.sqrt(ordered.length * 1.6))));
  const colW = [], rowH = [];
  ordered.forEach((r, i) => { const c = i % cols, rr = Math.floor(i / cols); colW[c] = Math.max(colW[c] || 0, r.w); rowH[rr] = Math.max(rowH[rr] || 0, r.h); });
  const out = new Map();
  ordered.forEach((r, i) => {
    const c = i % cols, rr = Math.floor(i / cols);
    out.set(r.id, { x: Math.round(x0 + sum(colW.slice(0, c)) + GRID_GAP * c), y: Math.round(y0 + sum(rowH.slice(0, rr)) + GRID_GAP * rr) });
  });
  return out;
}

/** Push overlapping things apart. "fixed" ids never move. */
export function spaceOut(ids, rects, { fixed = new Set(), pad = PAD } = {}) {
  const pos = new Map(ids.map(id => [id, { ...rects.get(id) }]));
  const list = [...pos.entries()];
  for (let iter = 0; iter < 120; iter++) {
    let moved = false;
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const [ia, a] = list[i], [ib, b] = list[j];
        const fa = fixed.has(ia), fb = fixed.has(ib);
        if (fa && fb) continue;
        const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) + pad;
        const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) + pad;
        if (ox <= 0 || oy <= 0) continue;
        moved = true;
        // move along the axis that needs the smaller push
        const acx = a.x + a.w / 2, bcx = b.x + b.w / 2, acy = a.y + a.h / 2, bcy = b.y + b.h / 2;
        const share = fa ? [0, 1] : fb ? [1, 0] : [0.5, 0.5];
        if (ox < oy) {
          const s = acx <= bcx ? 1 : -1;
          a.x -= s * ox * share[0]; b.x += s * ox * share[1];
        } else {
          const s = acy <= bcy ? 1 : -1;
          a.y -= s * oy * share[0]; b.y += s * oy * share[1];
        }
      }
    }
    if (!moved) break;
  }
  const out = new Map();
  for (const [id, r] of pos) { const o = rects.get(id); if (Math.round(r.x) !== o.x || Math.round(r.y) !== o.y) out.set(id, { x: Math.round(r.x), y: Math.round(r.y) }); }
  return out;
}

/** how: left | center | right | top | middle | bottom */
export function align(ids, rects, how) {
  const list = ids.map(id => ({ id, ...rects.get(id) }));
  const out = new Map();
  const x0 = Math.min(...list.map(r => r.x)), x1 = Math.max(...list.map(r => r.x + r.w));
  const y0 = Math.min(...list.map(r => r.y)), y1 = Math.max(...list.map(r => r.y + r.h));
  for (const r of list) {
    const p = { x: r.x, y: r.y };
    if (how === 'left') p.x = x0; else if (how === 'right') p.x = x1 - r.w; else if (how === 'center') p.x = (x0 + x1) / 2 - r.w / 2;
    else if (how === 'top') p.y = y0; else if (how === 'bottom') p.y = y1 - r.h; else if (how === 'middle') p.y = (y0 + y1) / 2 - r.h / 2;
    out.set(r.id, { x: Math.round(p.x), y: Math.round(p.y) });
  }
  return out;
}

/** Even gaps between things, across (h) or down (v). */
export function distribute(ids, rects, axis = 'h') {
  const list = ids.map(id => ({ id, ...rects.get(id) }));
  if (list.length < 3) return new Map();
  const k = axis === 'h' ? 'x' : 'y', d = axis === 'h' ? 'w' : 'h';
  list.sort((a, b) => a[k] - b[k]);
  const start = list[0][k], end = Math.max(...list.map(r => r[k] + r[d]));
  const gap = (end - start - sum(list.map(r => r[d]))) / (list.length - 1);
  const out = new Map();
  let at = start;
  for (const r of list) { out.set(r.id, { x: Math.round(k === 'x' ? at : r.x), y: Math.round(k === 'y' ? at : r.y) }); at += r[d] + gap; }
  return out;
}

function sum(a) { let s = 0; for (const v of a) s += v; return s; }
function memo(fn) { const m = new Map(); const f = id => { if (!m.has(id)) m.set(id, fn(id)); return m.get(id); }; return f; }
