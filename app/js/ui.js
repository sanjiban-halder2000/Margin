// Generic UI: toasts, modals, popover menus.
import { h } from './util.js';
import { icon } from './icons.js';

// ---------- toasts ----------
export function toast(msg, { action, onAction, timeout = 3500, kind = '' } = {}) {
  const host = document.getElementById('toasts');
  const el = h('div', { class: 'toast ' + kind, role: 'status' }, h('span', { class: 'toast-msg' }, msg));
  if (action) el.append(h('button', { class: 'toast-btn', onclick: () => { onAction?.(); close(); } }, action));
  host.append(el);
  requestAnimationFrame(() => el.classList.add('show'));
  let t = timeout ? setTimeout(close, timeout) : null;
  function close() { clearTimeout(t); el.classList.remove('show'); setTimeout(() => el.remove(), 250); }
  return {
    close,
    set(text) { el.querySelector('.toast-msg').textContent = text; },
  };
}
export const errorToast = (e, prefix = '') => {
  console.error(e);
  return toast((prefix ? prefix + ': ' : '') + (e?.message || e), { kind: 'error', timeout: 6000 });
};

// ---------- modal ----------
export function modal({ title, body, actions = [], wide = false, onClose, className = '' }) {
  const backdrop = h('div', { class: 'modal-backdrop' });
  const box = h('div', { class: `modal ${wide ? 'wide' : ''} ${className}`, role: 'dialog', 'aria-modal': 'true' });
  const close = (v) => {
    backdrop.classList.remove('show');
    setTimeout(() => backdrop.remove(), 180);
    document.removeEventListener('keydown', onKey, true);
    onClose?.(v);
  };
  const onKey = e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  document.addEventListener('keydown', onKey, true);
  box.append(
    h('div', { class: 'modal-head' },
      h('h2', null, title || ''),
      h('button', { class: 'icon-btn', 'aria-label': 'Close', html: icon('x'), onclick: () => close() })),
    h('div', { class: 'modal-body' }, body),
  );
  if (actions.length) {
    box.append(h('div', { class: 'modal-foot' }, actions.map(a =>
      h('button', { class: 'btn ' + (a.primary ? 'primary' : '') + (a.danger ? ' danger' : ''), onclick: async () => {
        const r = await a.onClick?.();
        if (r !== false) close(a.value);
      } }, a.label))));
  }
  backdrop.append(box);
  backdrop.addEventListener('pointerdown', e => { if (e.target === backdrop) close(); });
  document.body.append(backdrop);
  requestAnimationFrame(() => backdrop.classList.add('show'));
  return { close, el: box };
}

export function confirmDialog(message, { title = 'Are you sure?', ok = 'OK', danger = false } = {}) {
  return new Promise(res => {
    let result = false;
    modal({
      title, body: h('p', { class: 'muted' }, message),
      actions: [
        { label: 'Cancel' },
        { label: ok, primary: !danger, danger, onClick: () => { result = true; } },
      ],
      onClose: () => res(result),
    });
  });
}

export function promptDialog(label, value = '', { title = '', ok = 'Save', placeholder = '' } = {}) {
  return new Promise(res => {
    let result = null;
    const input = h('input', { class: 'input', value, placeholder });
    const m = modal({
      title: title || label,
      body: h('label', { class: 'field' }, title ? h('span', null, label) : null, input),
      actions: [{ label: 'Cancel' }, { label: ok, primary: true, onClick: () => { result = input.value.trim(); } }],
      onClose: () => res(result),
    });
    input.addEventListener('keydown', e => { if (e.key === 'Enter') { result = input.value.trim(); m.close(); } });
    setTimeout(() => { input.focus(); input.select(); }, 50);
  });
}

// ---------- popover menu ----------
let openMenu = null;
export function closeMenu() { openMenu?.close(); }

/** items: [{label, icon, onClick, danger, checked, disabled} | '-' | {header}] or a custom element */
export function popover(anchor, content, { align = 'end', className = '' } = {}) {
  closeMenu();
  const el = h('div', { class: 'popover ' + className });
  if (Array.isArray(content)) {
    for (const it of content) {
      if (!it) continue;
      if (it === '-') { el.append(h('div', { class: 'menu-sep' })); continue; }
      if (it.header) { el.append(h('div', { class: 'menu-header' }, it.header)); continue; }
      el.append(h('button', {
        class: 'menu-item' + (it.danger ? ' danger' : '') + (it.checked ? ' checked' : ''),
        disabled: it.disabled,
        onclick: () => { close(); it.onClick?.(); },
      }, h('span', { class: 'mi-icon', html: it.checked ? icon('check', 16) : (it.icon ? icon(it.icon, 16) : '') }),
         h('span', null, it.label), it.hint ? h('span', { class: 'mi-hint' }, it.hint) : null));
    }
  } else el.append(content);
  document.body.append(el);
  const r = anchor.getBoundingClientRect();
  const pw = el.offsetWidth, ph = el.offsetHeight;
  let left = align === 'end' ? r.right - pw : align === 'center' ? r.left + r.width / 2 - pw / 2 : r.left;
  left = Math.max(8, Math.min(window.innerWidth - pw - 8, left));
  let top = r.bottom + 6;
  if (top + ph > window.innerHeight - 8) top = Math.max(8, r.top - ph - 6);
  el.style.left = left + 'px';
  el.style.top = top + 'px';
  requestAnimationFrame(() => el.classList.add('show'));
  const onDown = e => { if (!el.contains(e.target) && !anchor.contains(e.target)) close(); };
  const onKey = e => { if (e.key === 'Escape') close(); };
  setTimeout(() => { document.addEventListener('pointerdown', onDown, true); document.addEventListener('keydown', onKey); }, 0);
  function close() {
    if (openMenu?.el !== el) return;
    openMenu = null;
    el.remove();
    document.removeEventListener('pointerdown', onDown, true);
    document.removeEventListener('keydown', onKey);
  }
  openMenu = { el, close };
  return openMenu;
}

export function iconBtn(name, title, onClick, cls = '') {
  return h('button', { class: 'icon-btn ' + cls, title, 'aria-label': title, html: icon(name), onclick: onClick });
}
