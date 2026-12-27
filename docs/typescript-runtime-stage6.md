# TypeScript runtime stage 6

## 6.1 Provider execution

The isolated installed pilot now resolves a saved Responses API declaration on an already approved OpenAI or custom transport. Model-level declarations, connection-level defaults and the selected model determine the wire protocol when the turn is admitted. An unapproved endpoint or credential still fails admission. The credential-bearing requests use the original allowed destination and refuse HTTP redirects. The profile builder still starts new pilots with Chat Completions.

The provider handles ordinary JSON and SSE Responses, including converted message and tool inputs, reasoning summaries, function arguments, refusal text and usage. A terminal event releases the response even if a server leaves the connection open. Cancellation closes the request and prevents protocol fallback. When Chat Completions is also available, a structured Responses feature rejection can fall back and opens a per-model and reasoning-level circuit after repeated rejection. Responses-only declarations retain the original error.

The same-version installed fixture switches the active provider protocol over authenticated settings between turns, restarts the Node process and uses the real browser and installed TUI to observe the resulting conversation. Local HTTP comparison with the Python provider covers streaming and nonstreaming wire bodies and response data. Responses WebSocket continuity, native compaction and opaque reasoning replay, further registered adapters, proxy routing and OAuth remain separate pending 6.1 work. Python remains the default runtime.

### Registry Chat Completions and Azure Responses

An already admitted API endpoint and credential can now serve a registered OpenAI-compatible provider or Azure OpenAI. Provider defaults and named-preset request overrides resolve against that approved connection for each turn. The runtime snapshots case-insensitive headers, exact query and body keys, wire model prefixes and reasoning options. Existing calls retain their admitted values when settings change. Redirects and headers that conflict with the bound transport are refused. Azure uses the deployment name and authenticated `/openai/v1/responses` route.

The differential fixture compares actual Python and TypeScript request bodies on the same synthetic endpoint for DashScope, Mistral, Gemini, OpenRouter and Azure. The installed two-client fixture uses authenticated settings to add the Azure connection and switch the model. After restart, the browser runs the Azure protocol through the same approved endpoint and the installed TUI reads the committed result. The current Azure pilot uses an explicit API key. Managed identity, Anthropic Messages, Bedrock, proxy routing and the remaining OAuth and Responses work are pending.
