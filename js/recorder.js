// Lecture recording: audio capture, live speech-to-text, crash recovery,
// playback with transcript and "replay ink in sync with audio".
import { h, uid, Emitter, formatTime, formatDate, downloadBlob, safeFileName } from './util.js';
import { icon } from './icons.js';
import { toast, errorToast, confirmDialog, promptDialog, iconBtn } from './ui.js';
import * as store from './store.js';
import { settings } from './settings.js';
import * as ink from './ink.js';
import { transcribeAudio, aiConfigured, askOnce } from './ai.js';

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
export const isAndroid = /Android/i.test(navigator.userAgent);
const PROGRESS_KEY = 'rec-progress';

function pickMime() {
  const opts = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/aac'];
  for (const m of opts) if (window.MediaRecorder?.isTypeSupported?.(m)) return m;
  return '';
}

class Recorder {
  constructor() {
    this.bus = new Emitter();
    this.active = false;
    this.paused = false;
  }
  activeFor(nbId) { return this.active && this.nbId === nbId; }
  elapsed() {
    if (!this.active) return 0;
    return (this.accum + (this.paused ? 0 : performance.now() - this.segStart)) / 1000;
  }

  async start(nb) {
    if (this.active) throw new Error('Already recording');
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) throw new Error('Audio recording is not supported in this browser.');
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    const mime = pickMime();
    const mr = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 32000 } : undefined);
    this.mime = mr.mimeType || mime || 'audio/webm';
    this.chunks = [];
    mr.ondataavailable = e => { if (e.data?.size) this.chunks.push(e.data); };
    mr.start(1000);
    Object.assign(this, { stream, mr, active: true, paused: false, nbId: nb.id, nbTitle: nb.title, recId: uid('r'), startedAt: Date.now(), accum: 0, segStart: performance.now(), transcript: [], interim: '' });
    this.saveTimer = setInterval(() => this.persist(), 15000);
    try { this.wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* not supported */ }
    this.onVis = async () => { if (document.visibilityState === 'visible' && this.active && (!this.wakeLock || this.wakeLock.released)) { try { this.wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* ignore */ } } };
    document.addEventListener('visibilitychange', this.onVis);
    this.speechOn = !!(settings.liveTranscribe && SR && !isAndroid);
    if (this.speechOn) this.startSpeech();
    this.bus.emit('state');
  }

  startSpeech() {
    try {
      const sr = new SR();
      sr.continuous = true;
      sr.interimResults = true;
      sr.lang = settings.speechLang || 'en-US';
      sr.onresult = e => {
        let interim = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const r = e.results[i];
          if (r.isFinal) {
            const text = r[0].transcript.trim();
            if (text) this.transcript.push({ t: Math.max(0, Math.round(((this.segT ?? this.elapsed()) - 0.5) * 10) / 10), text });
            this.segT = null;
          } else {
            if (this.segT == null) this.segT = this.elapsed();
            interim += r[0].transcript;
          }
        }
        this.interim = interim;
        this.bus.emit('transcript');
      };
      sr.onerror = e => {
        if (e.error === 'not-allowed' || e.error === 'service-not-allowed' || e.error === 'language-not-supported') {
          this.speechOn = false;
          toast('Live transcription isn\'t available here — the audio is still recorded. Use "Transcribe with AI" afterwards.', { timeout: 7000 });
        }
      };
      sr.onend = () => {
        if (this.active && !this.paused && this.speechOn) setTimeout(() => { try { sr.start(); } catch { /* already started */ } }, 300);
      };
      sr.start();
      this.sr = sr;
    } catch (e) { console.warn('speech', e); this.speechOn = false; }
  }

  pause() {
    if (!this.active || this.paused) return;
    this.mr.pause();
    this.accum += performance.now() - this.segStart;
    this.paused = true;
    try { this.sr?.stop(); } catch { /* ignore */ }
    this.bus.emit('state');
  }
  resume() {
    if (!this.active || !this.paused) return;
    this.mr.resume();
    this.segStart = performance.now();
    this.paused = false;
    if (this.speechOn) { try { this.sr?.start(); } catch { /* ignore */ } }
    this.bus.emit('state');
  }

  async persist() {
    if (!this.active) return;
    try {
      await store.kvSet(PROGRESS_KEY, {
        nbId: this.nbId, recId: this.recId, mime: this.mime, startedAt: this.startedAt,
        duration: this.elapsed(), transcript: this.transcript, blob: new Blob(this.chunks, { type: this.mime }),
      });
    } catch (e) { console.warn('persist recording', e); }
  }

  async stop() {
    if (!this.active) return null;
    const duration = this.elapsed();
    await new Promise(res => { this.mr.onstop = res; try { this.mr.stop(); } catch { res(); } });
    this.stream.getTracks().forEach(t => t.stop());
    this.speechOn = false;
    try { this.sr?.stop(); } catch { /* ignore */ }
    clearInterval(this.saveTimer);
    document.removeEventListener('visibilitychange', this.onVis);
    try { await this.wakeLock?.release(); } catch { /* ignore */ }
    const blob = new Blob(this.chunks, { type: this.mime });
    const ext = this.mime.includes('mp4') || this.mime.includes('aac') ? 'm4a' : this.mime.includes('ogg') ? 'ogg' : 'webm';
    const title = `Lecture ${new Date(this.startedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`;
    const asset = await store.putAsset(blob, { name: `${safeFileName(this.nbTitle)} - ${title}.${ext}`.replace(/[:,]/g, '-'), type: this.mime, kind: 'recording' });
    const rec = { id: this.recId, asset, mime: this.mime, duration: Math.round(duration), createdAt: this.startedAt, title, transcript: this.transcript, transcriptSource: this.transcript.length ? 'live' : null };
    this.active = false; this.paused = false; this.chunks = []; this.sr = null;
    await store.kvDel(PROGRESS_KEY);
    this.bus.emit('state');
    return rec;
  }
}

export const recorder = new Recorder();

/** After a crash / closed tab during a lecture, put the saved part back into its notebook. */
export async function recoverRecording() {
  const p = await store.kvGet(PROGRESS_KEY);
  if (!p || recorder.active) return;
  await store.kvDel(PROGRESS_KEY);
  const nb = await store.loadNotebook(p.nbId);
  if (!nb || !p.blob?.size) return;
  const asset = await store.putAsset(p.blob, { name: 'Recovered recording', type: p.mime, kind: 'recording' });
  nb.recordings = [...(nb.recordings || []), {
    id: p.recId, asset, mime: p.mime, duration: Math.round(p.duration || 0), createdAt: p.startedAt,
    title: 'Recovered lecture ' + new Date(p.startedAt).toLocaleString(), transcript: p.transcript || [], transcriptSource: 'live',
  }];
  await store.saveNotebook(nb);
  toast(`Recovered an interrupted recording in "${nb.title}"`, { timeout: 7000 });
}

// ---------- the red bar shown while recording ----------
export class RecordingBar {
  constructor(ed) {
    this.ed = ed;
    this.time = h('span', { class: 'rec-time' }, '0:00');
    this.live = h('span', { class: 'rec-live' }, recorder.speechOn ? 'Listening…' : (isAndroid ? 'Recording audio (transcribe with AI afterwards)' : 'Recording audio'));
    this.pauseBtn = iconBtn('pause', 'Pause', () => { recorder.paused ? recorder.resume() : recorder.pause(); this.update(); }, 'sm');
    this.el = h('div', { class: 'recbar' },
      h('span', { class: 'rec-dot' }), this.time, this.live, this.pauseBtn,
      h('button', { class: 'btn sm danger', onclick: () => ed.stopRecording() }, h('span', { html: icon('stop', 14) }), 'Stop'));
    this.timer = setInterval(() => this.update(), 500);
    this.unsub = recorder.bus.on('transcript', () => {
      const last = recorder.interim || recorder.transcript[recorder.transcript.length - 1]?.text || '';
      this.live.textContent = last.slice(-140);
    });
    this.update();
  }
  update() {
    this.time.textContent = formatTime(recorder.elapsed());
    this.pauseBtn.innerHTML = icon(recorder.paused ? 'play' : 'pause', 18);
    this.el.classList.toggle('paused', recorder.paused);
  }
  destroy() { clearInterval(this.timer); this.unsub(); this.el.remove(); }
}

// ---------- recordings panel ----------
export class RecordingsPanel {
  constructor(ed) {
    this.ed = ed;
    this.title = 'Recordings';
    this.el = h('div', { class: 'panel-body' });
    this.render();
  }
  destroy() { this.stopReplay(); this.audio?.pause(); if (this.url) URL.revokeObjectURL(this.url); }

  render() {
    this.stopReplay();
    this.audio?.pause();
    this.current = null;
    const recs = (this.ed.nb.recordings || []).slice().sort((a, b) => b.createdAt - a.createdAt);
    this.el.textContent = '';
    this.el.append(h('button', { class: 'btn primary block', onclick: () => this.ed.toggleRecording() }, h('span', { html: icon(recorder.activeFor(this.ed.nb.id) ? 'stop' : 'mic', 16) }), recorder.activeFor(this.ed.nb.id) ? 'Stop recording' : 'Record a lecture'));
    if (!recs.length) {
      this.el.append(h('p', { class: 'muted' }, 'Record a lecture while you write. Your notes are linked to the audio, and the speech is transcribed. Tip: keep the screen on during long lectures.'));
      return;
    }
    for (const r of recs) {
      this.el.append(h('button', { class: 'rec-item', onclick: () => this.open(r) },
        h('span', { html: icon('headphones', 18) }),
        h('span', { class: 'rec-meta' }, h('b', null, r.title), h('small', null, `${formatDate(r.createdAt)} · ${formatTime(r.duration)} · ${r.transcript?.length ? 'transcript ✓' : 'no transcript'}`)),
        h('span', { html: icon('chevronRight', 16) })));
    }
  }

  async play(r, t) { await this.open(r); if (this.audio) { this.audio.currentTime = Math.max(0, t - 1); this.audio.play().catch(() => {}); } }

  async open(r) {
    this.current = r;
    this.el.textContent = '';
    const back = h('button', { class: 'link-btn', onclick: () => this.render() }, h('span', { html: icon('back', 14) }), 'All recordings');
    this.audio = h('audio', { controls: true, preload: 'metadata', class: 'audio' });
    this.trList = h('div', { class: 'transcript' });
    const replayToggle = h('input', { type: 'checkbox' });
    replayToggle.addEventListener('change', () => replayToggle.checked ? this.startReplay(r) : this.stopReplay());
    const hasLinkedInk = this.ed.nb.pages.some(p => p.strokes.some(s => s.rec?.id === r.id)) || (this.ed.nb.docs || []).some(d => d.pages.some(p => p.strokes.some(s => s.rec?.id === r.id)));
    this.el.append(back,
      h('div', { class: 'rec-title' }, h('b', null, r.title), iconBtn('edit', 'Rename', async () => {
        const t = await promptDialog('Recording name', r.title); if (t) { r.title = t; this.ed.dirty(); this.open(r); }
      }, 'sm')),
      this.audio,
      hasLinkedInk ? h('label', { class: 'switch-row' }, replayToggle, h('span', null, 'Replay my notes with the audio (tap ink to jump)')) : null,
      h('div', { class: 'btn-row wrap' },
        h('button', { class: 'btn sm', onclick: () => this.transcribeWithAI(r) }, h('span', { html: icon('sparkles', 14) }), r.transcript?.length ? 'Re-transcribe (AI)' : 'Transcribe (AI)'),
        h('button', { class: 'btn sm', disabled: !r.transcript?.length, onclick: () => this.summarize(r) }, h('span', { html: icon('sparkles', 14) }), 'Summarize'),
        h('button', { class: 'btn sm', disabled: !r.transcript?.length, onclick: () => this.insertTranscript(r) }, h('span', { html: icon('insert', 14) }), 'Add to notebook'),
        iconBtn('download', 'Download audio', async () => { const b = await store.getAssetBlob(r.asset); downloadBlob(b, safeFileName(r.title) + (r.mime.includes('mp4') ? '.m4a' : '.webm')); }, 'sm'),
        iconBtn('trash', 'Delete recording', async () => {
          if (!(await confirmDialog('Delete this recording and its transcript?', { ok: 'Delete', danger: true }))) return;
          this.ed.nb.recordings = this.ed.nb.recordings.filter(x => x.id !== r.id);
          this.ed.dirty(); this.render();
        }, 'sm')),
      h('h4', null, 'Transcript'), this.trList);
    this.renderTranscript(r);
    try {
      const blob = await store.getAssetBlob(r.asset);
      if (this.url) URL.revokeObjectURL(this.url);
      this.url = URL.createObjectURL(blob);
      this.audio.src = this.url;
    } catch (e) { errorToast(e); }
    this.audio.addEventListener('timeupdate', () => this.onTime());
  }

  renderTranscript(r) {
    this.trList.textContent = '';
    if (!r.transcript?.length) {
      this.trList.append(h('p', { class: 'muted' }, aiConfigured('gemini')
        ? 'No transcript yet. Tap "Transcribe (AI)" — Gemini will write it with timestamps.'
        : 'No transcript yet. Add a free Gemini API key in Settings → AI to transcribe recordings.'));
      return;
    }
    this.segEls = r.transcript.map(s => {
      const el = h('button', { class: 'seg', onclick: () => { this.audio.currentTime = s.t; this.audio.play().catch(() => {}); } },
        h('small', null, formatTime(s.t)), h('span', null, s.text));
      this.trList.append(el);
      return el;
    });
  }

  onTime() {
    const r = this.current; if (!r) return;
    const t = this.audio.currentTime;
    if (this.segEls && r.transcript?.length) {
      let idx = -1;
      for (let i = 0; i < r.transcript.length; i++) if (r.transcript[i].t <= t) idx = i; else break;
      if (idx !== this.lastSeg) {
        this.segEls[this.lastSeg]?.classList.remove('now');
        this.segEls[idx]?.classList.add('now');
        this.segEls[idx]?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        this.lastSeg = idx;
      }
    }
    if (this.ed.replay?.active) {
      this.ed.replay.time = t;
      const now = performance.now();
      if (!this.lastInk || now - this.lastInk > 250) { this.lastInk = now; for (const pl of this.ed.lists()) pl.redrawAllInk(); }
    }
  }

  startReplay(r) {
    const audio = this.audio;
    this.ed.replay = {
      id: r.id, active: true, time: audio.currentTime,
      seekFromInk: (page, x, y) => {
        const hit = page.strokes.find(s => s.rec?.id === r.id && ink.hitStroke(s, x, y, 8));
        if (!hit) return false;
        audio.currentTime = Math.max(0, hit.rec.t - 2);
        audio.play().catch(() => {});
        return true;
      },
    };
    for (const pl of this.ed.lists()) pl.redrawAllInk();
    toast('Ink written after the current audio position is faded. Tap any ink to hear what was said.', { timeout: 5000 });
  }
  stopReplay() {
    if (!this.ed.replay) return;
    this.ed.replay = null;
    for (const pl of this.ed.lists()) pl.redrawAllInk();
  }

  async transcribeWithAI(r) {
    if (!aiConfigured('gemini')) { toast('Add a free Gemini API key in Settings → AI first (Claude cannot listen to audio).', { timeout: 6000 }); return; }
    const t = toast('Transcribing with Gemini… (about 1 minute per 15–20 min of audio)', { timeout: 0 });
    try {
      const blob = await store.getAssetBlob(r.asset);
      const segs = await transcribeAudio(blob, r.mime, msg => t.set(msg));
      if (!segs.length) throw new Error('The transcription came back empty.');
      r.transcript = segs;
      r.transcriptSource = 'gemini';
      this.ed.dirty();
      if (this.current?.id === r.id) this.open(r);
      toast('Transcript ready');
    } catch (e) { errorToast(e, 'Transcription failed'); } finally { t.close(); }
  }

  async summarize(r) {
    const text = r.transcript.map(s => `[${formatTime(s.t)}] ${s.text}`).join('\n');
    const panel = this.ed.openPanel('ai');
    panel.run(`Here is a lecture transcript. Write structured study notes: a 3-sentence overview, the key concepts as bullet points with short explanations, any definitions/formulas, and 5 likely exam questions.\n\nTRANSCRIPT:\n${text}`, { label: `Summarize "${r.title}"` });
  }

  insertTranscript(r) {
    const nb = this.ed.nb;
    const chunks = [];
    let cur = `${r.title}\n\n`;
    for (const s of r.transcript) {
      const line = `[${formatTime(s.t)}] ${s.text}\n`;
      if (cur.length + line.length > 2600) { chunks.push(cur); cur = ''; }
      cur += line;
    }
    if (cur.trim()) chunks.push(cur);
    const pages = chunks.map(text => {
      const p = store.newPage({ template: 'blank', size: nb.defaults?.size || 'A4' });
      p.texts = [{ id: uid('t'), x: 56, y: 50, text, size: 10.5, c: '#1f2937' }];
      return p;
    });
    nb.pages.push(...pages);
    this.ed.mainPL.build();
    this.ed.mainPL.scrollToPage(nb.pages.length - pages.length);
    this.ed.dirty();
    toast(`Added the transcript as ${pages.length} page(s) at the end`);
  }
}

void askOnce;
