"""Generates the app icons (PNG + SVG) without any third-party library.
Run:  python tools/make_icons.py
"""
import math, os, struct, zlib

OUT = os.path.join(os.path.dirname(__file__), '..', 'app', 'icons')
os.makedirs(OUT, exist_ok=True)

C1 = (79, 70, 229)    # indigo
C2 = (124, 58, 237)   # violet


def rrect(x, y, x0, y0, x1, y1, r):
    cx = min(max(x, x0 + r), x1 - r)
    cy = min(max(y, y0 + r), y1 - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r and x0 <= x <= x1 and y0 <= y <= y1


def squiggle_dist(x, y):
    # handwritten wave from (0.42,0.60) to (0.64,0.60)
    best = 9
    for i in range(41):
        t = i / 40
        px = 0.42 + 0.22 * t
        py = 0.60 + 0.035 * math.sin(t * math.pi * 3)
        d = math.hypot(x - px, y - py)
        if d < best:
            best = d
    return best


def color_at(x, y, maskable):
    s = 0.78 if maskable else 1.0
    if maskable:
        inside = True
    else:
        inside = rrect(x, y, 0.0, 0.0, 1.0, 1.0, 0.22)
    if not inside:
        return None
    t = (x + y) / 2
    col = tuple(int(C1[i] + (C2[i] - C1[i]) * t) for i in range(3))
    # map into content box (scaled for maskable safe zone)
    u = (x - 0.5) / s + 0.5
    v = (y - 0.5) / s + 0.5
    if rrect(u, v, 0.26, 0.19, 0.74, 0.81, 0.045):
        col = (255, 255, 255)
        for ly in (0.35, 0.45, 0.70):
            if abs(v - ly) < 0.007 and u > 0.30:
                col = (205, 214, 235)
        if abs(u - 0.355) < 0.006:
            col = (239, 108, 108)
        if squiggle_dist(u, v) < 0.016:
            col = C1
    return col


def png(size, maskable=False):
    ss = 3
    rows = []
    for py in range(size):
        row = bytearray([0])
        for px in range(size):
            r = g = b = a = 0
            for sy in range(ss):
                for sx in range(ss):
                    c = color_at((px + (sx + .5) / ss) / size, (py + (sy + .5) / ss) / size, maskable)
                    if c:
                        r += c[0]; g += c[1]; b += c[2]; a += 1
            n = ss * ss
            if a:
                row += bytes((r // a, g // a, b // a, 255 * a // n))
            else:
                row += bytes((0, 0, 0, 0))
        rows.append(bytes(row))
    raw = b''.join(rows)

    def chunk(t, d):
        return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b''))


for name, size, mask in [('icon-192.png', 192, False), ('icon-512.png', 512, False),
                         ('icon-maskable-512.png', 512, True), ('apple-touch-icon.png', 180, True)]:
    with open(os.path.join(OUT, name), 'wb') as f:
        f.write(png(size, mask))
    print('wrote', name)

pts = ' '.join(f"{(0.42 + 0.22 * i / 40) * 512:.1f},{(0.60 + 0.035 * math.sin(i / 40 * math.pi * 3)) * 512:.1f}" for i in range(41))
svg = f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#4f46e5"/><stop offset="1" stop-color="#7c3aed"/></linearGradient></defs>
<rect width="512" height="512" rx="112" fill="url(#g)"/>
<rect x="133" y="97" width="246" height="318" rx="23" fill="#fff"/>
<g stroke="#cdd6eb" stroke-width="7"><line x1="154" y1="179" x2="379" y2="179"/><line x1="154" y1="230" x2="379" y2="230"/><line x1="154" y1="358" x2="379" y2="358"/></g>
<line x1="182" y1="97" x2="182" y2="415" stroke="#ef6c6c" stroke-width="6"/>
<polyline points="{pts}" fill="none" stroke="#4f46e5" stroke-width="16" stroke-linecap="round" stroke-linejoin="round"/>
</svg>
'''
with open(os.path.join(OUT, 'icon.svg'), 'w') as f:
    f.write(svg)
print('wrote icon.svg')
