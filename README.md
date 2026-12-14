# WindowFlight

A Windows-first, local web prototype for an interruptible screen-and-voice assistant. WindowFlight is an independent prototype, not affiliated with OpenAI or a reimplementation of its model.

## Run the demo
Requires Node.js 24+. Run `node server.mjs` and open `http://127.0.0.1:8787` in a current browser. Start in **Mock**, type `increment`, and approve the proposal. Nothing opens, records or sends on startup. Stop invalidates pending proposals. Run `node --test` for the included Node tests.

## Experimental Gemini Live
Set `GEMINI_API_KEY` and `GEMINI_LIVE_MODEL` in the startup environment, using a Gemini Live model ID supported by your account. Use **Live** only when you want to send content to Gemini. Mic and window share each require opt-in; the client rejects entire-screen and ambiguous capture and sends at most one frame per second. This release verifies the provider protocol with mock WebSockets, not a real paid Gemini session. Credentials stay on the local server; do not put them in the browser or commit them.

The only actions are incrementing/resetting a synthetic fixture or setting its label, with explicit local approval. **No native mouse or keyboard automation, no production security claim, no Skydive speed claims.** Don't share sensitive windows with cloud models. The server binds loopback only, requires the expected host and same-origin POST, and uses an HttpOnly session cookie; do not expose it over a proxy or public bind.

## References
- [Google Gemini Live Studio](https://github.com/GoogleCloudPlatform/generative-ai/tree/main/gemini/multimodal-live-api/gemini-live-studio) and [Gemini Live API](https://ai.google.dev/gemini-api/docs/live) informed the session design.
- [OpenComputerUse](https://github.com/IAmJSD/OpenComputerUse) is a reference for a future Windows automation layer, not a bundled dependency.

MIT licensed.