import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Server } from 'node:http';

const HOST = '127.0.0.1';
const files = new Map([
  ['/', ['index.html', 'text/html']],
  ['/index.html', ['index.html', 'text/html']],
  ['/app.mjs', ['app.mjs', 'text/javascript']],
  ['/styles.css', ['styles.css', 'text/css']],
]);
const token = () => randomBytes(32).toString('base64url');
const fail = status => { throw Object.assign(new Error(), { status }); };
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const only = (x, ...keys) => Object.keys(x).every(k => keys.includes(k));
const string = (s, max) => typeof s === 'string' && s.length <= max && s.trim().length > 0;
const base64 = (s, max) => string(s, max) && s.length % 4 === 0 &&
  Buffer.from(s, 'base64').toString('base64') === s;

function reply(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function json(req, limit) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '') ||
      req.headers['content-encoding']) fail(415);
  if (Number(req.headers['content-length']) > limit) fail(413);
  let length = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > limit) fail(413);
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch { fail(400); }
  if (!object(body)) fail(400);
  return body;
}

function validEvent(e) {
  switch (e.type) {
    case 'interrupt': return only(e, 'type');
    case 'approved': return only(e, 'type', 'id') && string(e.id, 128);
    case 'text': return only(e, 'type', 'text') && string(e.text, 4096);
    case 'audio': return only(e, 'type', 'data') && base64(e.data, 128 * 1024);
    case 'frame': return only(e, 'type', 'data') && base64(e.data, 1024 * 1024);
    default: return false;
  }
}

function fixtureAction(input) {
  if (!object(input) || !only(input, 'action', 'value')) return;
  const { action, value } = input;
  if (action === 'increment' && (value == null || value === 1)) return { action, value: 1 };
  if (action === 'reset' && value == null) return { action, value: null };
  if (action === 'set_label' && string(value, 64) && !/[\x00-\x1f\x7f]/.test(value))
    return { action, value: value.trim() };
}

function mockAction(text) {
  const match = /^set[ _]label(?:\s*[:=]\s*|\s+)(.+)$/i.exec(text.trim());
  return match ? { action: 'set_label', value: match[1] } : { action: text.trim().toLowerCase() };
}

async function openLive(options) {
  const { createLiveSession } = await import('./provider/provider.mjs');
  return createLiveSession(options);
}

function createSession(mode, config, remove) {
  const { apiKey, model, WebSocketImpl, createLiveSession, approvalMs, leaseMs } = config;
  const state = { type: 'state', count: 0, label: '' };
  let stream, heartbeat, lease, pending, provider;
  let generation = 0;
  let ended = false;

  function write(chunk) {
    if (!stream || stream.destroyed || stream.writableEnded) return;
    if (stream.writableLength > 1024 * 1024) return end();
    stream.write(chunk);
  }
  const emit = event => write(`data: ${JSON.stringify(event)}\n\n`);
  const error = message => emit({ type: 'error', message });

  function clearProposal() {
    clearTimeout(pending?.timer);
    pending = undefined;
  }

  // Revoke callbacks and approvals before any provider cleanup can run.
  function revoke() {
    generation++;
    clearProposal();
    provider?.then(connection => connection?.close()).catch(() => {});
    provider = undefined;
  }

  function end() {
    if (ended) return;
    ended = true;
    clearTimeout(lease);
    clearInterval(heartbeat);
    remove();
    revoke();
    emit({ type: 'closed' });
    stream?.end();
    stream = undefined;
  }

  function idle() {
    stream = undefined;
    clearInterval(heartbeat);
    revoke();
    lease = setTimeout(end, leaseMs).unref();
  }

  function propose(input) {
    const action = fixtureAction(input);
    if (!action || (mode === 'live' && typeof action.value === 'string' && action.value.includes(apiKey))) {
      error('Use increment, reset, or set_label followed by a short label.');
      return false;
    }
    clearProposal();
    const id = token();
    const timer = setTimeout(clearProposal, approvalMs).unref();
    pending = { id, ...action, timer, expires: performance.now() + approvalMs };
    emit({ type: 'proposal', id, ...action });
    return true;
  }

  function approve(id) {
    if (!pending || pending.id !== id) fail(409);
    const { action, value, expires } = pending;
    clearProposal();
    if (performance.now() >= expires) fail(409);
    switch (action) {
      case 'increment': state.count++; break;
      case 'reset': state.count = 0; state.label = ''; break;
      case 'set_label': state.label = value; break;
    }
    emit(state);
  }

  function interrupt() {
    revoke();
    emit({ type: 'interrupted' });
  }

  const current = epoch => epoch === generation && !ended && stream && !stream.destroyed;

  function live() {
    if (provider) return provider;
    const epoch = generation;
    function receive(event) {
      if (!current(epoch) || !object(event)) return;
      switch (event.type) {
        case 'audio':
          if (base64(event.data, 512 * 1024) && !event.data.includes(apiKey))
            emit({ type: 'audio', data: event.data });
          break;
        case 'text':
          if (string(event.text, 16384) && !event.text.includes(apiKey))
            emit({ type: 'text', text: event.text });
          break;
        case 'interrupted': interrupt(); break;
        case 'error': error('Live session error.'); end(); break;
        case 'closed': end(); break;
      }
    }
    provider = Promise.resolve().then(() => {
      if (current(epoch)) return createLiveSession({
        apiKey, model, WebSocketImpl, emit: receive,
        onAction: (input, value) => current(epoch) &&
          propose(typeof input === 'string' ? { action: input, value } : input),
      });
    }).catch(() => receive({ type: 'error' }));
    return provider;
  }

  function attach(res) {
    if (ended || stream) fail(409);
    clearTimeout(lease);
    generation++;
    stream = res;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.on('close', () => { if (stream === res) idle(); });
    heartbeat = setInterval(() => write(': keepalive\n\n'), 15000).unref();
    emit({ type: 'ready', mode });
    emit(state);
    if (mode === 'live') live();
  }

  async function handle(event, epoch) {
    if (!current(epoch)) fail(409);
    if (event.type === 'interrupt') return interrupt();
    if (event.type === 'approved') return approve(event.id);
    if (mode === 'mock') {
      if (event.type === 'text') propose(mockAction(event.text));
      return;
    }
    const connection = await live();
    if (!current(epoch)) fail(409);
    try { await connection.send(event); }
    catch {
      if (current(epoch)) {
        error('Live session error.');
        end();
      }
      fail(502);
    }
  }

  lease = setTimeout(end, leaseMs).unref();
  return { attach, handle, end, get generation() { return generation; } };
}

export function createServer({
  apiKey = process.env.GEMINI_API_KEY, model = process.env.GEMINI_LIVE_MODEL,
  createLiveSession = openLive, WebSocketImpl = globalThis.WebSocket,
  approvalMs = 15000, leaseMs = 10000,
} = {}) {
  const config = { apiKey, model, WebSocketImpl, createLiveSession, approvalMs, leaseMs };
  const sessions = new Map();
  class LoopbackServer extends Server {
    listen(port = 0, ...args) {
      if (typeof port === 'object') port = port.port ?? 0;
      const callback = args.at(-1);
      return super.listen({ port, host: HOST }, typeof callback === 'function' ? callback : undefined);
    }
    close(callback) {
      for (const session of sessions.values()) session.end();
      return super.close(callback);
    }
  }
  return new LoopbackServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
    route(req, res).catch(err => {
      if (res.headersSent) return res.destroy();
      if (!req.complete) res.setHeader('Connection', 'close');
      reply(res, err.status || 500, { error: 'Request rejected.' });
    });
  });

  async function route(req, res) {
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    const { headers, method, url } = req;
    const port = req.socket.localPort;
    const host = `${HOST}:${port}`;
    if (headers.host !== host || req.headersDistinct.host?.length !== 1) fail(403);
    if ((method === 'POST' || headers.origin !== undefined) && headers.origin !== `http://${host}`) fail(403);
    if (headers['sec-fetch-site'] && !['same-origin', 'none'].includes(headers['sec-fetch-site'])) fail(403);

    if (method === 'GET' && files.has(url)) {
      const [name, mime] = files.get(url);
      const data = await readFile(new URL('./web/' + name, import.meta.url)).catch(() => fail(404));
      res.writeHead(200, { 'Content-Type': mime + '; charset=utf-8' });
      return res.end(data);
    }
    const cookie = `wf_${port}=`;
    const id = headers.cookie?.split(/;\s*/).find(c => c.startsWith(cookie))?.slice(cookie.length);
    const session = sessions.get(id);
    if (method === 'POST' && url === '/api/session') {
      const input = await json(req, 256);
      const { mode = 'mock' } = input;
      if (!only(input, 'mode') || !['mock', 'live'].includes(mode)) fail(400);
      if (mode === 'live' && (!apiKey?.trim() || !model?.trim())) {
        return reply(res, 503, { error: 'Live mode is not configured.' });
      }
      if (session && sessions.get(id) !== session) fail(409);
      if (!session && sessions.size >= 32) fail(429);
      session?.end();
      const next = token();
      sessions.set(next, createSession(mode, config, () => sessions.delete(next)));
      res.setHeader('Set-Cookie', `${cookie}${next}; HttpOnly; SameSite=Strict; Path=/api`);
      return reply(res, 200, { ok: true, mode });
    }
    if (method === 'GET' && url === '/api/events') {
      if (!session) fail(401);
      return session.attach(res);
    }
    if (method === 'POST' && url === '/api/event') {
      if (!session) fail(401);
      const epoch = session.generation;
      const event = await json(req, 1024 * 1024 + 128);
      if (!validEvent(event)) fail(400);
      await session.handle(event, epoch);
      return reply(res, 200, { ok: true });
    }
    fail(404);
  }
}

if (import.meta.main) {
  const server = createServer();
  server.listen(Number(process.env.PORT ?? 8787), () => {
    console.log(`WindowFlight listening on http://${HOST}:${server.address().port}/`);
  });
}
