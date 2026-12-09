// AI helpers: Google Gemini (free tier available) and Anthropic Claude.
// Calls go straight from your device to the provider with YOUR key (stored only on this device).
// Plain fetch() is used on purpose: the app has no build step, so it keeps working for years
// without npm packages to update.
import { h, blobToBase64, escapeHtml, formatTime } from './util.js';
import { icon } from './icons.js';
import { toast, errorToast, iconBtn } from './ui.js';
import { settings } from './settings.js';

const GEMINI = 'https://generativelanguage.googleapis.com';
const CLAUDE = 'https://api.anthropic.com';
const CLAUDE_VERSION = '2026-10-21';
// Models that accept server-side refusal fallbacks (re-run on another model if a safety filter declines).
const CLAUDE_FALLBACK_MODELS = /^claude-(opus-5|fable-5|sonnet-5-5)/;

export function aiConfigured(p = settings.aiProvider) {
  return p === 'gemini' ? !!settings.geminiKey?.trim() : !!settings.claudeKey?.trim();
}
const geminiModel = () => (settings.geminiModel || 'gemini-flash-latest').replace(/^models\//, '');

// ---------- streaming helpers ----------
async function* sse(res) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i).replace(/^\r?\n\r?\n/, '');
      const data = block.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
      if (data && data !== '[DONE]') { try { yield JSON.parse(data); } catch { /* partial */ } }
    }
  }
}

async function errorFrom(res, who) {
  let msg = `${who} error ${res.status}`;
  try {
    const j = await res.json();
    msg = j.error?.message || j.message || msg;
  } catch { /* not json */ }
  if (res.status === 401 || res.status === 403 || /api.?key/i.test(msg)) msg += ' — check your API key in Settings → AI.';
  if (res.status === 429) msg += ' — rate limit reached; wait a minute and try again.';
  if (res.status === 404) msg += ' — the model name may be outdated; pick another model in Settings → AI.';
  const e = new Error(msg); e.status = res.status; return e;
}

const splitDataUrl = u => { const m = /^data:([^;]+);base64,(.*)$/.exec(u); return m ? { mime: m[1], data: m[2] } : null; };

// ---------- chat ----------
/**
 * messages: [{role:'user'|'assistant', text, images:[dataUrl]}]
 * Returns the full text; onText(partialText) is called as it streams.
 */
export async function chat(messages, { system = '', onText = () => {}, provider = settings.aiProvider, signal } = {}) {
  if (!aiConfigured(provider)) throw new Error(`Add your ${provider === 'gemini' ? 'Gemini' : 'Claude'} API key in Settings → AI.`);
  return provider === 'gemini' ? geminiChat(messages, { system, onText, signal }) : claudeChat(messages, { system, onText, signal });
}

async function geminiChat(messages, { system, onText, signal }) {
  const contents = messages.map(m => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [
      ...(m.images || []).map(u => { const d = splitDataUrl(u); return { inline_data: { mime_type: d.mime, data: d.data } }; }),
      ...(m.parts || []),
      { text: m.text || ' ' },
    ],
  }));
  const body = { contents };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  const res = await fetch(`${GEMINI}/v1beta/models/${encodeURIComponent(geminiModel())}:streamGenerateContent?alt=sse`, {
    method: 'POST', signal,
    headers: { 'content-type': 'application/json', 'x-goog-api-key': settings.geminiKey.trim() },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await errorFrom(res, 'Gemini');
  let text = '';
  for await (const ev of sse(res)) {
    if (ev.error) throw new Error(ev.error.message || 'Gemini error');
    const c = ev.candidates?.[0];
    for (const p of c?.content?.parts || []) if (p.text && !p.thought) { text += p.text; onText(text); }
    if (c?.finishReason === 'SAFETY') { text += '\n\n_(Gemini stopped this answer for safety reasons.)_'; onText(text); }
  }
  return text;
}

async function claudeChat(messages, { system, onText, signal }, useFallbacks = true) {
  const model = settings.claudeModel || 'claude-opus-5-5';
  const body = {
    model,
    max_tokens: 16000,
    stream: true,
    messages: messages.map(m => ({
      role: m.role,
      content: [
        ...(m.images || []).map(u => { const d = splitDataUrl(u); return { type: 'image', source: { type: 'base64', media_type: d.mime, data: d.data } }; }),
        { type: 'text', text: m.text || ' ' },
      ],
    })),
  };
  if (system) body.system = system;
  const headers = {
    'content-type': 'application/json',
    'x-api-key': settings.claudeKey.trim(),
    'anthropic-version': CLAUDE_VERSION,
    'anthropic-dangerous-direct-browser-access': 'true',
  };
  if (useFallbacks && CLAUDE_FALLBACK_MODELS.test(model)) {
    body.fallbacks = 'default';
    headers['anthropic-beta'] = 'server-side-fallback-2026-07-01';
  }
  const res = await fetch(`${CLAUDE}/v1/messages`, { method: 'POST', signal, headers, body: JSON.stringify(body) });
  if (!res.ok) {
    const err = await errorFrom(res, 'Claude');
    if (res.status === 400 && body.fallbacks && /fallback|beta/i.test(err.message)) return claudeChat(messages, { system, onText, signal }, false);
    throw err;
  }
  let text = '';
  for await (const ev of sse(res)) {
    if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') { text += ev.delta.text; onText(text); }
    else if (ev.type === 'message_delta' && ev.delta?.stop_reason === 'refusal') { text += '\n\n_(Claude declined to answer this request.)_'; onText(text); }
    else if (ev.type === 'error') throw new Error(ev.error?.message || 'Claude error');
  }
  return text;
}

export async function askOnce(prompt, opts = {}) {
  return chat([{ role: 'user', text: prompt, images: opts.images }], opts);
}

export async function listModels(provider) {
  if (provider === 'gemini') {
    const out = [];
    let pageToken = '';
    do {
      const res = await fetch(`${GEMINI}/v1beta/models?pageSize=200${pageToken ? '&pageToken=' + pageToken : ''}`, { headers: { 'x-goog-api-key': settings.geminiKey.trim() } });
      if (!res.ok) throw await errorFrom(res, 'Gemini');
      const j = await res.json();
      for (const m of j.models || []) if ((m.supportedGenerationMethods || []).includes('generateContent') && /gemini/i.test(m.name)) out.push(m.name.replace(/^models\//, ''));
      pageToken = j.nextPageToken || '';
    } while (pageToken);
    return out;
  }
  const res = await fetch(`${CLAUDE}/v1/models?limit=100`, {
    headers: { 'x-api-key': settings.claudeKey.trim(), 'anthropic-version': CLAUDE_VERSION, 'anthropic-dangerous-direct-browser-access': 'true' },
  });
  if (!res.ok) throw await errorFrom(res, 'Claude');
  const j = await res.json();
  return (j.data || []).map(m => m.id);
}

// ---------- audio transcription (Gemini) ----------
const TRANSCRIBE_PROMPT = `Transcribe this lecture recording verbatim, in the language that is spoken.
Split it into short segments of 1-3 sentences. Output every segment on its own line in exactly this format:
[mm:ss] spoken text
(use [h:mm:ss] after the first hour). Timestamps are when the segment starts. Output only transcript lines, nothing else.`;

async function uploadGeminiFile(blob, mime, onStatus) {
  onStatus?.('Uploading audio to Gemini…');
  const key = settings.geminiKey.trim();
  const start = await fetch(`${GEMINI}/upload/v1beta/files`, {
    method: 'POST',
    headers: {
      'x-goog-api-key': key,
      'X-Goog-Upload-Protocol': 'resumable', 'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(blob.size), 'X-Goog-Upload-Header-Content-Type': mime,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ file: { display_name: 'lecture-audio' } }),
  });
  if (!start.ok) throw await errorFrom(start, 'Gemini upload');
  const url = start.headers.get('x-goog-upload-url');
  if (!url) throw new Error('Gemini upload URL missing.');
  const up = await fetch(url, { method: 'POST', headers: { 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize' }, body: blob });
  if (!up.ok) throw await errorFrom(up, 'Gemini upload');
  let file = (await up.json()).file;
  for (let i = 0; i < 90 && file.state === 'PROCESSING'; i++) {
    onStatus?.('Gemini is processing the audio…');
    await new Promise(r => setTimeout(r, 2000));
    const r = await fetch(`${GEMINI}/v1beta/${file.name}`, { headers: { 'x-goog-api-key': key } });
    if (r.ok) file = await r.json();
  }
  if (file.state === 'FAILED') throw new Error('Gemini could not process this audio file.');
  return file;
}

export function parseTranscript(text) {
  const segs = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*\[?(?:(\d{1,2}):)?(\d{1,3}):(\d{2})(?:\.\d+)?\]?\s*[-–:]?\s*(.+)$/.exec(line);
    if (m) segs.push({ t: (+(m[1] || 0)) * 3600 + (+m[2]) * 60 + (+m[3]), text: m[4].trim() });
    else if (line.trim() && segs.length) segs[segs.length - 1].text += ' ' + line.trim();
  }
  return segs;
}

export async function transcribeAudio(blob, mime, onStatus) {
  const base = (mime || blob.type || 'audio/webm').split(';')[0];
  const candidates = [...new Set([base, base === 'audio/webm' ? 'audio/ogg' : base === 'audio/mp4' ? 'audio/aac' : base])];
  let lastErr;
  for (const m of candidates) {
    try {
      let part;
      if (blob.size < 14 * 1024 * 1024) {
        onStatus?.('Sending audio to Gemini…');
        part = { inline_data: { mime_type: m, data: await blobToBase64(blob) } };
      } else {
        const f = await uploadGeminiFile(blob, m, onStatus);
        part = { file_data: { mime_type: m, file_uri: f.uri } };
      }
      onStatus?.('Gemini is transcribing…');
      const text = await chat([{ role: 'user', parts: [part], text: TRANSCRIBE_PROMPT }], {
        provider: 'gemini',
        onText: t => onStatus?.(`Transcribing… ${t.split('\n').length} lines so far`),
      });
      return parseTranscript(text);
    } catch (e) {
      lastErr = e;
      if (!/mime|unsupported|invalid.*(audio|argument)/i.test(e.message)) throw e;
    }
  }
  throw lastErr;
}

// ---------- tiny markdown renderer for answers ----------
export function md(src) {
  const lines = escapeHtml(src).split('\n');
  let html = '', inList = null, inCode = false;
  const inline = s => s
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<i>$2</i>')
    .replace(/_\(([^)]+)\)_/g, '<i>($1)</i>');
  const closeList = () => { if (inList) { html += `</${inList}>`; inList = null; } };
  for (const l of lines) {
    if (/^```/.test(l)) { closeList(); html += inCode ? '</pre>' : '<pre>'; inCode = !inCode; continue; }
    if (inCode) { html += l + '\n'; continue; }
    let m;
    if ((m = /^(#{1,4})\s+(.*)/.exec(l))) { closeList(); html += `<h${m[1].length + 2}>${inline(m[2])}</h${m[1].length + 2}>`; }
    else if ((m = /^\s*[-*•]\s+(.*)/.exec(l))) { if (inList !== 'ul') { closeList(); html += '<ul>'; inList = 'ul'; } html += `<li>${inline(m[1])}</li>`; }
    else if ((m = /^\s*\d+[.)]\s+(.*)/.exec(l))) { if (inList !== 'ol') { closeList(); html += '<ol>'; inList = 'ol'; } html += `<li>${inline(m[1])}</li>`; }
    else if (!l.trim()) { closeList(); }
    else { closeList(); html += `<p>${inline(l)}</p>`; }
  }
  closeList();
  if (inCode) html += '</pre>';
  return html;
}

// ---------- the AI side panel ----------
export class AIPanel {
  constructor(ed) {
    this.ed = ed;
    this.title = 'AI assistant';
    this.history = [];
    this.pendingImages = [];
    this.el = h('div', { class: 'panel-body ai-panel' });
    this.build();
  }

  build() {
    this.el.textContent = '';
    const provider = h('select', { class: 'mini-select', onchange: e => { settings.aiProvider = e.target.value; this.build(); } },
      h('option', { value: 'gemini', selected: settings.aiProvider === 'gemini' }, 'Gemini'),
      h('option', { value: 'claude', selected: settings.aiProvider === 'claude' }, 'Claude'));
    if (!aiConfigured()) {
      this.el.append(h('div', { class: 'ai-setup' },
        h('div', { class: 'row-between' }, h('b', null, 'Connect an AI'), provider),
        h('p', null, settings.aiProvider === 'gemini'
          ? 'Gemini has a free tier. Get a key at aistudio.google.com → "Get API key", then paste it in Settings → AI.'
          : 'Claude needs an API key from console.anthropic.com (pay-as-you-go). Paste it in Settings → AI.'),
        h('button', { class: 'btn primary', onclick: async () => { const { openSettings } = await import('./settingsui.js'); openSettings('ai', () => this.build()); } }, 'Open AI settings')));
      return;
    }
    this.ctx = {
      page: h('input', { type: 'checkbox', checked: true }),
      doc: h('input', { type: 'checkbox', checked: !!this.ed.doc }),
      notebook: h('input', { type: 'checkbox' }),
      transcript: h('input', { type: 'checkbox', checked: false }),
    };
    const chip = (key, label, show = true) => show ? h('label', { class: 'ctx-chip' }, this.ctx[key], label) : null;
    this.msgs = h('div', { class: 'ai-msgs' });
    this.input = h('textarea', { class: 'ai-input', rows: 2, placeholder: 'Ask anything about your notes…' });
    this.input.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); this.send(); }
    });
    this.thumbs = h('div', { class: 'ai-thumbs' });
    const quick = (label, prompt, opts = {}) => h('button', { class: 'chip-btn', onclick: () => this.run(prompt, { label, ...opts }) }, label);
    this.el.append(
      h('div', { class: 'row-between' }, h('small', { class: 'muted' }, 'Include:'), provider),
      h('div', { class: 'ctx-row' },
        chip('page', 'This page'), chip('doc', 'Side document', !!this.ed.doc),
        chip('notebook', 'Whole notebook'), chip('transcript', 'Lecture transcripts', !!this.ed.nb.recordings?.length)),
      h('div', { class: 'quick-row' },
        quick('Summarize page', 'Summarize this page as concise study notes with bullet points.'),
        quick('Explain simply', 'Explain the content of this page simply, as if teaching a classmate. Include an example.'),
        quick('Handwriting → text', 'Transcribe all handwriting on this page into clean typed text. Keep the structure (headings, bullets, equations in LaTeX). Reply only with the transcription.', { insert: true }),
        quick('Quiz me', 'Write 5 quiz questions (mix of multiple choice and short answer) based on this material, then the answers at the end.'),
        quick('Flashcards', 'Make 10 flashcards from this material in the format "Q: … / A: …".'),
        this.ed.nb.recordings?.length ? quick('Lecture summary', 'Using the lecture transcripts, write structured study notes: overview, key concepts, definitions and likely exam questions.', { forceTranscript: true }) : null),
      this.msgs,
      this.thumbs,
      h('div', { class: 'ai-compose' }, this.input,
        iconBtn('image', 'Attach the current page as an image', async () => { this.pendingImages.push(await this.ed.currentPageImage()); this.renderThumbs(); }, 'sm'),
        h('button', { class: 'icon-btn primary-icon', title: 'Send', html: icon('send', 18), onclick: () => this.send() })),
      h('small', { class: 'muted fine' }, `Using ${settings.aiProvider === 'gemini' ? 'Gemini · ' + geminiModel() : 'Claude · ' + settings.claudeModel}. Your key stays on this device.`));
    for (const m of this.history) this.renderMsg(m);
  }

  onOpen() { setTimeout(() => this.input?.focus(), 50); }

  renderThumbs() {
    this.thumbs.textContent = '';
    this.pendingImages.forEach((u, i) => this.thumbs.append(h('div', { class: 'ai-thumb' }, h('img', { src: u }),
      h('button', { class: 'x', html: icon('x', 12), onclick: () => { this.pendingImages.splice(i, 1); this.renderThumbs(); } }))));
  }

  prefill(text, images = []) {
    if (!this.input) return;
    this.input.value = text;
    this.pendingImages.push(...images);
    this.renderThumbs();
    this.input.focus();
  }

  async run(prompt, opts = {}) {
    if (!aiConfigured()) { this.build(); return; }
    if (opts.forceTranscript && this.ctx) this.ctx.transcript.checked = true;
    await this.send(prompt, opts);
  }

  async buildSystem(opts) {
    const parts = ['You are a helpful study assistant inside a handwritten note-taking app. Answer clearly and concisely, using Markdown (headings, bullets). Use LaTeX for math when helpful.'];
    const add = (label, text, limit) => { if (text?.trim()) parts.push(`\n<${label}>\n${text.slice(0, limit)}\n</${label}>`); };
    if (this.ctx?.doc.checked && this.ed.doc) add('side_document', this.ed.contextText('doc'), 400000);
    if (this.ctx?.notebook.checked) add('notebook_typed_text', this.ed.contextText('notebook'), 300000);
    if (this.ctx?.transcript.checked || opts.forceTranscript) add('lecture_transcripts', this.ed.contextText('transcript'), 400000);
    if (this.ctx?.page.checked) add('current_page_text', this.ed.contextText('page'), 50000);
    return parts.join('\n');
  }

  async send(text, opts = {}) {
    text = (text ?? this.input.value).trim();
    if (!text || this.busy) return;
    this.input.value = '';
    const images = [...this.pendingImages, ...(opts.images || [])];
    this.pendingImages = [];
    this.renderThumbs();
    if (this.ctx?.page.checked && !opts.images) {
      try { images.unshift(await this.ed.currentPageImage()); } catch (e) { console.warn(e); }
    }
    const userMsg = { role: 'user', text, images, label: opts.label };
    this.history.push(userMsg);
    this.renderMsg(userMsg);
    const reply = { role: 'assistant', text: '', insertTarget: opts.insertTarget, insert: opts.insert || !!opts.insertTarget };
    this.history.push(reply);
    const el = this.renderMsg(reply);
    this.busy = true;
    this.abort = new AbortController();
    try {
      const system = await this.buildSystem(opts);
      // Only the latest message carries images (keeps requests small).
      const msgs = this.history.slice(0, -1).map((m, i, arr) => ({ role: m.role, text: m.text, images: i === arr.length - 1 ? m.images : [] }));
      await chat(msgs, {
        system, signal: this.abort.signal,
        onText: t => { reply.text = t; el.body.innerHTML = md(t); this.msgs.scrollTop = this.msgs.scrollHeight; },
      });
      if (!reply.text) { reply.text = '(no answer)'; el.body.innerHTML = md(reply.text); }
      el.actions.hidden = false;
      if (opts.insertTarget && reply.text) this.ed.insertAIText(reply.text.trim(), opts.insertTarget);
    } catch (e) {
      if (e.name !== 'AbortError') { el.body.innerHTML = `<p class="err">${escapeHtml(e.message)}</p>`; el.actions.hidden = true; reply.text = ''; this.history.splice(-2, 2); }
    } finally {
      this.busy = false;
    }
  }

  renderMsg(m) {
    const body = h('div', { class: 'ai-body' });
    if (m.role === 'user') body.textContent = m.label || m.text;
    else body.innerHTML = m.text ? md(m.text) : '<span class="typing"><i></i><i></i><i></i></span>';
    const actions = h('div', { class: 'ai-actions', hidden: m.role === 'user' || !m.text },
      h('button', { class: 'link-btn', onclick: () => { navigator.clipboard?.writeText(m.text); toast('Copied'); } }, 'Copy'),
      h('button', { class: 'link-btn', onclick: () => this.ed.insertAIText(m.text.trim(), m.insertTarget) }, 'Add to page'));
    const wrap = h('div', { class: 'ai-msg ' + m.role },
      m.images?.length && m.role === 'user' ? h('div', { class: 'ai-msg-imgs' }, m.images.map(u => h('img', { src: u }))) : null,
      body, actions);
    this.msgs.append(wrap);
    this.msgs.scrollTop = this.msgs.scrollHeight;
    return { body, actions };
  }

  destroy() { this.abort?.abort(); }
}

void errorToast; void formatTime;
