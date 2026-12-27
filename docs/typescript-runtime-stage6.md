# TypeScript runtime stage 6

## 6.1 Provider execution

The isolated installed pilot now resolves a saved Responses API declaration on an already approved OpenAI or custom transport. Model-level declarations, connection-level defaults and the selected model determine the wire protocol when the turn is admitted. An unapproved endpoint or credential still fails admission. The credential-bearing requests use the original allowed destination and refuse HTTP redirects. The profile builder still starts new pilots with Chat Completions.

The provider handles ordinary JSON and SSE Responses, including converted message and tool inputs, reasoning summaries, function arguments, refusal text and usage. A terminal event releases the response even if a server leaves the connection open. Cancellation closes the request and prevents protocol fallback. When Chat Completions is also available, a structured Responses feature rejection can fall back and opens a per-model and reasoning-level circuit after repeated rejection. Responses-only declarations retain the original error.

The same-version installed fixture switches the active provider protocol over authenticated settings between turns, restarts the Node process and uses the real browser and installed TUI to observe the resulting conversation. Local HTTP comparison with the Python provider covers streaming and nonstreaming wire bodies and response data. Responses WebSocket continuity, native compaction and opaque reasoning replay, further registered adapters, proxy routing and OAuth remain separate pending 6.1 work. Python remains the default runtime.
