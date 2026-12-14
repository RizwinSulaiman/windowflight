// Server-side Gemini Live WebSocket adapter. This module belongs on the server:
// it keeps the API key out of emitted events and never exposes the socket URL.
//
// Google public API references (implementation follows these wire formats):
// - WebSocket message reference: https://ai.google.dev/api/live
// - Live API overview, endpoint, and API-key auth: https://ai.google.dev/gemini-api/docs/live
// - Live capabilities, media formats, and tools: https://ai.google.dev/gemini-api/docs/live-guide
// - Function declarations and responses: https://ai.google.dev/gemini-api/docs/function-calling

const LIVE_ENDPOINT =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

// Current stable Live model recommended by the Live API docs; override per call
// with options.model or process.env.GEMINI_LIVE_MODEL.
const DEFAULT_MODEL = 'gemini-3.8-live';
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const DEMO_TOOL = 'demo_action';
const DEMO_ACTIONS = Object.freeze(['increment', 'reset', 'set_label']);
const AUDIO_MIME_TYPE = 'audio/pcm;rate=16000';
const FRAME_MIME_TYPE = 'image/jpeg';
const DEFAULT_OUTPUT_AUDIO_MIME_TYPE = 'audio/pcm;rate=24000';

const MAX_ERROR_MESSAGE_CHARS = 300;
const MAX_CLOSE_REASON_CHARS = 300;
const MAX_SERVER_MESSAGE_CHARS = 8 * 1024 * 1024;

export const LIVE_LIMITS = Object.freeze({
  textChars: 16_384,
  audioBytes: 512 * 1024,
  frameBytes: 1024 * 1024,
  actionValueChars: 256,
  actionResultBytes: 8 * 1024,
  toolIdChars: 256,
});

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodeCanonicalBase64(data, maxBytes, label) {
  if (typeof data !== 'string') {
    throw new TypeError(`${label} data must be a base64 string.`);
  }
  if (data.length === 0) {
    throw new RangeError(`${label} data must not be empty.`);
  }
  if (data.length % 4 !== 0) {
    throw new TypeError(`${label} data must be canonical base64.`);
  }

  const maxChars = Math.ceil(maxBytes / 3) * 4;
  if (data.length > maxChars) {
    throw new RangeError(`${label} data exceeds the size limit.`);
  }

  const bytes = Buffer.from(data, 'base64');
  if (bytes.toString('base64') !== data) {
    throw new TypeError(`${label} data must be canonical base64.`);
  }
  if (bytes.length > maxBytes) {
    throw new RangeError(`${label} data exceeds the size limit.`);
  }
  return bytes;
}

function validateText(text) {
  if (typeof text !== 'string') {
    throw new TypeError('text must be a string.');
  }
  if (text.length > LIVE_LIMITS.textChars) {
    throw new RangeError(`text exceeds the ${LIVE_LIMITS.textChars} character limit.`);
  }
  if (text.trim().length === 0) {
    throw new RangeError('text must not be empty.');
  }
  return text;
}

// Convert the small public event vocabulary into one of the four client
// message envelopes documented at https://ai.google.dev/api/live. Only the
// whitelisted payload field is copied; any extra caller properties are dropped.
function normalizeClientEvent(event) {
  if (!isRecord(event)) {
    throw new TypeError('event must be an object.');
  }

  switch (event.type) {
    case 'text': {
      const text = validateText(event.text);
      return { kind: 'text', message: { realtimeInput: { text } } };
    }
    case 'audio': {
      // Read each caller field once so a getter cannot swap a validated value
      // for an unchecked one between validation and serialization.
      const data = event.data;
      const bytes = decodeCanonicalBase64(data, LIVE_LIMITS.audioBytes, 'audio');
      if (bytes.length % 2 !== 0) {
        throw new RangeError('audio data must contain complete 16-bit PCM samples.');
      }
      return {
        kind: 'audio',
        message: {
          realtimeInput: {
            audio: { mimeType: AUDIO_MIME_TYPE, data },
          },
        },
      };
    }
    case 'frame': {
      const data = event.data;
      const bytes = decodeCanonicalBase64(data, LIVE_LIMITS.frameBytes, 'frame');
      const isJpeg =
        bytes.length >= 4 &&
        bytes[0] === 0xff &&
        bytes[1] === 0xd8 &&
        bytes[bytes.length - 2] === 0xff &&
        bytes[bytes.length - 1] === 0xd9;
      if (!isJpeg) {
        throw new TypeError('frame data must be a JPEG image.');
      }
      return {
        kind: 'frame',
        message: {
          realtimeInput: {
            video: { mimeType: FRAME_MIME_TYPE, data },
          },
        },
      };
    }
    case 'interrupt':
      return { kind: 'interrupt' };
    default:
      throw new TypeError('event.type must be one of text, audio, frame, interrupt.');
  }
}

function resolveModel(model) {
  let candidate;

  if (model === undefined || model === null) {
    candidate = undefined;
  } else if (typeof model === 'string') {
    candidate = model.trim() || undefined;
  } else {
    throw new TypeError('model must be a string.');
  }

  if (candidate === undefined) {
    const fromEnv =
      typeof process !== 'undefined' && process.env ? process.env.GEMINI_LIVE_MODEL : undefined;
    candidate =
      typeof fromEnv === 'string' && fromEnv.trim().length > 0 ? fromEnv.trim() : DEFAULT_MODEL;
  }

  if (candidate.startsWith('models/')) {
    candidate = candidate.slice('models/'.length);
  }
  if (!MODEL_ID_PATTERN.test(candidate)) {
    throw new TypeError('model must be a valid Gemini model id.');
  }
  return candidate;
}

// Setup is built only from fixed adapter configuration. Response modality is
// AUDIO, both transcription streams are enabled, and the only declared tool is
// demo_action. The value argument is optional (only action is required).
function buildSetupMessage(model) {
  return {
    setup: {
      model: `models/${model}`,
      generationConfig: {
        responseModalities: ['AUDIO'],
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      tools: [
        {
          functionDeclarations: [
            {
              name: DEMO_TOOL,
              description:
                'Request one local demo UI action. The browser policy decides whether to apply it; this tool cannot access the system.',
              parameters: {
                type: 'OBJECT',
                properties: {
                  action: {
                    type: 'STRING',
                    enum: [...DEMO_ACTIONS],
                  },
                  value: {
                    type: 'STRING',
                    description: 'Optional string value used only by the selected action.',
                  },
                },
                required: ['action'],
              },
            },
          ],
        },
      ],
    },
  };
}

function redactSecrets(text, keyVariants) {
  let output = text;
  for (const variant of keyVariants) {
    if (variant.length > 0) {
      output = output.split(variant).join('[redacted]');
    }
  }
  // Also cover query-string forms that might differ from URLSearchParams.
  return output.replace(/([?&](?:key|access_token)=)[^&\s]+/gi, '$1[redacted]');
}

function sanitizeEventText(value, fallback, keyVariants, maxChars) {
  let text = typeof value === 'string' && value.trim().length > 0 ? value : fallback;
  text = redactSecrets(text, keyVariants)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .trim();
  if (text.length === 0 && fallback.length > 0) {
    text = redactSecrets(fallback, keyVariants).trim();
  }
  if (text.length > maxChars) {
    text = `${text.slice(0, Math.max(0, maxChars - 3))}...`;
  }
  return text;
}

// The local policy owns the action result. Clone it through JSON so only
// bounded, JSON-serializable data reaches the model-facing response record.
function normalizeActionResult(value) {
  if (value === undefined) {
    return { ok: true };
  }

  let json;
  try {
    json = JSON.stringify(value);
  } catch {
    throw new TypeError('Action result is invalid.');
  }
  if (typeof json !== 'string') {
    throw new TypeError('Action result is invalid.');
  }
  if (Buffer.byteLength(json, 'utf8') > LIVE_LIMITS.actionResultBytes) {
    throw new RangeError('Action result is too large.');
  }

  const parsed = JSON.parse(json);
  return isRecord(parsed) ? parsed : { result: parsed };
}

function parseDemoArgs(rawArgs) {
  if (!isRecord(rawArgs)) {
    return null;
  }

  const action = Object.hasOwn(rawArgs, 'action') ? rawArgs.action : undefined;
  if (typeof action !== 'string' || !DEMO_ACTIONS.includes(action)) {
    return null;
  }

  let value = Object.hasOwn(rawArgs, 'value') ? rawArgs.value : undefined;
  if (value === null) {
    value = undefined;
  }
  if (value !== undefined) {
    if (typeof value !== 'string' || value.length > LIVE_LIMITS.actionValueChars) {
      return null;
    }
  }

  // Deliberately return a fresh two-field object; no server-provided args are
  // passed through to the local policy.
  return { action, value };
}

function extractMessageText(data) {
  if (typeof data === 'string') {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString('utf8');
  }
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  }
  return null;
}

/**
 * Create a server-side Gemini Live session adapter.
 *
 * The returned `send(event)` throws TypeError/RangeError for invalid input,
 * returns false when the session is not ready (or is already closed), and
 * returns true when a validated event was handed to the socket. An interrupt
 * is handled synchronously: it invalidates pending work, emits `interrupted`
 * then `closed`, closes the socket, and never reconnects.
 *
 * Emitted events:
 *   { type: 'ready' }
 *   { type: 'audio', data, mimeType }
 *   { type: 'text', text, role: 'user' | 'assistant' }
 *   { type: 'error', code, message }
 *   { type: 'interrupted', reason: 'local' | 'server' }
 *   { type: 'closed', code, reason }
 *
 * @param {object} options
 * @param {string} options.apiKey Server-side Gemini API key.
 * @param {string} [options.model] Model id; defaults to GEMINI_LIVE_MODEL.
 * @param {(event: object) => void} options.emit Normalized event sink.
 * @param {(input: {action: string, value?: string}) => unknown} [options.onAction]
 *   Local browser-policy handler for demo_action. May return a record or a Promise.
 * @param {typeof WebSocket} [options.WebSocketImpl] Injectable WebSocket constructor.
 * @returns {{ send(event: object): boolean, close(): void }}
 */
export function createLiveSession(options = {}) {
  if (!isRecord(options)) {
    throw new TypeError('options must be an object.');
  }

  const { apiKey, model, emit, onAction, WebSocketImpl } = options;

  if (typeof apiKey !== 'string' || apiKey.trim().length === 0) {
    throw new TypeError('apiKey must be a non-empty server-side string.');
  }
  if (typeof emit !== 'function') {
    throw new TypeError('emit must be a function.');
  }
  if (onAction !== undefined && onAction !== null && typeof onAction !== 'function') {
    throw new TypeError('onAction must be a function when provided.');
  }

  const WebSocketCtor = WebSocketImpl === undefined ? globalThis.WebSocket : WebSocketImpl;
  if (typeof WebSocketCtor !== 'function') {
    throw new TypeError('WebSocketImpl must be a WebSocket constructor.');
  }

  const selectedModel = resolveModel(model);
  const actionHandler = typeof onAction === 'function' ? onAction : null;
  const key = apiKey.trim();

  // Native WebSocket has no custom-header API, so the server-side key is sent
  // as the documented query parameter and is redacted from every emitted error.
  const keyVariants = [
    ...new Set([
      key,
      encodeURIComponent(key),
      new URLSearchParams([['key', key]]).toString().slice('key='.length),
    ]),
  ]
    .filter((variant) => variant.length > 0)
    .sort((a, b) => b.length - a.length);

  const endpoint = new URL(LIVE_ENDPOINT);
  endpoint.searchParams.set('key', key);
  const endpointUrl = endpoint.toString();

  // connecting -> open (setup sent) -> ready (setupComplete received)
  // Any non-interrupt transition to closed is terminal. There is no retry path.
  let state = 'connecting';
  let epoch = 0;
  let socket = null;
  let closedEmitted = false;
  const pendingCalls = new Map();

  function emitNormalized(event) {
    try {
      emit(event);
    } catch {
      // A consumer callback must not leave the socket or state machine wedged.
    }
  }

  function emitError(code, message) {
    emitNormalized({ type: 'error', code, message });
  }

  function emitClosed(code, reason) {
    if (closedEmitted) {
      return;
    }
    closedEmitted = true;
    emitNormalized({ type: 'closed', code, reason });
  }

  // Invalidate synchronously before any socket call or event callback so late
  // WebSocket frames and late onAction resolutions can never write or emit.
  function invalidate() {
    state = 'closed';
    epoch += 1;
    pendingCalls.clear();
  }

  function closeSocket(code, reason) {
    if (!socket || typeof socket.close !== 'function') {
      return;
    }
    try {
      socket.close(code, reason);
    } catch {
      // The adapter is already invalidated; a failing close cannot revive it.
    }
  }

  function failSession(code, message, closeReason) {
    if (state === 'closed') {
      return;
    }
    invalidate();
    closeSocket(1000, closeReason);
    emitError(code, message);
    emitClosed(1000, closeReason);
  }

  function sendWire(payload, failureMessage) {
    try {
      if (!socket || typeof socket.send !== 'function') {
        throw new Error('socket is unavailable');
      }
      socket.send(JSON.stringify(payload));
      return true;
    } catch {
      failSession('send_failed', failureMessage, 'send_failed');
      return false;
    }
  }

  function handleOpen() {
    if (state !== 'connecting') {
      return;
    }
    state = 'open';
    sendWire(buildSetupMessage(selectedModel), 'Could not send Live session setup.');
  }

  function handleErrorEvent(event) {
    if (state === 'closed') {
      return;
    }

    let detail = '';
    if (typeof event === 'string') {
      detail = event;
    } else if (event !== null && typeof event === 'object') {
      if (typeof event.message === 'string') {
        detail = event.message;
      } else if (event.error && typeof event.error.message === 'string') {
        detail = event.error.message;
      }
    }

    const message = sanitizeEventText(
      detail,
      'Live connection error.',
      keyVariants,
      MAX_ERROR_MESSAGE_CHARS,
    );
    failSession('socket_error', message, 'socket_error');
  }

  function handleCloseEvent(event) {
    if (state === 'closed') {
      return;
    }
    invalidate();

    const code = Number.isInteger(event?.code) ? event.code : 1006;
    const rawReason = typeof event?.reason === 'string' ? event.reason : '';
    const reason = sanitizeEventText(
      rawReason,
      '',
      keyVariants,
      MAX_CLOSE_REASON_CHARS,
    );
    emitClosed(code, reason);
  }

  function isReadyFor(messageEpoch) {
    return state === 'ready' && epoch === messageEpoch;
  }

  function handleServerContent(content, messageEpoch) {
    if (!isReadyFor(messageEpoch)) {
      return;
    }
    if (!isRecord(content)) {
      emitError('invalid_message', 'Live server sent invalid content.');
      return;
    }

    // A server interrupt means "flush playback"; do not forward model output
    // carried by the same frame. The session itself remains usable.
    if (content.interrupted === true) {
      emitNormalized({ type: 'interrupted', reason: 'server' });
      return;
    }

    const inputText = content.inputTranscription?.text;
    if (typeof inputText === 'string' && inputText.length > 0) {
      emitNormalized({ type: 'text', role: 'user', text: inputText });
      if (!isReadyFor(messageEpoch)) {
        return;
      }
    }

    const parts = content.modelTurn?.parts;
    if (Array.isArray(parts)) {
      for (const part of parts) {
        if (!isReadyFor(messageEpoch)) {
          return;
        }
        if (!isRecord(part)) {
          continue;
        }

        const inline = part.inlineData;
        if (isRecord(inline) && typeof inline.data === 'string' && inline.data.length > 0) {
          const declaredMime = typeof inline.mimeType === 'string' ? inline.mimeType.trim() : '';
          if (declaredMime.length === 0 || declaredMime.toLowerCase().startsWith('audio/pcm')) {
            emitNormalized({
              type: 'audio',
              data: inline.data,
              mimeType: declaredMime.length > 0 ? declaredMime : DEFAULT_OUTPUT_AUDIO_MIME_TYPE,
            });
            if (!isReadyFor(messageEpoch)) {
              return;
            }
          }
        }

        if (typeof part.text === 'string' && part.text.length > 0) {
          emitNormalized({ type: 'text', role: 'assistant', text: part.text });
          if (!isReadyFor(messageEpoch)) {
            return;
          }
        }
      }
    }

    const outputText = content.outputTranscription?.text;
    if (typeof outputText === 'string' && outputText.length > 0 && isReadyFor(messageEpoch)) {
      emitNormalized({ type: 'text', role: 'assistant', text: outputText });
    }
  }

  function isActiveTicket(ticket) {
    return (
      state === 'ready' &&
      ticket.epoch === epoch &&
      pendingCalls.get(ticket.id) === ticket
    );
  }

  function sendToolResponse(id, response, responseEpoch) {
    if (state !== 'ready' || responseEpoch !== epoch) {
      return false;
    }
    return sendWire(
      {
        toolResponse: {
          functionResponses: [{ id, name: DEMO_TOOL, response }],
        },
      },
      'Could not send Live session message.',
    );
  }

  function finishToolResponse(ticket, response) {
    if (!isActiveTicket(ticket)) {
      return;
    }
    pendingCalls.delete(ticket.id);
    sendToolResponse(ticket.id, response, ticket.epoch);
  }

  function failToolCall(ticket) {
    if (!isActiveTicket(ticket)) {
      return;
    }
    emitError('action_failed', 'Local action failed.');
    finishToolResponse(ticket, { ok: false, error: 'Local action failed.' });
  }

  function completeToolCall(ticket, result) {
    if (!isActiveTicket(ticket)) {
      return;
    }

    let responseRecord;
    try {
      responseRecord = normalizeActionResult(result);
    } catch (error) {
      if (!isActiveTicket(ticket)) {
        return;
      }
      if (error instanceof RangeError) {
        emitError('action_result_too_large', 'Action result is too large.');
        finishToolResponse(ticket, { ok: false, error: 'Action result too large.' });
      } else {
        emitError('action_result_invalid', 'Action result is invalid.');
        finishToolResponse(ticket, { ok: false, error: 'Invalid action result.' });
      }
      return;
    }

    finishToolResponse(ticket, responseRecord);
  }

  async function handleToolCall(call, callEpoch) {
    if (state !== 'ready' || callEpoch !== epoch) {
      return;
    }
    if (!isRecord(call)) {
      emitError('invalid_tool_call', 'Live server sent an invalid tool call.');
      return;
    }
    if (call.name !== DEMO_TOOL) {
      // Unknown tools are never routed to local policy and never answered.
      emitError('unsupported_tool', 'Unsupported tool call.');
      return;
    }

    const id = call.id;
    if (
      typeof id !== 'string' ||
      id.trim().length === 0 ||
      id.length > LIVE_LIMITS.toolIdChars
    ) {
      emitError('invalid_tool_call', 'Tool call is missing a valid id.');
      return;
    }
    if (pendingCalls.has(id)) {
      emitError('duplicate_tool_call', 'Duplicate tool call id.');
      return;
    }

    const args = parseDemoArgs(call.args);
    if (args === null) {
      emitError('invalid_tool_args', 'Invalid demo_action arguments.');
      sendToolResponse(id, { ok: false, error: 'Invalid action.' }, callEpoch);
      return;
    }

    if (actionHandler === null) {
      emitError('action_unavailable', 'No local action handler is configured.');
      sendToolResponse(id, { ok: false, error: 'Action handler unavailable.' }, callEpoch);
      return;
    }

    // Register before invoking policy so a synchronous throw or re-entrant
    // interrupt/close is governed by the same ticket checks as async work.
    const ticket = { epoch: callEpoch, id };
    pendingCalls.set(id, ticket);

    let returned;
    try {
      returned = actionHandler({ action: args.action, value: args.value });
    } catch {
      failToolCall(ticket);
      return;
    }

    // Records are completed in the same turn; thenables are awaited without
    // blocking the WebSocket callback or losing cancellation checks.
    let then;
    try {
      then = returned === null || returned === undefined ? undefined : returned.then;
    } catch {
      failToolCall(ticket);
      return;
    }

    if (typeof then === 'function') {
      Promise.resolve(returned)
        .then(
          (value) => completeToolCall(ticket, value),
          () => failToolCall(ticket),
        )
        .catch(() => {});
      return;
    }

    completeToolCall(ticket, returned);
  }

  function handleToolCalls(toolCall) {
    if (!isRecord(toolCall) || !Array.isArray(toolCall.functionCalls)) {
      emitError('invalid_message', 'Live server sent an invalid tool call.');
      return;
    }

    const callEpoch = epoch;
    for (const call of toolCall.functionCalls) {
      if (state !== 'ready' || callEpoch !== epoch) {
        return;
      }
      // handleToolCall contains its own failure handling; the catch is only a
      // final guard against an unexpected rejection becoming unhandled.
      void handleToolCall(call, callEpoch).catch(() => {});
    }
  }

  function handleToolCallCancellation(cancellation) {
    if (!isRecord(cancellation) || !Array.isArray(cancellation.ids)) {
      return;
    }
    for (const id of cancellation.ids) {
      if (typeof id === 'string') {
        pendingCalls.delete(id);
      }
    }
  }

  function handleServerMessage(message) {
    if (state === 'open') {
      if (
        Object.hasOwn(message, 'setupComplete') &&
        message.setupComplete !== null &&
        message.setupComplete !== undefined
      ) {
        state = 'ready';
        emitNormalized({ type: 'ready' });
      }
      return;
    }

    if (state !== 'ready') {
      return;
    }

    const messageEpoch = epoch;

    if (Object.hasOwn(message, 'serverContent')) {
      handleServerContent(message.serverContent, messageEpoch);
      if (!isReadyFor(messageEpoch)) {
        return;
      }
    }

    if (Object.hasOwn(message, 'toolCallCancellation')) {
      handleToolCallCancellation(message.toolCallCancellation);
    }

    if (Object.hasOwn(message, 'toolCall')) {
      handleToolCalls(message.toolCall);
    }
  }

  function handleMessageEvent(event) {
    if (state === 'closed') {
      return;
    }

    let raw;
    if (typeof event === 'string') {
      raw = event;
    } else if (event !== null && typeof event === 'object' && 'data' in event) {
      raw = event.data;
    } else {
      raw = event;
    }

    const text = extractMessageText(raw);
    if (text === null) {
      emitError('invalid_message', 'Live server sent an unsupported message.');
      return;
    }
    if (text.length > MAX_SERVER_MESSAGE_CHARS) {
      emitError('invalid_message', 'Live server sent an oversized message.');
      return;
    }

    let message;
    try {
      message = JSON.parse(text);
    } catch {
      emitError('invalid_message', 'Live server sent invalid JSON.');
      return;
    }
    if (!isRecord(message)) {
      emitError('invalid_message', 'Live server sent an invalid message.');
      return;
    }

    handleServerMessage(message);
  }

  function send(event) {
    // Validation happens even after close so callers get deterministic errors.
    const normalized = normalizeClientEvent(event);

    if (normalized.kind === 'interrupt') {
      if (state === 'closed') {
        return false;
      }
      // Invalidate first: re-entrant callbacks, late frames, and pending tool
      // Promises all observe a closed session. No reconnect path exists.
      invalidate();
      emitNormalized({ type: 'interrupted', reason: 'local' });
      closeSocket(1000, 'interrupted');
      emitClosed(1000, 'interrupted');
      return true;
    }

    if (state !== 'ready') {
      return false;
    }
    return sendWire(normalized.message, 'Could not send Live session message.');
  }

  function close() {
    if (state === 'closed') {
      return;
    }
    invalidate();
    closeSocket(1000, 'client_close');
    emitClosed(1000, 'client_close');
  }

  function addSocketListener(type, handler) {
    if (typeof socket.addEventListener === 'function') {
      socket.addEventListener(type, handler);
    } else {
      socket[`on${type}`] = handler;
    }
  }

  const session = { send, close };

  try {
    socket = new WebSocketCtor(endpointUrl);
    addSocketListener('open', handleOpen);
    addSocketListener('message', handleMessageEvent);
    addSocketListener('error', handleErrorEvent);
    addSocketListener('close', handleCloseEvent);
  } catch {
    // Constructor or listener wiring failed. Invalidate before closing so a
    // synchronous close callback cannot emit a duplicate `closed` event.
    invalidate();
    closeSocket(1000, 'connect_failed');
    socket = null;
    emitError('connect_failed', 'Could not open Live session.');
    emitClosed(1006, 'connect_failed');
  }

  return session;
}
