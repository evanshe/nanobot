# TypeScript runtime stage 6

## 6.1 Provider execution

The isolated installed pilot now resolves a saved Responses API declaration on an already approved OpenAI or custom transport. Model-level declarations, connection-level defaults and the selected model determine the wire protocol when the turn is admitted. An unapproved endpoint or credential still fails admission. The credential-bearing requests use the original allowed destination and refuse HTTP redirects. The profile builder still starts new pilots with Chat Completions.

The provider handles ordinary JSON and SSE Responses, including converted message and tool inputs, reasoning summaries, function arguments, refusal text and usage. A terminal event releases the response even if a server leaves the connection open. Cancellation closes the request and prevents protocol fallback. When Chat Completions is also available, a structured Responses feature rejection can fall back and opens a per-model and reasoning-level circuit after repeated rejection. Responses-only declarations retain the original error.

The same-version installed fixture switches the active provider protocol over authenticated settings between turns, restarts the Node process and uses the real browser and installed TUI to observe the resulting conversation. Local HTTP comparison with the Python provider covers streaming and nonstreaming wire bodies and response data.

### Registry Chat Completions and Azure Responses

An already admitted API endpoint and credential can now serve a registered OpenAI-compatible provider or Azure OpenAI. Provider defaults and named-preset request overrides resolve against that approved connection for each turn. The runtime snapshots case-insensitive headers, exact query and body keys, wire model prefixes and reasoning options. Existing calls retain their admitted values when settings change. Redirects and headers that conflict with the bound transport are refused. Azure uses the deployment name and authenticated `/openai/v1/responses` route.

The differential fixture compares actual Python and TypeScript request bodies on the same synthetic endpoint for DashScope, Mistral, Gemini, OpenRouter and Azure. The installed two-client fixture uses authenticated settings to add the Azure connection and switch the model. After restart, the browser runs the Azure protocol through the same approved endpoint and the installed TUI reads the committed result.

### Anthropic Messages and Bedrock Converse

The isolated provider runtime routes native Anthropic Messages and AWS Bedrock Converse on an explicit approved endpoint and API key. The adapters convert images, tool calls and results, generation options, statement roles and usage. Anthropic SSE stops on a terminal message. Bedrock consumes framed EventStream messages and verifies their checksums before projecting text, tools and usage. Bedrock can also use a launch-approved default endpoint derived from its configured region. An AWS host credential profile remains outside the copied pilot.

Provider-signed reasoning is retained privately for the same model and provider binding and stripped from public and forked history. The local differential fixture compares Python's actual Anthropic SDK requests and the Source Bedrock adapter's calls against a synthetic SDK endpoint. TypeScript sends both native protocols over real loopback, including fragmented Bedrock frames. The installed fixture switches Anthropic and Bedrock through authenticated settings, exercises the shipped browser and TUI and checks both protocols through the existing isolated SSH data proxy.

### Instance-owned OAuth login and execution

The pilot service registry accepts an optional `oauthProviders` array containing explicit `{"provider":"openai_codex"}`, `{"provider":"github_copilot"}` or `{"provider":"xai_grok"}` grants. A synthetic profile can add a per-provider `mockOrigin` on loopback HTTP for testing. The launcher validates these grants independently from model API keys. An authorized pilot publishes the existing provider OAuth capability. The ordinary Python gateway stays the default.

Codex callback URLs, Copilot device approval and xAI authorization codes or loopback callbacks use the existing authenticated provider-settings requests. OAuth tokens are stored in private pilot-owned files. Concurrent requests share a refresh or Copilot token exchange. Logout invalidates the account's leases and catalog and prevents a delayed token response from restoring credentials. Saved credentials survive process restart, while pending authorization flows remain process-local. The settings and model-list endpoints expose account status and model metadata. The xAI loopback callback permits browser CORS and private-network preflights only from the xAI account origin while retaining host, route and state checks. HTTP model requests use the acquired credentials on their launch-approved account endpoints.

Tests cover local synthetic OAuth services through actual gateway settings, three account model routes, callback state verification, device polling, shared refresh, catalog caching, logout during a blocked refresh, and persistence. The public installed fixture enrolls xAI and exercises a refreshed credential through the shipped browser, SSH proxy and TUI.

### Responses continuity and Codex WebSocket transport

Responses execution records a private continuation only after a terminal completed reply. A later turn can reuse provider items when its transcript prefix, session, model and authorized provider binding match. Provider ciphertext stays in the private session store and survives a process restart. Session forks and public history leave it behind. Server-provided compaction items replace the older provider prefix, and endpoints that explicitly reject the optional compaction field retry through the same approved protocol. Ordinary task recovery retains its existing authorization boundary.

Codex can reuse a WebSocket for the same authenticated session and matching request properties. If the server explicitly invalidates the preceding response ID, the runtime reopens the socket and submits the full known input once. An unavailable upgrade can use HTTP before sending model input. A metadata-only WebSocket event leaves structured server errors retryable. Requests resent after a rejected continuation count separately in the result and usage history. Partial output or cancellation closes the connection without replaying the request. The socket and continuation identity follow the approved account binding.

When the measured size of a matching Codex continuation reaches the native threshold, the runtime sends a separate `compaction_trigger` before generation. It retains bounded user inputs and keeps pending function calls and results together after the compaction item. Compaction deltas stay private. With an explicit compatibility rejection, the endpoint switches off native compaction and the original generation input remains available. Cancellation ends the sequence before generation. The normal context governor still enforces its local input limit.

xAI hosted search emits progress for both supported tool event formats. A response that ends with an open search closes that progress with an error. xAI can retry once after retiring any already displayed stream segment, and usage includes both provider attempts even if that recovery fails.

Local fixtures cover real WebSocket reuse, rejected continuation IDs, partial output without HTTP replay, compaction negotiation and SQLite reload with a private encrypted item. The installed pilot fixture runs Codex OAuth and refreshed WebSocket execution from the public listener with the production browser and checks that private provider items remain absent from the public transcript.

### Explicit provider proxy

The service manifest can grant one `providerProxy` URL. It seeds the private `network.proxy` setting. Setting `use_proxy` for an OpenAI-compatible provider, Anthropic, Codex or xAI routes that provider's supported HTTP, catalog or WebSocket requests through the granted proxy. HTTP, HTTPS, SOCKS5 and SOCKS5 with proxy-side DNS are supported. The runtime checks the private saved URL against its launch grant, retains the route for admitted requests, refuses redirects and fails closed when the proxy is unavailable. Direct and proxied model discovery both require the exact endpoint and API key pair from the launch grant. Provider error diagnostics redact credentials before limiting their display length. Synthetic manifests only grant loopback proxies. Scope for general-purpose HTTP tools is independent of this provider grant.

### Installed pilot scope

The same-version Linux x64 pilot supports the registered compatible adapters on approved connections, native Anthropic Messages, Azure Responses with an API key, Bedrock Converse with a bearer API key, and instance-owned Codex, Copilot and xAI OAuth accounts. Codex WebSocket execution and Responses HTTP/SSE, continuation and compaction are bound to the approved endpoint and account where applicable. The pilot leaves Azure managed identity and the AWS host credential chain to the Python runtime because copied pilot profiles carry explicit service grants and own their authorization state. Python remains the default runtime. General session write recovery stays outside the pilot authorization scope.

Local comparisons use the actual Python provider contracts and isolated loopback services. Installed coverage includes production browser and TUI, restart, isolated SSH and explicitly proxied Codex login, refresh and WebSocket execution.

### 6.1 review follow-ups

- If xAI returns HTTP 401 during its hosted-search recovery after the first response showed output, the gateway can surface an authentication error because its OAuth retry gate still sees the original output. An ordinary pre-output HTTP 401 can refresh the credential once.
- The xAI model catalog can report `supports_backend_search: true`. An ordinary preset needs an explicit `x_search` tool declaration to enable that search and its default `max_turns`. The model catalog flag alone does not change the model request.

## 6.2 Dream memory

Dream supplies its first model request with standing workspace instructions, resident memory, and summaries for the scoped workspace skills. It captures a fixed range of valid journal records and exposes them through bounded, numbered pages to a private agent run. The owner verifies that the model read every page before accepting its changes. Concurrent appends belong to the next run and the cursor only advances after a completed run. Manual execution, scheduled execution and version restoration share one workspace lock.

The Dream tool registry stages UTF-8 writes and patches inside the pilot's resident memory, Wiki and skills. A private transaction applies the edits with its cursor and records a scoped revision. Startup finishes an interrupted transaction without another provider call. Dream uses its first read of each file to detect newer edits. Ordinary gateway file tools share the Dream publication lock. An invalid or conflicting pending transaction stays private for inspection, while the gateway can still open. Revision identifiers belong to the pilot's private state. They do not require workspace Git or the Python source profile.

The loopback gateway fixture exercises the real model runner, file tools and usage source. It covers incomplete history, concurrent appends, serialized execution, conflicting restores and restart during a partially applied transaction.

An installed profile opts into this owner with `"dream": true` in its explicit services manifest. A newly copied profile keeps the source interval, legacy cron expression and any model override whose preset is already bound to the pilot's OpenAI route. The copy starts with scheduling disabled and reports any discarded Dream override. The same-version WebUI Memory consolidation switch saves the setting for the next gateway start. The private timer follows the configured interval or supported legacy cron expression and retains its next due time across restart. It uses the same scoped model and file authority as a manual run. The general automation service stays separate.

Authorized WebUI and TUI clients can run `/dream`, inspect recent versions with `/dream-log`, reverse an unchanged Dream revision with `/dream-restore` and manage a workspace prompt with `/dream-prompt`. A manual run acknowledges first and posts a separate completion receipt to its originating session. The timer never sends a channel message. Older or ungranted pilot profiles keep their existing controls and startup behavior.

### 6.2 review follow-ups

- Dream keeps the pages it has read in one model conversation. It has no context summarization between those pages. A range that accumulates beyond the selected model's context budget can fail on each run while its cursor stays at the beginning of the range. This was reproduced with five 45,000-byte records and a 200,000-token model window.
- Dream reads resident memory under a 64,000-byte file limit before applying its character limit to the first model request. A `memory/MEMORY.md` file containing 22,000 Chinese characters can therefore stop the run during context assembly.

## 6.3 Cron and automations

An isolated installed profile grants scheduled automations with `"cron": true` in its explicit services manifest. The copy keeps job definitions and prior run history with schedules disabled for review. A pilot can enable a copied job or create a new one from a durable chat through the ordinary `cron` tool or the WebUI Automations composer. The agent tool operates within the current chat. The WebUI lets an operator edit, run, disable and move jobs through the existing management surface. Cron expressions use the configured IANA timezone, intervals retain a pending future deadline across restart, and a one-time schedule follows its stored deadline. The scheduler skips occurrences missed during downtime.

Each run holds a private claim and belongs to the bound WebUI conversation and its session generation. The scheduler waits for a busy chat and allows one run of each job at a time. It records success only after the model turn and the public conversation history finish. The session shows the automation source with the normal answer, and run history and the result reader correlate the audit to that session. Session stop cancels the active turn. An interrupted claim with no confirmed outcome appears as an error after restart without rerunning the model. A confirmed result is reconciled into history after a partial publication. The same manual request identifier cannot run the same job twice after restart.

Focused tests use real WebSocket and loopback model requests, the Python schedule and automation contracts, private restart fixtures and the same-version installed browser and TUI. This grant covers session delivery inside the pilot. External channel delivery, Heartbeat and general task write recovery remain outside the pilot scope.

### Local triggers

An installed profile can separately grant `"triggers": true`. Copied trigger definitions start disabled and retain their previous result history. Queued, processing and failed deliveries from the source are excluded. The live trigger definitions and queue sit under the target's private configuration root. Ordinary workspace tools cannot submit events by writing files there or by creating a workspace queue.

Run `/trigger <name>` from the target WebUI or TUI conversation. The reply and the WebUI Automations entry provide the local command with the owning profile path.

```sh
nanobot trigger --pilot-profile /path/to/pilot/pilot.json trg_ABCD2345 "Local report"
```

The installed CLI accepts a message argument or stdin and can queue while the gateway is offline. It opens only the granted profile and shares the trigger queue lock with its gateway. The actual model turn starts when the original conversation generation is available and idle. Pending input survives a restart before model admission. Once a delivery reaches the model, an unconfirmed restart records an interrupted outcome without replaying the delivery. The run audit is updated after the bound conversation commits its result. Triggers do not expose a network ingress.

The local fixture checks FIFO ownership, literal slash input, authenticated creation, delayed delivery, blocked workspace spools, restart and audit recovery. The installed fixture creates a trigger in the compiled TUI, queues through the installed CLI while the gateway is stopped, reopens the listener and reads the committed answer in the TUI and the task in the production browser.

Copied jobs and triggers bind to a session generation when an operator enables them. The local CLI checks that generation against the selected profile before enqueuing, and the gateway checks it again before model execution. A turn waits while the bound conversation has interrupted input or a recovery checkpoint. Empty model responses and iteration limits without a valid final response are failed runs.

The Cron executor reads only its managed schedule and audit files. A Cron-only profile can schedule jobs even if an ungranted workspace trigger store is damaged. Out-of-range deadlines are refused before publication, and affected legacy jobs appear disabled without blocking other jobs. Cron authoring, activation, and chat reassignment share the same input-length limit.

### 6.3 review follow-ups

- Up to sixteen Cron jobs or distinct local triggers can wait for unavailable conversations while holding their respective execution slots. Sixteen waits behind one interrupted conversation can delay work for otherwise available conversations.
- Disabling a Cron job prevents future schedule admission. An already queued run that is waiting for an interrupted conversation can still execute its original instructions after the conversation becomes available.
- After `/new` replaces a conversation generation, that conversation's model-facing Cron tool can still list, inspect, update, or delete jobs from the earlier generation because those management operations use the session key. Execution checks the bound generation.

## 6.4 Subagent execution

The TypeScript subagent tool creates child tasks, checks status, queues messages and cancels individual tasks within the current parent conversation generation. A child captures the parent runtime, workspace scope and file restrictions when admitted. Queued children keep those restrictions across tasks. Every child protects heartbeat writes, and temporary children keep the memory exclusions. A task retains its initial assignment in checkpoints. Its message receipt is recorded as delivered in the same transaction as the injected message in the child transcript. At the context limit, a bounded child-only consolidation can resume the task with no tools or journal writes. If the request still exceeds the budget, task status includes the context-limit reason. A temporary chat waits for its child inline and keeps child content in memory. Background tasks use private child sessions to retain status and transcripts. A child completion enters the parent model as a hidden system report. An active parent can incorporate it before finishing. An idle parent opens a tool-free turn in its saved workspace scope to summarize the result. The raw report stays private and the original conversation generation fences delivery. Cancellation can show a stopping state while the model or tool winds down. The slot remains occupied until execution settles, and deleting a parent or stopping the host waits for cleanup.

The owner distinguishes queued, running, cancelled, failed, incomplete and completed work. After restart, an abandoned child is marked interrupted, and accepted messages that never reached the child become undelivered. The runtime does not rerun interrupted children. Stopping, resetting or deleting the parent drains its active children. A different conversation or generation cannot inspect or cancel its work.

### Installed subagent controls

A private installed profile opts in with `"subagents": true` in the services manifest. The gateway publishes the existing WebUI task, event and history capabilities. The task dock and result archive read parent-owned tasks, refresh from saved revisions, open the private child transcript and cancel the selected task. Task windows include current work along with requested historical turns and tracked tasks. A temporary conversation does not expose a public task archive. When copying a Python profile, the pilot binds legacy child records to the copied parent generation after verifying the original input turn and task ownership. It reports the count of legacy records that remain isolated when ownership cannot be verified.

The same-version installed fixture starts three tasks from the production browser, checks live progress, cancels one from its drawer, reads a completed child's thread, verifies the idle parent model's summary in the browser, and kills and restarts the Node gateway while another child is active. The reopened gateway shows the interrupted task and retains the completed and cancelled results without new child model calls. The compiled TUI sees the same committed parent summary. A separate loopback fixture verifies that an active parent receives the report in its current model turn and that the raw report stays out of the public thread.

### Deferred 6.4 review findings

Keep `subagents` disabled when running isolated pilot tests until these findings are resolved. The pilot requires an explicit grant for the service.

- **P1** The parent loop inserts a child report as a system message. Responses and Anthropic can retain only the last system message, so a child report can replace the parent's instructions and earlier reports can be dropped.
- **P1** The parent loop writes an interim model-input checkpoint when it accepts a child report. Recovery rejects the inserted system message, and the interim checkpoint lacks the `v1` provider-state version marker. Restart can invalidate that checkpoint.
- **P1** A normal follow-up accepted during a tool-free idle summary can be consumed by that summary turn. The turn can then discard the follow-up without running its requested tools.
- **P2** A terminal child result is stored with the child, while delivery to the parent model is queued in memory. A gateway restart can leave a completed result visible in the child archive without delivering it to the parent model.

## 6.5 External channels

The first channel batch runs the existing Signal platform adapter against a signal-cli daemon selected in the private pilot service manifest. A `channels.signal` grant has `enabled`, `phoneNumber`, `daemonHost`, `daemonPort` and the existing Signal DM and group policy fields. A synthetic manifest requires an explicit loopback daemon. Signal attachment files for this pilot belong under `config/signal-attachments`. An ordinary copied profile grants no external channels and the default gateway remains Python.

TypeScript owns external channel process lifetime, inbound turn admission, conversation generation and SQLite history. The platform process adapts the bundled Signal SSE and JSON-RPC transport and keeps its native allowlist, pairing, typing and formatting behavior. The parent schedules ordered outbound writes by destination, tracks acknowledgements and retries only deliveries the adapter reports were never submitted. It cancels owned turns when the transport exits and stops the adapter on shutdown. Authenticated feature settings project the live adapter state. Pairing edits and platform-created requests share the private store and process lock.

The loopback Signal fixture exercises a denied DM and pairing reply without a model call, an allowed DM and model response, persistent conversation history after gateway restart and cancellation of a running response through `/stop`.

### Default distribution matrix and installed external transport

Private service manifests can select any of the 18 bundled external channel descriptors. Each entry under `channels` is the platform's existing configuration and an explicit `enabled` boolean. Platform packages retain their documented optional SDK dependencies. The runtime loads them from the same installation and reports an unavailable adapter as failed. A distinct `channelProxy` grant authorizes shared-proxy adapters to use that proxy. Webhook listeners for Teams, Linear and Telegram stay on loopback. A local reverse proxy can publish the operator's bot endpoint using the platform's existing authentication. The isolated profile chooses its own media, database and login-state paths.

| Channels | Transport in the selected installation | Verification |
| --- | --- | --- |
| Signal | signal-cli SSE and HTTP JSON-RPC | Gateway loopback, allowlist and pairing, stop, restart and conversation replay |
| NapCat | OneBot WebSocket | Installed wheel and public CLI, permission, receipt, duplicate input, authenticated status and restart replay |
| Mattermost | Platform WebSocket and REST | Gateway loopback, group allowlist, streaming reply, REST thread address, reconnect and model context |
| MoChat | Socket.IO events and REST | Local Engine.IO and Socket.IO subscription plus REST reply through the TypeScript gateway. |
| Email, Matrix, Weixin | IMAP and SMTP, Matrix sync, iLink polling | TypeScript round trip using a local substitute at the authorized adapter message boundary. Existing platform fixtures cover protocol handling. |
| Discord, Feishu, Telegram | Platform SDK boundary | Synthetic Discord and Telegram message objects and two Feishu app instances exercise the real message parser, authorization and outbound SDK calls with local delivery substitutes. |
| DingTalk, Linear, Teams, QQ, Slack, WeCom, WhatsApp, WhatsApp Agent | Same-version bundled platform implementation with its installed SDK where required | TypeScript round trip using a local substitute at the authorized adapter message boundary. Existing platform fixtures cover protocol handling. |

The same pipe forwards progress, native stream boundaries, command receipts and adapter requests to transcribe admitted local media. TypeScript uses its existing authorized transcription provider. The configured model and per-session `/model` commands apply to external conversations. The transport process keeps platform state such as sync cursors and login credentials in the isolated profile.

The common local fixture checks one model request and one reply per bundled external adapter, including independent Feishu app routes for a shared platform room. Its adapter-boundary cases substitute the authorized event receiver and final send. The Telegram, Discord and Feishu cases instead drive native event parsing and replace the SDK calls that would otherwise contact the platform. The protocol fixtures use localhost and synthetic credentials throughout.

### Live channel management

An authenticated settings client can validate, start, stop and change the access or display policy for a channel authorized by the pilot manifest. The session and model stay with the TypeScript gateway when it replaces a transport. Enabled state and accepted policy changes survive a restart. The feature catalog identifies managed channels and their running instances. Connection endpoints and manually supplied credentials retain their launch grants. Package installation remains an installation operation. The installed browser applies channel activation and policy changes immediately, including when the pilot binds its browser listener to a dynamic port.

The separate `channelConnect` list authorizes platform sign-in for selected Feishu, Linear, QQ, Weixin or WhatsApp grants. The transport hosts the bundled connector, while TypeScript handles requests, state transitions, status projection and adoption of new account state. Synthetic sign-in is limited to a local Weixin fixture. Weixin QR polling, account adoption and HTTP redirects stay within the profile’s approved endpoints. The pilot requires Teams inbound authentication and synthetic MoChat sockets use loopback. A new Feishu instance needs its own profile grant, and duplicate instance IDs are refused before startup. The installed fixture exercises authenticated settings validation, restart and re-enablement, sender-policy changes, endpoint and ungranted-channel refusal, plus synthetic Weixin QR start, confirmation, token masking and polling after restart.

### Bound scheduled channel notifications

With both `cron` and `channelDelivery` explicitly granted, an external conversation can use the Cron tool to schedule a reply to its own platform destination. TypeScript captures the admitted chat, thread address and session generation. Job creation has no arbitrary destination argument, and the operator cannot move an external notification to another chat. A channel grant alone keeps scheduled notifications disabled. Existing copied external jobs and previously queued delivery records do not acquire this authority.

The external Cron tool lists and changes jobs only in its current session generation. The scheduler records success after the shared session owner commits a complete model reply and the adapter acknowledges its outbound write. Under outbound load, the gateway waits for capacity before delivering stream frames and final replies. It can discard transient progress and file-edit hints. An unavailable adapter may retry before submission. An ambiguous or interrupted send records an error and is never replayed. Weixin receives the delivery identifier and leaves the retry decision with the TypeScript scheduler when the platform quota is exhausted. The installed fixture covers successful and unconfirmed OneBot notifications, recipient isolation and audit state, plus production Chromium operation of the authorized channel switch and the disabled control for an ungranted channel.

### Deferred findings from the second channel review

- **P1** A non-synthetic Weixin worker with an empty bot token and no saved account can start its adapter’s automatic QR sign-in and persist the resulting credentials without a `channelConnect` grant. Leave that channel disabled in the pilot until an explicitly provisioned account is available.
- **P1** The NapCat adapter can follow a cross-origin WebSocket redirect with its original Authorization header, including when the configured URL was loopback. Leave NapCat disabled in the pilot if the configured server or an intermediary can redirect that handshake.
- **P2** The settings path addresses a flat Feishu section as the default instance, while the adapter can run it under an explicit non-default `instanceId`. Management operations for that layout can return 404. Use the explicit `instances` list for named instances managed by the TypeScript gateway.

## 6.6 CLI, MCP, plugins and extensions

### Direct MCP connections

The pilot service manifest accepts an explicit `mcp` map from server name to a Streamable HTTP or legacy SSE endpoint. A synthetic profile uses explicit loopback HTTP ports. Other profiles can use HTTPS endpoints. Copied profiles still exclude existing MCP credentials, processes and connection state.

The TypeScript gateway connects to configurations matching these grants, discovers tools, filters the tools exposed to the model and closes owned sessions on removal or shutdown. The authenticated settings surface can inspect, test and reconnect these servers. Tools and connection state update live. WebUI and TUI chat messages can select a connected MCP server by name, and the persistent chat records that selection. Direct connections use the gateway’s pinned HTTP transport and refuse endpoint replacement and request redirects. Legacy SSE uses an owned GET stream and accepts its advertised POST endpoint only within the granted origin. Closing an owned connection releases its stream and pending RPCs.

An explicit `mcpProxy` authorizes an HTTP or SOCKS proxy for remote MCP configurations that enable the proxy toggle. This grant applies to MCP alone. Synthetic proxies must use loopback. The installed test exercises the legacy handshake, settings test and reconnect, chat tool execution and private restart through a loopback HTTP proxy.

### MCP OAuth

A remote MCP endpoint can receive a separate `mcpOAuth` grant naming its approved authorization issuer. The grant can supply a public client ID and a scope. Otherwise the issuer must support dynamic registration of a public client. Issuer metadata must advertise S256 PKCE. Discovery, authorization, registration and exchange endpoints stay within the approved issuer and credential-bearing requests refuse redirects. Synthetic issuers use explicit loopback HTTP ports.

The authenticated settings surface starts, monitors, completes and cancels pending authorizations. Completion can use the local gateway callback or an exact callback URL pasted into the client. TypeScript writes credentials to the selected profile’s private auth store, refreshes usable credentials for tool requests, and removes credentials when operators remove or reset the integration. The installed acceptance uses a synthetic issuer and tool server.

### Sandboxed stdio and workspace Agent Plugins

An MCP stdio grant names the command, exact arguments, working directory and permitted environment keys. The Linux pilot launches that vector inside its workspace sandbox, with no inherited gateway credentials or network. The MCP owner also exposes advertised resource reads and prompt templates when the configured tool scope allows all tools.

An explicit Agent Plugin grant allows the settings surface to activate a workspace package through its existing fingerprint marker. Active plugin skills enter the model context and skills catalog. Plugin MCP components have the package mounted read-only and receive their own managed writable data directory. Changes to package contents invalidate the activation and close the plugin’s connections. Ordinary configured MCP servers retain precedence if their names collide with a plugin component.

### CLI apps and catalog extensions

A selected profile can grant named CLI apps in `cliApps`. Grants bind the entry point, the package strategy, the workspace artifacts used for installation and updates, and any package manager command. The private installation uses offline package inputs for npm, pip and uv. Bundled apps validate their existing executable. Homebrew uses the granted local formula and requires an available Homebrew installation.

TypeScript owns the installed application state, managed plugin skill, live settings operations and the `run_cli_app` tool. Installation, testing, updates and removal control the isolated package generation. The gateway runs commands as argument vectors inside the workspace sandbox and supplies command failures to the model. Installed application mentions can narrow the permitted names for a turn.

The installed acceptance exercises real offline pip and uv wheel installations and invokes their console entry points. It also exercises a bundled executable and the Homebrew manager contract against a local runner. Homebrew itself was unavailable in the test environment. A pip installation requires an approved Python command that can load pip inside the sandbox.

The installed `nanobot plugins list` command inspects optional features for either configuration. `nanobot plugins enable` and `nanobot plugins disable` remain Python installation and configuration operations. They reject a copied TypeScript configuration before mutation. The TypeScript endpoint continues to project feature status, with live management for granted external channels and granted workspace Agent Plugins. The Python optional package installer remains gated in the TypeScript WebUI. The TUI loads CLI and MCP mention choices after the gateway advertises capabilities on its authenticated connection. The installed TUI acceptance selects both kinds and verifies the saved mentions and tool responses. Direct interactive shell stays gated independently of CLI apps and model exec.

CLI and MCP execution and extension skills apply to the selected profile workspace. A conversation in a separately selected project receives its ordinary project tools and rejects CLI and MCP mentions. Incoming follow-ups in an extension-enabled profile wait for a separate turn, where the gateway computes their current tool permissions.

MCP imports reject malformed allowlists. Explicit selections can name a listed MCP resource or prompt. If a stdio process exits or a legacy SSE stream ends, its tools leave the active registry until the operator reconnects. Stored OAuth credentials are bound to the approved client and scope in addition to the issuer and resource. Reauthorize connections with credentials from the earlier pilot format.

When a workspace plugin can no longer be fingerprinted within the approved limits, the gateway disables it and revokes its tools while other integrations continue. CLI uninstall preserves workspace plugin directories whose contents no longer match the installation receipt.

### 6.6 second review follow-ups

- **P1** CLI apps and long-lived stdio MCP processes can reach protected memory files from temporary conversations. Use these extensions in persistent conversations until temporary execution has its own filesystem boundary.
- **P1** A generated MCP resource or prompt tool name can equal the original name of a native MCP tool. Selecting that generated name can also grant the native tool. Use distinct names when configuring an allowlist.
- **P1** An explicit MCP server named `plugin-foo` can share a selection name with workspace Agent Plugin `foo`. The catalog can show one row while distributing tools from both owners. Use distinct server and plugin selection names.
- **P2** An OAuth client or scope change invalidates prior credentials. The catalog can still report an authorization for that URL. Start a fresh authorization after changing the client or scope.

## 6.7 Python SDK and tool entry points

Python remains the default gateway for ordinary configurations. The Python loader discovers installed `nanobot.tools` entry points by default. A gateway using those entry points requires explicit `--runtime python` selection. The Python gateway and SDK record entry points that registered tools beside the instance configuration. A later installation missing a recorded tool refuses Python startup and preserves the dependency record. The pilot creator uses that record to refuse the copy even when its installation has a different package set. The updater records newly observed dependencies after activation. The installed TypeScript launcher checks the original configuration and its own installed metadata before execution.

Generated background and service commands select Python explicitly. The updater retains the Python selector in the verified launch receipt and restarts the original configuration and workspace with the Python gateway. Receipts from releases that only supported the Python gateway continue to resolve as Python. For an existing systemd or launchd service created before the runtime selector was added, rerun `nanobot gateway install-service` using the original home, config, workspace, port, manager, and service name options where applicable. The generated command includes `--runtime python`. The local acceptance loads a real entry-point distribution and covers successful execution and the legacy tool error result.

### SDK profile access

The Python SDK keeps its existing in-process hook and tool APIs. `Nanobot.from_config()` checks the selected configuration, workspace, and resolved managed store paths before initializing the agent. The Python trigger, onboarding, and WebUI launch commands apply the same store checks before writing. A copied TypeScript pilot requires its owning gateway. Python SDK instances created from a configuration hold the shared profile lease until shutdown cancels and drains active operations and closes the runtime. Session, memory, and runtime clients retained by callers reject operations after shutdown starts. The SDK acceptance runs a real workspace tool with per-call hooks and checks the lease and pilot refusal paths.

The Chromium missed-stream test waits for the turn to persist while reconnections are paused. It then verifies history recovery and checks that Chromium missed the live completion frames.

### 6.7 second review follow-ups

- **P1** A `nanobot.tools` entry point that registers exclusively in the subagent scope can run without appearing in the instance dependency record. Keep instances that use subagent-only Python entry points on their original Python installation and select `--runtime python` explicitly.
- **P1** When an SDK operation completes between the close request and its cancellation pass, the task that called `bot.run()` can be cancelled after it has moved on to other work. Use a dedicated task for SDK turns that may overlap with shutdown.
- **P2** Dependency records match entry point names. They cannot distinguish a same-name replacement from another package or resolve ambiguity between distributions advertising the same name. Preserve the installed provider distribution for each recorded entry point.

## 6.8 Packaged TypeScript runtime

The release has five native runner targets. Linux x64 and ARM64 retain the Python/TUI wheels for glibc 2.17 and add TypeScript wheels for glibc 2.28. The two macOS architectures retain the macOS 13 Python/TUI wheels and add TypeScript wheels with macOS 14 tags. The official Node binary has a 13.5 minimum and pip uses major-version tags from macOS 11 onward. The Windows x64 TypeScript wheel uses the existing Windows platform tag and build tag `1` to keep the two artifacts distinct. Python remains the default engine.

The native bundle builder verifies the pinned Node 24.22.3 distribution archive and retains its license. It installs the locked npm graph in a scratch directory, builds the SQLite and session filesystem addons from source, and checks the target's native binaries. Linux builds must establish the glibc 2.28 baseline for the Node executable, SQLite addon, session filesystem addon, and sharp/libvips. Use a compatible compiler or Zig 0.14.1 with the target `x86_64-linux-gnu.2.28` or `aarch64-linux-gnu.2.28`. The builder reports each binary's ELF version requirements and shared libraries, and probes both addons and the real image encoder with an empty `PATH`.

The wheel keeps the existing WebUI, TUI and template assets. It adds the TypeScript sources, resources, runtime dependencies and a compressed Node executable. The installer still handles a standard Deflate wheel. The TypeScript wheels also compress the existing TUI executable to fit the package index limit. Each launcher expands its bundled executable into a private cache under a digest-derived name and verifies the resulting bytes. The wheel assembler checks the architecture, file inventory, wheel RECORD and 100 MiB package limit.

Use `python -m scripts.build_ts_runtime_bundle --node-archive <pinned-archive> --output <new-directory> --report <new-report>` on the target platform. Pass the resulting directory to `python -m scripts.build_tui_wheels --runtime-bundle <directory> --target <target>` along with the ordinary intermediate wheel and TUI archive directories. The Windows build also requires the matching Node headers archive and x64 import library.

### Installed pilot lifecycle

Use `nanobot gateway --runtime typescript --pilot-profile <absolute-pilot.json> --foreground` or add `--background` to start a managed process. Use `nanobot gateway status`, `logs`, `stop`, `restart`, or `install-service` with the same `--pilot-profile` selector. The launcher keeps the original Python installation and its protected update receipt. Node owns the model loop, WebUI, SQLite and external channel dispatch. Packaged foreground and background launches expose the same loopback operator health identity. Service generation follows the existing systemd and launchd managers, and Windows uses managed background lifecycle controls.

A private supervisor pipe holds the packaged process lifecycle and carries reversible maintenance admission. The TypeScript event loop can reject installer preparation while work is active. During a protected restart, the Node process verifies its wheel and copied profile, initializes SQLite and its local gateway owners, and binds the application listener before reporting the new run as parked. HTTP and WebSocket admission stay closed, and external connections wait for activation. Package verification and the reserved pilot stores remain with the update coordinator. Activation opens the same private runtime and the launcher retains the reviewed profile and port. POSIX workers retain the installation, data, and instance descriptors after supervisor loss. Windows workers acquire their own range locks and remain in the supervisor’s Job Object. A packaged binary uses the copied profile schema version for compatibility. The profile retains its creation release and exact bytes across update and recovery. Copied profiles retain their own data and the Python default still opens ordinary configurations.

The native probe starts the installed wheel with an empty `PATH`, opens its packaged WebUI, streams a loopback model reply and measures readiness during a held SQLite writer lock. It verifies the protected restart with a same-version staged wheel, preserves the recorded conversation, and runs the generated foreground service command where the existing manager supports service generation. The probe uses a disposable account and performs its own local shutdown.

### Native copied profiles

Only a verified packaged wheel can admit a copied macOS or Windows profile. The supervisor keeps the same explicit account/profile identity and the existing OS process controls. The gateway verifies separate filesystem identities, uses the OS file-lock primitive, and checks open-file identities before reading protected instance data. Windows pilots require a fixed local drive, private ACLs, and ordinary path components. The launcher uses the Windows security APIs to verify the profile owner and ACL without starting PowerShell. Installed acceptance checks inherited private access and refuses a file explicitly shared with Everyone. Reparse points, device paths, alternate data streams, and shared file identities are refused. Copied SQLite stores retain WAL transactions and remap native path components to the copied roots.

Linux-only process execution through bwrap and Dream recovery through Linux directory descriptors remain scoped to Linux. Supported network-backed features use their own existing grants. Descriptor-dependent file operations fail closed where their required native capability is unavailable.

### Installation, updates, and native acceptance

Select the enhanced wheel by using the pinned public installer with `--wheel` and its reviewed SHA-256, or the equivalent PowerShell options. The wheel installs from an offline dependency directory and does not need Node, Bun, npm, or Git at runtime. A normal install and the existing 16-artifact manifest continue to select the Python/TUI wheel. Enhanced installations use the separately approved `typescript-wheels.json` manifest for Stable and Preview updates. Its proof authenticates the five enhanced wheels and binds the exact original manifest bytes, version, and candidate commit. Missing or invalid approval prevents the update and keeps the current installation.

The packaged update acceptance drives the real installer-managed handoff and frozen worker against a fixture-only feed. It upgrades to the unmodified target wheel, injects a startup failure in a separate private candidate, verifies restoration of the previous installation and its copied SQLite and WebUI history, and retries successfully with the unmodified target. The fixture feed uses no public release service. The signature-policy tests separately exercise independent approvals and fail-closed paths. Neither run signs or publishes a package.

The read-only **Packaged TypeScript acceptance** workflow builds and runs the probes on the five existing native release runners. The Linux x64 sample on an installed wheel with no frontend tools available recorded about 15 seconds to first ready, 0.77 seconds to the first model text under synthetic SQLite contention, 2 ms for operator health under that lock, and 266 MiB of Node RSS after cold startup. It executed the generated systemd foreground command directly in the disposable account. These measurements are from one local run. The CI reports distinguish service command execution from installing into a host service manager.

### Deferred packaging and portability findings

- Windows provider OAuth paths still contain POSIX permission checks that can reject a directory protected by Windows ACLs. Keep provider OAuth disabled for Windows profiles until its native permission checks are verified. The local resource worker uses Windows ACLs for its private root and every stored entry. The installed probe checks its authenticated resource endpoint and requires it to refuse a public file.
- The injected TypeScript startup failure occurs before opening SQLite. A failure later in protected startup, such as a WebUI port conflict after writing configuration or setting the usage ledger's schema version, can change stored bytes and prevent automatic restoration. Preserve the update job and its recovery evidence if a late failure occurs.
- The macOS authorization path folds case and Unicode conservatively for name checks. On a case-sensitive volume, separately named files may be treated as the same authorized path. Keep copied macOS profiles off case-sensitive volumes pending a filesystem-aware check.
- Native build checkouts can rewrite text line endings when Windows Git uses `core.autocrlf`. This can make accepted wheel sources differ from the retained candidate's reviewed source bytes. Assemble only after the byte comparison passes, and preserve the original candidate's line endings in native build checkouts.

## 6.9 Shared profile ownership and recovery

The shared cutover runs on Linux with a wheel that bundles TypeScript. Use a dedicated private instance home at a canonical ASCII path with `config/config.json`, `config/sessions` and `workspace`. Start Python against this configuration once so the current session schema and any legacy imports are settled. Both runtimes open the same files in place. The copied-profile pilot keeps its separate store and launch behavior.

Before preparing a handoff, pause input in the clients and any service manager, wait for active turns to finish, then stop the existing writer. A process that enters the store before the coordinator obtains the lease causes preparation to fail. Every participating writer uses the same account lock namespace. The scope includes the profile home and the reviewed manifest, and the claim also blocks overlapping canonical parent, child and symlink selections.

Use an unused loopback operator port distinct from the WebSocket port. These commands operate on an isolated instance selected by absolute path.

```sh
nanobot gateway cutover inspect --profile-home /absolute/private-instance
nanobot gateway cutover begin --profile-home /absolute/private-instance --target typescript --operator-port 18790
nanobot gateway cutover resume --profile-home /absolute/private-instance --park
nanobot gateway cutover resume --profile-home /absolute/private-instance
nanobot gateway cutover rollback --profile-home /absolute/private-instance
```

`begin` captures the named profile stores, including SQLite WAL sidecars, then starts a candidate with task intake closed. Inspection reports the recorded owner, job, candidate and phase. A coordinator interruption leaves the same job and its reservation available to `resume`. Before activation approval is published, `resume --park` rechecks the protected process or starts a protected replacement. Once approval is published, `resume --park` refuses and ordinary `resume` is the explicit request to continue activation.

Activation binds approval to the reviewed process. The coordinator records the verification chat before dispatch and checks the expected chat and `cutover:<job id>` turn on the live wire. The saved chat must contain the canonical prompt and answer plus a matching durable display completion with `outcome=completed`. An interrupted or repeated verification uses that saved evidence. Missing, incomplete or unsuccessful evidence leaves the reservation in place.

An in-flight rollback checks the original snapshot and, before approval, compares the current configuration and complete committed session/history rows with the prepared baseline. Disputed changes leave the job fenced and require a verified repair before retrying. To roll back after a completed handoff, first drain and stop TypeScript with the exact manifest shown by inspection, then run `rollback`. This creates a reverse job and archives the current stores, including writes made during TypeScript ownership. The original data directories are reused in both directions. Repeating `rollback` on a selected reverse job continues or reports that same job. Use `begin` to select a new direction after a completed rollback.

When a prepared job detects an unavailable or changed snapshot before verification, it keeps the reservation in place. Restore the exact original backup and receipt to the job before retrying. The coordinator verifies them against the saved handoff.

### Eligible data and capability limits

The private profile requires authenticated loopback WebSocket access, a single explicit OpenAI-compatible text provider and the current compatible on-disk schemas. Resolve pending input and recovery checkpoints first. Python tool entry points, configured external channels, schedules, local triggers, background compaction, Dream, OAuth, provider fallbacks, MCP, CLI apps and external delivery require their existing runtime or a disjoint copied profile. Shared cutover capabilities cover persistent text turns, canonical and display history reads and retained local attachment files. New attachment ingress, command and settings mutations and full WebUI capability are gated in this mode. Configuration bytes, workspace memory, existing media and compatible usage data stay on disk through rollback. Unsupported format or unresolved recovery state keeps the reservation and the snapshot for diagnosis.

Run the installed acceptance with a disposable Linux wheel environment. The test creates a separate private account and a loopback model fixture, executes a generated systemd command without installing a unit, and exercises process contention, coordinator termination, both rollback paths and Python reads after TypeScript writes.

```sh
cd packages/runtime-ts
NANOBOT_CUTOVER_PYTHON=/absolute/installed-venv/bin/python node --test test/legacy-cutover.test.ts
```

### 6.9 second review follow-ups

Stage 7.2 closes the three recorded 6.9 findings for the restricted Linux shared profile. Rollback preserves the prepared committed-history baseline until approval. Park requests honor the activation publication boundary. Verification and rollback retries require the same saved turn’s durable success. The first 7.2 review also caught replay offsets and display history heads that needed to join the protected baseline and a repeated rollback path that could discard a failed verification identity. The corrected installed fixture exercises both cases. [Issue register](./typescript-runtime-issues.md#stage-6--native-distribution-and-shared-profile-handoff)

### 7.2 installed ownership and rollback evidence

The exact Linux x64 candidate used source and embedded build identity `3efb91dd4465f1a3e5b0c0d71c9347f95ddb295d`. Its `nanobot_ai-0.4.2-py3-none-manylinux_2_28_x86_64.whl` measured 89,683,342 bytes with SHA-256 `c906c3019c5b77addbce4ef4e7e9d6d21d55b89560dc654b5c9ca20aa5408511`. Verification checked all 5,038 wheel RECORD entries, the TypeScript payload manifest and 785 tracked application/asset files and 271 tracked TypeScript files against the source commit. The build revalidated the fresh WebUI bundle and the unchanged native TUI archive's source. The rebuilt TypeScript bundle passed the glibc 2.28 ABI checks and its native SQLite, session lock and image encoder probes. [Exact code candidate](https://github.com/evanshe/nanobot/commit/3efb91dd4465f1a3e5b0c0d71c9347f95ddb295d) · [Native runtime builder](../scripts/build_ts_runtime_bundle.py)

A fresh venv on Linux x86_64 with glibc 2.41 and Python 3.12.14 installed the wheel and dependencies from local files with `pip --no-index --no-cache-dir --only-binary :all:` and passed `pip check`. With an empty runtime PATH, the installed probe served 525 WebUI assets, verified bundled TUI protocol 1 and started and gracefully stopped the Python gateway. The cutover test used bundled Node 24.22.3, private loopback endpoints and synthetic credentials. The single end-to-end scenario passed in about 283 seconds. [Installed release probe](../scripts/verify_installed_release.py) · [Installed cutover test](../packages/runtime-ts/test/legacy-cutover.test.ts)

- Running, stopped and overlapping owner cases reproduced the account and process fences, including the generated systemd command, while disjoint maintenance remained available. Protected startup revalidated the original process after repair. Completed and interrupted coordinator paths retained the original reservation until authorized completion. [Lease regressions](../tests/test_data_access.py) · [Installed cutover test](../packages/runtime-ts/test/legacy-cutover.test.ts)
- Real coordinator termination immediately before and after approval publication proved same-process park, protected replacement and explicit refusal after publication with the candidate running and stopped. Park produced zero new provider requests. Explicit activation of a replacement completed normally. [Installed cutover test](../packages/runtime-ts/test/legacy-cutover.test.ts)
- Metadata, replay-offset and history-preview changes were rejected before activation or rollback. Moving the snapshot aside and corrupting the same-size archive also produced refusal. The original reservation and current synthetic data survived, and restoring exact data allowed recovery. Three retained archives matched their original receipts and all named members. The first archive reopened a committed 4,152-byte SQLite WAL containing a fixture change. [Snapshot verifier](../packages/runtime-ts/test/legacy-cutover-snapshot.py) · [Installed cutover test](../packages/runtime-ts/test/legacy-cutover.test.ts)
- TypeScript read Python's committed history and consumed it in a provider request before adding a new turn. Python read that TypeScript turn after reverse handoff, consumed it in a provider request and added another turn. The fixture checked canonical and display histories, unchanged configuration and memory bytes, and carried-forward CSV access. [Installed cutover test](../packages/runtime-ts/test/legacy-cutover.test.ts)
- The installed test and independent read-only check matched two successful Python turns, one successful TypeScript turn and one failed turn in each engine by exact chat and turn. HTTP 400 responses from the loopback provider drove both failed turns. Injected wrong chat or turn identity, failed or cancelled terminal status, incomplete history and a partial reply all preserved the original owner reservation. Retrying the durable success reused it without a provider call. Retrying a failed Python rollback, including after its process stopped and the provider recovered, kept the same job and chat and made zero new calls. [Installed cutover test](../packages/runtime-ts/test/legacy-cutover.test.ts)

Focused checks passed 45 configuration cases, TypeScript type checking, strict checking of the changed Python modules, 20 Python ownership and backup cases, and the affected Python outbound/transcript/WebSocket and TypeScript gateway client regressions. The import-boundary checker reported the same three existing violations on the initial and final trees. [Configuration oracle](../packages/runtime-ts/test/config.test.ts) · [Ownership tests](../tests/test_data_access.py) · [Backup tests](../tests/test_update_backup.py)

This evidence qualifies the documented private Linux x64 layout, persistent text turns, compatible SQLite histories, the archived WAL case and retained tested configuration, memory and attachments. Service installation under a host service manager, package upgrade recovery, other targets, broader writes and persisted formats remain in 7.6 and 8.6. [Eligible data and capability limits](#eligible-data-and-capability-limits) · [Issue TS-696](./typescript-runtime-issues.md#stage-6--native-distribution-and-shared-profile-handoff)

The second 7.2 review retained two findings. A failed rollback verification or an interruption after saving dispatch intent but before sending the turn can leave a fenced job without a supported CLI action to repair or explicitly reverify it. Keep the reservation and diagnostics for recovery. Snapshot refusal was exercised before verification. Review identified a possible gap if an archive disappears while verification is pending and the successful turn then returns. Commit-time verification and an installed fault test remain due. [Issues TS-697 and TS-698](./typescript-runtime-issues.md#stage-6--native-distribution-and-shared-profile-handoff)

Stage 7.3 subsequently verified explicit re-verification with the original reservation and snapshot held. [Installed 7.3 evidence](./typescript-runtime-stage7.md#installed-linux-x64-handoff-and-verification-recovery)

### Default runtime decision

Python remains the default. Wider persisted-format rollback, installed service and updater behavior on the release matrix, and outstanding 6.8 native macOS verification are required before default cutover can be considered. [Roadmap release gates](./typescript-runtime-roadmap.md#evidence-and-release-gates)
