import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createLiveSession, LIVE_LIMITS } from './provider.mjs';

const API_KEY = 'test-server-key';
const MODEL = 'gemini-3.8-live';
const DEFAULT_MODEL = 'gemini-3.8-live';
const WS_ENDPOINT =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

class MockWebSocket {
  static instances = [];

  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.listeners = new Map();
    this.rawSent = [];
    this.closeCalls = [];
    MockWebSocket.instances.push(this);
  }

  addEventListener(type, listener) {
    const entries = this.listeners.get(type) ?? [];
    entries.push(listener);
    this.listeners.set(type, entries);
  }

  send(data) {
    if (this.readyState !== 1) {
      throw new Error('MockWebSocket: send called while not open');
    }
    if (typeof data !== 'string') {
      throw new TypeError('MockWebSocket: expected a text frame');
    }
    this.rawSent.push(data);
  }

  close(code = 1000, reason = '') {
    this.closeCalls.push({ code, reason });
    if (this.readyState < 2) {
      this.readyState = 2;
    }
    // Deliberately does not synthesize a close event. Tests can deliver one
    // with serverClose() to exercise late or out-of-order callbacks.
  }

  get messages() {
    return this.rawSent.map((raw) => JSON.parse(raw));
  }

  dispatch(type, event) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
  }

  open() {
    this.readyState = 1;
    this.dispatch('open', { type: 'open' });
  }

  message(payload) {
    const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
    this.dispatch('message', { type: 'message', data });
  }

  serverClose(code = 1000, reason = '') {
    this.readyState = 3;
    this.dispatch('close', { type: 'close', code, reason });
  }

  socketError(message = 'network error') {
    this.dispatch('error', { type: 'error', message });
  }
}

function createHarness(options = {}) {
  MockWebSocket.instances.length = 0;
  const events = [];
  const request = {
    apiKey: API_KEY,
    model: MODEL,
    emit: (event) => events.push(event),
    onAction: async () => ({ ok: true }),
    WebSocketImpl: MockWebSocket,
    ...options,
  };
  const session = createLiveSession(request);
  return { session, socket: MockWebSocket.instances[0] ?? null, events };
}

function openReady(socket) {
  socket.open();
  socket.message({ setupComplete: {} });
}

function flushAsync() {
  return new Promise((resolve) => setImmediate(resolve));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function toolResponseMessages(socket) {
  return socket.messages.filter((message) => Object.hasOwn(message, 'toolResponse'));
}

function toolResponses(socket) {
  return toolResponseMessages(socket).flatMap(
    (message) => message.toolResponse.functionResponses,
  );
}

function errorCodes(events) {
  return events.filter((event) => event.type === 'error').map((event) => event.code);
}

test('validates options before constructing any socket', () => {
  MockWebSocket.instances.length = 0;
  const emit = () => {};
  const base = {
    apiKey: API_KEY,
    model: MODEL,
    emit,
    onAction: () => ({ ok: true }),
    WebSocketImpl: MockWebSocket,
  };

  assert.throws(() => createLiveSession(null), /options/);
  assert.throws(() => createLiveSession(), /apiKey/);
  assert.throws(() => createLiveSession({ ...base, apiKey: undefined }), /apiKey/);
  assert.throws(() => createLiveSession({ ...base, apiKey: '   ' }), /apiKey/);
  assert.throws(() => createLiveSession({ ...base, emit: null }), /emit/);
  assert.throws(() => createLiveSession({ ...base, onAction: 'not-a-function' }), /onAction/);
  assert.throws(() => createLiveSession({ ...base, model: 'bad model!' }), /model/);
  assert.throws(() => createLiveSession({ ...base, model: 7 }), /model/);
  assert.throws(() => createLiveSession({ ...base, WebSocketImpl: 42 }), /WebSocketImpl/);
  assert.throws(() => createLiveSession({ ...base, WebSocketImpl: null }), /WebSocketImpl/);

  assert.equal(MockWebSocket.instances.length, 0);
});

test('connects with the server-side key, configures AUDIO setup, and becomes ready only on setupComplete', () => {
  const { session, socket, events } = createHarness({ model: 'gemini-test-live' });

  assert.equal(MockWebSocket.instances.length, 1);
  assert.equal(socket.url, `${WS_ENDPOINT}?key=${API_KEY}`);
  assert.equal(socket.rawSent.length, 0);
  assert.equal(session.send({ type: 'text', text: 'before open' }), false);
  assert.equal(socket.rawSent.length, 0);

  socket.open();
  assert.equal(socket.messages.length, 1);
  const message = socket.messages[0];
  assert.deepEqual(Object.keys(message), ['setup']);

  const { setup } = message;
  assert.deepEqual(Object.keys(setup).sort(), [
    'generationConfig',
    'inputAudioTranscription',
    'model',
    'outputAudioTranscription',
    'tools',
  ]);
  assert.equal(setup.model, 'models/gemini-test-live');
  assert.deepEqual(setup.generationConfig, { responseModalities: ['AUDIO'] });
  assert.deepEqual(setup.inputAudioTranscription, {});
  assert.deepEqual(setup.outputAudioTranscription, {});

  assert.equal(setup.tools.length, 1);
  assert.deepEqual(Object.keys(setup.tools[0]), ['functionDeclarations']);
  const declarations = setup.tools[0].functionDeclarations;
  assert.equal(declarations.length, 1);

  const [declaration] = declarations;
  assert.equal(declaration.name, 'demo_action');
  assert.equal(declaration.parameters.type, 'OBJECT');
  assert.deepEqual(Object.keys(declaration.parameters.properties).sort(), ['action', 'value']);
  assert.equal(declaration.parameters.properties.action.type, 'STRING');
  assert.deepEqual(declaration.parameters.properties.action.enum, [
    'increment',
    'reset',
    'set_label',
  ]);
  assert.equal(declaration.parameters.properties.value.type, 'STRING');
  assert.deepEqual(declaration.parameters.required, ['action']);

  // Neither `open` nor a pre-setup send produces ready or extra frames.
  assert.equal(events.length, 0);
  assert.equal(session.send({ type: 'text', text: 'too early' }), false);
  assert.equal(socket.messages.length, 1);

  socket.message({ setupComplete: {} });
  assert.deepEqual(events, [{ type: 'ready' }]);

  socket.message({ setupComplete: {} });
  assert.equal(events.filter((event) => event.type === 'ready').length, 1);

  assert.equal(session.send({ type: 'text', text: 'hello' }), true);
  assert.deepEqual(socket.messages[1], { realtimeInput: { text: 'hello' } });
});

test('uses GEMINI_LIVE_MODEL when model is omitted, normalizes models/ prefix, and prefers an explicit model', () => {
  const hadEnv = Object.hasOwn(process.env, 'GEMINI_LIVE_MODEL');
  const previous = process.env.GEMINI_LIVE_MODEL;

  try {
    process.env.GEMINI_LIVE_MODEL = 'gemini-env-live';
    let harness = createHarness({ model: undefined });
    harness.socket.open();
    assert.equal(harness.socket.messages[0].setup.model, 'models/gemini-env-live');

    harness = createHarness({ model: 'models/gemini-explicit-live' });
    harness.socket.open();
    assert.equal(harness.socket.messages[0].setup.model, 'models/gemini-explicit-live');

    process.env.GEMINI_LIVE_MODEL = 'models/gemini-env-prefixed';
    harness = createHarness({ model: undefined });
    harness.socket.open();
    assert.equal(harness.socket.messages[0].setup.model, 'models/gemini-env-prefixed');

    delete process.env.GEMINI_LIVE_MODEL;
    harness = createHarness({ model: undefined });
    harness.socket.open();
    assert.equal(harness.socket.messages[0].setup.model, `models/${DEFAULT_MODEL}`);
  } finally {
    if (hadEnv) {
      process.env.GEMINI_LIVE_MODEL = previous;
    } else {
      delete process.env.GEMINI_LIVE_MODEL;
    }
  }
});

test('forwards only validated text, pcm16k audio, and JPEG frames in typed wire envelopes', () => {
  const { session, socket, events } = createHarness();
  openReady(socket);

  const audio = Buffer.from([0x00, 0x00, 0x01, 0x00, 0xff, 0x7f, 0x00, 0x80]).toString('base64');
  const frame = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9,
  ]).toString('base64');

  assert.equal(
    session.send({ type: 'text', text: '  keep text  ', extra: 'ignored', role: 'system' }),
    true,
  );
  assert.deepEqual(socket.messages.at(-1), { realtimeInput: { text: '  keep text  ' } });

  assert.equal(
    session.send({ type: 'audio', data: audio, mimeType: 'audio/webm', extra: 'ignored' }),
    true,
  );
  assert.deepEqual(socket.messages.at(-1), {
    realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: audio } },
  });

  assert.equal(
    session.send({ type: 'frame', data: frame, mimeType: 'image/png', extra: 'ignored' }),
    true,
  );
  assert.deepEqual(socket.messages.at(-1), {
    realtimeInput: { video: { mimeType: 'image/jpeg', data: frame } },
  });

  assert.equal(socket.messages.length, 4);
  assert.deepEqual(events, [{ type: 'ready' }]);
});

test('rejects malformed or unbounded outbound events without sending, closing, or emitting', () => {
  const { session, socket, events } = createHarness();
  openReady(socket);

  const sentBefore = socket.messages.length;
  const eventsBefore = events.length;
  const invalidEvents = [
    null,
    undefined,
    'text',
    42,
    [],
    {},
    { type: 'unknown' },
    { type: 'text' },
    { type: 'text', text: 12 },
    { type: 'text', text: '' },
    { type: 'text', text: ' \n\t ' },
    { type: 'text', text: 'x'.repeat(LIVE_LIMITS.textChars + 1) },
    { type: 'audio' },
    { type: 'audio', data: new Uint8Array([0, 0]) },
    { type: 'audio', data: '' },
    { type: 'audio', data: 'AAA' },
    { type: 'audio', data: '!!!!' },
    { type: 'audio', data: '====' },
    { type: 'audio', data: 'AB==' },
    { type: 'audio', data: Buffer.from([1, 2, 3]).toString('base64') },
    { type: 'audio', data: Buffer.alloc(LIVE_LIMITS.audioBytes + 2).toString('base64') },
    { type: 'frame' },
    { type: 'frame', data: 'AAAA' },
    { type: 'frame', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64') },
    { type: 'frame', data: Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0xff]).toString('base64') },
    { type: 'frame', data: Buffer.alloc(LIVE_LIMITS.frameBytes + 1, 0xff).toString('base64') },
  ];

  invalidEvents.forEach((event, index) => {
    assert.throws(() => session.send(event), Error, `invalid event case ${index}`);
  });

  assert.equal(socket.messages.length, sentBefore);
  assert.equal(events.length, eventsBefore);
  assert.equal(socket.closeCalls.length, 0);

  // Validation failures are not fatal.
  assert.equal(session.send({ type: 'text', text: 'still usable' }), true);
  assert.equal(socket.messages.length, sentBefore + 1);
  assert.equal(events.length, eventsBefore);
});

test('accepts payloads exactly at the configured bounds', () => {
  const { session, socket } = createHarness();
  openReady(socket);

  const text = 't'.repeat(LIVE_LIMITS.textChars);
  assert.equal(session.send({ type: 'text', text }), true);
  assert.equal(socket.messages.at(-1).realtimeInput.text.length, LIVE_LIMITS.textChars);

  const audio = Buffer.alloc(LIVE_LIMITS.audioBytes, 0).toString('base64');
  assert.equal(session.send({ type: 'audio', data: audio }), true);
  assert.equal(socket.messages.at(-1).realtimeInput.audio.data, audio);

  const frameBytes = Buffer.alloc(LIVE_LIMITS.frameBytes, 0);
  frameBytes[0] = 0xff;
  frameBytes[1] = 0xd8;
  frameBytes[frameBytes.length - 2] = 0xff;
  frameBytes[frameBytes.length - 1] = 0xd9;
  const frame = frameBytes.toString('base64');
  assert.equal(session.send({ type: 'frame', data: frame }), true);
  assert.equal(socket.messages.at(-1).realtimeInput.video.data, frame);

  assert.equal(socket.messages.length, 4);
});

test('normalizes server audio, model text, and both transcription streams', () => {
  const { socket, events } = createHarness();
  openReady(socket);
  events.length = 0;

  socket.message({
    usageMetadata: { totalTokenCount: 12 },
    serverContent: {
      inputTranscription: { text: 'hello there' },
      modelTurn: {
        parts: [
          { inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AQID' } },
          { text: 'model text' },
          { inlineData: { mimeType: 'image/jpeg', data: '/9j/2Q==' } },
          { inlineData: { data: 'BAUG' } },
        ],
      },
      outputTranscription: { text: 'spoken reply' },
      generationComplete: true,
      turnComplete: true,
    },
  });

  assert.deepEqual(events, [
    { type: 'text', role: 'user', text: 'hello there' },
    { type: 'audio', data: 'AQID', mimeType: 'audio/pcm;rate=24000' },
    { type: 'text', role: 'assistant', text: 'model text' },
    { type: 'audio', data: 'BAUG', mimeType: 'audio/pcm;rate=24000' },
    { type: 'text', role: 'assistant', text: 'spoken reply' },
  ]);

  events.length = 0;
  socket.message({
    goAway: { timeLeft: '1s' },
    sessionResumptionUpdate: {},
    unknownMessage: {},
  });
  assert.deepEqual(events, []);
});

test('emits server interruptions without closing and drops model output from the interrupted frame', () => {
  const { session, socket, events } = createHarness();
  openReady(socket);
  events.length = 0;

  socket.message({
    serverContent: {
      interrupted: true,
      outputTranscription: { text: 'must not be delivered' },
      modelTurn: {
        parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AQID' } }],
      },
    },
  });

  assert.deepEqual(events, [{ type: 'interrupted', reason: 'server' }]);
  assert.equal(socket.closeCalls.length, 0);
  assert.equal(session.send({ type: 'text', text: 'continue' }), true);
  assert.deepEqual(socket.messages.at(-1), { realtimeInput: { text: 'continue' } });
  assert.equal(events.filter((event) => event.type === 'closed').length, 0);
});

test('maps malformed server frames to nonfatal error events and accepts text bytes', () => {
  const { session, socket, events } = createHarness();
  openReady(socket);
  events.length = 0;

  socket.message('{not json');
  socket.message('null');
  socket.message('[1,2,3]');
  socket.dispatch('message', { type: 'message', data: 123 });

  assert.deepEqual(events.map((event) => event.type), ['error', 'error', 'error', 'error']);
  assert.deepEqual(errorCodes(events), [
    'invalid_message',
    'invalid_message',
    'invalid_message',
    'invalid_message',
  ]);
  assert.match(events[0].message, /invalid JSON/i);
  assert.equal(events.filter((event) => event.type === 'closed').length, 0);

  socket.dispatch('message', {
    type: 'message',
    data: Buffer.from(
      JSON.stringify({ serverContent: { outputTranscription: { text: 'binary frame' } } }),
    ),
  });
  assert.deepEqual(events.at(-1), { type: 'text', role: 'assistant', text: 'binary frame' });

  assert.equal(session.send({ type: 'text', text: 'still alive' }), true);
});

test('runs demo_action with only whitelisted action/value fields and returns the local record', async () => {
  const seen = [];
  const { session, socket, events } = createHarness({
    onAction: (payload) => {
      seen.push(payload);
      return { ok: true, label: 'Window', count: 3 };
    },
  });
  openReady(socket);

  socket.message({
    toolCall: {
      functionCalls: [
        {
          id: 'call-1',
          name: 'demo_action',
          args: {
            action: 'set_label',
            value: 'Window',
            command: 'rm -rf /',
            argv: ['--force'],
          },
        },
      ],
    },
  });

  assert.deepEqual(seen, [{ action: 'set_label', value: 'Window' }]);
  assert.deepEqual(Object.keys(seen[0]).sort(), ['action', 'value']);
  // A synchronous record is completed before the message callback returns.
  assert.equal(toolResponseMessages(socket).length, 1);

  await flushAsync();

  assert.deepEqual(toolResponseMessages(socket), [
    {
      toolResponse: {
        functionResponses: [
          {
            id: 'call-1',
            name: 'demo_action',
            response: { ok: true, label: 'Window', count: 3 },
          },
        ],
      },
    },
  ]);
  assert.equal(socket.rawSent.join('').includes('rm -rf'), false);
  assert.equal(socket.rawSent.join('').includes('command'), false);
  assert.deepEqual(errorCodes(events), []);
  assert.equal(session.send({ type: 'text', text: 'still ready' }), true);
});

test('awaits Promise action results, preserves optional value, and wraps scalar results', async () => {
  const pending = deferred();
  const seen = [];
  const { socket, events } = createHarness({
    onAction: (payload) => {
      seen.push(payload);
      return pending.promise;
    },
  });
  openReady(socket);

  socket.message({
    toolCall: {
      functionCalls: [
        { id: 'call-async', name: 'demo_action', args: { action: 'increment' } },
      ],
    },
  });

  assert.deepEqual(seen, [{ action: 'increment', value: undefined }]);
  assert.equal(Object.hasOwn(seen[0], 'value'), true);

  await flushAsync();
  assert.equal(toolResponseMessages(socket).length, 0);
  assert.deepEqual(errorCodes(events), []);

  pending.resolve(7);
  await flushAsync();

  assert.deepEqual(toolResponses(socket), [
    { id: 'call-async', name: 'demo_action', response: { result: 7 } },
  ]);
  assert.deepEqual(errorCodes(events), []);
});

test('refuses unknown tools and invalid demo_action arguments without invoking local policy', async () => {
  const seen = [];
  const { session, socket, events } = createHarness({
    onAction: (payload) => {
      seen.push(payload);
      return { ok: true };
    },
  });
  openReady(socket);

  socket.message({
    toolCall: {
      functionCalls: [
        {
          id: 'bad-action',
          name: 'demo_action',
          args: { action: 'delete_all', value: 'x', command: 'rm -rf /' },
        },
        { id: 'bad-value', name: 'demo_action', args: { action: 'set_label', value: 42 } },
        {
          id: 'long-value',
          name: 'demo_action',
          args: { action: 'set_label', value: 'x'.repeat(LIVE_LIMITS.actionValueChars + 1) },
        },
        { id: 'unknown-tool', name: 'run_cli', args: { command: 'rm -rf /' } },
        { id: '', name: 'demo_action', args: { action: 'increment' } },
      ],
    },
  });

  await flushAsync();

  assert.deepEqual(seen, []);
  assert.deepEqual(toolResponses(socket), [
    { id: 'bad-action', name: 'demo_action', response: { ok: false, error: 'Invalid action.' } },
    { id: 'bad-value', name: 'demo_action', response: { ok: false, error: 'Invalid action.' } },
    { id: 'long-value', name: 'demo_action', response: { ok: false, error: 'Invalid action.' } },
  ]);

  assert.equal(
    events.filter((event) => event.type === 'error' && event.code === 'invalid_tool_args').length,
    3,
  );
  assert.equal(
    events.filter((event) => event.type === 'error' && event.code === 'unsupported_tool').length,
    1,
  );
  assert.equal(
    events.filter((event) => event.type === 'error' && event.code === 'invalid_tool_call').length,
    1,
  );

  const wire = socket.rawSent.join('');
  assert.equal(wire.includes('run_cli'), false);
  assert.equal(wire.includes('delete_all'), false);
  assert.equal(wire.includes('rm -rf'), false);
  assert.equal(session.send({ type: 'text', text: 'still ready' }), true);
});

test('turns handler throws into a generic failure response without leaking details', async () => {
  const { session, socket, events } = createHarness({
    onAction: () => {
      throw new Error(`internal failure ${API_KEY} C:\\secret\\cli`);
    },
  });
  openReady(socket);

  socket.message({
    toolCall: {
      functionCalls: [{ id: 'call-throw', name: 'demo_action', args: { action: 'reset' } }],
    },
  });

  await flushAsync();

  assert.deepEqual(toolResponses(socket), [
    {
      id: 'call-throw',
      name: 'demo_action',
      response: { ok: false, error: 'Local action failed.' },
    },
  ]);

  const errors = events.filter((event) => event.type === 'error');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'action_failed');
  assert.equal(errors[0].message, 'Local action failed.');
  assert.equal(JSON.stringify(events).includes(API_KEY), false);
  assert.equal(socket.rawSent.join('').includes('secret'), false);
  assert.equal(events.some((event) => event.type === 'closed'), false);
  assert.equal(session.send({ type: 'text', text: 'still ready' }), true);
});

test('turns rejected, oversized, and unserializable results into bounded failure responses', async () => {
  const { session, socket, events } = createHarness({
    onAction: ({ action }) => {
      if (action === 'reset') {
        return Promise.reject(new Error('policy backend crashed'));
      }
      if (action === 'set_label') {
        return { ok: true, big: 'x'.repeat(LIVE_LIMITS.actionResultBytes) };
      }
      if (action === 'increment') {
        return { ok: true, value: 1n };
      }
      return { ok: true };
    },
  });
  openReady(socket);

  socket.message({
    toolCall: {
      functionCalls: [
        { id: 'reject', name: 'demo_action', args: { action: 'reset' } },
        { id: 'oversize', name: 'demo_action', args: { action: 'set_label', value: 'big' } },
        { id: 'bigint', name: 'demo_action', args: { action: 'increment' } },
      ],
    },
  });

  await flushAsync();

  const responsesById = Object.fromEntries(
    toolResponses(socket).map((entry) => [entry.id, entry.response]),
  );
  assert.deepEqual(responsesById, {
    reject: { ok: false, error: 'Local action failed.' },
    oversize: { ok: false, error: 'Action result too large.' },
    bigint: { ok: false, error: 'Invalid action result.' },
  });

  assert.deepEqual(errorCodes(events).sort(), [
    'action_failed',
    'action_result_invalid',
    'action_result_too_large',
  ]);
  assert.equal(JSON.stringify(events).includes('policy backend crashed'), false);
  assert.equal(socket.rawSent.some((raw) => raw.includes('xxxxxxxxxxxxxxxxxxxx')), false);
  assert.equal(events.some((event) => event.type === 'closed'), false);
  assert.equal(session.send({ type: 'text', text: 'still ready' }), true);
});

test('refuses demo_action when no local action handler is configured', async () => {
  const { socket, events } = createHarness({ onAction: undefined });
  openReady(socket);

  socket.message({
    toolCall: {
      functionCalls: [{ id: 'no-handler', name: 'demo_action', args: { action: 'increment' } }],
    },
  });

  await flushAsync();

  assert.deepEqual(toolResponses(socket), [
    {
      id: 'no-handler',
      name: 'demo_action',
      response: { ok: false, error: 'Action handler unavailable.' },
    },
  ]);
  assert.deepEqual(errorCodes(events), ['action_unavailable']);
  assert.equal(events.some((event) => event.type === 'closed'), false);
});

test('toolCallCancellation drops only the cancelled late result', async () => {
  const first = deferred();
  const second = deferred();
  const queue = [first.promise, second.promise];
  const { socket, events } = createHarness({
    onAction: () => queue.shift(),
  });
  openReady(socket);

  socket.message({
    toolCall: {
      functionCalls: [
        { id: 'cancel-me', name: 'demo_action', args: { action: 'increment' } },
        { id: 'keep-me', name: 'demo_action', args: { action: 'reset' } },
      ],
    },
  });
  assert.equal(queue.length, 0);

  socket.message({ toolCallCancellation: { ids: ['cancel-me'] } });

  // A cancelled action may settle either way; neither result nor error escapes.
  first.reject(new Error('late cancelled failure'));
  second.resolve({ ok: true, id: 'keep-me' });
  await flushAsync();

  assert.deepEqual(toolResponses(socket), [
    { id: 'keep-me', name: 'demo_action', response: { ok: true, id: 'keep-me' } },
  ]);
  assert.deepEqual(errorCodes(events), []);
  assert.equal(events.some((event) => event.type === 'closed'), false);
});

test('close() is idempotent, closes the socket, and ignores late tool results and frames', async () => {
  const pending = deferred();
  const seen = [];
  const { session, socket, events } = createHarness({
    onAction: (payload) => {
      seen.push(payload);
      return pending.promise;
    },
  });
  openReady(socket);

  socket.message({
    toolCall: {
      functionCalls: [
        { id: 'late-close', name: 'demo_action', args: { action: 'increment' } },
      ],
    },
  });
  assert.equal(seen.length, 1);
  events.length = 0;

  session.close();
  assert.deepEqual(events, [{ type: 'closed', code: 1000, reason: 'client_close' }]);
  assert.deepEqual(socket.closeCalls, [{ code: 1000, reason: 'client_close' }]);
  assert.equal(MockWebSocket.instances.length, 1);

  session.close();
  assert.equal(session.send({ type: 'text', text: 'after close' }), false);
  assert.equal(session.send({ type: 'interrupt' }), false);

  pending.resolve({ ok: true, label: 'too late' });
  await flushAsync();

  socket.message({
    serverContent: {
      outputTranscription: { text: 'stale audio' },
      modelTurn: { parts: [{ inlineData: { data: 'AQID' } }] },
    },
  });
  socket.message({
    toolCall: {
      functionCalls: [
        { id: 'after-close', name: 'demo_action', args: { action: 'reset' } },
      ],
    },
  });
  socket.serverClose(1000, 'later');

  assert.deepEqual(events, [{ type: 'closed', code: 1000, reason: 'client_close' }]);
  assert.deepEqual(socket.closeCalls, [{ code: 1000, reason: 'client_close' }]);
  assert.equal(toolResponseMessages(socket).length, 0);
  assert.equal(seen.length, 1);
  assert.equal(MockWebSocket.instances.length, 1);
});

test('interrupt emits immediately, closes once, invalidates pending work, and never reconnects', async () => {
  const pending = deferred();
  const seen = [];
  const { session, socket, events } = createHarness({
    onAction: (payload) => {
      seen.push(payload);
      return pending.promise;
    },
  });
  openReady(socket);

  socket.message({
    toolCall: {
      functionCalls: [
        {
          id: 'late-interrupt',
          name: 'demo_action',
          args: { action: 'set_label', value: 'pending' },
        },
      ],
    },
  });
  assert.equal(seen.length, 1);

  const audioChunk = Buffer.from([0, 0, 1, 0]).toString('base64');
  assert.equal(session.send({ type: 'audio', data: audioChunk }), true);
  events.length = 0;
  const sentBeforeInterrupt = socket.messages.length;

  assert.equal(session.send({ type: 'interrupt', extra: 'ignored' }), true);
  assert.deepEqual(events, [
    { type: 'interrupted', reason: 'local' },
    { type: 'closed', code: 1000, reason: 'interrupted' },
  ]);
  assert.deepEqual(socket.closeCalls, [{ code: 1000, reason: 'interrupted' }]);

  // The policy Promise resolves only after invalidation; it must be ignored.
  pending.resolve({ ok: true, label: 'too late' });
  await flushAsync();

  // Late frames and close callbacks are ignored as well.
  socket.message({
    serverContent: {
      modelTurn: {
        parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: audioChunk } }],
      },
    },
  });
  socket.message({
    toolCall: {
      functionCalls: [
        { id: 'after-interrupt', name: 'demo_action', args: { action: 'reset' } },
      ],
    },
  });
  socket.serverClose(1000, 'later');

  assert.equal(session.send({ type: 'interrupt' }), false);
  assert.equal(session.send({ type: 'text', text: 'after interrupt' }), false);

  assert.deepEqual(events, [
    { type: 'interrupted', reason: 'local' },
    { type: 'closed', code: 1000, reason: 'interrupted' },
  ]);
  assert.equal(socket.messages.length, sentBeforeInterrupt);
  assert.equal(toolResponseMessages(socket).length, 0);
  assert.equal(seen.length, 1);
  assert.equal(socket.closeCalls.length, 1);
  assert.equal(MockWebSocket.instances.length, 1);
});

test('interrupt before setup completes closes without sending setup or reconnecting', () => {
  const { session, socket, events } = createHarness();

  assert.equal(session.send({ type: 'interrupt' }), true);
  assert.deepEqual(events, [
    { type: 'interrupted', reason: 'local' },
    { type: 'closed', code: 1000, reason: 'interrupted' },
  ]);
  assert.deepEqual(socket.closeCalls, [{ code: 1000, reason: 'interrupted' }]);

  // Even a late open/setupComplete cannot resurrect the session or send setup.
  socket.open();
  socket.message({ setupComplete: {} });

  assert.equal(socket.rawSent.length, 0);
  assert.equal(events.length, 2);
  assert.equal(MockWebSocket.instances.length, 1);
});

test('server-initiated close emits closed once and stops processing without reconnecting', () => {
  const { session, socket, events } = createHarness();
  openReady(socket);
  events.length = 0;

  socket.serverClose(1008, 'policy violation');
  assert.deepEqual(events, [{ type: 'closed', code: 1008, reason: 'policy violation' }]);

  socket.message({ serverContent: { outputTranscription: { text: 'late' } } });
  socket.serverClose(1011, 'again');

  assert.equal(session.send({ type: 'text', text: 'closed' }), false);
  assert.equal(session.send({ type: 'interrupt' }), false);

  assert.deepEqual(events, [{ type: 'closed', code: 1008, reason: 'policy violation' }]);
  assert.equal(socket.closeCalls.length, 0);
  assert.equal(MockWebSocket.instances.length, 1);
});

test('socket errors become normalized error and closed events and invalidate pending actions', async () => {
  const pending = deferred();
  const { session, socket, events } = createHarness({
    onAction: () => pending.promise,
  });
  openReady(socket);

  socket.message({
    toolCall: {
      functionCalls: [{ id: 'late-error', name: 'demo_action', args: { action: 'increment' } }],
    },
  });
  events.length = 0;

  socket.socketError('network reset');

  assert.deepEqual(events, [
    { type: 'error', code: 'socket_error', message: 'network reset' },
    { type: 'closed', code: 1000, reason: 'socket_error' },
  ]);
  assert.deepEqual(socket.closeCalls, [{ code: 1000, reason: 'socket_error' }]);

  pending.resolve({ ok: true, label: 'too late' });
  await flushAsync();
  socket.serverClose(1006, 'later');

  assert.equal(session.send({ type: 'text', text: 'after error' }), false);
  assert.equal(toolResponseMessages(socket).length, 0);
  assert.equal(events.length, 2);
  assert.equal(MockWebSocket.instances.length, 1);
});

test('keeps the API key in the server-side URL and redacts it from emitted errors', () => {
  const secret = 'fake+secret/key=123';
  const { socket, events } = createHarness({ apiKey: secret });

  const url = new URL(socket.url);
  assert.equal(`${url.origin}${url.pathname}`, WS_ENDPOINT);
  assert.equal(url.protocol, 'wss:');
  assert.equal(url.searchParams.get('key'), secret);
  assert.equal(url.searchParams.has('access_token'), false);
  assert.equal(socket.url.includes(secret), false);
  assert.ok(socket.url.includes(encodeURIComponent(secret)));

  socket.open();
  socket.socketError(`handshake failed for ${secret} via ${socket.url}`);

  const errorEvent = events.find((event) => event.type === 'error');
  assert.equal(errorEvent.code, 'socket_error');
  assert.match(errorEvent.message, /\[redacted\]/);
  assert.equal(errorEvent.message.includes(secret), false);
  assert.equal(errorEvent.message.includes(encodeURIComponent(secret)), false);
  assert.equal(JSON.stringify(events).includes(secret), false);
  assert.equal(JSON.stringify(events).includes('fake%2Bsecret'), false);
  assert.equal(events.filter((event) => event.type === 'closed').length, 1);
  assert.equal(MockWebSocket.instances.length, 1);
});

test('setup send failure emits error and closed once without leaking details or reconnecting', () => {
  const { session, socket, events } = createHarness();
  socket.send = () => {
    throw new Error(`send failed ${API_KEY}`);
  };

  socket.open();

  assert.deepEqual(events, [
    { type: 'error', code: 'send_failed', message: 'Could not send Live session setup.' },
    { type: 'closed', code: 1000, reason: 'send_failed' },
  ]);
  assert.deepEqual(socket.closeCalls, [{ code: 1000, reason: 'send_failed' }]);
  assert.equal(JSON.stringify(events).includes(API_KEY), false);
  assert.equal(session.send({ type: 'text', text: 'after failure' }), false);
  assert.equal(session.send({ type: 'interrupt' }), false);
  assert.equal(events.length, 2);
  assert.equal(MockWebSocket.instances.length, 1);
});

test('send failure after setup closes the session and invalidates pending actions', async () => {
  const pending = deferred();
  const { session, socket, events } = createHarness({
    onAction: () => pending.promise,
  });
  openReady(socket);
  socket.message({
    toolCall: {
      functionCalls: [{ id: 'late-send-fail', name: 'demo_action', args: { action: 'reset' } }],
    },
  });
  events.length = 0;
  socket.send = () => {
    throw new Error(`late send failure ${API_KEY}`);
  };

  assert.equal(session.send({ type: 'text', text: 'trigger failure' }), false);

  assert.deepEqual(events, [
    { type: 'error', code: 'send_failed', message: 'Could not send Live session message.' },
    { type: 'closed', code: 1000, reason: 'send_failed' },
  ]);
  assert.deepEqual(socket.closeCalls, [{ code: 1000, reason: 'send_failed' }]);

  pending.resolve({ ok: true });
  await flushAsync();

  assert.equal(toolResponseMessages(socket).length, 0);
  assert.equal(events.length, 2);
  assert.equal(JSON.stringify(events).includes(API_KEY), false);
  assert.equal(MockWebSocket.instances.length, 1);
});

test('WebSocket constructor failure emits normalized failure events and never retries', () => {
  let attempts = 0;
  class ThrowingWebSocket {
    constructor() {
      attempts += 1;
      throw new Error(`connect failed for key ${API_KEY}`);
    }
  }

  const events = [];
  const session = createLiveSession({
    apiKey: API_KEY,
    model: MODEL,
    emit: (event) => events.push(event),
    onAction: () => ({ ok: true }),
    WebSocketImpl: ThrowingWebSocket,
  });

  assert.equal(attempts, 1);
  assert.deepEqual(events, [
    { type: 'error', code: 'connect_failed', message: 'Could not open Live session.' },
    { type: 'closed', code: 1006, reason: 'connect_failed' },
  ]);
  assert.equal(JSON.stringify(events).includes(API_KEY), false);

  assert.equal(session.send({ type: 'text', text: 'not connected' }), false);
  assert.equal(session.send({ type: 'interrupt' }), false);
  session.close();

  assert.equal(attempts, 1);
  assert.equal(events.length, 2);
});
