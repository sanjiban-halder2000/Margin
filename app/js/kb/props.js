// Margin Board — tags & properties UI shared by the card editor and the table / Kanban views.
import { h } from '../util.js';
import { icon } from '../icons.js';
import { popover, promptDialog, confirmDialog, closeMenu } from '../ui.js';
import * as kb from './store.js';

export const tagChip = (t, { onRemove, onClick } = {}) => h('span', { class: `kb-tag c-${t.color}`, onclick: onClick ? e => { e.stopPropagation(); onClick(t); } : null },
  '#' + t.name, onRemove ? h('button', { class: 'kb-tag-x', title: 'Remove tag', 'aria-label': 'Remove tag', html: icon('x', 12), onclick: e => { e.stopPropagation(); onRemove(t); } }) : null);

/** Popover to pick or create a tag. */
export function pickTag(anchor, { exclude = [], onPick }) {
  const input = h('input', { class: 'input sm', placeholder: 'Find or create a tag…' });
  const list = h('div', { class: 'kb-pick-list' });
  let items = [], sel = 0;
  const render = () => {
    const q = input.value.trim().toLowerCase().replace(/^#/, '');
    const tags = kb.allTags().filter(t => !exclude.includes(t.id) && t.name.toLowerCase().includes(q));
    items = tags.map(t => ({ label: '#' + t.name, color: t.color, run: () => onPick(t) }));
    if (q && !kb.tagByName(q)) items.push({ label: `Create tag “${q}”`, create: true, run: () => onPick(kb.createTag(q)) });
    sel = Math.min(sel, Math.max(0, items.length - 1));
    list.textContent = '';
    items.forEach((it, i) => list.append(h('button', { class: 'kb-pick-item' + (i === sel ? ' sel' : ''), onclick: () => { m.close(); it.run(); } },
      it.create ? h('span', { html: icon('plus', 14) }) : h('span', { class: `kb-dot c-${it.color}` }), h('span', null, it.label))));
    if (!items.length) list.append(h('div', { class: 'muted fine kb-pick-empty' }, 'Type a name to create a tag'));
  };
  input.addEventListener('input', () => { sel = 0; render(); });
  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); sel = Math.min(items.length - 1, sel + 1); render(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); sel = Math.max(0, sel - 1); render(); }
    else if (e.key === 'Enter') { e.preventDefault(); const it = items[sel]; if (it) { m.close(); it.run(); } }
  });
  const m = popover(anchor, h('div', { class: 'kb-pick' }, input, list), { align: 'start' });
  render();
  setTimeout(() => input.focus(), 30);
  return m;
}

const optChip = o => h('span', { class: `kb-opt c-${o.color}` }, o.name);

/** An editable value of one property on one card. */
export function propValue(card, tag, prop, { compact = false } = {}) {
  const v = card.props?.[prop.id];
  const set = val => kb.setProp(card.id, prop.id, val);
  switch (prop.type) {
    case 'checkbox':
      return h('input', { type: 'checkbox', class: 'kb-check', checked: !!v, onchange: e => set(e.target.checked || null) });
    case 'number':
    case 'text':
    case 'url': {
      const inp = h('input', { class: 'kb-pv-input', type: prop.type === 'number' ? 'number' : 'text', value: v ?? '', placeholder: compact ? '' : 'Empty', inputmode: prop.type === 'number' ? 'decimal' : null });
      inp.addEventListener('change', () => set(prop.type === 'number' ? (inp.value === '' ? null : Number(inp.value)) : inp.value.trim()));
      inp.addEventListener('keydown', e => { if (e.key === 'Enter') inp.blur(); e.stopPropagation(); });
      if (prop.type === 'url' && v) {
        return h('span', { class: 'kb-pv-url' }, inp, h('a', { href: /^https?:/i.test(v) ? v : 'https://' + v, target: '_blank', rel: 'noopener', title: 'Open link', html: icon('share', 14) }));
      }
      return inp;
    }
    case 'date': {
      const inp = h('input', { class: 'kb-pv-input', type: 'date', value: v || '' });
      inp.addEventListener('change', () => set(inp.value || null));
      return inp;
    }
    case 'select':
    case 'multi': {
      const vals = prop.type === 'multi' ? (Array.isArray(v) ? v : []) : (v ? [v] : []);
      const btn = h('button', { class: 'kb-pv-select' }, vals.length ? vals.map(id => prop.options.find(o => o.id === id)).filter(Boolean).map(optChip) : h('span', { class: 'muted' }, compact ? '' : 'Empty'));
      btn.onclick = () => pickOption(btn, tag, prop, vals, next => set(prop.type === 'multi' ? next : next[0] || null));
      return btn;
    }
  }
  return h('span', null, String(v ?? ''));
}

/** Choose (or create) options of a select / multi-select property. */
export function pickOption(anchor, tag, prop, current, onChange) {
  const multi = prop.type === 'multi';
  let vals = [...current];
  const input = h('input', { class: 'input sm', placeholder: multi ? 'Pick options or create one…' : 'Pick an option or create one…' });
  const list = h('div', { class: 'kb-pick-list' });
  const render = () => {
    const p = kb.getTag(tag.id).props.find(x => x.id === prop.id) || prop;
    const q = input.value.trim().toLowerCase();
    list.textContent = '';
    for (const o of p.options.filter(o => o.name.toLowerCase().includes(q))) {
      const on = vals.includes(o.id);
      list.append(h('button', { class: 'kb-pick-item' + (on ? ' on' : ''), onclick: () => {
        vals = multi ? (on ? vals.filter(x => x !== o.id) : [...vals, o.id]) : (on ? [] : [o.id]);
        onChange(vals);
        if (multi) render(); else m.close();
      } }, h('span', { class: 'mi-icon', html: on ? icon('check', 14) : '' }), optChip(o)));
    }
    if (q && !p.options.some(o => o.name.toLowerCase() === q)) list.append(h('button', { class: 'kb-pick-item', onclick: () => {
      const o = kb.addOption(tag.id, prop.id, input.value.trim());
      vals = multi ? [...vals, o.id] : [o.id];
      onChange(vals); input.value = '';
      if (multi) render(); else m.close();
    } }, h('span', { html: icon('plus', 14) }), `Create “${input.value.trim()}”`));
    if (vals.length) list.append(h('button', { class: 'kb-pick-item muted', onclick: () => { vals = []; onChange(vals); m.close(); } }, h('span', { html: icon('x', 14) }), 'Clear'));
  };
  input.addEventListener('input', render);
  input.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); list.querySelector('.kb-pick-item')?.click(); }
  });
  const m = popover(anchor, h('div', { class: 'kb-pick' }, input, list), { align: 'start' });
  render();
  setTimeout(() => input.focus(), 30);
  return m;
}

/** Menu for a property (rename, change type, options, delete). */
export function propMenu(anchor, tag, prop, { onSort } = {}) {
  popover(anchor, [
    { header: prop.name },
    onSort ? { label: 'Sort A → Z', icon: 'chevronUp', onClick: () => onSort(prop.id, 1) } : null,
    onSort ? { label: 'Sort Z → A', icon: 'chevronDown', onClick: () => onSort(prop.id, -1) } : null,
    { label: 'Rename…', icon: 'edit', onClick: async () => { const n = await promptDialog('Property name', prop.name); if (n) kb.updateProp(tag.id, prop.id, { name: n }); } },
    { label: 'Change type…', icon: 'swap', onClick: () => popover(anchor, kb.PROP_TYPES.map(([k, n]) => ({ label: n, checked: prop.type === k, onClick: () => kb.updateProp(tag.id, prop.id, { type: k, options: prop.options || [] }) }))) },
    (prop.type === 'select' || prop.type === 'multi') ? { label: 'Edit options…', icon: 'menu', onClick: () => editOptions(anchor, tag, prop) } : null,
    '-',
    { label: 'Delete property', icon: 'trash', danger: true, onClick: async () => {
      if (await confirmDialog(`Delete “${prop.name}” from #${tag.name}? Its values on every card are removed.`, { ok: 'Delete', danger: true })) kb.deleteProp(tag.id, prop.id);
    } },
  ].filter(Boolean));
}

export function editOptions(anchor, tag, prop) {
  const box = h('div', { class: 'kb-pick kb-opts-edit' });
  const render = () => {
    const p = kb.getTag(tag.id).props.find(x => x.id === prop.id);
    box.textContent = '';
    box.append(h('div', { class: 'menu-header' }, 'Options'));
    for (const o of p.options) {
      const name = h('input', { class: 'kb-pv-input', value: o.name });
      name.addEventListener('change', () => kb.updateProp(tag.id, p.id, { options: p.options.map(x => (x.id === o.id ? { ...x, name: name.value.trim() || x.name } : x)) }));
      name.addEventListener('keydown', e => e.stopPropagation());
      const sw = h('button', { class: `kb-dot big c-${o.color}`, title: 'Colour', onclick: () => {
        const i = kb.TAG_COLORS.indexOf(o.color);
        kb.updateProp(tag.id, p.id, { options: p.options.map(x => (x.id === o.id ? { ...x, color: kb.TAG_COLORS[(i + 1) % kb.TAG_COLORS.length] } : x)) });
        render();
      } });
      box.append(h('div', { class: 'kb-opt-row' }, sw, name, h('button', { class: 'icon-btn sm', title: 'Delete option', html: icon('trash', 14), onclick: () => {
        kb.updateProp(tag.id, p.id, { options: p.options.filter(x => x.id !== o.id) });
        for (const c of kb.cardsWithTag(tag.id)) {
          const v = c.props?.[p.id];
          if (v === o.id) kb.setProp(c.id, p.id, null);
          else if (Array.isArray(v) && v.includes(o.id)) kb.setProp(c.id, p.id, v.filter(x => x !== o.id));
        }
        render();
      } })));
    }
    const add = h('input', { class: 'input sm', placeholder: 'Add an option…' });
    add.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter' && add.value.trim()) { kb.addOption(tag.id, p.id, add.value); render(); box.querySelector('input.input')?.focus(); } });
    box.append(add);
  };
  render();
  popover(anchor, box, { align: 'start' });
}

/** "+ Property" menu: name + type. */
export async function addPropDialog(anchor, tag) {
  popover(anchor, kb.PROP_TYPES.map(([k, n]) => ({ label: n, icon: { text: 'text', number: 'grid', select: 'chevronDown', multi: 'layers', date: 'clock', checkbox: 'check', url: 'share' }[k], onClick: async () => {
    const name = await promptDialog('Property name', n === 'Select' ? 'Status' : n, { title: `New ${n.toLowerCase()} property for #${tag.name}`, ok: 'Add' });
    if (name) kb.addProp(tag.id, { name, type: k });
  } })));
}

/** Tags + properties block shown at the top of a card. */
export function cardMeta(card, { ws } = {}) {
  const el = h('div', { class: 'kb-meta' });
  const render = () => {
    const c = kb.getCard(card.id);
    if (!c) return;
    el.textContent = '';
    const tags = (c.tags || []).map(kb.getTag).filter(Boolean);
    const row = h('div', { class: 'kb-meta-tags' },
      tags.map(t => tagChip(t, { onClick: () => ws?.go(`#/kb/t/${t.id}`), onRemove: t2 => kb.updateCard(c.id, { tags: c.tags.filter(x => x !== t2.id) }) })));
    const addBtn = h('button', { class: 'kb-add-tag', title: 'Add a tag', onclick: () => pickTag(addBtn, { exclude: c.tags || [], onPick: t => kb.updateCard(c.id, { tags: [...(kb.getCard(c.id).tags || []), t.id] }) }) },
      h('span', { html: icon('plus', 13) }), tags.length ? '' : 'Add tag');
    row.append(addBtn);
    el.append(row);
    const props = tags.flatMap(t => t.props.map(p => [t, p]));
    if (props.length) {
      const grid = h('div', { class: 'kb-props' });
      for (const [t, p] of props) {
        const name = h('button', { class: 'kb-prop-name', title: `${p.name} (#${t.name})`, onclick: () => propMenu(name, t, p) }, p.name);
        grid.append(name, h('div', { class: 'kb-prop-val' }, propValue(c, t, p)));
      }
      el.append(grid);
    }
    if (tags.length) {
      const pb = h('button', { class: 'kb-add-prop', title: 'Add a property to a tag (every card with the tag gets it)', onclick: () => {
        if (tags.length === 1) return addPropDialog(pb, tags[0]);
        popover(pb, tags.map(t => ({ label: `To #${t.name}`, onClick: () => addPropDialog(pb, t) })));
      } }, h('span', { html: icon('plus', 13) }), 'Property');
      el.append(pb);
    }
  };
  const unsub = [kb.bus.on('card', id => { if (id === card.id && !el.contains(document.activeElement)) render(); }), kb.bus.on('tag', () => { if (!el.contains(document.activeElement)) render(); })];
  render();
  el.destroy = () => { unsub.forEach(u => u()); closeMenu(); };
  return el;
}
