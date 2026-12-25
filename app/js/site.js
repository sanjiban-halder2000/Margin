// The page in the website's hero: visitors can write on it with a mouse, pen or Apple Pencil.
// Fingers keep scrolling the site, so nobody gets stuck on it.
(() => {
  const cv = document.querySelector('.sheet-page canvas');
  const clear = document.querySelector('.ink-clear');
  const invite = document.getElementById('invite');
  const dots = [...document.querySelectorAll('.ink-dot')];
  if (!cv || !window.PointerEvent) return;
  const g = cv.getContext('2d');
  let color = '#5b35d5', strokes = [], cur = null;

  // points are stored as a share of the page width, so ink survives a resize
  const width = () => cv.clientWidth;
  function segment(s, i) {
    const w = width(), p = s.pts, a = p[Math.max(0, i - 2)], b = p[Math.max(0, i - 1)], c = p[i];
    g.strokeStyle = s.color; g.lineCap = g.lineJoin = 'round';
    g.lineWidth = w * .0062 * (.55 + c[2] * .9);
    g.beginPath();
    g.moveTo((a[0] + b[0]) / 2 * w, (a[1] + b[1]) / 2 * w);
    g.quadraticCurveTo(b[0] * w, b[1] * w, (b[0] + c[0]) / 2 * w, (b[1] + c[1]) / 2 * w);
    g.stroke();
  }
  function redraw() {
    const d = Math.min(window.devicePixelRatio || 1, 3);
    cv.width = Math.round(cv.clientWidth * d); cv.height = Math.round(cv.clientHeight * d);
    g.setTransform(d, 0, 0, d, 0, 0);
    for (const s of strokes) s.pts.forEach((_, i) => segment(s, i));
  }
  const point = e => {
    const w = width();
    // offsetX/Y stay correct although the sheet is slightly rotated
    return [e.offsetX / w, e.offsetY / w, e.pointerType === 'pen' ? e.pressure : .5];
  };
  const add = e => { cur.pts.push(point(e)); segment(cur, cur.pts.length - 1); };

  cv.addEventListener('pointerdown', e => {
    if (e.pointerType === 'touch' || e.button !== 0) return;
    e.preventDefault();
    cv.setPointerCapture(e.pointerId);
    cur = { color, pts: [] };
    strokes.push(cur);
    add(e);
    clear.hidden = false;
    invite.style.display = 'none';
  });
  cv.addEventListener('pointermove', e => { if (cur) add(e); });
  const end = () => { cur = null; };
  cv.addEventListener('pointerup', end);
  cv.addEventListener('pointercancel', end);
  // Apple Pencil would otherwise scroll the page
  cv.addEventListener('touchstart', e => { if (e.touches[0]?.touchType === 'stylus') e.preventDefault(); }, { passive: false });

  clear.addEventListener('click', () => { strokes = []; clear.hidden = true; invite.style.display = ''; redraw(); });
  dots.forEach(d => d.addEventListener('click', () => {
    color = d.style.getPropertyValue('--c').trim();
    dots.forEach(x => x.setAttribute('aria-pressed', String(x === d)));
  }));
  new ResizeObserver(redraw).observe(cv);
})();
