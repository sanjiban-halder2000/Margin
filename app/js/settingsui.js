// Settings dialog.
import { h, formatDate } from './util.js';
import { icon } from './icons.js';
import { modal, toast, errorToast, confirmDialog } from './ui.js';
import { settings, googleClientId, applyTheme } from './settings.js';
import { drive } from './drive.js';
import { listModels, aiConfigured, askOnce } from './ai.js';

export const APP_VERSION = '1.0.2';

const LANGS = [
  ['en-US', 'English (US)'], ['en-GB', 'English (UK)'], ['en-IN', 'English (India)'], ['hi-IN', 'Hindi'], ['bn-IN', 'Bengali'],
  ['ta-IN', 'Tamil'], ['te-IN', 'Telugu'], ['mr-IN', 'Marathi'], ['gu-IN', 'Gujarati'], ['kn-IN', 'Kannada'], ['ml-IN', 'Malayalam'],
  ['es-ES', 'Spanish'], ['fr-FR', 'French'], ['de-DE', 'German'], ['it-IT', 'Italian'], ['pt-BR', 'Portuguese'], ['ja-JP', 'Japanese'],
  ['ko-KR', 'Korean'], ['zh-CN', 'Chinese'], ['ar-SA', 'Arabic'], ['ru-RU', 'Russian'],
];

const sel = (value, options, onChange) => {
  const s = h('select', { class: 'input', onchange: () => onChange(s.value) },
    options.map(([v, l]) => h('option', { value: v, selected: v === value }, l)));
  return s;
};
const field = (label, control, help) => h('label', { class: 'field' }, h('span', null, label), control, help ? h('small', { class: 'muted' }, help) : null);
const toggle = (label, key, help) => {
  const cb = h('input', { type: 'checkbox', checked: settings[key], onchange: () => { settings[key] = cb.checked; } });
  return h('label', { class: 'switch-row' }, cb, h('span', null, label, help ? h('small', { class: 'muted block' }, help) : null));
};

export function openSettings(section = 'drive', onClose) {
  const tabs = [
    ['drive', 'Google Drive', 'cloud'],
    ['ai', 'AI', 'sparkles'],
    ['input', 'Pencil & input', 'pen'],
    ['rec', 'Recording', 'mic'],
    ['look', 'Appearance', 'sun'],
    ['about', 'Storage & about', 'info'],
  ];
  const nav = h('nav', { class: 'set-nav' });
  const content = h('div', { class: 'set-content' });
  const show = id => {
    nav.querySelectorAll('button').forEach(b => b.classList.toggle('active', b.dataset.id === id));
    content.textContent = '';
    content.append(SECTIONS[id]());
  };
  for (const [id, label, ic] of tabs) nav.append(h('button', { dataset: { id }, onclick: () => show(id) }, h('span', { html: icon(ic, 16) }), label));
  const m = modal({ title: 'Settings', body: h('div', { class: 'settings' }, nav, content), wide: true, onClose });
  show(section);
  return m;
}

const SECTIONS = {
  drive() {
    const box = h('div');
    const render = () => {
      box.textContent = '';
      const cid = h('input', { class: 'input mono', value: settings.googleClientId || '', placeholder: googleClientId() ? '(set in config.js)' : 'xxxxxxxx.apps.googleusercontent.com' });
      cid.addEventListener('change', () => { settings.googleClientId = cid.value.trim(); render(); });
      const statusText = {
        off: 'Not connected', idle: 'Up to date', syncing: drive.message || 'Syncing…', 'needs-auth': 'Sign-in expired — tap "Sync now"',
        error: 'Error: ' + drive.message, offline: drive.message,
      }[drive.status] || drive.status;
      box.append(
        h('p', { class: 'muted' }, 'Your notebooks are always saved on this device. Connect Google Drive to back them up automatically and use them on all your devices (phone, iPad, laptop). The app creates one tidy folder, "Margin Notes", and can only see files inside it.'),
        drive.connected
          ? h('div', { class: 'card-box' },
            h('div', { class: 'row-between' },
              h('div', null, h('b', null, drive.account.email), h('small', { class: 'muted block' }, statusText + (drive.lastSync ? ' · last sync ' + formatDate(drive.lastSync) : ''))),
              h('span', { class: 'cloud-ok', html: icon(drive.status === 'idle' ? 'cloudCheck' : 'cloud', 22) })),
            h('div', { class: 'btn-row wrap' },
              h('button', { class: 'btn primary', onclick: () => drive.sync({ interactive: true }).then(() => toast('Synced')).catch(e => errorToast(e, 'Sync')).finally(render) }, h('span', { html: icon('refresh', 15) }), 'Sync now'),
              h('button', { class: 'btn', onclick: async () => {
                if (!(await confirmDialog('Choose another Google account. Notebooks on this device will be uploaded to the new account\'s Drive too.', { title: 'Switch Google Drive', ok: 'Choose account' }))) return;
                try { await drive.connect({ switching: true }); toast('Connected to ' + drive.account.email); } catch (e) { errorToast(e); }
                render();
              } }, 'Switch account / Drive'),
              h('button', { class: 'btn danger-text', onclick: async () => {
                if (!(await confirmDialog('Stop syncing with this Google account? Your notebooks stay on this device and in Drive.', { ok: 'Disconnect' }))) return;
                await drive.disconnect(); render();
              } }, 'Disconnect')),
            toggle('Sync automatically', 'autoSync', 'Uploads changes a few seconds after you stop writing, and checks for changes from your other devices.'))
          : h('div', { class: 'card-box' },
            h('button', { class: 'btn primary', disabled: !googleClientId(), onclick: async () => {
              try { await drive.connect(); toast('Connected to ' + drive.account.email); } catch (e) { errorToast(e, 'Google Drive'); }
              render();
            } }, h('span', { html: icon('cloud', 16) }), 'Connect Google Drive'),
            !googleClientId() ? h('p', { class: 'warn' }, 'One-time setup needed: create a free Google "OAuth Client ID" and paste it below. The setup guide (SETUP-GUIDE.md) walks you through it in ~10 minutes.') : null),
        h('details', { class: 'adv', open: !googleClientId() },
          h('summary', null, 'Advanced: Google OAuth Client ID'),
          field('OAuth Client ID', cid, 'Only needed once per website address. Leave empty if it is already in config.js.')));
    };
    const unsub = drive.bus.on('status', () => { if (box.isConnected) render(); else unsub(); });
    render();
    return box;
  },

  ai() {
    const box = h('div');
    const modelPicker = (provider, key, defaults) => {
      const input = h('input', { class: 'input mono', value: settings[key], list: key + '-list' });
      const dl = h('datalist', { id: key + '-list' }, defaults.map(m => h('option', { value: m })));
      input.addEventListener('change', () => { settings[key] = input.value.trim(); });
      const load = h('button', { class: 'btn sm', onclick: async () => {
        try {
          const ms = await listModels(provider);
          dl.textContent = '';
          ms.forEach(m => dl.append(h('option', { value: m })));
          toast(`${ms.length} models available — click the model box to choose`);
        } catch (e) { errorToast(e); }
      } }, 'Load available models');
      return h('div', { class: 'row-inline' }, input, dl, load);
    };
    const keyInput = (key) => {
      const i = h('input', { class: 'input mono', type: 'password', value: settings[key], autocomplete: 'off', placeholder: 'Paste your API key' });
      i.addEventListener('change', () => { settings[key] = i.value.trim(); });
      return i;
    };
    const test = h('button', { class: 'btn', onclick: async () => {
      if (!aiConfigured()) { toast('Add a key first'); return; }
      const t = toast('Testing…', { timeout: 0 });
      try { const r = await askOnce('Reply with just the word: ready'); toast('AI answered: ' + r.trim().slice(0, 60)); } catch (e) { errorToast(e); } finally { t.close(); }
    } }, 'Test connection');
    box.append(
      field('Default assistant', sel(settings.aiProvider, [['gemini', 'Google Gemini (free tier)'], ['claude', 'Anthropic Claude']], v => { settings.aiProvider = v; })),
      h('h4', null, 'Google Gemini'),
      h('p', { class: 'muted' }, 'Free: go to aistudio.google.com, sign in, click "Get API key" → "Create API key", and paste it here. Gemini also transcribes lecture audio.'),
      field('Gemini API key', keyInput('geminiKey')),
      field('Gemini model', modelPicker('gemini', 'geminiModel', ['gemini-flash-latest', 'gemini-pro-latest', 'gemini-flash-lite-latest']), '"gemini-flash-latest" always points to Google\'s current fast model.'),
      h('h4', null, 'Anthropic Claude'),
      h('p', { class: 'muted' }, 'Pay-as-you-go: create a key at console.anthropic.com → API keys. (Claude reads text and images; for audio transcription use Gemini.)'),
      field('Claude API key', keyInput('claudeKey')),
      field('Claude model', modelPicker('claude', 'claudeModel', ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'])),
      h('div', { class: 'btn-row' }, test),
      h('p', { class: 'muted fine' }, 'Keys are stored only on this device (not synced to Drive). Requests go directly from this device to Google or Anthropic.'));
    return box;
  },

  input() {
    return h('div', null,
      field('Drawing with your finger', sel(settings.fingerDraw, [
        ['auto', 'Automatic — finger draws until a stylus/Apple Pencil is used'],
        ['never', 'Stylus only — fingers scroll and zoom'],
        ['always', 'Always — fingers draw too'],
      ], v => { settings.fingerDraw = v; if (v === 'auto') localStorage.removeItem('margin-pen-seen'); })),
      toggle('Pressure sensitivity', 'pressure', 'Line width follows how hard you press (Apple Pencil, Surface Pen, S Pen, Wacom).'),
      field('Pen type', sel(settings.penStyle, [['fountain', 'Fountain pen (pressure)'], ['ballpoint', 'Ballpoint (even width)']], v => { settings.penStyle = v; })),
      h('p', { class: 'muted' }, 'Gestures: pinch to zoom, two fingers to scroll, two-finger tap = undo, three-finger tap = redo. With a mouse: hold Space and drag to scroll, Ctrl + wheel to zoom. Press ? in a notebook for all keyboard shortcuts.'));
  },

  rec() {
    return h('div', null,
      toggle('Live transcription while recording', 'liveTranscribe', 'Uses your browser\'s built-in speech recognition (free). Works in Chrome/Edge on Windows & Mac and Safari on iPhone/iPad. On Android it is turned off during recording (Android doesn\'t allow both at once) — use AI transcription afterwards.'),
      field('Lecture language', sel(settings.speechLang, LANGS.some(l => l[0] === settings.speechLang) ? LANGS : [[settings.speechLang, settings.speechLang], ...LANGS], v => { settings.speechLang = v; })),
      toggle('Automatically transcribe with Gemini when a recording has no live transcript', 'autoAiTranscribe'),
      h('p', { class: 'muted' }, 'Tip: keep the app open and the screen on during a lecture (the app asks the device to stay awake). If the app is closed by accident, the recording so far is recovered next time you open it.'));
  },

  look() {
    return h('div', null,
      field('Theme', sel(settings.theme, [['system', 'Match device'], ['light', 'Light'], ['dark', 'Dark']], v => { settings.theme = v; applyTheme(); })),
      field('Default paper for new notebooks', sel(settings.newDefaults.template, [['lined', 'Lined'], ['grid', 'Grid'], ['dotted', 'Dotted'], ['blank', 'Blank'], ['cornell', 'Cornell'], ['music', 'Music']], v => { settings.newDefaults = { ...settings.newDefaults, template: v }; })));
  },

  about() {
    const usage = h('p', { class: 'muted' }, 'Checking storage…');
    navigator.storage?.estimate?.().then(e => { usage.textContent = `Using ${(e.usage / 1048576).toFixed(1)} MB on this device${e.quota ? ` (available: ${(e.quota / 1073741824).toFixed(1)} GB)` : ''}.`; });
    const persisted = h('p', { class: 'muted' });
    navigator.storage?.persisted?.().then(p => { persisted.textContent = p ? '✓ Storage is protected from automatic clean-up.' : 'Tip: install the app (Add to Home Screen / Install app) so your browser never clears its storage.'; });
    return h('div', null,
      h('h4', null, 'Margin ' + APP_VERSION),
      h('p', null, 'Handwritten notes, PDF & document annotation, lecture recording with transcripts, and AI help — on Windows, Mac, Android, iPhone and iPad.'),
      usage, persisted,
      h('div', { class: 'btn-row' },
        h('button', { class: 'btn', onclick: () => navigator.storage?.persist?.().then(ok => toast(ok ? 'Storage protected' : 'The browser decides this automatically; installing the app helps.')) }, 'Protect storage'),
        h('button', { class: 'btn', onclick: async () => {
          const reg = await navigator.serviceWorker?.getRegistration();
          await reg?.update();
          toast('Checked for updates');
        } }, 'Check for app update')),
      h('p', { class: 'muted fine' },
        h('a', { href: 'about.html', target: '_blank', rel: 'noopener' }, 'About Margin'), ' · ',
        h('a', { href: 'privacy.html', target: '_blank', rel: 'noopener' }, 'Privacy policy'), ' · ',
        h('a', { href: 'terms.html', target: '_blank', rel: 'noopener' }, 'Terms of service')),
      h('p', { class: 'muted fine' }, 'Open-source components: PDF.js (Apache-2.0), pdf-lib (MIT), mammoth.js (BSD-2).'));
  },
};
