// Margin Board — your data in and out.
//   Export: Markdown (.zip: one .md file per card, boards as link lists, pictures in assets/, plus a
//           full backup JSON), or a full backup (.json) alone.
//   Import: Markdown files or a .zip of them (Obsidian, Heptabase, Logseq, Notion exports…), Roam
//           Research JSON, Readwise (CSV export or its Markdown export), or a Margin backup.
// The ZIP reader/writer is built in (no library), so this keeps working without updates.
import { h, safeFileName, downloadBlob, pickFiles } from '../util.js';
import { icon } from '../icons.js';
import { toast, modal } from '../ui.js';
import * as nbstore from '../store.js';
import * as kb from './store.js';
import { sanitize, escapeAttr } from './html.js';

// =====================================================================================
// ZIP (store-only writer; reader handles stored + deflated entries)
// =====================================================================================
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(u8) { let c = 0xffffffff; for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }

export async function makeZip(files) { // files: [{name, data: string|Blob|Uint8Array}]
  const enc = new TextEncoder();
  const parts = [], central = [];
  let offset = 0;
  const d = new Date();
  const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  for (const f of files) {
    const data = typeof f.data === 'string' ? enc.encode(f.data) : f.data instanceof Blob ? new Uint8Array(await f.data.arrayBuffer()) : f.data;
    const name = enc.encode(f.name);
    const crc = crc32(data);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, 0, true);
    lh.setUint16(10, dosTime, true); lh.setUint16(12, dosDate, true); lh.setUint32(14, crc, true);
    lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true); lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
    parts.push(lh.buffer, name, data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true); ch.setUint16(10, 0, true);
    ch.setUint16(12, dosTime, true); ch.setUint16(14, dosDate, true); ch.setUint32(16, crc, true);
    ch.setUint32(20, data.length, true); ch.setUint32(24, data.length, true); ch.setUint16(28, name.length, true);
    ch.setUint32(42, offset, true);
    central.push(ch.buffer, name);
    offset += 30 + name.length + data.length;
  }
  const cdSize = central.reduce((s, p) => s + p.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
}

export async function readZip(blob) { // -> [{name, blob()}]
  const buf = new Uint8Array(await blob.arrayBuffer());
  const dv = new DataView(buf.buffer);
  let e = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i--) if (dv.getUint32(i, true) === 0x06054b50) { e = i; break; }
  if (e < 0) throw new Error('This is not a ZIP file (or it is damaged).');
  const count = dv.getUint16(e + 10, true);
  let p = dv.getUint32(e + 16, true);
  const dec = new TextDecoder();
  const out = [];
  for (let i = 0; i < count; i++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
    const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true), lo = dv.getUint32(p + 42, true);
    const name = dec.decode(buf.subarray(p + 46, p + 46 + nlen));
    p += 46 + nlen + xlen + clen;
    if (name.endsWith('/')) continue;
    const start = lo + 30 + dv.getUint16(lo + 26, true) + dv.getUint16(lo + 28, true);
    const raw = buf.subarray(start, start + csize);
    out.push({ name, blob: async () => {
      if (method === 0) return new Blob([raw]);
      if (method === 8) {
        if (typeof DecompressionStream === 'undefined') throw new Error('This browser cannot unzip compressed files. Unzip it first and pick the files.');
        return new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob();
      }
      throw new Error(`Unsupported compression in ${name}`);
    } });
  }
  return out;
}

// =====================================================================================
// HTML -> Markdown
// =====================================================================================
export function htmlToMarkdown(html, { refName = () => null, asset = () => null } = {}) {
  const root = document.createElement('div');
  root.innerHTML = html;
  const inline = n => {
    let s = '';
    for (const c of n.childNodes) {
      if (c.nodeType === 3) { s += c.data.replace(/([*_`~=\\[\]])/g, '\\$1'); continue; }
      if (c.nodeType !== 1) continue;
      const t = c.tagName, inner = () => inline(c);
      if (t === 'STRONG' || t === 'B') s += wrap('**', inner());
      else if (t === 'EM' || t === 'I') s += wrap('*', inner());
      else if (t === 'S' || t === 'DEL') s += wrap('~~', inner());
      else if (t === 'MARK') s += wrap('==', inner());
      else if (t === 'CODE') s += '`' + c.textContent.replace(/`/g, 'ˋ') + '`';
      else if (t === 'BR') s += '  \n';
      else if (t === 'A' && c.dataset.ref) { const nm = refName(c.dataset.ref); s += nm ? `[[${nm}]]` : c.textContent; }
      else if (t === 'A' && c.getAttribute('href')) s += `[${inner() || c.getAttribute('href')}](${c.getAttribute('href').replace(/\)/g, '%29')})`;
      else s += inner();
    }
    return s;
  };
  const wrap = (m, t) => { const x = t.match(/^(\s*)([\s\S]*?)(\s*)$/); return x[2] ? x[1] + m + x[2] + m + x[3] : t; };
  const blocks = (n, out = []) => {
    for (const c of n.childNodes) {
      if (c.nodeType === 3) { if (c.data.trim()) out.push(c.data.trim()); continue; }
      if (c.nodeType !== 1) continue;
      const t = c.tagName;
      if (t === 'P') out.push(inline(c).trim());
      else if (/^H[1-6]$/.test(t)) out.push('#'.repeat(+t[1]) + ' ' + inline(c).trim());
      else if (t === 'UL' || t === 'OL') out.push(list(c, 0));
      else if (t === 'BLOCKQUOTE') out.push(blocks(c, []).join('\n\n').split('\n').map(l => '> ' + l).join('\n'));
      else if (t === 'PRE') out.push('```' + (c.dataset.lang || '') + '\n' + c.textContent.replace(/\n$/, '') + '\n```');
      else if (t === 'HR') out.push('---');
      else if (t === 'TABLE') out.push(table(c));
      else if (t === 'FIGURE') {
        const kind = c.dataset.kind, name = c.dataset.name || kind;
        if (kind === 'embed') out.push(`[${c.dataset.src}](${c.dataset.src})`);
        else { const path = asset(c.dataset.asset, name); out.push(path ? (kind === 'image' ? `![${name}](${encodeURI(path)})` : `[${name}](${encodeURI(path)})`) : `(${kind}: ${name})`); }
      } else out.push(inline(c).trim());
    }
    return out.filter(x => x !== '');
  };
  const list = (ul, depth) => {
    const todo = ul.dataset.type === 'todo', ol = ul.tagName === 'OL';
    let i = 1;
    return [...ul.children].filter(li => li.tagName === 'LI').map(li => {
      const own = document.createElement('div');
      const subs = [];
      for (const k of li.childNodes) {
        if (k.nodeType === 1 && (k.tagName === 'UL' || k.tagName === 'OL')) subs.push(k); else own.append(k.cloneNode(true));
      }
      const mark = ol ? `${i++}.` : '-';
      const box = todo ? (li.dataset.done === '1' ? '[x] ' : '[ ] ') : '';
      const text = inline(own).replace(/\n/g, ' ').trim();
      return '    '.repeat(depth) + `${mark} ${box}${text}` + subs.map(s => '\n' + list(s, depth + 1)).join('');
    }).join('\n');
  };
  const table = t => {
    const rows = [...t.querySelectorAll('tr')].map(tr => [...tr.children].map(td => inline(td).replace(/\|/g, '\\|').replace(/\n/g, ' ').trim()));
    if (!rows.length) return '';
    const n = Math.max(...rows.map(r => r.length));
    const line = r => '| ' + Array.from({ length: n }, (_, i) => r[i] || '').join(' | ') + ' |';
    return [line(rows[0]), '|' + ' --- |'.repeat(n), ...rows.slice(1).map(line)].join('\n');
  };
  return blocks(root).join('\n\n') + '\n';
}

// =====================================================================================
// Markdown -> HTML (card content)
// =====================================================================================
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** opts.link(name) -> card id or null; opts.image(src, alt) -> html or null; opts.roam: Roam extras */
export function markdownToHtml(md, opts = {}) {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  let html = '', i = 0;
  const inl = s => inlineMd(s, opts);
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    let m;
    if ((m = /^\s*(```|~~~)\s*([\w+-]*)/.exec(l))) {
      const fence = m[1], body = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) body.push(lines[i++]);
      i++;
      html += `<pre${m[2] ? ` data-lang="${escapeAttr(m[2])}"` : ''}>${esc(body.join('\n'))}</pre>`;
      continue;
    }
    if ((m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(l))) { const n = Math.min(3, m[1].length); html += `<h${n}>${inl(m[2])}</h${n}>`; i++; continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { html += '<hr>'; i++; continue; }
    if (/^\s*>/.test(l)) {
      const body = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ''));
      html += `<blockquote>${markdownToHtml(body.join('\n'), opts) || '<p></p>'}</blockquote>`;
      continue;
    }
    if (l.includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1])) {
      const cells = r => r.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(c => inl(c.trim().replace(/\\\|/g, '|')));
      const head = cells(l);
      i += 2;
      let t = '<table><tbody><tr>' + head.map(c => `<th>${c}</th>`).join('') + '</tr>';
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) t += '<tr>' + cells(lines[i++]).map(c => `<td>${c}</td>`).join('') + '</tr>';
      html += t + '</tbody></table>';
      continue;
    }
    if (/^\s*([-*+]|\d+[.)])\s+/.test(l)) {
      const items = [];
      while (i < lines.length) {
        const x = lines[i];
        const lm = /^(\s*)([-*+]|\d+[.)])\s+(?:\[([ xX])\]\s+)?(.*)$/.exec(x);
        if (lm) { items.push({ ind: lm[1].replace(/\t/g, '    ').length, ol: /\d/.test(lm[2]), todo: lm[3] != null, done: /x/i.test(lm[3] || ''), text: lm[4] }); i++; continue; }
        // a wrapped line continues the item before it
        if (x.trim() && /^\s{2,}/.test(x) && items.length) { items[items.length - 1].text += ' ' + x.trim(); i++; continue; }
        break;
      }
      html += buildList(items, inl);
      continue;
    }
    // an image alone on its line
    if ((m = /^\s*!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)\s*$/.exec(l)) && opts.image) {
      const fig = opts.image(decodeURI(m[2]), m[1]);
      if (fig) { html += fig; i++; continue; }
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,6}\s|\s*```|\s*~~~|\s*>|\s*([-*+]|\d+[.)])\s+)/.test(lines[i])) para.push(lines[i++]);
    if (!para.length) { para.push(lines[i++]); }
    html += `<p>${para.map(x => inl(x.replace(/\s+$/, ''))).join('<br>')}</p>`;
  }
  return html;
}
function buildList(items, inl) {
  let html = '', k = 0;
  const level = (ind) => {
    let out = '';
    while (k < items.length && items[k].ind >= ind) {
      const kind = items[k].todo ? 'todo' : items[k].ol ? 'ol' : 'ul';
      out += kind === 'ol' ? '<ol>' : kind === 'todo' ? '<ul data-type="todo">' : '<ul>';
      while (k < items.length && items[k].ind >= ind && (items[k].todo ? 'todo' : items[k].ol ? 'ol' : 'ul') === kind) {
        const it = items[k++];
        out += `<li${kind === 'todo' ? ` data-done="${it.done ? 1 : 0}"` : ''}>${inl(it.text)}`;
        if (k < items.length && items[k].ind > it.ind) out += level(items[k].ind);
        out += '</li>';
        if (k < items.length && items[k].ind > ind && items[k].ind <= it.ind) break;
      }
      out += kind === 'ol' ? '</ol>' : '</ul>';
      if (k < items.length && items[k].ind < ind) break;
    }
    return out;
  };
  while (k < items.length) html += level(items[k].ind);
  return html;
}
function inlineMd(s, opts) {
  const keep = [];
  const stash = x => `\u0001${keep.push(x) - 1}\u0002`;
  s = s.replace(/\\([\\`*_{}\[\]()#+\-.!=~|^])/g, (_, c) => stash(esc(c)));
  s = s.replace(/`([^`]+)`/g, (_, c) => stash(`<code>${esc(c)}</code>`));
  s = esc(s);
  // Roam: {{[[TODO]]}} handled by the caller; block refs ((uid)); #[[tag]] / #tag
  if (opts.blockRef) s = s.replace(/\(\(([\w-]{6,})\)\)/g, (all, uid) => { const t = opts.blockRef(uid); return t == null ? all : stash(`<mark>${inlineMd(t, { ...opts, blockRef: null })}</mark>`); });
  const ref = (name, label) => {
    const id = opts.link?.(name.trim());
    return id ? stash(`<a class="kb-ref" data-ref="c:${id}" contenteditable="false">${esc(label || name)}</a>`) : null;
  };
  s = s.replace(/\[\[([^\]|]+?)(?:\|([^\]]+))?\]\]/g, (all, name, label) => ref(name, label) || (label || name));
  if (opts.roam) {
    s = s.replace(/#\[\[([^\]]+)\]\]/g, (all, name) => ref(name, '#' + name) || '#' + name);
    s = s.replace(/(^|\s)#([\w/-]+)/g, (all, sp, name) => { const r = ref(name, '#' + name); return r ? sp + r : all; });
    s = s.replace(/\^\^(.+?)\^\^/g, '<mark data-c="yellow">$1</mark>');
    s = s.replace(/__(.+?)__/g, '<em>$1</em>');
  }
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (all, alt, src) => (/^https?:/i.test(src) ? stash(`<a href="${src}">${alt || 'image'}</a>`) : alt));
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (all, text, url) => (/^(https?:|mailto:)/i.test(url) ? stash(`<a href="${url}">${text}</a>`) : text));
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, (all, sp, url) => sp + stash(`<a href="${url}">${url}</a>`));
  s = s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/(^|\W)__(.+?)__(?=\W|$)/g, '$1<strong>$2</strong>');
  s = s.replace(/(^|[^*\w])\*(?!\s)(.+?)(?<!\s)\*(?!\*)/g, '$1<em>$2</em>').replace(/(^|\W)_(?!\s)(.+?)(?<!\s)_(?=\W|$)/g, '$1<em>$2</em>');
  s = s.replace(/~~(.+?)~~/g, '<s>$1</s>').replace(/==(.+?)==/g, '<mark data-c="yellow">$1</mark>');
  return s.replace(/\u0001(\d+)\u0002/g, (_, n) => keep[+n]).replace(/\u0001(\d+)\u0002/g, (_, n) => keep[+n]);
}

// =====================================================================================
// Export
// =====================================================================================
function frontMatter(o) {
  const lines = ['---'];
  for (const [k, v] of Object.entries(o)) {
    if (v == null || v === '' || (Array.isArray(v) && !v.length)) continue;
    lines.push(Array.isArray(v) ? `${k}: [${v.map(x => JSON.stringify(String(x))).join(', ')}]` : `${k}: ${typeof v === 'string' && /[:#\[\]{}"']|^\s|\s$/.test(v) ? JSON.stringify(v) : v}`);
  }
  lines.push('---', '');
  return lines.join('\n');
}
const iso = t => (t ? new Date(t).toISOString() : null);

/** A Markdown zip of everything, or of one board (its cards and the cards they link to stay links). */
export async function exportMarkdown({ boardId = null } = {}) {
  const t = toast('Preparing the export…', { timeout: 0 });
  try {
    let cards = kb.allCards(), boards = kb.allBoards();
    if (boardId) {
      const ids = new Set();
      const walk = (bid, seen = new Set()) => { if (seen.has(bid)) return; seen.add(bid); const b = kb.getBoard(bid); if (!b) return; for (const i of b.items) { if (i.type === 'card') ids.add(i.ref); if (i.type === 'board') walk(i.ref, seen); } for (const x of kb.allBoards()) if (x.parent === bid) walk(x.id, seen); };
      walk(boardId);
      cards = cards.filter(c => ids.has(c.id) || (c.hl && ids.has(c.hl.doc)));
      const keepBoards = new Set([boardId]);
      for (const x of kb.allBoards()) { let p = x; while (p?.parent) { if (p.parent === boardId) { keepBoards.add(x.id); break; } p = kb.getBoard(p.parent); } }
      boards = boards.filter(b => keepBoards.has(b.id));
    }
    // unique file names
    const names = new Map(), used = new Set();
    const uniq = (base, folder) => { let n = safeFileName(base).replace(/^\.+/, '') || 'Untitled', k = 2, f = n; while (used.has((folder + f).toLowerCase())) f = `${n} (${k++})`; used.add((folder + f).toLowerCase()); return f; };
    for (const c of cards) names.set('c:' + c.id, { folder: c.journal ? 'journal/' : 'cards/', name: uniq(c.journal || kb.cardTitle(c), c.journal ? 'journal/' : 'cards/') });
    for (const b of boards) names.set('b:' + b.id, { folder: 'boards/', name: uniq(b.title, 'boards/') });
    const refName = r => names.get(r)?.name || (r.startsWith('c:') ? kb.cardTitle(kb.getCard(r.slice(2))) : kb.getBoard(r.slice(2))?.title) || null;
    const files = [], assets = new Map();
    const asset = (id, name) => {
      if (!assets.has(id)) { let n = safeFileName(name || id), k = 2; const base = n; while ([...assets.values()].includes(n)) { const dot = base.lastIndexOf('.'); n = dot > 0 ? `${base.slice(0, dot)} (${k++})${base.slice(dot)}` : `${base} (${k++})`; } assets.set(id, n); }
      return '../assets/' + assets.get(id);
    };
    for (const c of cards) {
      const { folder, name } = names.get('c:' + c.id);
      const tags = (c.tags || []).map(kb.getTag).filter(Boolean);
      const props = {};
      for (const tg of tags) for (const p of tg.props) if (c.props?.[p.id] != null) {
        let v = c.props[p.id];
        if (p.type === 'select') v = p.options.find(o => o.id === v)?.name ?? v;
        if (p.type === 'multi') v = (v || []).map(id => p.options.find(o => o.id === id)?.name ?? id);
        props[p.name] = v;
      }
      const fm = { title: c.journal ? undefined : kb.cardTitle(c), tags: tags.map(x => x.name), created: iso(c.createdAt), updated: iso(c.updatedAt), ...props };
      if (c.hl) { const d = kb.getCard(c.hl.doc); fm.source = d ? `${kb.cardTitle(d)}, page ${c.hl.page + 1}` : undefined; }
      if (c.doc) fm.pdf = asset(c.doc.asset, c.doc.name).replace('../', '');
      let body = htmlToMarkdown(c.html || '', { refName, asset });
      if (c.hl && c.hl.doc && names.has('c:' + c.hl.doc)) body += `\nFrom [[${names.get('c:' + c.hl.doc).name}]], page ${c.hl.page + 1}\n`;
      if (c.doc) body = `[Open the PDF](${encodeURI(asset(c.doc.asset, c.doc.name))})\n\n` + body;
      files.push({ name: `${folder}${name}.md`, data: frontMatter(fm) + body });
    }
    for (const b of boards) {
      const { name } = names.get('b:' + b.id);
      const lines = [];
      const inSec = new Map();
      const secs = b.items.filter(i => i.type === 'section');
      for (const it of b.items) {
        if (it.type === 'section') continue;
        const sec = secs.find(s => it.x >= s.x && it.y >= s.y && it.x < s.x + s.w && it.y < s.y + s.h);
        const k = sec?.id || '';
        if (!inSec.has(k)) inSec.set(k, []);
        inSec.get(k).push(it);
      }
      const line = it => `- [[${refName((it.type === 'board' ? 'b:' : 'c:') + it.ref) || 'Deleted'}]]`;
      for (const [k, its] of inSec) {
        if (k) lines.push('', `## ${secs.find(s => s.id === k).title || 'Section'}`);
        its.sort((a, b) => a.y - b.y || a.x - b.x).forEach(it => lines.push(line(it)));
      }
      const edges = b.edges.map(e => { const a = b.items.find(i => i.id === e.from), z = b.items.find(i => i.id === e.to); return a && z && a.type !== 'section' && z.type !== 'section' ? `- [[${refName((a.type === 'board' ? 'b:' : 'c:') + a.ref)}]] → [[${refName((z.type === 'board' ? 'b:' : 'c:') + z.ref)}]]${e.label ? ` (${e.label})` : ''}` : null; }).filter(Boolean);
      if (edges.length) lines.push('', '## Connections', ...edges);
      const parent = b.parent && names.get('b:' + b.parent);
      files.push({ name: `boards/${name}.md`, data: frontMatter({ title: b.title, type: 'board', parent: parent?.name, created: iso(b.createdAt), updated: iso(b.updatedAt) }) + `# ${b.title}\n` + lines.join('\n') + '\n' });
    }
    t.set('Adding pictures and files…');
    for (const [id, n] of assets) {
      try { files.push({ name: 'assets/' + n, data: await nbstore.getAssetBlob(id) }); } catch { /* not on this device */ }
    }
    files.push({ name: 'margin-board-backup.json', data: JSON.stringify(backupData(boardId ? { cards, boards } : null)) });
    files.push({ name: 'README.txt', data: 'Exported from Margin Board.\n\ncards/    one Markdown file per card ([[links]] between cards work in Obsidian, Logseq and similar apps)\njournal/  daily journal pages\nboards/   each board as a list of its cards, by section, with its arrows under "Connections"\nassets/   pictures, PDFs and other files used in cards\n\nmargin-board-backup.json restores everything exactly in Margin (Import → Restore a Margin backup).\n' });
    const zip = await makeZip(files);
    const title = boardId ? kb.getBoard(boardId)?.title : 'Margin Board';
    downloadBlob(zip, `${safeFileName(title)} (Markdown) ${kb.todayKey()}.zip`);
    toast(`Exported ${cards.length} card${cards.length === 1 ? '' : 's'} and ${boards.length} board${boards.length === 1 ? '' : 's'}.`);
  } catch (e) { toast('Export failed: ' + (e.message || e), { kind: 'error', timeout: 6000 }); } finally { t.close(); }
}

function backupData(only = null) {
  const S = kb._state;
  const pick = m => [...m.values()];
  return { app: 'margin-board', version: 1, exportedAt: Date.now(), cards: only ? only.cards : pick(S.cards), boards: only ? only.boards : pick(S.boards), tags: pick(S.tags), pins: kb.pins() };
}
export function exportBackup() {
  downloadBlob(new Blob([JSON.stringify(backupData())], { type: 'application/json' }), `Margin Board backup ${kb.todayKey()}.json`);
}

// =====================================================================================
// Import
// =====================================================================================
const isMd = n => /\.(md|markdown|mdown|txt)$/i.test(n);
const baseName = p => p.split('/').pop();
const stripExt = n => n.replace(/\.[^.]+$/, '');

function parseFrontMatter(text) {
  const m = /^\uFEFF?---\s*\n([\s\S]*?)\n---\s*(\n|$)/.exec(text);
  if (!m) return { fm: {}, body: text.replace(/^\uFEFF/, '') };
  const fm = {};
  let lastKey = null;
  for (const line of m[1].split('\n')) {
    let x;
    if ((x = /^([\w .-]+):\s*(.*)$/.exec(line))) {
      lastKey = x[1].trim().toLowerCase();
      let v = x[2].trim();
      if (/^\[.*\]$/.test(v)) v = v.slice(1, -1).split(',').map(s => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
      else v = v.replace(/^["']|["']$/g, '');
      fm[lastKey] = v === '' ? [] : v;
    } else if ((x = /^\s*-\s+(.*)$/.exec(line)) && lastKey) {
      if (!Array.isArray(fm[lastKey])) fm[lastKey] = fm[lastKey] ? [fm[lastKey]] : [];
      fm[lastKey].push(x[1].trim().replace(/^["']|["']$/g, ''));
    }
  }
  return { fm, body: text.slice(m[0].length) };
}

/** Find or make tags by name. */
function tagIds(names) {
  return [...new Set((Array.isArray(names) ? names : String(names || '').split(/[,\s]+/)).map(n => String(n).replace(/^#/, '').trim()).filter(Boolean))]
    .map(n => (kb.tagByName(n) || kb.createTag(n)).id);
}

/** Title -> card id, for [[links]] to cards that already exist. */
function titleIndex() {
  const m = new Map();
  for (const c of kb.allCards()) { const t = kb.cardTitle(c).toLowerCase(); if (!m.has(t)) m.set(t, c.id); }
  return m;
}

/** Put cards on a new board in a grid (grouped into sections when groups are given). */
function boardOf(title, groups) { // groups: [{title, ids:[cardId]}]
  const b = kb.createBoard({ title });
  const items = [];
  let y = 0;
  const one = groups.length === 1 && !groups[0].title;
  for (const g of groups) {
    const cols = Math.min(4, Math.max(1, Math.ceil(Math.sqrt(g.ids.length))));
    const rows = Math.ceil(g.ids.length / cols);
    const top = y + (one ? 0 : 60);
    g.ids.forEach((id, k) => items.push({ id: 'i' + Math.random().toString(36).slice(2, 10), type: 'card', ref: id, x: (k % cols) * 340 + (one ? 0 : 30), y: top + Math.floor(k / cols) * 260, w: 300 }));
    const hgt = (one ? 0 : 60) + rows * 260 + 20;
    if (!one) items.push({ id: 'i' + Math.random().toString(36).slice(2, 10), type: 'section', title: g.title, color: 'gray', x: 0, y, w: cols * 340 + 30, h: hgt });
    y += hgt + 80;
  }
  // sections first, so they sit behind their cards
  items.sort((a, z) => (a.type === 'section' ? -1 : 0) - (z.type === 'section' ? -1 : 0));
  kb.updateBoard(b.id, { items });
  return b;
}

/** Markdown files (or zips of them). Readwise Markdown exports are split into one card per highlight. */
export async function importMarkdown(files, { toBoard = true } = {}) {
  const docs = [], blobs = new Map();
  for (const f of files) {
    if (/\.zip$/i.test(f.name)) {
      const entries = await readZip(f);
      // Margin's own export: restore it exactly instead of making copies
      const own = entries.find(e => e.name === 'margin-board-backup.json');
      if (own && files.length === 1) {
        const d = JSON.parse(await (await own.blob()).text());
        // its pictures and PDFs, in case this device does not have them
        const byName = new Map(entries.filter(e => e.name.startsWith('assets/')).map(e => [e.name.slice(7), e]));
        const need = new Map();
        const scan = (html = '') => { for (const m of html.matchAll(/data-asset="([^"]+)"[^>]*data-name="([^"]*)"/g)) need.set(m[1], m[2]); };
        for (const c of d.cards || []) { scan(c.html); if (c.doc) need.set(c.doc.asset, c.doc.name); }
        const have = new Set(await nbstore.listAssetIds());
        for (const [id, name] of need) {
          if (have.has(id)) continue;
          const e = byName.get(safeFileName(name)) || [...byName.entries()].find(([k]) => k.startsWith(stripExt(safeFileName(name))))?.[1];
          if (e) { const blob = await e.blob(); await nbstore.putAsset(blob, { id, name, type: /\.pdf$/i.test(name) ? 'application/pdf' : blob.type || undefined, kind: 'kb-file' }); }
        }
        return { count: kb.mergeRecords(d), board: null, restored: true };
      }
      for (const e of entries) {
        if (/(^|\/)README\.txt$/i.test(e.name) && own) continue;
        if (/(^|\/)(__MACOSX|\.)/.test(e.name)) continue;
        if (isMd(e.name)) docs.push({ path: e.name, text: await (await e.blob()).text() });
        else blobs.set(e.name.toLowerCase(), e);
      }
    } else if (isMd(f.name)) docs.push({ path: f.webkitRelativePath || f.name, text: await f.text() });
    else blobs.set((f.webkitRelativePath || f.name).toLowerCase(), { name: f.name, blob: async () => f });
  }
  if (!docs.length) throw new Error('No Markdown (.md) files were found.');
  // a Margin backup inside our own export zip restores exactly
  const titles = titleIndex();
  const fresh = [];
  const parsed = docs.map(d => {
    const { fm, body } = parseFrontMatter(d.text);
    let title = (typeof fm.title === 'string' && fm.title) || stripExt(baseName(d.path));
    let text = body;
    const h1 = /^\s*#\s+(.+?)\s*\n/.exec(text);
    if (h1 && (h1[1].trim().toLowerCase() === title.toLowerCase() || !fm.title)) { if (!fm.title) title = h1[1].trim(); text = text.slice(h1[0].length); }
    const journal = /^\d{4}-\d{2}-\d{2}$/.test(title) || /(^|\/)(journal|daily|journals)\//i.test(d.path) && /^\d{4}[-_]\d{2}[-_]\d{2}$/.test(title) ? title.replace(/_/g, '-') : null;
    const readwise = /^##\s+Highlights\s*$/m.test(text) && /^##\s+Metadata\s*$/m.test(text);
    return { ...d, fm, title, text, journal, readwise, dir: d.path.includes('/') ? d.path.slice(0, d.path.lastIndexOf('/') + 1) : '' };
  });
  // pass 1: every file gets a card, so [[links]] between them resolve
  for (const p of parsed) {
    if (p.fm.type === 'board') continue;
    if (p.journal) { p.card = kb.ensureJournal(p.journal); }
    else { p.card = kb.createCard({ title: p.title }); fresh.push(p.card.id); }
    titles.set(p.title.toLowerCase(), p.card.id);
    titles.set(stripExt(baseName(p.path)).toLowerCase(), p.card.id);
  }
  const link = name => titles.get(name.split('#')[0].trim().toLowerCase()) || null;
  const groups = [];
  for (const p of parsed) {
    if (!p.card) continue;
    const image = (src, alt) => {
      if (/^https?:/i.test(src)) return `<p><a href="${escapeAttr(src)}">${esc(alt || src)}</a></p>`;
      const norm = (p.dir + src).replace(/(^|\/)\.\//g, '$1').split('/').reduce((a, s) => (s === '..' ? a.slice(0, -1) : [...a, s]), []).join('/').toLowerCase();
      const e = blobs.get(norm) || [...blobs.entries()].find(([k]) => baseName(k) === baseName(src).toLowerCase())?.[1];
      if (!e) return null;
      const id = 'pending:' + Math.random().toString(36).slice(2);
      p.pendingAssets ||= [];
      p.pendingAssets.push({ id, e, name: baseName(src) });
      const kind = /\.(png|jpe?g|gif|webp|svg|heic|avif)$/i.test(src) ? 'image' : /\.(mp4|webm|mov)$/i.test(src) ? 'video' : /\.(mp3|m4a|wav|ogg)$/i.test(src) ? 'audio' : 'file';
      return `<figure data-kind="${kind}" data-asset="${id}" data-name="${escapeAttr(baseName(src))}"></figure>`;
    };
    const tags = tagIds([...(Array.isArray(p.fm.tags) ? p.fm.tags : p.fm.tags ? [p.fm.tags] : []), ...(p.readwise ? ['Readwise'] : [])]);
    if (p.readwise) {
      // Readwise Markdown export: metadata on the book card, one card per highlight
      const [meta, rest] = p.text.split(/^##\s+Highlights\s*$/m);
      kb.updateCard(p.card.id, { html: sanitize(markdownToHtml(meta.replace(/^##\s+Metadata\s*$/m, ''), { link, image })), tags });
      const ids = [p.card.id];
      for (const block of rest.split(/\n(?=- )/)) {
        const b = block.trim();
        if (!b.startsWith('- ')) continue;
        const [first, ...more] = b.slice(2).split('\n');
        const quote = first.replace(/\s*\(\[(Location|Page)[^\]]*\]\([^)]*\)\)\s*$/i, '').replace(/\s*\((Location|Page) \d+\)\s*$/i, '');
        const loc = /\[((?:Location|Page)[^\]]*)\]/i.exec(first)?.[1] || '';
        const note = more.map(x => x.replace(/^\s*-\s*/, '').replace(/^\*\*Note:?\*\*:?\s*|^Note:\s*/i, '')).filter(x => x.trim()).join('\n');
        const c = kb.createCard({ html: sanitize(`<blockquote>${markdownToHtml(quote, { link })}</blockquote>${note ? markdownToHtml(note, { link }) : ''}<p>— <a class="kb-ref" data-ref="c:${p.card.id}" contenteditable="false">${esc(p.title)}</a>${loc ? ', ' + esc(loc) : ''}</p>`), tags });
        ids.push(c.id); fresh.push(c.id);
      }
      groups.push({ title: p.title, ids });
    } else {
      let html = sanitize(markdownToHtml(p.text, { link, image }));
      if (p.journal) { const old = kb.getCard(p.card.id).html; if (old && html) html = old + '<hr>' + html; else html ||= old; }
      kb.updateCard(p.card.id, { html, ...(tags.length ? { tags: [...new Set([...(kb.getCard(p.card.id).tags || []), ...tags])] } : {}) });
    }
  }
  // pictures and files
  for (const p of parsed) for (const a of p.pendingAssets || []) {
    try {
      const blob = await a.e.blob();
      const real = await nbstore.putAsset(blob, { name: a.name, type: blob.type || undefined, kind: 'kb-file' });
      const c = kb.getCard(p.card.id);
      kb.updateCard(c.id, { html: c.html.split(a.id).join(real) });
    } catch { /* skipped */ }
  }
  let board = null;
  if (toBoard && fresh.length) {
    const inGroups = new Set(groups.flatMap(g => g.ids));
    const loose = fresh.filter(id => !inGroups.has(id));
    board = boardOf(groups.length === 1 && !loose.length ? groups[0].title : `Imported ${new Date().toLocaleDateString()}`, groups.length ? [...groups, ...(loose.length ? [{ title: 'Other notes', ids: loose }] : [])] : [{ title: '', ids: loose }]);
  }
  return { count: fresh.length, board };
}

/** Roam Research JSON export. */
export async function importRoam(file, { toBoard = true } = {}) {
  let pages;
  try { pages = JSON.parse(await file.text()); } catch { throw new Error('This is not a Roam JSON export.'); }
  if (!Array.isArray(pages) || !pages.some(p => 'title' in p)) throw new Error('This is not a Roam JSON export (Roam → … → Export All → JSON).');
  const uidText = new Map();
  const walk = bs => { for (const b of bs || []) { if (b.uid) uidText.set(b.uid, b.string || ''); walk(b.children); } };
  pages.forEach(p => walk(p.children));
  const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
  const daily = t => { const m = /^(\w+) (\d{1,2})(?:st|nd|rd|th), (\d{4})$/.exec(t); const mi = m ? MONTHS.indexOf(m[1].toLowerCase()) : -1; return mi < 0 ? null : `${m[3]}-${String(mi + 1).padStart(2, '0')}-${String(+m[2]).padStart(2, '0')}`; };
  // which pages are referenced anywhere (empty pages only matter if something points at them)
  const mentioned = new Set();
  for (const s of uidText.values()) for (const m of s.matchAll(/\[\[([^\]]+)\]\]|#\[\[([^\]]+)\]\]|(?:^|\s)#([\w/-]+)/g)) mentioned.add((m[1] || m[2] || m[3]).toLowerCase());
  const titles = titleIndex();
  const made = [];
  for (const p of pages) {
    if (!p.title) continue;
    const key = daily(p.title);
    if (!p.children?.length && !mentioned.has(p.title.toLowerCase())) continue;
    p.card = key ? kb.ensureJournal(key) : kb.createCard({ title: p.title });
    if (!key) made.push(p.card.id);
    titles.set(p.title.toLowerCase(), p.card.id);
  }
  const opts = { roam: true, link: n => titles.get(n.toLowerCase()) || null, blockRef: uid => uidText.get(uid) ?? null };
  const blocksHtml = bs => {
    let html = '', run = null, buf = '';
    const flush = () => { if (run) html += (run === 'todo' ? '<ul data-type="todo">' : '<ul>') + buf + '</ul>'; run = null; buf = ''; };
    for (const b of bs || []) {
      let s = b.string || '';
      let kind = 'ul', done = 0;
      if (/^\{\{\[\[(TODO|DONE)\]\]\}\}\s*/.test(s)) { kind = 'todo'; done = /DONE/.test(s) ? 1 : 0; s = s.replace(/^\{\{\[\[(TODO|DONE)\]\]\}\}\s*/, ''); }
      if (kind !== run) { flush(); run = kind; }
      const text = s.split('\n').map(x => inlineMd(x, opts)).join('<br>');
      const inner = b.heading ? `<strong>${text}</strong>` : text;
      buf += `<li${kind === 'todo' ? ` data-done="${done}"` : ''}>${inner}${b.children?.length ? blocksHtml(b.children) : ''}</li>`;
    }
    flush();
    return html;
  };
  for (const p of pages) {
    if (!p.card) continue;
    let html = sanitize(blocksHtml(p.children));
    const old = kb.getCard(p.card.id).html;
    if (old && html) html = old + '<hr>' + html; else html ||= old;
    kb.updateCard(p.card.id, { html });
  }
  const board = toBoard && made.length ? boardOf(`Roam import ${new Date().toLocaleDateString()}`, [{ title: '', ids: made }]) : null;
  return { count: made.length, board };
}

function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; }
    else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(c => c.trim()));
}

/** Readwise CSV export: a card per book and a card per highlight, on a board with a section per book. */
export async function importReadwiseCsv(file, { toBoard = true } = {}) {
  const rows = parseCsv((await file.text()).replace(/^\uFEFF/, ''));
  const head = rows.shift()?.map(x => x.trim().toLowerCase()) || [];
  const col = n => head.indexOf(n);
  const H = col('highlight'), T = col('book title'), A = col('book author'), N = col('note'), G = col('tags'), L = col('location'), LT = col('location type'), D = col('highlighted at');
  if (H < 0 || T < 0) throw new Error('This does not look like a Readwise CSV export (it needs "Highlight" and "Book Title" columns).');
  const books = new Map();
  for (const r of rows) {
    if (!r[H]?.trim()) continue;
    const t = r[T]?.trim() || 'Untitled';
    if (!books.has(t)) books.set(t, { author: r[A] || '', rows: [] });
    books.get(t).rows.push(r);
  }
  const rw = tagIds(['Readwise']);
  const groups = [];
  let count = 0;
  for (const [title, b] of books) {
    const book = kb.createCard({ title, html: sanitize(`<p>${b.author ? 'by ' + esc(b.author) + ' · ' : ''}${b.rows.length} highlight${b.rows.length > 1 ? 's' : ''} from Readwise</p>`), tags: rw });
    const ids = [book.id];
    b.rows.sort((x, y) => (parseFloat(x[L]) || 0) - (parseFloat(y[L]) || 0));
    for (const r of b.rows) {
      const where = r[L] ? `${(r[LT] || 'location').toLowerCase()} ${r[L]}` : '';
      const when = r[D] ? new Date(r[D]) : null;
      const html = `<blockquote>${markdownToHtml(r[H].trim(), {}).replace(/^<p>|<\/p>$/g, '')}</blockquote>` +
        (r[N]?.trim() ? markdownToHtml(r[N].trim(), {}) : '') +
        `<p>— <a class="kb-ref" data-ref="c:${book.id}" contenteditable="false">${esc(title)}</a>${where ? ', ' + esc(where) : ''}${when && !isNaN(when) ? ' · ' + when.toLocaleDateString() : ''}</p>`;
      const c = kb.createCard({ html: sanitize(html), tags: [...new Set([...rw, ...tagIds(G >= 0 ? r[G] : '')])] });
      ids.push(c.id); count++;
    }
    groups.push({ title, ids });
  }
  const board = toBoard && groups.length ? boardOf(`Readwise ${new Date().toLocaleDateString()}`, groups) : null;
  return { count, board };
}

/** A Margin backup: newer copies win, nothing is lost. */
export async function importBackup(file) {
  let d;
  try { d = JSON.parse(await file.text()); } catch { throw new Error('This file is not a Margin Board backup.'); }
  if (d?.app !== 'margin-board') throw new Error('This file is not a Margin Board backup.');
  const n = mergeRecords(d);
  if (d.pins?.length) kb.setPins([...kb.pins(), ...d.pins.filter(p => !kb.pins().some(x => x.id === p.id))]);
  return { count: n, board: null };
}

/** Merge records from a backup or from sync: per record, the newer one wins (deletions included). */
export function mergeRecords(d) {
  return kb.mergeRecords(d);
}

// =====================================================================================
// The dialog
// =====================================================================================
export function openPortDialog(ws) {
  const toBoard = h('input', { type: 'checkbox', checked: true });
  const onBoard = ws.current?.kind === 'b' ? kb.getBoard(ws.current.id) : null;
  const run = async (fn, files) => {
    if (!files?.length) return;
    m.close();
    const t = toast('Importing…', { timeout: 0 });
    try {
      const { count, board, restored } = await fn(files);
      t.close();
      if (restored) toast(count ? `Restored ${count} card${count === 1 ? '' : 's'}, board${count === 1 ? '' : 's'} or tag${count === 1 ? '' : 's'} from a Margin export.` : 'Everything in that export is already here.');
      else toast(`Imported ${count} card${count === 1 ? '' : 's'}${board ? ` onto the board “${board.title}”` : ''}.`, board ? { action: 'Open', onAction: () => ws.go(`#/kb/b/${board.id}`) } : {});
      if (board) ws.go(`#/kb/b/${board.id}`);
    } catch (e) { t.close(); toast(e.message || String(e), { kind: 'error', timeout: 7000 }); }
  };
  const row = (ic, title, sub, onclick) => h('button', { class: 'kb-port-row', onclick }, h('span', { class: 'kb-port-ic', html: icon(ic, 20) }), h('span', { class: 'kb-port-txt' }, h('b', null, title), h('small', null, sub)));
  const body = h('div', { class: 'kb-port' },
    h('h4', null, 'Export'),
    row('download', 'Everything as Markdown (.zip)', 'One .md file per card with [[links]], boards as lists, pictures included. Opens in Obsidian, Logseq and others.', () => { m.close(); exportMarkdown(); }),
    onBoard ? row('layers', `This board as Markdown (.zip)`, `“${onBoard.title}”, its cards and the boards inside it.`, () => { m.close(); exportMarkdown({ boardId: onBoard.id }); }) : null,
    row('copy', 'Full backup (.json)', 'Every card, board, tag and arrow, exactly. Restore it here any time.', () => { m.close(); exportBackup(); }),
    h('h4', null, 'Import'),
    row('file', 'Markdown files or a .zip of them', 'Obsidian, Heptabase, Logseq, Bear, Notion (Markdown export)… [[links]], tags and pictures come along.', async () => run(f => importMarkdown(f, { toBoard: toBoard.checked }), await pickFiles({ accept: '.md,.markdown,.txt,.zip,image/*', multiple: true }))),
    row('share', 'Roam Research (.json)', 'Roam → ⋯ → Export All → JSON. Pages become cards, daily notes go to your journal.', async () => run(f => importRoam(f[0], { toBoard: toBoard.checked }), await pickFiles({ accept: '.json,application/json', multiple: false }))),
    row('highlighter', 'Readwise (.csv or Markdown export)', 'readwise.io → Export → CSV (or Markdown). A card per book and per highlight, with your notes and tags.', async () => {
      const f = await pickFiles({ accept: '.csv,.md,.zip,text/csv', multiple: true });
      if (!f.length) return;
      run(files => (/\.csv$/i.test(files[0].name) ? importReadwiseCsv(files[0], { toBoard: toBoard.checked }) : importMarkdown(files, { toBoard: toBoard.checked })), f);
    }),
    row('refresh', 'Restore a Margin backup (.json)', 'Brings back anything missing; where both have a card, the newer copy is kept.', async () => run(f => importBackup(f[0]), await pickFiles({ accept: '.json,application/json', multiple: false }))),
    h('label', { class: 'kb-port-opt' }, toBoard, 'Put imported cards on a new board'));
  const m = modal({ title: 'Import & export', body });
}
