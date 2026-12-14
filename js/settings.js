// User preferences, kept in localStorage (small, synchronous).
import { Emitter } from './util.js';

const KEY = 'margin-settings-v1';
const DEFAULTS = {
  theme: 'system',            // system | light | dark
  fingerDraw: 'auto',         // auto (until a stylus is seen) | always | never
  pressure: true,
  colors: ['#1f2937', '#2563eb', '#dc2626', '#16a34a', '#9333ea'],
  hlColors: ['#fde047', '#86efac', '#93c5fd', '#f9a8d4'],
  penStyle: 'fountain',       // fountain (pressure) | ballpoint
  penWidths: [1.2, 2.2, 3.8],
  hlWidths: [10, 16, 24],
  textSize: 16,
  newDefaults: { template: 'lined', paper: 'white', size: 'A4', landscape: false },
  // AI
  aiProvider: 'gemini',       // gemini | claude
  geminiKey: '',
  geminiModel: 'gemini-flash-latest',
  claudeKey: '',
  claudeModel: 'claude-opus-5-5',
  // Recording
  liveTranscribe: true,
  speechLang: navigator.language || 'en-US',
  autoAiTranscribe: false,
  // Google Drive
  googleClientId: '',
  autoSync: true,
  librarySort: 'updated',
};

let data = { ...DEFAULTS };
try { data = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch { /* corrupted -> defaults */ }

export const settingsBus = new Emitter();

export const settings = new Proxy(data, {
  set(target, prop, value) {
    target[prop] = value;
    try { localStorage.setItem(KEY, JSON.stringify(target)); } catch (e) { console.warn(e); }
    settingsBus.emit('change', prop, value);
    return true;
  },
});

export function googleClientId() {
  return (settings.googleClientId || window.MARGIN_CONFIG?.googleClientId || '').trim();
}

export function applyTheme() {
  const t = settings.theme;
  const dark = t === 'dark' || (t === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', dark ? '#16171b' : '#f6f6f8');
}
matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', applyTheme);
