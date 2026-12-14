/* WindowFlight — dependency-free Mock + opt-in localhost live demo. */

const AudioCtor = window.AudioContext || window.webkitAudioContext || null;
const SVG_NS = 'http://www.w3.org/2000/svg';

const ENDPOINTS = Object.freeze({
  session: '/api/session',
  event: '/api/event',
  events: '/api/events',
});

const IS_LOCAL_ORIGIN =
  (location.protocol === 'http:' || location.protocol === 'https:') &&
  ['localhost', '127.0.0.1', '[::1]', '::1'].includes(location.hostname);

const TARGET_RATE = 16000;
const OUTPUT_RATE = 24000;
const MIC_CHUNK_SAMPLES = 4096; // 256 ms at 16 kHz
const MIC_WORKLET_NAME = 'windowflight-mic-tap';
const MAX_INPUT_TEXT = 2000;
const MAX_SERVER_TEXT = 8000;
const MAX_FRAME_DIM = 1024;
const FRAME_QUALITY = 0.72;
const FRAME_INTERVAL_MS = 1000;
const MAX_FRAME_BYTES = 1_200_000;
const MAX_AUDIO_BYTES = 384_000; // 8 s of 24 kHz PCM16
const MAX_SSE_EVENT_CHARS = 1_000_000;
const MAX_SSE_LINE_CHARS = MAX_SSE_EVENT_CHARS + 65_536;
const MAX_RECONNECT_ATTEMPTS = 5;
const MAX_TRANSCRIPT_ENTRIES = 300;
const MAX_COUNT_ABS = 1_000_000_000_000;

const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const CONTROL_RE = /[\u0000-\u001F\u007F]/;
const DISALLOWED_TEXT_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

const MIC_WORKLET_SOURCE = `
class WindowFlightMicTap extends AudioWorkletProcessor {
  process(inputs, outputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel && channel.length) {
      this.port.postMessage(channel.slice(0));
    }
    return true;
  }
}
registerProcessor('${MIC_WORKLET_NAME}', WindowFlightMicTap);
`;

const $ = (id) => document.getElementById(id);

const els = {
  app: $('app'),
  modeMock: $('mode-mock'),
  modeLive: $('mode-live'),
  statusPill: $('status-pill'),
  statusText: $('status-text'),
  stopAll: $('stop-all'),
  notice: $('notice'),
  noticeIcon: $('notice-icon'),
  noticeText: $('notice-text'),
  noticeAction: $('notice-action'),
  noticeDismiss: $('notice-dismiss'),
  modeBadge: $('mode-badge'),
  chatSubtitle: $('chat-subtitle'),
  playbackState: $('playback-state'),
  playbackLabel: $('playback-label'),
  interruptBtn: $('interrupt-btn'),
  transcriptScroll: $('transcript-scroll'),
  transcript: $('transcript'),
  composer: $('composer'),
  suggestions: $('suggestions'),
  composerInput: $('composer-input'),
  sendBtn: $('send-btn'),
  composerError: $('composer-error'),
  mockAudio: $('mock-audio'),
  mockAudioWrap: $('mock-audio-wrap'),
  stateCount: $('state-count'),
  stateLabel: $('state-label'),
  proposalCount: $('proposal-count'),
  proposalsEmpty: $('proposals-empty'),
  proposalsList: $('proposals-list'),
  approvalHistory: $('approval-history'),
  historyList: $('history-list'),
  micBadge: $('mic-badge'),
  micMeterFill: $('mic-meter-fill'),
  micStats: $('mic-stats'),
  micHint: $('mic-hint'),
  micError: $('mic-error'),
  micBtn: $('mic-btn'),
  micBtnLabel: $('mic-btn-label'),
  shareBadge: $('share-badge'),
  sharePreview: $('share-preview'),
  shareImg: $('share-img'),
  shareVideo: $('share-video'),
  sharePlaceholder: $('share-placeholder'),
  sharePlaceholderText: $('share-placeholder-text'),
  shareLiveChip: $('share-live-chip'),
  shareStats: $('share-stats'),
  shareHint: $('share-hint'),
  shareError: $('share-error'),
  shareBtn: $('share-btn'),
  shareBtnLabel: $('share-btn-label'),
  liveDialog: $('live-dialog'),
  liveDialogCancel: $('live-dialog-cancel'),
  liveDialogEnable: $('live-dialog-enable'),
};

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

let mode = 'mock'; // 'mock' | 'live'
let sessionState = { count: 0, label: 'Counter' };
let mockProposalSeq = 0;
let sendingText = false;

const pendingProposals = new Map();
const approvingIds = new Set();
const approvedIds = new Set();
let approvalHistory = [];

const live = {
  status: 'offline', // 'offline' | 'connecting' | 'connected' | 'reconnecting'
  token: null,
  epoch: 0,
  ready: false,
  attempt: 0,
  lifecycleAbort: null,
  sseAbort: null,
  retryTimer: null,
};

let uplinkEpoch = 0;
let audioQueue = [];
let audioPumpActive = false;
let inflightAudioCtrl = null;

let interruptAckPending = false;
let interruptAckTimer = null;

const mic = {
  opId: 0,
  pending: false,
  active: false,
  stream: null,
  track: null,
  ctx: null,
  source: null,
  tap: null,
  zeroGain: null,
  resampler: null,
  chunker: null,
  chunks: 0,
  sentChunks: 0,
  totalSamples: 0,
  level: 0,
  meterRaf: 0,
  error: null,
};

const share = {
  opId: 0,
  pending: false,
  active: false,
  stream: null,
  track: null,
  framesCaptured: 0,
  framesSent: 0,
  previewUrl: null,
  timerId: null,
  waitResolve: null,
  canvas: null,
  uploadAbort: null,
  uploadErrorNotified: false,
  error: null,
  errorKind: null,
};

/* ------------------------------------------------------------------ */
/* General helpers                                                     */
/* ------------------------------------------------------------------ */

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value, maxAbs = MAX_COUNT_ABS) {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= maxAbs;
}

function isSafeCounter(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && Math.abs(value) <= MAX_COUNT_ABS;
}

function isLineString(value, min, max) {
  return (
    typeof value === 'string' &&
    value.length >= min &&
    value.length <= max &&
    value === value.trim() &&
    !CONTROL_RE.test(value)
  );
}

function isMessageText(value, max) {
  return (
    typeof value === 'string' &&
    value.length <= max &&
    value.trim().length > 0 &&
    !DISALLOWED_TEXT_RE.test(value)
  );
}

function toDisplayText(value, max) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .trim()
    .slice(0, max);
}

function isAbortError(err) {
  return Boolean(err && typeof err === 'object' && err.name === 'AbortError');
}

function base64FormatValid(data, maxBytes, requireEvenBytes = false) {
  if (typeof data !== 'string' || data.length === 0 || data.length % 4 !== 0) return false;
  if (data.length > Math.ceil(maxBytes / 3) * 4) return false;
  if (!BASE64_RE.test(data)) return false;
  let padding = 0;
  if (data.endsWith('==')) padding = 2;
  else if (data.endsWith('=')) padding = 1;
  const decodedLength = (data.length / 4) * 3 - padding;
  if (decodedLength < 1 || decodedLength > maxBytes) return false;
  if (requireEvenBytes && decodedLength % 2 !== 0) return false;
  return true;
}

function decodeBase64(data) {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function encodeBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function prefersReducedMotion() {
  return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function formatProposalValue(value) {
  if (typeof value === 'string') return `"${value}"`;
  return String(value);
}

function stopStream(stream) {
  if (!stream || typeof stream.getTracks !== 'function') return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      /* Track may already be ended. */
    }
  }
}

function closeAudioContext(ctx) {
  if (!ctx) return;
  try {
    if (ctx.state !== 'closed') {
      const closing = ctx.close();
      if (closing && typeof closing.catch === 'function') closing.catch(() => {});
    }
  } catch {
    /* Context may already be closed. */
  }
}

/* ------------------------------------------------------------------ */
/* Notices                                                             */
/* ------------------------------------------------------------------ */

const notices = new Map();
let activeNotice = null;
const NOTICE_PRIORITY = { info: 1, warn: 2, error: 3 };

function setNotice(id, notice) {
  notices.delete(id);
  notices.set(id, {
    id,
    tone: 'info',
    text: '',
    actionLabel: '',
    action: null,
    dismissible: false,
    ...notice,
  });
  renderNotice();
}

function removeNotice(id) {
  if (notices.delete(id)) renderNotice();
}

function clearNotices() {
  notices.clear();
  renderNotice();
}

function renderNotice() {
  let best = null;
  for (const notice of notices.values()) {
    const priority = NOTICE_PRIORITY[notice.tone] || 1;
    const bestPriority = best ? NOTICE_PRIORITY[best.tone] || 1 : 0;
    if (!best || priority >= bestPriority) best = notice;
  }
  activeNotice = best;
  if (!best) {
    els.notice.hidden = true;
    els.noticeText.textContent = '';
    els.noticeAction.hidden = true;
    els.noticeDismiss.hidden = true;
    return;
  }
  const isError = best.tone === 'error';
  els.notice.hidden = false;
  els.notice.dataset.tone = best.tone;
  els.notice.setAttribute('role', isError ? 'alert' : 'status');
  els.notice.setAttribute('aria-live', isError ? 'assertive' : 'polite');
  const icon = best.tone === 'info' ? '#i-info' : '#i-alert';
  els.noticeIcon.setAttribute('href', icon);
  els.noticeText.textContent = best.text;
  if (best.actionLabel && typeof best.action === 'function') {
    els.noticeAction.hidden = false;
    els.noticeAction.textContent = best.actionLabel;
  } else {
    els.noticeAction.hidden = true;
    els.noticeAction.textContent = '';
  }
  els.noticeDismiss.hidden = !best.dismissible;
}

/* ------------------------------------------------------------------ */
/* DOM builders & transcript                                           */
/* ------------------------------------------------------------------ */

function createIcon(symbolId, extraClass = '') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', extraClass ? `icon ${extraClass}` : 'icon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#${symbolId}`);
  svg.appendChild(use);
  return svg;
}

function transcriptNearBottom() {
  const box = els.transcriptScroll;
  return box.scrollHeight - box.scrollTop - box.clientHeight < 140;
}

function scrollTranscriptToEnd() {
  const box = els.transcriptScroll;
  try {
    box.scrollTo({ top: box.scrollHeight, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  } catch {
    box.scrollTop = box.scrollHeight;
  }
}

function trimTranscript() {
  while (els.transcript.children.length > MAX_TRANSCRIPT_ENTRIES) {
    els.transcript.firstElementChild?.remove();
  }
}

function appendMessage({ kind, text, tag = '' }) {
  const nearBottom = transcriptNearBottom();
  const li = document.createElement('li');
  li.className = `entry entry--${kind}`;
  let tagEl = null;

  if (kind === 'system' || kind === 'error') {
    const box = document.createElement('div');
    box.className = 'entry__system';
    const iconWrap = document.createElement('span');
    iconWrap.className = 'entry__system-icon';
    iconWrap.appendChild(createIcon(kind === 'error' ? 'i-alert' : 'i-info'));
    const copy = document.createElement('span');
    copy.className = 'entry__system-text';
    copy.textContent = text;
    box.append(iconWrap, copy);
    li.appendChild(box);
  } else {
    const isUser = kind === 'user';
    const avatar = document.createElement('div');
    avatar.className = 'entry__avatar';
    avatar.setAttribute('aria-hidden', 'true');
    avatar.appendChild(createIcon(isUser ? 'i-user' : 'i-spark'));

    const body = document.createElement('div');
    body.className = 'entry__body';

    const meta = document.createElement('div');
    meta.className = 'entry__meta';
    const author = document.createElement('span');
    author.className = 'entry__author';
    author.textContent = isUser ? 'You' : 'WindowFlight';
    meta.appendChild(author);

    const fallbackTag = isUser ? '' : mode === 'mock' ? 'Mock' : 'Live';
    const tagText = tag || fallbackTag;
    if (tagText) {
      tagEl = document.createElement('span');
      tagEl.className = 'entry__tag';
      tagEl.textContent = tagText;
      meta.appendChild(tagEl);
    }

    const bubble = document.createElement('div');
    bubble.className = 'entry__bubble';
    const p = document.createElement('p');
    p.textContent = text;
    bubble.appendChild(p);
    body.append(meta, bubble);
    li.append(avatar, body);
  }

  els.transcript.appendChild(li);
  trimTranscript();
  if (nearBottom || kind === 'user') scrollTranscriptToEnd();
  return { li, tagEl };
}

function appendSystem(text, tone = 'info') {
  const kind = tone === 'error' ? 'error' : 'system';
  const entry = appendMessage({ kind, text });
  if (tone === 'success') entry.li.dataset.tone = 'success';
  else if (tone === 'warn') entry.li.dataset.tone = 'warn';
  else if (tone === 'proposal') entry.li.dataset.tone = 'proposal';
  return entry;
}

function appendAssistant(text) {
  return appendMessage({ kind: 'assistant', text, tag: mode === 'mock' ? 'Mock' : 'Live' });
}

function appendUser(text) {
  return appendMessage({ kind: 'user', text, tag: 'You' });
}

/* ------------------------------------------------------------------ */
/* PCM playback (24 kHz) and synthesized mock chime                    */
/* ------------------------------------------------------------------ */

class PcmPlayer {
  constructor({ onActivity, onBlocked }) {
    this.onActivity = onActivity;
    this.onBlocked = onBlocked;
    this.ctx = null;
    this.output = null;
    this.sources = new Set();
    this.pending = [];
    this.nextStartTime = 0;
    this.blocked = false;
  }

  _setBlocked(value) {
    if (this.blocked === value) return;
    this.blocked = value;
    this.onBlocked(value);
  }

  _notify() {
    this.onActivity();
  }

  _ensureContext() {
    if (!AudioCtor) return null;
    if (this.ctx && this.ctx.state !== 'closed') return this.ctx;
    let ctx = null;
    try {
      ctx = new AudioCtor({ latencyHint: 'interactive' });
    } catch {
      try {
        ctx = new AudioCtor();
      } catch {
        return null;
      }
    }
    const output = ctx.createGain();
    output.gain.value = 0.9;
    output.connect(ctx.destination);
    ctx.addEventListener('statechange', () => {
      if (this.ctx !== ctx) return;
      if (ctx.state === 'running') {
        this._setBlocked(false);
        this._flushPending();
        this._notify();
      } else {
        this._notify();
      }
    });
    this.ctx = ctx;
    this.output = output;
    this.nextStartTime = 0;
    return ctx;
  }

  async unlock() {
    const ctx = this._ensureContext();
    if (!ctx) return false;
    try {
      if (ctx.state === 'suspended') await ctx.resume();
    } catch {
      /* The browser may require a fresh user gesture. */
    }
    if (this.ctx !== ctx) return false;
    if (ctx.state === 'running') {
      this._setBlocked(false);
      this._flushPending();
      return true;
    }
    if (ctx.state === 'suspended') this._setBlocked(true);
    return false;
  }

  enqueuePcm16(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length % 2 !== 0) return false;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const samples = new Float32Array(bytes.length / 2);
    for (let i = 0; i < samples.length; i += 1) {
      samples[i] = view.getInt16(i * 2, true) / 32768;
    }
    this.enqueueSamples(samples);
    return true;
  }

  enqueueSamples(samples) {
    if (!samples || samples.length === 0) return;
    const ctx = this._ensureContext();
    if (!ctx) return;
    if (ctx.state !== 'running') {
      if (this.pending.length >= 10) this.pending.shift();
      this.pending.push(samples);
      if (ctx.state === 'suspended') {
        ctx
          .resume()
          .then(() => {
            if (this.ctx !== ctx) return;
            if (ctx.state === 'running') {
              this._setBlocked(false);
              this._flushPending();
            }
          })
          .catch(() => {
            if (this.ctx === ctx) this._setBlocked(true);
          });
      }
      this._notify();
      return;
    }
    this._schedule(samples);
  }

  _flushPending() {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running' || this.pending.length === 0) return;
    const queued = this.pending;
    this.pending = [];
    for (const samples of queued) this._schedule(samples);
  }

  _schedule(samples) {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running' || !this.output) return;
    let buffer;
    try {
      buffer = ctx.createBuffer(1, samples.length, OUTPUT_RATE);
      buffer.copyToChannel(samples, 0);
    } catch {
      return;
    }
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.output);
    const now = ctx.currentTime;
    const startAt = Math.max(now + 0.07, this.nextStartTime);
    this.nextStartTime = startAt + buffer.duration;
    this.sources.add(source);
    source.onended = () => {
      if (!this.sources.delete(source)) return;
      try {
        source.disconnect();
      } catch {
        /* Already disconnected. */
      }
      this._notify();
    };
    try {
      source.start(startAt);
    } catch {
      this.sources.delete(source);
      try {
        source.disconnect();
      } catch {
        /* Ignore. */
      }
      return;
    }
    this._notify();
  }

  clear() {
    this.pending = [];
    this.nextStartTime = 0;
    for (const source of this.sources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        /* Source may not have started. */
      }
      try {
        source.disconnect();
      } catch {
        /* Already disconnected. */
      }
    }
    this.sources.clear();
    this._notify();
  }

  async close() {
    this.clear();
    this._setBlocked(false);
    const ctx = this.ctx;
    this.ctx = null;
    this.output = null;
    if (ctx && ctx.state !== 'closed') {
      try {
        await ctx.close();
      } catch {
        /* Already closed. */
      }
    }
  }

  isActive() {
    return this.sources.size > 0 || this.pending.length > 0;
  }
}

const player = new PcmPlayer({
  onActivity: () => renderPlaybackUI(),
  onBlocked: (blocked) => handlePlaybackBlocked(blocked),
});

const MOCK_NOTES = Object.freeze({
  reply: [
    [523.25, 70],
    [659.25, 105],
  ],
  success: [
    [523.25, 70],
    [659.25, 70],
    [783.99, 135],
  ],
});

function synthesizeMockTone(kind) {
  const notes = MOCK_NOTES[kind] || MOCK_NOTES.reply;
  const samples = [];
  const amplitude = 0.15;
  for (const [freq, ms] of notes) {
    const count = Math.max(1, Math.round((OUTPUT_RATE * ms) / 1000));
    const attack = Math.max(1, Math.round(OUTPUT_RATE * 0.006));
    const release = Math.max(1, Math.round(OUTPUT_RATE * 0.03));
    for (let i = 0; i < count; i += 1) {
      const envAttack = i < attack ? i / attack : 1;
      const remaining = count - 1 - i;
      const envRelease = remaining < release ? remaining / release : 1;
      const env = Math.min(envAttack, envRelease);
      const t = i / OUTPUT_RATE;
      const wave = Math.sin(2 * Math.PI * freq * t) + 0.18 * Math.sin(2 * Math.PI * freq * 2 * t);
      samples.push(wave * env * amplitude);
    }
  }
  const chunks = [];
  const perChunk = Math.ceil(samples.length / 3);
  for (let start = 0; start < samples.length; start += perChunk) {
    chunks.push(floatToPcm16Bytes(samples.slice(start, start + perChunk)));
  }
  return chunks;
}

function playMockChime(kind) {
  if (mode !== 'mock' || !els.mockAudio.checked || !AudioCtor) return;
  const chunks = synthesizeMockTone(kind);
  void player.unlock();
  for (const bytes of chunks) player.enqueuePcm16(bytes);
}

function handlePlaybackBlocked(blocked) {
  if (blocked) {
    setNotice('audio-blocked', {
      tone: 'warn',
      text: 'Playback is waiting for the browser\u2019s audio permission. Enable sound to hear streamed audio.',
      actionLabel: 'Enable sound',
      action: () => {
        void player.unlock();
      },
      dismissible: true,
    });
  } else {
    removeNotice('audio-blocked');
  }
  renderPlaybackUI();
}

/* ------------------------------------------------------------------ */
/* Microphone capture: mono -> PCM16 -> 16 kHz -> base64               */
/* ------------------------------------------------------------------ */

const EMPTY_FLOAT = new Float32Array(0);

class StreamingResampler {
  constructor(inRate, outRate) {
    this.passthrough = inRate === outRate;
    this.ratio = inRate / outRate;
    this.buffer = new Float32Array(0);
    this.pos = 0;
  }

  push(input) {
    if (!input || input.length === 0) return EMPTY_FLOAT;
    if (this.passthrough) return input;
    const merged = new Float32Array(this.buffer.length + input.length);
    merged.set(this.buffer, 0);
    merged.set(input, this.buffer.length);
    const out = [];
    while (this.pos + 1 < merged.length) {
      const i = Math.floor(this.pos);
      const frac = this.pos - i;
      out.push(merged[i] + (merged[i + 1] - merged[i]) * frac);
      this.pos += this.ratio;
    }
    const drop = Math.min(Math.floor(this.pos), merged.length);
    this.buffer = merged.slice(drop);
    this.pos -= drop;
    return out.length ? Float32Array.from(out) : EMPTY_FLOAT;
  }
}

function floatToPcm16Bytes(samples, length = samples.length) {
  const buffer = new ArrayBuffer(length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < length; i += 1) {
    let sample = samples[i];
    if (!Number.isFinite(sample)) sample = 0;
    if (sample > 1) sample = 1;
    else if (sample < -1) sample = -1;
    const int16 = sample < 0 ? Math.round(sample * 0x8000) : Math.round(sample * 0x7fff);
    view.setInt16(i * 2, int16, true);
  }
  return new Uint8Array(buffer);
}

class Pcm16Chunker {
  constructor(chunkSamples, onChunk) {
    this.size = chunkSamples;
    this.onChunk = onChunk;
    this.accum = new Float32Array(chunkSamples);
    this.filled = 0;
  }

  push(samples) {
    let offset = 0;
    while (offset < samples.length) {
      const take = Math.min(this.size - this.filled, samples.length - offset);
      this.accum.set(samples.subarray(offset, offset + take), this.filled);
      this.filled += take;
      offset += take;
      if (this.filled === this.size) {
        this.filled = 0;
        this.onChunk(floatToPcm16Bytes(this.accum, this.size));
      }
    }
  }
}

function canStartCapture() {
  return mode === 'mock' || (mode === 'live' && live.status === 'connected');
}

function scheduleMeterPaint() {
  if (mic.meterRaf) return;
  mic.meterRaf = requestAnimationFrame(() => {
    mic.meterRaf = 0;
    const pct = Math.round(Math.max(0, Math.min(1, mic.level)) * 100);
    els.micMeterFill.style.width = `${pct}%`;
  });
}

function processMicSamples(opId, input) {
  if (opId !== mic.opId || !mic.active || mic.pending) return;
  const track = mic.track;
  if (!track || track.readyState !== 'live') return;
  if (track.muted) {
    mic.level *= 0.85;
    scheduleMeterPaint();
    return;
  }
  if (!input || input.length === 0) return;

  let sumSquares = 0;
  for (let i = 0; i < input.length; i += 1) {
    const value = Number.isFinite(input[i]) ? input[i] : 0;
    sumSquares += value * value;
  }
  const rms = Math.sqrt(sumSquares / input.length);
  const db = 20 * Math.log10(Math.max(rms, 1e-6));
  const target = Math.max(0, Math.min(1, (db + 55) / 50));
  mic.level = mic.level * 0.82 + target * 0.18;
  scheduleMeterPaint();

  const resampled = mic.resampler.push(input);
  if (resampled.length > 0) mic.chunker.push(resampled);
}

function onMicChunk(opId, bytes) {
  if (opId !== mic.opId || !mic.active || mic.pending) return;
  mic.chunks += 1;
  mic.totalSamples += MIC_CHUNK_SAMPLES;
  if (mode === 'live' && live.status === 'connected' && live.token) {
    const data = encodeBase64(bytes);
    enqueueAudioUpload(data, live.epoch);
  }
  updateCaptureUI();
}

function describeMicError(err) {
  const name = err && err.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Microphone permission was denied. Allow microphone access in the browser, then try again.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return 'No microphone was found on this PC.';
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'The microphone is busy or unavailable. Close other capture apps and try again.';
  }
  if (name === 'OverconstrainedError') return 'No microphone matches the mono capture settings.';
  const message = err && typeof err.message === 'string' ? toDisplayText(err.message, 220) : '';
  return message || 'The microphone could not be started.';
}

function setMicError(message) {
  mic.error = message;
  updateCaptureUI();
}

async function startMic() {
  if (mic.pending || mic.active || !canStartCapture()) return;
  mic.error = null;

  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    setMicError('Microphone capture is not available in this browser.');
    return;
  }
  if (!AudioCtor) {
    setMicError('Web Audio is not available, so the microphone cannot be processed in this browser.');
    return;
  }

  const opId = ++mic.opId;
  mic.pending = true;
  updateCaptureUI();

  let ctx = null;
  let stream = null;
  let source = null;
  let tap = null;
  let zeroGain = null;
  let usingWorklet = false;

  try {
    try {
      ctx = new AudioCtor({ sampleRate: TARGET_RATE, latencyHint: 'interactive' });
    } catch {
      ctx = new AudioCtor({ latencyHint: 'interactive' });
    }
    const resumePromise = ctx.resume().catch(() => {});

    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: { ideal: 1 },
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });
    if (opId !== mic.opId) {
      stopStream(stream);
      void closeAudioContext(ctx);
      return;
    }
    if (!canStartCapture()) {
      throw new Error('The live connection changed before the microphone could start. Try again when connected.');
    }

    const audioTracks = stream.getAudioTracks();
    stream.getVideoTracks().forEach((track) => {
      try {
        track.stop();
      } catch {
        /* Ignore. */
      }
    });
    if (audioTracks.length === 0) throw new Error('No microphone audio track was provided.');
    const track = audioTracks[0];
    for (let i = 1; i < audioTracks.length; i += 1) {
      try {
        audioTracks[i].stop();
      } catch {
        /* Ignore. */
      }
    }
    if (track.readyState !== 'live') throw new Error('The microphone track is not live.');

    await resumePromise;
    if (opId !== mic.opId) {
      stopStream(stream);
      void closeAudioContext(ctx);
      return;
    }
    if (!canStartCapture()) {
      throw new Error('The live connection changed before the microphone could start. Try again when connected.');
    }
    if (ctx.state === 'suspended') {
      try {
        await ctx.resume();
      } catch {
        /* Checked below. */
      }
    }
    if (opId !== mic.opId) {
      stopStream(stream);
      void closeAudioContext(ctx);
      return;
    }
    if (!canStartCapture()) {
      throw new Error('The live connection changed before the microphone could start. Try again when connected.');
    }
    if (ctx.state !== 'running') {
      throw new Error('Audio processing is blocked by the browser. Press Start mic again and allow audio.');
    }

    source = ctx.createMediaStreamSource(stream);
    zeroGain = ctx.createGain();
    zeroGain.gain.value = 0;
    zeroGain.connect(ctx.destination);

    let moduleLoaded = false;
    if (
      ctx.audioWorklet &&
      typeof AudioWorkletNode === 'function' &&
      typeof Blob === 'function' &&
      typeof URL.createObjectURL === 'function'
    ) {
      let moduleUrl = null;
      try {
        moduleUrl = URL.createObjectURL(new Blob([MIC_WORKLET_SOURCE], { type: 'application/javascript' }));
        await ctx.audioWorklet.addModule(moduleUrl);
        moduleLoaded = true;
      } catch {
        moduleLoaded = false;
      } finally {
        if (moduleUrl) {
          try {
            URL.revokeObjectURL(moduleUrl);
          } catch {
            /* Ignore. */
          }
        }
      }
    }

    if (opId !== mic.opId) throw new Error('Microphone start was cancelled.');
    if (!canStartCapture()) {
      throw new Error('The live connection changed before the microphone could start. Try again when connected.');
    }

    if (moduleLoaded) {
      try {
        tap = new AudioWorkletNode(ctx, MIC_WORKLET_NAME, {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1],
          channelCount: 1,
          channelCountMode: 'explicit',
          channelInterpretation: 'speakers',
        });
        tap.port.onmessage = (event) => {
          if (event.data instanceof Float32Array) processMicSamples(opId, event.data);
        };
        usingWorklet = true;
      } catch {
        tap = null;
        usingWorklet = false;
      }
    }

    if (!usingWorklet) {
      if (typeof ctx.createScriptProcessor !== 'function') {
        throw new Error('Audio capture is not supported in this browser.');
      }
      tap = ctx.createScriptProcessor(2048, 1, 1);
      tap.onaudioprocess = (event) => {
        const input = event.inputBuffer.getChannelData(0);
        const output = event.outputBuffer.getChannelData(0);
        output.fill(0);
        processMicSamples(opId, input);
      };
    }

    source.connect(tap);
    tap.connect(zeroGain);

    mic.pending = false;
    mic.active = true;
    mic.stream = stream;
    mic.track = track;
    mic.ctx = ctx;
    mic.source = source;
    mic.tap = tap;
    mic.zeroGain = zeroGain;
    mic.resampler = new StreamingResampler(ctx.sampleRate, TARGET_RATE);
    mic.chunker = new Pcm16Chunker(MIC_CHUNK_SAMPLES, (bytes) => onMicChunk(opId, bytes));
    mic.chunks = 0;
    mic.sentChunks = 0;
    mic.totalSamples = 0;
    mic.level = 0;
    mic.error = null;

    track.onended = () => {
      if (mic.opId === opId && mic.active) {
        stopMicInternal({ announce: false });
        appendSystem('Microphone capture ended.', 'info');
        updateUI();
      }
    };
    track.onmute = () => {
      if (mic.opId === opId && mic.active) updateCaptureUI();
    };
    track.onunmute = () => {
      if (mic.opId === opId && mic.active) updateCaptureUI();
    };

    scheduleMeterPaint();
    appendSystem(
      mode === 'live'
        ? 'Microphone listening. Mono PCM16 audio streams only while the live connection is active.'
        : 'Microphone listening. In Mock mode the chunks stay in this page.',
      'info'
    );
    updateCaptureUI();
  } catch (err) {
    stopStream(stream);
    try {
      if (source) source.disconnect();
    } catch {
      /* Ignore. */
    }
    if (tap) {
      try {
        if (tap.port) tap.port.onmessage = null;
        tap.onaudioprocess = null;
        tap.disconnect();
      } catch {
        /* Ignore. */
      }
    }
    try {
      if (zeroGain) zeroGain.disconnect();
    } catch {
      /* Ignore. */
    }
    void closeAudioContext(ctx);
    if (opId !== mic.opId) return;
    mic.pending = false;
    mic.active = false;
    mic.stream = null;
    mic.track = null;
    mic.ctx = null;
    mic.source = null;
    mic.tap = null;
    mic.zeroGain = null;
    mic.resampler = null;
    mic.chunker = null;
    mic.level = 0;
    scheduleMeterPaint();
    setMicError(describeMicError(err));
  }
}

function stopMicInternal({ announce = true } = {}) {
  const wasActive = mic.active;
  mic.opId += 1;
  mic.pending = false;
  mic.active = false;
  resetAudioUplink();

  const { stream, track, ctx, source, tap, zeroGain } = mic;
  if (track) {
    try {
      track.onended = null;
      track.onmute = null;
      track.onunmute = null;
    } catch {
      /* Ignore. */
    }
  }
  stopStream(stream);
  try {
    if (source) source.disconnect();
  } catch {
    /* Ignore. */
  }
  if (tap) {
    try {
      if (tap.port) tap.port.onmessage = null;
      tap.onaudioprocess = null;
      tap.disconnect();
    } catch {
      /* Ignore. */
    }
  }
  try {
    if (zeroGain) zeroGain.disconnect();
  } catch {
    /* Ignore. */
  }
  void closeAudioContext(ctx);

  mic.stream = null;
  mic.track = null;
  mic.ctx = null;
  mic.source = null;
  mic.tap = null;
  mic.zeroGain = null;
  mic.resampler = null;
  mic.chunker = null;
  mic.chunks = 0;
  mic.sentChunks = 0;
  mic.totalSamples = 0;
  mic.level = 0;
  scheduleMeterPaint();
  updateCaptureUI();
  if (announce && wasActive) appendSystem('Microphone stopped.', 'info');
}

/* ------------------------------------------------------------------ */
/* Window share: single window only, fail closed, JPEG max 1 fps       */
/* ------------------------------------------------------------------ */

class WindowShareError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'WindowShareError';
    this.code = code;
  }
}

function readDisplaySurface(track) {
  try {
    const settings = track && typeof track.getSettings === 'function' ? track.getSettings() : null;
    return settings && typeof settings.displaySurface === 'string' ? settings.displaySurface : null;
  } catch {
    return null;
  }
}

function surfaceRejectionMessage(surface, changed = false) {
  let base;
  if (surface === 'monitor') {
    base = 'Sharing an entire monitor is not allowed. Choose a single app window.';
  } else if (surface === 'browser') {
    base = 'Browser tabs and browser windows are not allowed. Choose a single app window.';
  } else {
    base = 'This browser did not identify the source as a single window, so sharing was stopped.';
  }
  return changed ? `The shared source is no longer a single window. ${base}` : base;
}

function describeShareStartError(err) {
  if (err instanceof WindowShareError) return err.message;
  const name = err && err.name;
  if (name === 'NotAllowedError' || name === 'AbortError' || name === 'SecurityError') {
    return 'Window selection was cancelled or not allowed. Choose a single app window to share.';
  }
  if (name === 'NotFoundError') return 'No shareable window was selected.';
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'That window could not be captured. It may be closed or protected.';
  }
  const message = err && typeof err.message === 'string' ? toDisplayText(err.message, 220) : '';
  return message || 'Window sharing could not start. Choose a single app window and try again.';
}

function setShareError(message, kind = 'capture') {
  share.error = message;
  share.errorKind = message ? kind : null;
  updateCaptureUI();
}

function isShareLoopActive(opId) {
  return Boolean(
    opId === share.opId &&
      share.active &&
      share.stream &&
      share.track &&
      share.track.readyState === 'live'
  );
}

function canvasToJpeg(canvas, quality) {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob(
        (blob) => {
          if (blob) resolve(blob);
          else reject(new Error('The browser returned an empty JPEG.'));
        },
        'image/jpeg',
        quality
      );
    } catch (err) {
      reject(err);
    }
  });
}

function waitForFrameInterval(opId) {
  return new Promise((resolve) => {
    if (!isShareLoopActive(opId)) {
      resolve();
      return;
    }
    share.waitResolve = resolve;
    share.timerId = setTimeout(() => {
      share.timerId = null;
      share.waitResolve = null;
      resolve();
    }, FRAME_INTERVAL_MS);
  });
}

function applySharePreview(blob, opId) {
  if (!isShareLoopActive(opId)) return;
  const url = URL.createObjectURL(blob);
  const previous = share.previewUrl;
  share.previewUrl = url;
  if (previous) {
    try {
      URL.revokeObjectURL(previous);
    } catch {
      /* Ignore. */
    }
  }
  els.shareImg.src = url;
  els.shareImg.hidden = false;
  els.sharePlaceholder.hidden = true;
  share.framesCaptured += 1;
  if (share.errorKind === 'capture') {
    share.error = null;
    share.errorKind = null;
  }
  updateCaptureUI();
}

async function captureShareFrame(opId) {
  if (!isShareLoopActive(opId)) return;
  const video = els.shareVideo;
  if (video.readyState < 2 || !(video.videoWidth > 0) || !(video.videoHeight > 0)) return;
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!Number.isFinite(vw) || !Number.isFinite(vh)) return;

  const scale = Math.min(1, MAX_FRAME_DIM / Math.max(vw, vh));
  const width = Math.max(1, Math.round(vw * scale));
  const height = Math.max(1, Math.round(vh * scale));
  if (!share.canvas) share.canvas = document.createElement('canvas');
  const canvas = share.canvas;
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) throw new Error('Canvas rendering is unavailable.');

  context.drawImage(video, 0, 0, width, height);
  if (!isShareLoopActive(opId)) return;

  const blob = await canvasToJpeg(canvas, FRAME_QUALITY);
  if (!isShareLoopActive(opId)) return;
  if (!blob || blob.size <= 0) throw new Error('The browser returned an empty frame.');
  if (blob.size > MAX_FRAME_BYTES) throw new Error('The JPEG frame was too large to send safely.');

  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (!isShareLoopActive(opId)) return;
  if (bytes.length < 3 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
    throw new Error('The captured frame was not a valid JPEG.');
  }

  applySharePreview(blob, opId);

  if (mode === 'live' && live.status === 'connected' && live.token && isShareLoopActive(opId)) {
    const uploadLiveEpoch = live.epoch;
    const data = encodeBase64(bytes);
    const ctrl = new AbortController();
    share.uploadAbort = ctrl;
    try {
      await sendLiveEvent({ type: 'frame', data }, { signal: ctrl.signal, expectedLiveEpoch: uploadLiveEpoch });
      if (isShareLoopActive(opId) && live.epoch === uploadLiveEpoch) {
        share.framesSent += 1;
        share.uploadErrorNotified = false;
        share.error = null;
        share.errorKind = null;
        updateCaptureUI();
      }
    } catch (err) {
      if (isAbortError(err) || !isShareLoopActive(opId) || live.epoch !== uploadLiveEpoch) return;
      if (live.status === 'offline') return;
      if (!share.uploadErrorNotified) {
        share.uploadErrorNotified = true;
        share.error = 'A window frame could not be uploaded. Local preview continues; uploads will retry.';
        share.errorKind = 'upload';
        updateCaptureUI();
        appendSystem('Window frame upload failed. Preview stays local while the connection recovers.', 'warn');
      }
    } finally {
      if (share.uploadAbort === ctrl) share.uploadAbort = null;
    }
  }
}

async function runFrameLoop(opId) {
  while (isShareLoopActive(opId)) {
    await waitForFrameInterval(opId);
    if (!isShareLoopActive(opId)) break;

    const track = share.track;
    if (!track || track.readyState !== 'live') {
      handleShareEnded(opId);
      break;
    }
    if (track.muted) {
      updateCaptureUI();
      continue;
    }
    const surface = readDisplaySurface(track);
    if (surface !== 'window') {
      failClosedShare(opId, surfaceRejectionMessage(surface, true));
      break;
    }

    try {
      await captureShareFrame(opId);
    } catch (err) {
      if (!isShareLoopActive(opId)) break;
      if (isAbortError(err)) continue;
      const message = err && typeof err.message === 'string' ? toDisplayText(err.message, 180) : 'The frame could not be captured.';
      if (share.errorKind !== 'capture') {
        share.error = message || 'The frame could not be captured.';
        share.errorKind = 'capture';
        updateCaptureUI();
        appendSystem('Window frame skipped. The share is still active.', 'warn');
      }
    }
  }
}

function handleShareEnded(opId, message = 'Window sharing ended.') {
  if (opId !== share.opId) return;
  stopWindowShareInternal({ announce: false });
  appendSystem(message, 'info');
  updateUI();
}

function failClosedShare(opId, message) {
  if (opId !== share.opId) return;
  stopWindowShareInternal({ announce: false });
  share.error = message;
  share.errorKind = 'capture';
  updateCaptureUI();
  appendSystem(`Window share stopped: ${message}`, 'error');
  updateUI();
}

function cleanupFailedShareStart(stream, opId) {
  stopStream(stream);
  if (opId !== share.opId) return;
  try {
    els.shareVideo.pause();
  } catch {
    /* Ignore. */
  }
  try {
    els.shareVideo.srcObject = null;
  } catch {
    /* Ignore. */
  }
}

async function startWindowShare() {
  if (share.pending || share.active || !canStartCapture()) return;
  share.error = null;
  share.errorKind = null;
  share.uploadErrorNotified = false;

  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
    setShareError('Window sharing is not available in this browser.');
    return;
  }

  const opId = ++share.opId;
  share.pending = true;
  updateCaptureUI();

  let stream = null;
  let committed = false;
  const connectionChangedMessage =
    'The live connection changed before the window could start. Try again when live is connected.';

  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { displaySurface: 'window' },
      audio: false,
    });
    if (opId !== share.opId) {
      stopStream(stream);
      return;
    }
    if (!canStartCapture()) throw new WindowShareError('connection', connectionChangedMessage);

    const videoTracks = stream.getVideoTracks();
    stream.getAudioTracks().forEach((track) => {
      try {
        track.stop();
      } catch {
        /* Ignore. */
      }
    });
    if (videoTracks.length === 0) {
      throw new WindowShareError('missing', surfaceRejectionMessage(null));
    }
    for (const candidate of videoTracks) {
      const surface = readDisplaySurface(candidate);
      if (surface !== 'window') {
        throw new WindowShareError(surface || 'missing', surfaceRejectionMessage(surface));
      }
    }
    const track = videoTracks[0];
    for (let i = 1; i < videoTracks.length; i += 1) {
      try {
        videoTracks[i].stop();
      } catch {
        /* Ignore. */
      }
    }
    if (track.readyState !== 'live') throw new WindowShareError('missing', surfaceRejectionMessage(null));

    const video = els.shareVideo;
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    try {
      await video.play();
    } catch {
      /* Drawing can still work once frames arrive; validated again below. */
    }
    if (opId !== share.opId) {
      stopStream(stream);
      if (els.shareVideo.srcObject === stream) {
        try {
          els.shareVideo.pause();
        } catch {
          /* Ignore. */
        }
        els.shareVideo.srcObject = null;
      }
      return;
    }
    if (!canStartCapture()) throw new WindowShareError('connection', connectionChangedMessage);
    if (track.readyState !== 'live') throw new WindowShareError('missing', surfaceRejectionMessage(null));
    const finalSurface = readDisplaySurface(track);
    if (finalSurface !== 'window') throw new WindowShareError(finalSurface || 'missing', surfaceRejectionMessage(finalSurface));

    share.pending = false;
    share.active = true;
    share.stream = stream;
    share.track = track;
    share.framesCaptured = 0;
    share.framesSent = 0;
    share.previewUrl = null;
    share.uploadErrorNotified = false;
    share.error = null;
    share.errorKind = null;
    share.canvas = null;
    committed = true;

    track.onended = () => {
      handleShareEnded(opId, 'Window sharing ended.');
    };
    track.onmute = () => {
      if (opId === share.opId && share.active) updateCaptureUI();
    };
    track.onunmute = () => {
      if (opId === share.opId && share.active) updateCaptureUI();
    };
    track.onconfigurationchange = () => {
      if (opId !== share.opId || !share.active) return;
      if (track.readyState !== 'live') {
        handleShareEnded(opId);
        return;
      }
      const surface = readDisplaySurface(track);
      if (surface !== 'window') failClosedShare(opId, surfaceRejectionMessage(surface, true));
      else updateCaptureUI();
    };

    els.shareImg.hidden = true;
    els.shareImg.removeAttribute('src');
    els.sharePlaceholder.hidden = false;
    updateCaptureUI();
    appendSystem('Window sharing started for a single window. Frames stay local in Mock mode.', 'info');
    void runFrameLoop(opId);
  } catch (err) {
    stopStream(stream);
    if (opId !== share.opId) return;
    if (committed) return;
    try {
      els.shareVideo.pause();
    } catch {
      /* Ignore. */
    }
    try {
      els.shareVideo.srcObject = null;
    } catch {
      /* Ignore. */
    }
    share.pending = false;
    share.active = false;
    const message = describeShareStartError(err);
    share.error = message;
    share.errorKind = 'capture';
    updateCaptureUI();
    appendSystem(`Window share blocked: ${message}`, 'error');
  }
}

function stopWindowShareInternal({ announce = true } = {}) {
  const wasActive = share.active;
  share.opId += 1;
  share.active = false;
  share.pending = false;

  if (share.timerId !== null) {
    clearTimeout(share.timerId);
    share.timerId = null;
  }
  if (share.waitResolve) {
    const resolve = share.waitResolve;
    share.waitResolve = null;
    resolve();
  }
  if (share.uploadAbort) {
    const ctrl = share.uploadAbort;
    share.uploadAbort = null;
    try {
      ctrl.abort();
    } catch {
      /* Ignore. */
    }
  }

  const track = share.track;
  if (track) {
    try {
      track.onended = null;
      track.onmute = null;
      track.onunmute = null;
      track.onconfigurationchange = null;
    } catch {
      /* Ignore. */
    }
  }
  stopStream(share.stream);
  const video = els.shareVideo;
  try {
    video.pause();
  } catch {
    /* Ignore. */
  }
  try {
    video.srcObject = null;
  } catch {
    /* Ignore. */
  }
  if (share.previewUrl) {
    try {
      URL.revokeObjectURL(share.previewUrl);
    } catch {
      /* Ignore. */
    }
    share.previewUrl = null;
  }
  try {
    els.shareImg.removeAttribute('src');
  } catch {
    /* Ignore. */
  }
  els.shareImg.hidden = true;

  share.stream = null;
  share.track = null;
  share.canvas = null;
  share.framesCaptured = 0;
  share.framesSent = 0;
  share.uploadErrorNotified = false;
  share.error = null;
  share.errorKind = null;

  updateCaptureUI();
  if (announce && wasActive) appendSystem('Window sharing stopped.', 'info');
}

/* ------------------------------------------------------------------ */
/* Proposal, state, approval, and mock behavior                        */
/* ------------------------------------------------------------------ */

function parseProposal(raw) {
  if (!isRecord(raw)) return null;
  const { id, action, value } = raw;
  if (!isLineString(id, 1, 128)) return null;
  if (!isLineString(action, 1, 64)) return null;
  let valueOk = false;
  if (typeof value === 'number') valueOk = isFiniteNumber(value);
  else if (typeof value === 'boolean') valueOk = true;
  else if (typeof value === 'string') valueOk = isLineString(value, 1, 256);
  if (!valueOk) return null;
  return { id, action, value };
}

function acceptProposal(rawProposal, { announce = true } = {}) {
  const proposal = parseProposal(rawProposal);
  if (!proposal) return false;
  if (approvedIds.has(proposal.id) || approvingIds.has(proposal.id) || pendingProposals.has(proposal.id)) {
    return false;
  }
  pendingProposals.set(proposal.id, proposal);
  renderProposals();
  if (announce) {
    appendSystem(`Proposal waiting for approval: ${proposal.action} \u2192 ${formatProposalValue(proposal.value)}.`, 'proposal');
  }
  return true;
}

function refreshApprovalButtons() {
  const liveBlocked = mode === 'live' && live.status !== 'connected';
  const buttons = els.proposalsList.querySelectorAll('.proposal__approve');
  for (const btn of buttons) {
    const id = btn._proposalId;
    btn.disabled = approvingIds.has(id) || liveBlocked;
  }
}

function recordApproval(proposal) {
  approvalHistory.unshift({ id: proposal.id, action: proposal.action, value: proposal.value });
  approvalHistory = approvalHistory.slice(0, 4);
}

function renderProposals() {
  const count = pendingProposals.size;
  els.proposalCount.textContent = String(count);
  els.proposalCount.hidden = count === 0;
  els.proposalsEmpty.hidden = count > 0;
  els.proposalsList.hidden = count === 0;
  els.proposalsList.replaceChildren();

  for (const proposal of pendingProposals.values()) {
    const li = document.createElement('li');
    li.className = 'proposal';

    const head = document.createElement('div');
    head.className = 'proposal__head';
    const action = document.createElement('span');
    action.className = 'proposal__action';
    action.textContent = proposal.action;
    const value = document.createElement('span');
    value.className = 'proposal__value';
    value.textContent = formatProposalValue(proposal.value);
    head.append(action, value);

    const desc = document.createElement('p');
    desc.className = 'proposal__desc';
    desc.textContent =
      mode === 'mock'
        ? 'Approve to apply this local mock action.'
        : 'Approve to send this action to your localhost backend.';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn--primary proposal__approve';
    btn._proposalId = proposal.id;
    const approving = approvingIds.has(proposal.id);
    btn.disabled = approving || (mode === 'live' && live.status !== 'connected');
    btn.setAttribute(
      'aria-label',
      approving
        ? `Sending approval for ${proposal.action} with value ${formatProposalValue(proposal.value)}`
        : `Approve ${proposal.action} with value ${formatProposalValue(proposal.value)}`
    );
    btn.appendChild(createIcon('i-check'));
    const label = document.createElement('span');
    label.textContent = approving ? 'Sending approval\u2026' : 'Approve';
    btn.appendChild(label);
    btn.addEventListener('click', () => {
      void handleApprove(proposal.id);
    });

    li.append(head, desc, btn);
    els.proposalsList.appendChild(li);
  }

  if (approvalHistory.length === 0) {
    els.approvalHistory.hidden = true;
    els.historyList.replaceChildren();
  } else {
    els.approvalHistory.hidden = false;
    els.historyList.replaceChildren();
    for (const item of approvalHistory) {
      const li = document.createElement('li');
      li.className = 'history-item';
      li.appendChild(createIcon('i-check'));
      const text = document.createElement('span');
      text.textContent = `Approved ${item.action} \u2192 ${formatProposalValue(item.value)}`;
      li.appendChild(text);
      els.historyList.appendChild(li);
    }
  }
  refreshApprovalButtons();
}

function renderStateUI() {
  if (!sessionState) {
    els.stateCount.textContent = '\u2014';
    els.stateLabel.textContent = 'Awaiting backend state';
    els.stateCount.setAttribute('aria-label', 'No state received yet');
    return;
  }
  els.stateCount.textContent = String(sessionState.count);
  els.stateLabel.textContent = sessionState.label;
  els.stateCount.setAttribute('aria-label', `${sessionState.label}: ${sessionState.count}`);
}

function applyMockApproval(proposal) {
  if (mode !== 'mock' || !pendingProposals.has(proposal.id)) return;
  if (
    proposal.action !== 'increment' ||
    !Number.isSafeInteger(proposal.value) ||
    proposal.value < 1 ||
    proposal.value > 1000
  ) {
    appendSystem('Mock mode can only apply increment proposals created on this page.', 'error');
    return;
  }
  const next = sessionState.count + proposal.value;
  if (!Number.isSafeInteger(next) || Math.abs(next) > MAX_COUNT_ABS) {
    appendSystem('That change would exceed the safe counter range.', 'error');
    return;
  }
  pendingProposals.delete(proposal.id);
  approvedIds.add(proposal.id);
  recordApproval(proposal);
  sessionState = { count: next, label: sessionState.label };
  renderStateUI();
  renderProposals();
  appendAssistant(`Approved. ${sessionState.label} is now ${next}.`);
  playMockChime('success');
}

async function handleApprove(id) {
  if (typeof id !== 'string') return;
  const proposal = pendingProposals.get(id);
  if (!proposal || approvingIds.has(id)) return;

  if (mode === 'mock') {
    applyMockApproval(proposal);
    return;
  }

  if (live.status !== 'connected') {
    appendSystem('Approval was not sent because the live backend is not connected.', 'error');
    return;
  }

  const epoch = live.epoch;
  approvingIds.add(id);
  renderProposals();

  try {
    await sendLiveEvent({ type: 'approved', id }, { expectedLiveEpoch: epoch });
    if (mode !== 'live' || live.epoch !== epoch) return;
    if (pendingProposals.get(id) === proposal) pendingProposals.delete(id);
    approvedIds.add(id);
    recordApproval(proposal);
    appendSystem(`Approval sent for ${proposal.action} \u2192 ${formatProposalValue(proposal.value)}.`, 'info');
  } catch (err) {
    if (mode === 'live' && live.epoch === epoch && !isAbortError(err) && live.status !== 'offline') {
      appendSystem(`Approval was not sent: ${describeRequestError(err)}`, 'error');
    }
  } finally {
    approvingIds.delete(id);
    renderProposals();
  }
}

function handleMockText(text) {
  const compact = text.toLowerCase().replace(/\s+/g, ' ').trim();
  const incrementMatch = /^increment(?: by (.+))?$/.exec(compact);

  if (incrementMatch) {
    let step = 1;
    if (incrementMatch[1] !== undefined) {
      const arg = incrementMatch[1].trim();
      const parsed = /^-?\d+$/.test(arg) ? Number(arg) : NaN;
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 1000) {
        appendAssistant('Increment needs a whole number from 1 to 1000 \u2014 for example, increment by 5.');
        playMockChime('reply');
        return;
      }
      step = parsed;
    }
    if (pendingProposals.size > 0) {
      appendAssistant('There is already an action waiting for approval. Approve it before preparing another.');
      playMockChime('reply');
      return;
    }
    const next = sessionState.count + step;
    if (!Number.isSafeInteger(next) || Math.abs(next) > MAX_COUNT_ABS) {
      appendAssistant('The counter is too large to increment safely.');
      playMockChime('reply');
      return;
    }
    mockProposalSeq += 1;
    const proposal = { id: `mock-inc-${mockProposalSeq}`, action: 'increment', value: step };
    appendAssistant(
      `I can add ${step} to the counter, taking it from ${sessionState.count} to ${next}. Press Approve to apply it.`
    );
    acceptProposal(proposal, { announce: false });
    playMockChime('reply');
    return;
  }

  if (compact === 'what can you do?' || compact === 'what can you do' || compact === 'help') {
    appendAssistant(
      'This demo has two modes:\n\n\u2022 Mock \u2014 try increment or increment by 5 to see an approval-gated action. Start mic and Start window share practice locally, but never upload.\n\u2022 Live \u2014 opt in to connect a localhost backend. Text, PCM16 mic chunks, window JPEG frames (at most 1 fps), approvals, and interrupts go only to that backend.\n\nNothing is captured on load, and no action runs without pressing Approve.'
    );
    playMockChime('reply');
    return;
  }

  appendAssistant(
    'Mock mode has no language model, so it only runs the bundled presets. Try increment, increment by 5, or What can you do? \u2014 or switch to Live to send this request to your localhost backend.'
  );
  playMockChime('reply');
}

/* ------------------------------------------------------------------ */
/* Live transport: localhost only, token in headers, SSE via fetch     */
/* ------------------------------------------------------------------ */

class LiveHttpError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = 'LiveHttpError';
    this.status = status;
  }
}

function authHeaders(token) {
  return {
    'X-Session-Token': token,
    Authorization: `Bearer ${token}`,
  };
}

function extractSessionToken(payload) {
  if (!isRecord(payload)) return null;
  const candidates = [
    payload.token,
    payload.sessionToken,
    payload.session_id,
    payload.sessionId,
    payload.session && payload.session.token,
    payload.session && payload.session.id,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && /^[\x21-\x7E]{1,512}$/.test(candidate)) return candidate;
  }
  return null;
}

function isLiveEpoch(epoch) {
  return mode === 'live' && live.epoch === epoch;
}

function clearInterruptWait() {
  interruptAckPending = false;
  if (interruptAckTimer !== null) {
    clearTimeout(interruptAckTimer);
    interruptAckTimer = null;
  }
}

function beginInterruptWait() {
  clearInterruptWait();
  interruptAckPending = true;
  interruptAckTimer = setTimeout(() => {
    interruptAckPending = false;
    interruptAckTimer = null;
  }, 1800);
}

function resetAudioUplink() {
  uplinkEpoch += 1;
  audioQueue = [];
  if (inflightAudioCtrl) {
    const ctrl = inflightAudioCtrl;
    inflightAudioCtrl = null;
    try {
      ctrl.abort();
    } catch {
      /* Ignore. */
    }
  }
}

function invalidateLiveTransport() {
  live.epoch += 1;
  if (live.lifecycleAbort) {
    const ctrl = live.lifecycleAbort;
    live.lifecycleAbort = null;
    try {
      ctrl.abort();
    } catch {
      /* Ignore. */
    }
  }
  if (live.sseAbort) {
    const ctrl = live.sseAbort;
    live.sseAbort = null;
    try {
      ctrl.abort();
    } catch {
      /* Ignore. */
    }
  }
  if (live.retryTimer !== null) {
    clearTimeout(live.retryTimer);
    live.retryTimer = null;
  }
  live.token = null;
  live.ready = false;
  live.attempt = 0;
  resetAudioUplink();
  clearInterruptWait();
}

function validateOutgoingEvent(event) {
  if (!isRecord(event) || typeof event.type !== 'string') return false;
  const keys = Object.keys(event);
  if (event.type === 'text') {
    return keys.length === 2 && keys.includes('text') && isMessageText(event.text, MAX_INPUT_TEXT);
  }
  if (event.type === 'audio') {
    return keys.length === 2 && keys.includes('data') && base64FormatValid(event.data, MAX_AUDIO_BYTES, true);
  }
  if (event.type === 'frame') {
    return keys.length === 2 && keys.includes('data') && base64FormatValid(event.data, MAX_FRAME_BYTES, false);
  }
  if (event.type === 'interrupt') {
    return keys.length === 1;
  }
  if (event.type === 'approved') {
    return keys.length === 2 && keys.includes('id') && isLineString(event.id, 1, 128);
  }
  return false;
}

async function sendLiveEvent(payload, { signal = null, expectedLiveEpoch = null } = {}) {
  if (mode !== 'live' || live.status !== 'connected' || !live.token) {
    throw new LiveHttpError('Live session is not connected.', 0);
  }
  if (expectedLiveEpoch !== null && expectedLiveEpoch !== live.epoch) {
    throw new DOMException('Stale live session.', 'AbortError');
  }
  if (!validateOutgoingEvent(payload)) {
    throw new LiveHttpError('WindowFlight refused to send an invalid event.', 0);
  }
  const token = live.token;
  const myEpoch = live.epoch;
  const lifecycle = live.lifecycleAbort;
  if (!lifecycle || lifecycle.signal.aborted) {
    throw new DOMException('Live session stopped.', 'AbortError');
  }

  const ctrl = new AbortController();
  let timedOut = false;
  const onLifecycleAbort = () => {
    try {
      ctrl.abort();
    } catch {
      /* Ignore. */
    }
  };
  const onExternalAbort = () => {
    try {
      ctrl.abort();
    } catch {
      /* Ignore. */
    }
  };
  lifecycle.signal.addEventListener('abort', onLifecycleAbort, { once: true });
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      ctrl.abort();
    } catch {
      /* Ignore. */
    }
  }, 20000);

  try {
    let res;
    try {
      res = await fetch(ENDPOINTS.event, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...authHeaders(token),
        },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });
    } catch (err) {
      if (signal && signal.aborted) throw new DOMException('Upload cancelled.', 'AbortError');
      if (lifecycle.signal.aborted) throw new DOMException('Live session stopped.', 'AbortError');
      if (timedOut) throw new LiveHttpError('The upload timed out.', 0);
      throw new LiveHttpError('Could not reach the localhost backend.', 0);
    }

    if (!res.ok) {
      try {
        await res.text();
      } catch {
        /* Ignore error body. */
      }
      const httpError = new LiveHttpError(`The backend rejected the event (HTTP ${res.status}).`, res.status);
      if ((res.status === 401 || res.status === 403) && mode === 'live' && live.epoch === myEpoch) {
        goLiveOffline(`The live session was rejected (HTTP ${res.status}).`);
      }
      throw httpError;
    }
    try {
      await res.text();
    } catch {
      /* A successful response body is not needed. */
    }
    return true;
  } finally {
    clearTimeout(timer);
    lifecycle.signal.removeEventListener('abort', onLifecycleAbort);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }
}

function enqueueAudioUpload(data, liveEpoch) {
  if (mode !== 'live' || live.status !== 'connected' || live.epoch !== liveEpoch) return;
  if (audioQueue.length >= 48) audioQueue.shift();
  audioQueue.push({ data, liveEpoch, uplinkEpoch });
  void pumpAudioQueue();
}

async function pumpAudioQueue() {
  if (audioPumpActive) return;
  audioPumpActive = true;
  try {
    while (audioQueue.length > 0) {
      const item = audioQueue.shift();
      if (!item || item.uplinkEpoch !== uplinkEpoch) continue;
      if (mode !== 'live' || live.status !== 'connected' || item.liveEpoch !== live.epoch) continue;

      const ctrl = new AbortController();
      inflightAudioCtrl = ctrl;
      try {
        await sendLiveEvent(
          { type: 'audio', data: item.data },
          { signal: ctrl.signal, expectedLiveEpoch: item.liveEpoch }
        );
        if (
          item.uplinkEpoch === uplinkEpoch &&
          item.liveEpoch === live.epoch &&
          mode === 'live' &&
          mic.active
        ) {
          mic.sentChunks += 1;
          updateCaptureUI();
        }
      } catch (err) {
        if (ctrl.signal.aborted || isAbortError(err) || item.uplinkEpoch !== uplinkEpoch) {
          /* Cancelled by interrupt, stop, or reconnect; drop this batch quietly. */
        } else {
          if (item.uplinkEpoch === uplinkEpoch) resetAudioUplink();
          if (mode === 'live' && live.status !== 'offline') {
            setNotice('upload-error', {
              tone: 'warn',
              text: 'Mic audio could not be uploaded. New chunks resume when the connection is healthy.',
              dismissible: true,
            });
          }
        }
      } finally {
        if (inflightAudioCtrl === ctrl) inflightAudioCtrl = null;
      }
    }
  } finally {
    audioPumpActive = false;
    if (audioQueue.length > 0) void pumpAudioQueue();
  }
}

async function createSession(epoch, lifecycleSignal) {
  const ctrl = new AbortController();
  let timedOut = false;
  const onLifecycleAbort = () => {
    try {
      ctrl.abort();
    } catch {
      /* Ignore. */
    }
  };
  if (lifecycleSignal.aborted) ctrl.abort();
  else lifecycleSignal.addEventListener('abort', onLifecycleAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      ctrl.abort();
    } catch {
      /* Ignore. */
    }
  }, 12000);

  try {
    let res;
    try {
      res = await fetch(ENDPOINTS.session, {
        method: 'POST',
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        signal: ctrl.signal,
      });
    } catch {
      if (lifecycleSignal.aborted) throw new DOMException('Session start stopped.', 'AbortError');
      if (timedOut) throw new LiveHttpError('Session request timed out.', 0);
      throw new LiveHttpError('Could not reach the localhost backend.', 0);
    }

    let raw = '';
    try {
      raw = await res.text();
    } catch {
      if (lifecycleSignal.aborted) throw new DOMException('Session start stopped.', 'AbortError');
      if (timedOut) throw new LiveHttpError('Session request timed out.', 0);
      throw new LiveHttpError('Could not read the session response.', 0);
    }
    if (!isLiveEpoch(epoch)) throw new DOMException('Session start stopped.', 'AbortError');
    if (!res.ok) throw new LiveHttpError(`HTTP ${res.status}`, res.status);
    if (!raw || raw.length > 64 * 1024) throw new LiveHttpError('The session response was empty or too large.', 0);
    try {
      return JSON.parse(raw);
    } catch {
      throw new LiveHttpError('The session response was not valid JSON.', 0);
    }
  } finally {
    clearTimeout(timer);
    lifecycleSignal.removeEventListener('abort', onLifecycleAbort);
  }
}

async function connectLiveSession() {
  if (mode !== 'live') return;
  if (!IS_LOCAL_ORIGIN) {
    goLiveOffline('Live mode is only available when this page is served from localhost.');
    return;
  }

  invalidateLiveTransport();
  const epoch = live.epoch;
  live.lifecycleAbort = new AbortController();
  live.status = 'connecting';
  live.attempt = 0;
  removeNotice('live-offline');
  removeNotice('live-reconnect');
  removeNotice('upload-error');
  removeNotice('protocol-error');
  updateUI();

  let sessionPayload;
  try {
    sessionPayload = await createSession(epoch, live.lifecycleAbort.signal);
  } catch (err) {
    if (!isLiveEpoch(epoch) || isAbortError(err)) return;
    const detail = err instanceof LiveHttpError ? ` (${err.message})` : '';
    goLiveOffline(`Could not create a live session on localhost${detail}.`);
    return;
  }
  if (!isLiveEpoch(epoch)) return;

  const token = extractSessionToken(sessionPayload);
  if (!token) {
    goLiveOffline('The session response did not include a usable token.');
    return;
  }
  live.token = token;

  try {
    await openEventStream(epoch);
  } catch (err) {
    if (!isLiveEpoch(epoch) || isAbortError(err)) return;
    const status = err instanceof LiveHttpError ? err.status : 0;
    const detail = status ? ` (HTTP ${status})` : '';
    goLiveOffline(`Could not open the live event stream on localhost${detail}.`);
  }
}

async function openEventStream(epoch) {
  if (!isLiveEpoch(epoch) || !live.token) return;
  if (live.sseAbort) {
    const previous = live.sseAbort;
    live.sseAbort = null;
    try {
      previous.abort();
    } catch {
      /* Ignore. */
    }
  }

  const ctrl = new AbortController();
  live.sseAbort = ctrl;
  const token = live.token;
  let timedOut = false;
  let handedOff = false;
  const connectTimer = setTimeout(() => {
    timedOut = true;
    try {
      ctrl.abort();
    } catch {
      /* Ignore. */
    }
  }, 10000);

  try {
    let res;
    try {
      res = await fetch(ENDPOINTS.events, {
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          'Cache-Control': 'no-cache',
          ...authHeaders(token),
        },
        credentials: 'same-origin',
        cache: 'no-store',
        signal: ctrl.signal,
      });
    } catch {
      if (!isLiveEpoch(epoch)) throw new DOMException('Live session stopped.', 'AbortError');
      if (timedOut) throw new LiveHttpError('Event stream connection timed out.', 0);
      throw new LiveHttpError('Event stream request failed.', 0);
    }

    if (!isLiveEpoch(epoch) || live.sseAbort !== ctrl) {
      try {
        ctrl.abort();
      } catch {
        /* Ignore. */
      }
      throw new DOMException('Live session stopped.', 'AbortError');
    }
    if (!res.ok) throw new LiveHttpError('Event stream rejected.', res.status);
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('text/event-stream')) {
      throw new LiveHttpError('Event stream was not text/event-stream.', 0);
    }
    if (!res.body) throw new LiveHttpError('Event stream is not readable in this browser.', 0);

    const wasReconnecting = live.status === 'reconnecting';
    live.status = 'connected';
    live.ready = false;
    live.attempt = 0;
    removeNotice('live-reconnect');
    removeNotice('live-offline');
    removeNotice('protocol-error');
    appendSystem(wasReconnecting ? 'Live connection restored.' : 'Live session connected. Waiting for backend readiness.', wasReconnecting ? 'success' : 'info');
    handedOff = true;
    updateUI();
    void consumeEventStream(res.body, epoch, ctrl);
  } finally {
    clearTimeout(connectTimer);
    if (!handedOff && live.sseAbort === ctrl) live.sseAbort = null;
  }
}

function scheduleReconnect(epoch) {
  if (!isLiveEpoch(epoch)) return;
  clearInterruptWait();
  resetAudioUplink();
  if (live.attempt >= MAX_RECONNECT_ATTEMPTS) {
    goLiveOffline('Lost the connection to the localhost backend.');
    return;
  }
  live.attempt += 1;
  const attemptNo = live.attempt;
  const delay = Math.min(6000, 600 * 2 ** (attemptNo - 1));
  live.status = 'reconnecting';
  live.ready = false;
  updateUI();
  setNotice('live-reconnect', {
    tone: 'warn',
    text: `Live connection lost. Reconnecting (attempt ${attemptNo} of ${MAX_RECONNECT_ATTEMPTS}) \u2014 active captures stay local until it returns.`,
    dismissible: false,
  });
  live.retryTimer = setTimeout(() => {
    live.retryTimer = null;
    if (!isLiveEpoch(epoch)) return;
    void reconnectLiveStream(epoch);
  }, delay);
}

async function reconnectLiveStream(epoch) {
  if (!isLiveEpoch(epoch)) return;
  try {
    await openEventStream(epoch);
  } catch (err) {
    if (!isLiveEpoch(epoch) || isAbortError(err)) return;
    const status = err instanceof LiveHttpError ? err.status : 0;
    if (status === 401 || status === 403 || status === 404) {
      goLiveOffline(`The live session is no longer valid (HTTP ${status}).`);
      return;
    }
    scheduleReconnect(epoch);
  }
}

class SseParser {
  constructor() {
    this.buffer = '';
    this.data = '';
    this.dataLength = 0;
  }

  feed(chunk, onData) {
    this.buffer += chunk;
    let start = 0;
    for (;;) {
      let end = -1;
      let skip = 0;
      for (let i = start; i < this.buffer.length; i += 1) {
        const code = this.buffer.charCodeAt(i);
        if (code === 10) {
          end = i;
          skip = 1;
          break;
        }
        if (code === 13) {
          if (i + 1 >= this.buffer.length) break;
          end = i;
          skip = this.buffer.charCodeAt(i + 1) === 10 ? 2 : 1;
          break;
        }
      }
      if (end === -1) {
        this.buffer = this.buffer.slice(start);
        return this.buffer.length <= MAX_SSE_LINE_CHARS && this.dataLength <= MAX_SSE_EVENT_CHARS;
      }
      const line = this.buffer.slice(start, end);
      start = end + skip;
      if (!this._processLine(line, onData)) return false;
    }
  }

  _processLine(line, onData) {
    if (line.length > MAX_SSE_LINE_CHARS) return false;
    if (line === '') {
      if (this.dataLength > 0) {
        const payload = this.data.endsWith('\n') ? this.data.slice(0, -1) : this.data;
        this.data = '';
        this.dataLength = 0;
        if (payload.length > 0) onData(payload);
      }
      return true;
    }
    if (line.charCodeAt(0) === 58) return true; // comment / heartbeat
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') {
      if (this.dataLength + value.length + 1 > MAX_SSE_EVENT_CHARS) return false;
      this.data += `${value}\n`;
      this.dataLength += value.length + 1;
    }
    return true;
  }
}

let lastProtocolNoticeAt = -10000;

function warnProtocol() {
  const now = performance.now();
  if (now - lastProtocolNoticeAt < 2500) return;
  lastProtocolNoticeAt = now;
  setNotice('protocol-error', {
    tone: 'warn',
    text: 'The backend sent an event WindowFlight could not read. It was ignored.',
    dismissible: true,
  });
}

function handleIncomingAudio(event) {
  if (!base64FormatValid(event.data, MAX_AUDIO_BYTES, true)) {
    warnProtocol();
    return;
  }
  if (interruptAckPending) return;
  let bytes;
  try {
    bytes = decodeBase64(event.data);
  } catch {
    warnProtocol();
    return;
  }
  if (bytes.length === 0 || bytes.length % 2 !== 0 || bytes.length > MAX_AUDIO_BYTES) {
    warnProtocol();
    return;
  }
  player.enqueuePcm16(bytes);
}

function applyServerState(event) {
  const label = typeof event.label === 'string' ? event.label.trim() : '';
  if (!isLineString(label, 1, 64) || !isSafeCounter(event.count)) {
    warnProtocol();
    return;
  }
  sessionState = { count: event.count, label };
  renderStateUI();
}

function processServerEvent(data) {
  let event;
  try {
    event = JSON.parse(data);
  } catch {
    warnProtocol();
    return;
  }
  if (!isRecord(event) || typeof event.type !== 'string') {
    warnProtocol();
    return;
  }

  switch (event.type) {
    case 'ready': {
      live.ready = true;
      renderModeUI();
      appendSystem('Backend is ready.', 'success');
      break;
    }
    case 'audio': {
      handleIncomingAudio(event);
      break;
    }
    case 'text': {
      if (!isMessageText(event.text, MAX_SERVER_TEXT)) {
        warnProtocol();
        break;
      }
      appendAssistant(event.text.trim());
      break;
    }
    case 'error': {
      let message = '';
      for (const key of ['message', 'error', 'detail']) {
        if (typeof event[key] === 'string' && event[key].trim().length > 0) {
          message = toDisplayText(event[key], 600);
          if (message) break;
        }
      }
      appendSystem(message || 'The backend reported an error.', 'error');
      break;
    }
    case 'interrupted': {
      const wasPending = interruptAckPending;
      clearInterruptWait();
      player.clear();
      if (!wasPending) appendSystem('Playback interrupted by the backend.', 'info');
      break;
    }
    case 'closed': {
      handleRemoteClosed(event);
      break;
    }
    case 'proposal': {
      if (!acceptProposal(event, { announce: true })) {
        if (!pendingProposals.has(event.id) && !approvedIds.has(event.id) && !approvingIds.has(event.id)) {
          warnProtocol();
        }
      }
      break;
    }
    case 'state': {
      applyServerState(event);
      break;
    }
    default:
      /* Unknown future event types are ignored safely. */
      break;
  }
}

async function consumeEventStream(body, epoch, ctrl) {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  const parser = new SseParser();
  let dropReason = 'Event stream ended.';

  const dispatch = (data) => {
    if (!isLiveEpoch(epoch) || live.sseAbort !== ctrl) return;
    processServerEvent(data);
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!isLiveEpoch(epoch) || live.sseAbort !== ctrl) return;
      const text = decoder.decode(value, { stream: true });
      if (!parser.feed(text, dispatch)) {
        dropReason = 'Event stream sent an oversized event.';
        break;
      }
      if (!isLiveEpoch(epoch) || live.sseAbort !== ctrl) return;
    }
    if (!isLiveEpoch(epoch) || live.sseAbort !== ctrl) return;
    if (dropReason === 'Event stream ended.') {
      const tail = decoder.decode();
      if (tail) {
        if (!parser.feed(tail, dispatch)) dropReason = 'Event stream sent an oversized event.';
      }
      if (!isLiveEpoch(epoch) || live.sseAbort !== ctrl) return;
    }
  } catch {
    if (!isLiveEpoch(epoch) || live.sseAbort !== ctrl) return;
    dropReason = 'Event stream read failed.';
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* Ignore. */
    }
  }

  if (!isLiveEpoch(epoch) || live.sseAbort !== ctrl) return;
  live.sseAbort = null;
  try {
    ctrl.abort();
  } catch {
    /* Ignore. */
  }
  scheduleReconnect(epoch);
}

/* ------------------------------------------------------------------ */
/* Mode transitions, invalidation, and stop                            */
/* ------------------------------------------------------------------ */

function handleRemoteClosed(event) {
  if (mode !== 'live') return;
  let reason = '';
  for (const key of ['reason', 'message']) {
    if (typeof event[key] === 'string' && event[key].trim().length > 0) {
      reason = toDisplayText(event[key], 300);
      if (reason) break;
    }
  }
  invalidateLiveTransport();
  stopMicInternal({ announce: false });
  stopWindowShareInternal({ announce: false });
  void player.close();
  pendingProposals.clear();
  approvingIds.clear();
  approvedIds.clear();
  approvalHistory = [];
  sendingText = false;
  sessionState = { count: 0, label: 'Counter' };
  mockProposalSeq = 0;
  mode = 'mock';
  live.status = 'offline';
  clearNotices();
  renderProposals();
  renderStateUI();
  clearComposerError();
  updateUI();
  const suffix = reason ? ` Reason: ${reason}` : '';
  appendSystem(`Backend closed the live session.${suffix} You are back in Mock mode.`, 'warn');
  setNotice('remote-closed', {
    tone: 'info',
    text: 'The backend closed the live session. WindowFlight returned to Mock mode and closed its capture resources.',
    dismissible: true,
  });
}

function goLiveOffline(message) {
  if (mode !== 'live') return;
  invalidateLiveTransport();
  live.status = 'offline';
  stopMicInternal({ announce: false });
  stopWindowShareInternal({ announce: false });
  player.clear();
  pendingProposals.clear();
  approvingIds.clear();
  approvedIds.clear();
  approvalHistory = [];
  sendingText = false;
  sessionState = null;
  removeNotice('live-reconnect');
  removeNotice('upload-error');
  removeNotice('protocol-error');
  renderProposals();
  renderStateUI();
  clearComposerError();
  updateUI();
  appendSystem(message, 'error');
  setNotice('live-offline', {
    tone: 'error',
    text: `${message} Start the localhost backend, then retry or return to Mock.`,
    actionLabel: 'Retry connection',
    action: () => {
      retryLiveConnection();
    },
    dismissible: false,
  });
}

function retryLiveConnection() {
  if (mode !== 'live') return;
  if (live.status === 'connecting' || live.status === 'connected' || live.status === 'reconnecting') return;
  void player.unlock();
  void connectLiveSession();
}

function enterLiveMode() {
  if (mode !== 'mock' || !IS_LOCAL_ORIGIN) return;
  void player.unlock();
  invalidateLiveTransport();
  stopMicInternal({ announce: false });
  stopWindowShareInternal({ announce: false });
  player.clear();

  pendingProposals.clear();
  approvingIds.clear();
  approvedIds.clear();
  approvalHistory = [];
  sendingText = false;
  sessionState = null;
  mode = 'live';
  live.status = 'offline';
  clearNotices();
  clearComposerError();
  renderProposals();
  renderStateUI();
  updateUI();
  appendSystem('Live mode enabled. Connecting only to this localhost origin.', 'info');
  void connectLiveSession();
}

function stopEverything({ announce = true } = {}) {
  const wasLive = mode === 'live';
  const wasCapturing = mic.active || mic.pending || share.active || share.pending;
  const wasPlaying = player.isActive();

  invalidateLiveTransport();
  stopMicInternal({ announce: false });
  stopWindowShareInternal({ announce: false });
  void player.close();

  pendingProposals.clear();
  approvingIds.clear();
  approvedIds.clear();
  approvalHistory = [];
  sendingText = false;
  mockProposalSeq = 0;
  sessionState = { count: 0, label: 'Counter' };
  mode = 'mock';
  live.status = 'offline';
  clearNotices();
  clearComposerError();
  renderProposals();
  renderStateUI();
  updateUI();
  autoGrowComposer();

  if (announce) {
    appendSystem(
      wasLive || wasCapturing || wasPlaying
        ? 'Stopped. Capture tracks, playback, and the live session are closed and invalidated. Back in Mock mode.'
        : 'Stopped. Everything is reset and back in Mock mode.',
      'info'
    );
  }
}

/* ------------------------------------------------------------------ */
/* UI rendering                                                        */
/* ------------------------------------------------------------------ */

function statusPresentation() {
  if (mode === 'mock') return { tone: 'mock', text: 'Mock \u00b7 local only', badge: 'Mock' };
  switch (live.status) {
    case 'connecting':
      return { tone: 'pending', text: 'Connecting\u2026', badge: 'Live \u00b7 connecting' };
    case 'connected':
      return { tone: 'live', text: live.ready ? 'Live \u00b7 ready' : 'Live \u00b7 localhost', badge: 'Live' };
    case 'reconnecting':
      return { tone: 'pending', text: 'Reconnecting\u2026', badge: 'Live \u00b7 reconnecting' };
    default:
      return { tone: 'error', text: 'Live \u00b7 offline', badge: 'Live \u00b7 offline' };
  }
}

function renderModeUI() {
  const mockActive = mode === 'mock';
  els.app.dataset.mode = mode;
  els.app.dataset.liveStatus = live.status;
  els.modeMock.setAttribute('aria-pressed', String(mockActive));
  els.modeLive.setAttribute('aria-pressed', String(!mockActive));
  els.modeMock.classList.toggle('is-active', mockActive);
  els.modeLive.classList.toggle('is-active', !mockActive);

  const presentation = statusPresentation();
  els.statusPill.dataset.tone = presentation.tone;
  els.statusText.textContent = presentation.text;
  els.modeBadge.textContent = presentation.badge;
  els.modeBadge.dataset.tone = mockActive ? 'mock' : presentation.tone;

  if (mockActive) {
    els.chatSubtitle.textContent = 'Local scripted assistant. Nothing is sent over the network.';
  } else if (live.status === 'connected') {
    els.chatSubtitle.textContent = 'Connected to this localhost origin. Nothing runs without your Approve.';
  } else if (live.status === 'reconnecting') {
    els.chatSubtitle.textContent = 'Live connection lost. Reconnecting; captures stay local until it returns.';
  } else if (live.status === 'connecting') {
    els.chatSubtitle.textContent = 'Connecting to your localhost backend. Nothing is captured yet.';
  } else {
    els.chatSubtitle.textContent = 'Live mode is offline. Retry the localhost connection or switch to Mock.';
  }

  els.suggestions.hidden = !mockActive;
  els.mockAudioWrap.hidden = !mockActive;

  if (!IS_LOCAL_ORIGIN) {
    els.modeLive.title = 'Serve this page from localhost over HTTP to enable live mode.';
  } else if (mockActive) {
    els.modeLive.title = 'Opt in to localhost live mode';
  } else if (live.status === 'offline') {
    els.modeLive.title = 'Retry the localhost connection';
  } else {
    els.modeLive.title = 'Live mode';
  }
}

function updateComposerUI() {
  const liveBlocked = mode === 'live' && live.status !== 'connected';
  els.sendBtn.disabled = liveBlocked || sendingText;
  els.sendBtn.setAttribute('aria-busy', sendingText ? 'true' : 'false');
  if (mode === 'mock') {
    els.composerInput.placeholder = 'Type a message or try increment\u2026';
  } else if (liveBlocked) {
    els.composerInput.placeholder = live.status === 'reconnecting' ? 'Waiting for live to reconnect\u2026' : 'Waiting for the live connection\u2026';
  } else {
    els.composerInput.placeholder = 'Message your localhost backend\u2026';
  }
}

function updateCaptureUI() {
  const liveConnected = mode === 'live' && live.status === 'connected';
  const canStart = mode === 'mock' || liveConnected;
  const liveBlockedReason =
    live.status === 'reconnecting'
      ? 'Reconnect live before starting a new capture.'
      : live.status === 'connecting'
        ? 'Live is still connecting.'
        : 'Connect live before starting a capture.';

  // Microphone tile
  const micOn = mic.active;
  const micPending = mic.pending;
  els.micBtn.disabled = micPending || (!micOn && !canStart);
  els.micBtnLabel.textContent = micPending ? 'Starting\u2026' : micOn ? 'Stop mic' : 'Start mic';
  els.micBtn.classList.toggle('btn--danger-ghost', micOn);
  els.micBtn.title = !micOn && !canStart ? liveBlockedReason : micOn ? 'Stop microphone capture' : 'Start microphone capture';

  let micBadgeText = 'Off';
  let micTone = 'off';
  if (micPending) {
    micBadgeText = 'Waiting';
    micTone = 'pending';
  } else if (micOn) {
    const track = mic.track;
    if (!track || track.readyState !== 'live') {
      micBadgeText = 'Ended';
      micTone = 'off';
    } else if (track.muted) {
      micBadgeText = 'Muted';
      micTone = 'warn';
    } else if (mode === 'live') {
      micBadgeText = liveConnected ? 'Streaming' : 'Paused';
      micTone = liveConnected ? 'live' : 'warn';
    } else {
      micBadgeText = 'Listening';
      micTone = 'live';
    }
  }
  els.micBadge.textContent = micBadgeText;
  els.micBadge.dataset.tone = micTone;

  if (micOn) {
    const seconds = mic.totalSamples / TARGET_RATE;
    let delivery = 'local only';
    if (mode === 'live') {
      delivery = liveConnected
        ? mic.sentChunks > 0
          ? `${mic.sentChunks} chunks sent live`
          : 'streaming on the first chunk'
        : 'paused until live returns';
    }
    els.micStats.textContent = `${mic.chunks} chunks \u00b7 ${seconds.toFixed(1)}s captured \u00b7 ${delivery}`;
  } else if (micPending) {
    els.micStats.textContent = 'Waiting for microphone permission\u2026';
  } else {
    els.micStats.textContent = 'PCM16 \u00b7 16 kHz mono \u00b7 256 ms chunks';
  }
  els.micHint.textContent =
    mode === 'mock'
      ? 'Mock mode keeps microphone chunks in this page.'
      : 'Audio is sent only while live and listening.';
  els.micError.hidden = !mic.error;
  els.micError.textContent = mic.error || '';

  // Window share tile
  const shareOn = share.active;
  const sharePending = share.pending;
  els.shareBtn.disabled = sharePending || (!shareOn && !canStart);
  els.shareBtnLabel.textContent = sharePending ? 'Choosing\u2026' : shareOn ? 'Stop window' : 'Start window share';
  els.shareBtn.classList.toggle('btn--danger-ghost', shareOn);
  els.shareBtn.title =
    !shareOn && !canStart ? liveBlockedReason : shareOn ? 'Stop window sharing' : 'Choose a single window to share';

  let shareBadgeText = 'Off';
  let shareTone = 'off';
  if (sharePending) {
    shareBadgeText = 'Waiting';
    shareTone = 'pending';
  } else if (shareOn) {
    const muted = share.track && share.track.muted;
    if (muted) {
      shareBadgeText = 'Paused';
      shareTone = 'warn';
    } else if (mode === 'live') {
      shareBadgeText = liveConnected ? 'Sharing' : 'Paused';
      shareTone = liveConnected ? 'live' : 'warn';
    } else {
      shareBadgeText = 'Preview only';
      shareTone = 'live';
    }
  }
  els.shareBadge.textContent = shareBadgeText;
  els.shareBadge.dataset.tone = shareTone;

  const hasFrame = Boolean(share.previewUrl);
  els.sharePreview.dataset.state = shareOn ? 'active' : sharePending ? 'pending' : 'empty';
  els.sharePreview.dataset.paused = shareOn && mode === 'live' && !liveConnected ? 'true' : 'false';
  els.shareImg.hidden = !hasFrame;
  els.sharePlaceholder.hidden = hasFrame;
  els.shareLiveChip.hidden = !hasFrame;
  if (hasFrame) {
    if (mode === 'mock') {
      els.shareLiveChip.textContent = 'PREVIEW';
      els.shareLiveChip.dataset.tone = 'local';
    } else if (liveConnected) {
      els.shareLiveChip.textContent = 'LIVE';
      els.shareLiveChip.dataset.tone = 'live';
    } else {
      els.shareLiveChip.textContent = 'PAUSED';
      els.shareLiveChip.dataset.tone = 'paused';
    }
  }
  if (sharePending) els.sharePlaceholderText.textContent = 'Choose a single window\u2026';
  else if (shareOn) els.sharePlaceholderText.textContent = 'Waiting for the first frame\u2026';
  else els.sharePlaceholderText.textContent = 'No window shared';

  if (shareOn) {
    let delivery = 'preview only, not uploaded';
    if (mode === 'live') {
      delivery = liveConnected
        ? share.framesSent > 0
          ? `${share.framesSent} frames sent live`
          : 'uploading from the first frame'
        : 'uploads paused until live returns';
    }
    els.shareStats.textContent = `JPEG \u00b7 \u22641 fps \u00b7 ${share.framesCaptured} captured \u00b7 ${delivery}`;
  } else if (sharePending) {
    els.shareStats.textContent = 'Waiting for window selection\u2026';
  } else {
    els.shareStats.textContent = 'JPEG \u00b7 max 1 fps \u00b7 up to 1024 px';
  }
  els.shareHint.textContent = 'Single windows only. Monitors, browser tabs, and undetectable sources are rejected.';
  els.shareError.hidden = !share.error;
  els.shareError.textContent = share.error || '';
}

function renderPlaybackUI() {
  const active = player.isActive();
  const blocked = active && player.blocked;
  els.playbackState.classList.toggle('is-speaking', active && !blocked);
  els.playbackState.classList.toggle('is-blocked', Boolean(blocked));
  els.playbackLabel.textContent = blocked ? 'Sound blocked' : active ? 'Speaking' : 'Playback idle';
}

function updateUI() {
  renderModeUI();
  updateComposerUI();
  updateCaptureUI();
  renderPlaybackUI();
  refreshApprovalButtons();
}

function clearComposerError() {
  els.composerError.hidden = true;
  els.composerError.textContent = '';
  els.composerInput.setAttribute('aria-invalid', 'false');
}

function setComposerError(message) {
  els.composerError.hidden = false;
  els.composerError.textContent = message;
  els.composerInput.setAttribute('aria-invalid', 'true');
}

function autoGrowComposer() {
  const input = els.composerInput;
  input.style.height = 'auto';
  const next = Math.min(Math.max(input.scrollHeight, 28), 132);
  input.style.height = `${next}px`;
}

function describeRequestError(err) {
  if (err instanceof LiveHttpError) {
    if (err.status === 401 || err.status === 403) return 'the live session was rejected. Retry the connection.';
    return err.message;
  }
  if (isAbortError(err)) return 'the request was cancelled.';
  return 'the localhost backend could not be reached.';
}

/* ------------------------------------------------------------------ */
/* Interrupt, submit, and input handlers                               */
/* ------------------------------------------------------------------ */

function handleInterruptClick() {
  void player.unlock();
  const wasPlaying = player.isActive();
  player.clear();

  if (mode === 'live' && live.status === 'connected') {
    cancelUplinkForInterrupt();
    beginInterruptWait();
    appendSystem('Interrupt sent. Playback cleared.', 'info');
    void sendLiveEvent({ type: 'interrupt' }).catch((err) => {
      if (isAbortError(err) || live.status === 'offline') return;
      appendSystem(`Interrupt was not delivered: ${describeRequestError(err)}`, 'error');
    });
    return;
  }

  if (mode === 'live') {
    appendSystem(
      wasPlaying ? 'Playback cleared locally. Live is not connected.' : 'Nothing was playing. Live is not connected.',
      'info'
    );
    return;
  }

  appendSystem(wasPlaying ? 'Playback cleared.' : 'Nothing was playing. Interrupt acknowledged locally.', 'info');
}

function cancelUplinkForInterrupt() {
  resetAudioUplink();
}

async function submitFromComposer() {
  const raw = els.composerInput.value;
  if (raw.length > MAX_INPUT_TEXT) {
    setComposerError(`Messages are limited to ${MAX_INPUT_TEXT} characters.`);
    return;
  }
  if (DISALLOWED_TEXT_RE.test(raw)) {
    setComposerError('That message contains unsupported control characters.');
    return;
  }
  const text = raw.trim();
  if (text.length === 0) {
    setComposerError('Type a message first.');
    els.composerInput.focus();
    return;
  }
  if (mode === 'live' && live.status !== 'connected') {
    setComposerError(
      live.status === 'reconnecting'
        ? 'Live is reconnecting. Your draft is safe here until it returns.'
        : 'Live backend is offline. Retry the connection or switch to Mock.'
    );
    return;
  }
  if (sendingText) return;
  clearComposerError();
  await submitText(text);
}

async function submitText(text) {
  if (mode === 'mock') {
    if (!isMessageText(text, MAX_INPUT_TEXT)) {
      setComposerError(`Enter a message between 1 and ${MAX_INPUT_TEXT} characters.`);
      return;
    }
    els.composerInput.value = '';
    autoGrowComposer();
    updateComposerUI();
    appendUser(text);
    handleMockText(text);
    return;
  }

  if (live.status !== 'connected') {
    setComposerError('Live backend is not connected. Wait for it to reconnect or switch to Mock.');
    return;
  }
  if (!isMessageText(text, MAX_INPUT_TEXT)) {
    setComposerError(`Enter a message between 1 and ${MAX_INPUT_TEXT} characters.`);
    return;
  }

  const epoch = live.epoch;
  sendingText = true;
  els.composerInput.value = '';
  autoGrowComposer();
  updateComposerUI();
  const entry = appendUser(text);

  try {
    await sendLiveEvent({ type: 'text', text }, { expectedLiveEpoch: epoch });
  } catch (err) {
    if (mode === 'live' && live.epoch === epoch && !isAbortError(err)) {
      entry.li.classList.add('entry--failed');
      if (entry.tagEl) {
        entry.tagEl.hidden = false;
        entry.tagEl.textContent = 'Not sent';
        entry.tagEl.dataset.tone = 'error';
      }
      appendSystem(`Message not sent: ${describeRequestError(err)}`, 'error');
      if (els.composerInput.value.trim() === '') {
        els.composerInput.value = text;
        autoGrowComposer();
      }
    }
  } finally {
    if (live.epoch === epoch) sendingText = false;
    updateComposerUI();
  }
}

function openLiveDialog() {
  if (els.liveDialog.open) return;
  els.liveDialog.returnValue = 'cancel';
  els.liveDialog.showModal();
}

function handleModeMockClick() {
  if (mode === 'mock') return;
  stopEverything({ announce: true });
}

function handleModeLiveClick() {
  if (mode === 'live') {
    if (live.status === 'offline') {
      void player.unlock();
      retryLiveConnection();
    }
    return;
  }
  if (!IS_LOCAL_ORIGIN) {
    setNotice('live-unavailable', {
      tone: 'warn',
      text: 'Live mode only connects when this page is served from localhost over HTTP or HTTPS. Mock mode is still ready.',
      dismissible: true,
    });
    return;
  }
  void player.unlock();
  openLiveDialog();
}

function handleLiveDialogClose() {
  const shouldEnable = els.liveDialog.returnValue === 'enable';
  els.liveDialog.returnValue = 'cancel';
  if (shouldEnable) enterLiveMode();
}

function unlockFromGesture() {
  if (!AudioCtor) return;
  if (player.blocked || (player.ctx && player.ctx.state === 'suspended')) {
    void player.unlock();
  }
}

/* ------------------------------------------------------------------ */
/* Wiring & startup                                                    */
/* ------------------------------------------------------------------ */

function bindEvents() {
  els.modeMock.addEventListener('click', handleModeMockClick);
  els.modeLive.addEventListener('click', handleModeLiveClick);
  els.stopAll.addEventListener('click', () => {
    if (els.liveDialog.open) els.liveDialog.close('cancel');
    stopEverything({ announce: true });
  });

  els.liveDialogCancel.addEventListener('click', () => els.liveDialog.close('cancel'));
  els.liveDialogEnable.addEventListener('click', () => els.liveDialog.close('enable'));
  els.liveDialog.addEventListener('close', handleLiveDialogClose);

  els.noticeAction.addEventListener('click', () => {
    if (!activeNotice || typeof activeNotice.action !== 'function') return;
    try {
      const result = activeNotice.action();
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch {
      /* Actions surface their own errors. */
    }
  });
  els.noticeDismiss.addEventListener('click', () => {
    if (activeNotice) removeNotice(activeNotice.id);
  });

  els.composer.addEventListener('submit', (event) => {
    event.preventDefault();
    void submitFromComposer();
  });
  els.composerInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void submitFromComposer();
    }
  });
  els.composerInput.addEventListener('input', () => {
    clearComposerError();
    autoGrowComposer();
    updateComposerUI();
  });
  els.suggestions.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest('button[data-prompt]') : null;
    if (!target || mode !== 'mock') return;
    const prompt = target.dataset.prompt || '';
    clearComposerError();
    els.composerInput.value = prompt;
    autoGrowComposer();
    if (isMessageText(prompt, MAX_INPUT_TEXT)) void submitText(prompt);
  });

  els.interruptBtn.addEventListener('click', handleInterruptClick);
  els.micBtn.addEventListener('click', () => {
    if (mic.active) stopMicInternal({ announce: true });
    else void startMic();
  });
  els.shareBtn.addEventListener('click', () => {
    if (share.active) stopWindowShareInternal({ announce: true });
    else void startWindowShare();
  });
  els.mockAudio.addEventListener('change', () => {
    if (els.mockAudio.checked) void player.unlock();
  });

  window.addEventListener('pointerdown', unlockFromGesture, { capture: true, passive: true });
  window.addEventListener('keydown', unlockFromGesture, { capture: true });
}

function init() {
  if (!AudioCtor) {
    els.mockAudio.checked = false;
    els.mockAudio.disabled = true;
    els.mockAudioWrap.title = 'Web Audio is not available in this browser.';
  }

  bindEvents();
  renderStateUI();
  renderProposals();
  appendMessage({
    kind: 'assistant',
    text:
      "Hi \u2014 I'm WindowFlight. You're in Mock mode, so this page runs on its own with no network calls.\n\nType increment (or pick a preset below) to preview an approval-gated action. Start mic and Start window share whenever you want to try capture locally. Nothing runs or gets captured until you ask.",
    tag: 'Mock',
  });
  clearComposerError();
  autoGrowComposer();
  updateUI();
}

init();
