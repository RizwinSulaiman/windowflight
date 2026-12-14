import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from './server.mjs';

const text = text => ({ type: 'text', text });
const approve = id => ({ type: 'approved', id });
const state = (count = 0, label = '') => ({ type: 'state', count, label });
const interrupt = { type: 'interrupt' };

async function boot(t, options) {
  const server = createServer({ apiKey: '', model: '', ...options });
  server.listen(0);
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const { address, port } = server.address();
  assert.equal(address, '127.0.0.1');
  const origin = `http://${address}:${port}`;

  async function call(path, body, cookie, extra = {}) {
    const headers = cookie ? { cookie } : {};
    const method = body === undefined ? 'GET' : 'POST';
    if (method === 'POST') Object.assign(headers, { origin, 'content-type': 'application/json' });
    Object.assign(headers, extra);
    for (const k in headers) if (headers[k] === undefined) delete headers[k];
    const req = request(origin + path, { method, headers });
    const response = once(req, 'response');
    req.end(typeof body === 'string' ? body : JSON.stringify(body));
    const [res] = await response;
    if (res.headers['content-type']?.startsWith('text/event-stream')) return res;
    let data = '';
    for await (const chunk of res.setEncoding('utf8')) data += chunk;
    assert.equal(res.headers['access-control-allow-origin'], undefined);
    return { status: res.statusCode, headers: res.headers, data };
  }

  async function session(input = {}, old) {
    const { status, data, headers } = await call('/api/session', input, old);
    assert.equal(status, 200);
    assert.deepEqual(JSON.parse(data), { ok: true, mode: input.mode ?? 'mock' });
    const [set] = headers['set-cookie'];
    assert.match(set, /; HttpOnly; SameSite=Strict; Path=\/api$/);
    return set.split(';')[0];
  }

  async function connect(cookie, mode = 'mock', initial = state()) {
    const closed = once(server, 'request').then(([, res]) => once(res, 'close'));
    const res = await call('/api/events', undefined, cookie);
    assert.equal(res.statusCode, 200);
    const lines = createInterface({ input: res })[Symbol.asyncIterator]();
    async function next(type) {
      for (;;) {
        const { value, done } = await lines.next();
        assert.ok(!done, 'SSE ended before ' + type);
        if (!value.startsWith('data: ')) continue;
        const event = JSON.parse(value.slice(6));
        assert.equal(event.type, type);
        return event;
      }
    }
    assert.equal((await next('ready')).mode, mode);
    assert.deepEqual(await next('state'), initial);
    return {
      next,
      disconnect() { res.destroy(); return closed; },
      async send(event, expected = 200) {
        assert.equal((await call('/api/event', event, cookie)).status, expected);
      },
    };
  }
  return { server, origin, call, session, connect };
}

test('loopback boot, exact host and origin, fixed static routes and CSP', async t => {
  const { call, origin } = await boot(t);
  for (const headers of [
    { host: 'localhost' }, { host: '127.0.0.1:1' }, { origin: undefined },
    { origin: 'null' }, { origin: origin + '.example' }, { 'sec-fetch-site': 'cross-site' },
  ]) assert.equal((await call('/api/session', {}, null, headers)).status, 403);
  assert.equal((await call('/api/events')).status, 401);
  assert.equal((await call('/api/event', interrupt)).status, 401);
  for (const path of ['/server.mjs', '/provider/provider.mjs', '/%2e%2e%2fserver.mjs',
    '/app.mjs?key=no', '/api/events?id=anything']) assert.equal((await call(path)).status, 404);
  for (const [path, file] of [['/', 'index.html'], ['/app.mjs', 'app.mjs'], ['/styles.css', 'styles.css']]) {
    const { headers, status, data } = await call(path);
    const csp = headers['content-security-policy'];
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /connect-src 'self'/);
    assert.doesNotMatch(csp, /unsafe-|\*/);
    const source = await readFile(new URL('./web/' + file, import.meta.url), 'utf8').catch(err => {
      if (err.code !== 'ENOENT') throw err;
    });
    if (source === undefined) assert.equal(status, 404);
    else {
      assert.equal(status, 200);
      assert.equal(data, source);
    }
  }
});

test('mock proposals require one explicit approval for each mutation', { timeout: 5000 }, async t => {
  const { session, connect, call } = await boot(t);
  const cookie = await session();
  const { next, send } = await connect(cookie);
  await send(text('increment'));
  const first = await next('proposal');
  assert.equal(first.action, 'increment');
  await send({ ...approve(first.id), action: 'reset' }, 400);
  const results = await Promise.all([1, 2].map(() => call('/api/event', approve(first.id), cookie)));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  assert.deepEqual(await next('state'), state(1));
  await send(text('set_label Flight test'));
  const label = await next('proposal');
  assert.equal(label.value, 'Flight test');
  await send(approve(label.id));
  assert.deepEqual(await next('state'), state(1, label.value));
  await send(text('reset'));
  await send(approve((await next('proposal')).id));
  assert.deepEqual(await next('state'), state());
});

test('approvals are scoped, superseded, interrupted and revoked on session rotation', { timeout: 5000 }, async t => {
  const { session, connect, call } = await boot(t);
  const cookie = await session();
  const a = await connect(cookie);
  const b = await connect(await session());
  await a.send(text('increment'));
  const old = await a.next('proposal');
  await b.send(approve(old.id), 409);
  await a.send(text('reset'));
  const current = await a.next('proposal');
  await a.send(approve(old.id), 409);
  await a.send(interrupt);
  await a.next('interrupted');
  await a.send(approve(current.id), 409);
  const fresh = await session({}, cookie);
  assert.notEqual(fresh, cookie);
  await a.next('closed');
  assert.equal((await call('/api/events', undefined, cookie)).status, 401);
  await a.send(text('increment'), 401);
  await connect(fresh);
});

test('disconnected sessions replay only approved state, with a limited initial lease', { timeout: 5000 }, async t => {
  const { session, connect, call } = await boot(t, { leaseMs: 200 });
  const id = await session();
  assert.equal((await call('/api/event', text('increment'), id)).status, 409);
  const a = await connect(id);
  await a.send(text('increment'));
  await a.send(approve((await a.next('proposal')).id));
  await a.next('state');
  await a.send(text('reset'));
  const proposal = await a.next('proposal');
  await a.disconnect();
  await a.send(approve(proposal.id), 409);
  const b = await connect(id, 'mock', state(1));
  await b.send(approve(proposal.id), 409);
  const unused = await session();
  await delay(250);
  assert.equal((await call('/api/events', undefined, unused)).status, 401);
});

test('expired approvals fail even when no newer proposal exists', { timeout: 5000 }, async t => {
  const { session, connect } = await boot(t, { approvalMs: 10 });
  const a = await connect(await session());
  await a.send(text('increment'));
  const p = await a.next('proposal');
  await delay(25);
  await a.send(approve(p.id), 409);
});

test('interrupt invalidates an in-flight upload and chunked bodies have a hard limit', { timeout: 5000 }, async t => {
  const { server, origin, session, connect } = await boot(t);
  const cookie = await session();
  const a = await connect(cookie);
  async function begin() {
    const received = once(server, 'request');
    const req = request(origin + '/api/event', {
      method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' },
    });
    const response = once(req, 'response');
    req.write('{"type":"text","text":"');
    await received;
    return async body => {
      req.end(body + '"}');
      const [res] = await response;
      res.resume();
      return res.statusCode;
    };
  }
  const finish = await begin();
  await a.send(interrupt);
  await a.next('interrupted');
  assert.equal(await finish('increment'), 409);
  const oversized = await begin();
  assert.equal(await oversized('x'.repeat(1024 * 1024 + 128)), 413);
  await a.send(text('reset'));
  assert.equal((await a.next('proposal')).action, 'reset');
});

test('provider resolving after interrupt is closed and cannot act', { timeout: 5000 }, async t => {
  const opening = Promise.withResolvers();
  const closed = Promise.withResolvers();
  let callbacks;
  const { session, connect } = await boot(t, {
    apiKey: 'synthetic-key', model: 'fake-model',
    createLiveSession(options) {
      callbacks = options;
      return opening.promise;
    },
  });
  const a = await connect(await session({ mode: 'live' }), 'live');
  await a.send(interrupt);
  await a.next('interrupted');
  opening.resolve({ close: closed.resolve });
  await closed.promise;
  callbacks.onAction({ action: 'increment' });
  callbacks.emit({ type: 'closed' });
  await a.send(interrupt);
  await a.next('interrupted');
});

test('provider exceptions are private and revoke outstanding approvals', { timeout: 5000 }, async t => {
  const { session, connect } = await boot(t, {
    apiKey: 'synthetic-key', model: 'fake-model',
    createLiveSession({ apiKey, onAction }) {
      return {
        send(event) {
          if (event.text === 'fail') throw new Error(apiKey);
          onAction('increment');
        },
        async close() { throw new Error(apiKey); },
      };
    },
  });
  const a = await connect(await session({ mode: 'live' }), 'live');
  await a.send(text('start'));
  const p = await a.next('proposal');
  await a.send(text('fail'), 502);
  assert.deepEqual(await a.next('error'), { type: 'error', message: 'Live session error.' });
  await a.next('closed');
  await a.send(approve(p.id), 401);
});

test('bounded JSON and strict event schemas reject invalid data before dispatch', { timeout: 5000 }, async t => {
  const { call, session, connect } = await boot(t);
  assert.equal((await call('/api/session', { mode: 'live' })).status, 503);
  assert.equal((await call('/api/session', { mode: 'other' })).status, 400);
  assert.equal((await call('/api/session', {}, null, { 'content-type': 'text/plain' })).status, 415);
  const id = await session();
  const a = await connect(id);
  for (const bad of ['{', [], null, {}, text(' '), text('x'.repeat(4097)),
    { type: 'audio', data: '!!!!' }, { type: 'frame', data: 'A===' },
    { type: 'audio', data: 'AAAA'.repeat(33000) }, { type: 'interrupt', id: 'x' },
    { type: 'increment' }, { type: 'approved' }]) await a.send(bad, 400);
  await a.send(text('x'.repeat(1024 * 1024 + 128)), 413);
  await a.send(text('set_label ' + 'x'.repeat(65)));
  await a.next('error');
  await a.send(text('increment'));
  await a.next('proposal');
});

test('live transport cannot forge state, bypass approval or reuse stale callbacks', { timeout: 5000 }, async t => {
  const calls = [];
  const { session, connect } = await boot(t, {
    apiKey: 'synthetic-key', model: 'fake-model',
    createLiveSession(options) {
      const live = { ...options, sent: [], closed: false };
      calls.push(live);
      return {
        send(event) { live.sent.push(event); },
        close() { live.closed = true; live.emit({ type: 'closed' }); },
      };
    },
  });
  const id = await session({ mode: 'live' });
  const a = await connect(id, 'live');
  const [live] = calls;
  assert.equal(live.model, 'fake-model');
  const audio = { type: 'audio', data: 'AQI=' };
  const frame = { ...audio, type: 'frame' };
  for (const event of [text('hello'), audio, frame]) await a.send(event);
  assert.deepEqual(live.sent, [text('hello'), audio, frame]);
  live.emit(state(123));
  live.emit({ type: 'proposal', id: 'forged', action: 'increment' });
  live.emit(text(live.apiKey));
  live.emit(audio);
  assert.deepEqual(await a.next('audio'), audio);
  for (const input of [{ action: 'open' }, { action: 'increment', value: 1000 },
    { action: 'set_label', value: {} }, { action: 'set_label', value: live.apiKey }]) {
    live.onAction(input);
    await a.next('error');
  }
  live.onAction({ action: 'increment' });
  const p = await a.next('proposal');
  await a.send(approve('forged'), 409);
  await a.send(approve(p.id));
  assert.deepEqual(await a.next('state'), state(1));
  await a.send(approve(p.id), 409);
  live.onAction({ action: 'reset' });
  const reset = await a.next('proposal');
  await a.send(interrupt);
  await a.next('interrupted');
  await a.send(approve(reset.id), 409);
  assert.ok(live.closed);
  live.onAction({ action: 'reset' });
  live.emit(text('stale'));
  await a.send(text('new turn'));
  calls[1].emit(text('current'));
  assert.deepEqual(await a.next('text'), text('current'));
  await a.disconnect();
  assert.ok(calls[1].closed);
  const b = await connect(id, 'live', state(1));
  calls[1].onAction({ action: 'reset' });
  calls[2].emit({ type: 'error', message: live.apiKey });
  assert.doesNotMatch(JSON.stringify(await b.next('error')), /synthetic-key/);
  await b.next('closed');
});
