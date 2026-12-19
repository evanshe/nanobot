# TypeScript gateway Stage 5 acceptance

Python remains the default. Stage 5 is in progress; the TS gateway must not advertise `webui.core.v1` until the required same-release real-client acceptance below passes. The [generated client inventory](typescript-runtime-client-inventory.md) records every HTTP path expression, mutation call and wire action/event declaration found in the shipped WebUI, TUI, channel frontend and shared notification sources. It preserves dynamic expressions rather than guessing their expansions. Generate/check it with `node scripts/inventory_ts_gateway_clients.mjs [--check]` after installing the runtime package's development dependencies.

## Interface checklist and evidence

| Batch | Required observable acceptance | Status |
| --- | --- | --- |
| 5.1 | Inventory authenticated bootstrap, terminal probe, all reads/mutations, chat receipts/replay/completion, attachments and media from the actual shipped clients | Source inventory recorded; no real TS gateway acceptance yet |
| 5.2 | Independently test terminal `protocolVersion` and process `gatewayId`; authenticate bootstrap with configured secret, issue separate API/one-use WS credentials, reject unauthorized and expired credentials, invalidate credentials/identity on restart | Pending |
| 5.2 | `/api/sessions` and `/api/sessions/{key}/webui-thread` read real SQLite state with correct scope, history projection/paging and no internal paths; remaining inventoried reads require their owning implementation | Pending |
| 5.3 | Real socket `ready`, correlated `new_chat`/temporary/fork, `attach`, `message`, receipts, user broadcast, stream/reasoning/progress, terminal events and error results; `/stop`; two subscribers cause exactly one execution | Pending |
| 5.3 | Disconnect/reconnect catches up from persisted display history without executing a second model turn; restart revalidates identity, credentials and cached contract | Pending |
| 5.4 | Real session/settings/workspace/sidebar/skill mutations persist; all required inventory mutation calls return correlated results and enforce owner authority | Pending |
| 5.4 | Authenticated attachment ingress/reference ownership, scoped signed media egress, MIME safety and bounded input; expired/cross-owner/out-of-scope requests fail | Pending |
| 5.5 | Separately launched Python/TS black-box checks with synthetic local provider; installed same-release WebUI/TUI; remote gateway data uses executable assets from local installation | Pending |
| 5.5 | Explicit opt-in verifies canonical writable config/state/workspace roots disjoint from source, including aliases/ancestor overlap; defaults, background delivery and unported capabilities remain disabled | Pending |

The generated inventory is deliberately a superset: repeated consumers remain separate provenance entries. A matching expression does not establish valid payload, authorization, state durability, event ordering or client rendering. Each acceptance must name its real-gateway test, synthetic inputs and result. No unimplemented request may return an empty success merely to satisfy a client.

## Core and optional capability gates

The existing `webui.core.v1` declaration covers authenticated reads, session/settings mutations, chat events and media. An inventoried call remains required core unless its owning client has a named optional capability gate on both the control and the request. The existing optional names and source of truth are `nanobot/webui/client_contract.py`; binary attachment ingress specifically uses `webui.attachments.binary.v1`. No capability is approved for TS by this inventory. Deferring a required interface needs a real client gate and observable unsupported result before the core acceptance can pass. Never use a package-version mismatch to reject same-protocol connections.

Terminal identity probing is independent of WebUI compatibility. A truthful terminal identity may exist while WebUI reports missing core; this must block WebUI mutation admission. The local installation remains responsible for HTML/JS/CSS when a remote gateway supplies data.

## Existing deferred findings and disabled paths

The earlier-stage findings remain deferred exactly as recorded at the end of the [migration plan](typescript-runtime-migration-plan.md). In particular, affected write-capable confirmed-continuation routes must stay unenabled because Stage 4's recovery ticket does not preserve the accepted authority. Ordinary reconnect and committed-history recovery are separate and still require acceptance. The stdio MCP uncertain-timeout finding remains unresolved; the pilot must not expose that unverified capability. This stage does not authorize broader platform tools, real services, user profiles or credentials, a default switch, or Stage 6 ownership handoff.

## Small-batch execution

Land independently verifiable changes in the order above. After focused checks pass, commit and push each batch, verify the explicit remote migration branch head, and record its evidence before starting the next. Client inventory verification is source evidence only; it must not be described as a usable pilot.

## 5.2a identity and credentials evidence

The loopback-only development HTTP adapter now serves authenticated `/webui/terminal`, `/webui/bootstrap` and `/auth/token`. Its explicit bootstrap secret is required; no implicit local-browser or trusted-proxy authorization mode is exposed. Terminal identity uses an independent protocol version and fresh process UUID. Bootstrap issues separate reusable owner API and one-use audience-bound WebSocket credentials with monotonic expiration and bounded outstanding capacity. No WebUI capabilities are advertised, no writable store is opened, and health remains degraded until a runtime is composed. API authentication rejects static/bootstrap secrets and WebSocket credentials; unimplemented authenticated routes return 404. This intentionally narrower development surface is not a completed Python gateway replacement or selectable pilot.

Focused verification: `node --test packages/runtime-ts/test/gateway-smoke.test.ts` passed four real-listener/credential cases; `npm run typecheck --prefix packages/runtime-ts` passed. The cases cover missing/wrong/query/bootstrap-secret authentication, duplicate authorization headers, separate audience/capacity/expiry, terminal probes without credential allocation and credential/identity invalidation across listener restart. WebSocket upgrade remains unavailable and reads are the next independent batch.

## 5.2b SQLite read evidence and remaining scope

The development listener now authenticates `/api/sessions` and `/api/sessions/{key}/webui-thread` against the real async SQLite owner. Session reads filter private/unknown session types, strip storage paths and raw metadata, preserve existing handles and resolve workspace scope. Thread reads preserve Python projection identities, sequence, phase, timestamps and complete-turn before/after cursors in a consistent snapshot. Missing/private/non-WebSocket sessions cannot be created or disclosed by reads. Disconnected HTTP callers cancel supported reads.

Focused verification now passes five Node cases, including real authenticated HTTP reads compared field-for-field with the actual Python `build_webui_thread_response` in a separate process over the synthetic TS-written SQLite database. Two text/reasoning/completion turns and backward paging match. Invalid navigation, private namespaces, missing sessions and media-bearing unsupported projection failure are exercised. Both strict TS programs pass.

This is **partial read acceptance**: fragment paging, canonical-history backfill, fork markers, compaction/context graphs, deferred trace projection and media/mention enrichment still return explicit 501 rather than fabricate success. The read adapter preserves existing session handles but does not allocate missing handles during GET. Other inventoried read endpoints remain unimplemented. No read claim here grants core or mutation admission. The source inventory now excludes literal external HTTP(S) links and links each row to this evolving evidence ledger; duplicate references and dynamic expressions remain visible with provenance.

The first 5.2b push (`5229f5cb9`) inadvertently proceeded after strict typing reported a dynamic `node:events` import typing error in its test. The following ordinary correction uses the established static import; the five focused cases and both strict programs now pass. The original failed check is not passing evidence and history is preserved.

## 5.3a real WebSocket transport evidence

The loopback development listener accepts RFC6455 upgrades at `/ws` using the separately issued one-use credential, consumes it once, and emits the shipped `ready` shape with an optional independent terminal identity. API credentials, the bootstrap secret, missing credentials, replayed credentials and duplicate token parameters cannot upgrade. Both client and WebUI token audiences can establish their respective authenticated transport; this does not grant WebUI core or mutation admission. Incoming JSON remains explicitly unsupported until the next chat adapter batch. Binary input closes with 1003, input above 1 MiB closes with 1009, compression is disabled and shutdown terminates peers without waiting indefinitely for their close acknowledgment.

Focused verification: two real socket cases in `gateway-socket.test.ts`, the five existing real HTTP/SQLite/Python-oracle smoke cases, both strict TS programs and `git diff --check` passed. Dependencies are fixed at `ws` 8.23.4 and `@types/ws` 8.18.2. The fresh environment required rebuilding the existing native session addon and SQLite dependency before tests; both rebuilds completed successfully. This batch proves transport admission and lifecycle only: chat execution, receipts, subscribers, stop and reconnect display recovery remain pending, with capabilities still empty and Python still the default.

## 5.3b ordinary client chat and committed history evidence

An explicitly composed development `GatewayChat` now routes `/auth/token` client connections through the existing loop, with durable `new_chat`, correlated creation errors, existing-session `attach`, ordinary text messages, `message_accepted`, subscriber user broadcasts, committed answers and terminal outcomes. One active turn per chat is reserved before storage awaits; concurrent submissions receive an explicit busy error. Persisted input IDs reject resubmission across transport lifetimes rather than silently executing again. `/stop` uses the loop's cancellation owner. Listener shutdown closes sockets, cancels admitted turns, settles admitted chat operations and drains its dedicated outbound bus consumer. Chat options, commands, attachment fields, workspace selection, fork and temporary operations remain explicitly unsupported; a temporary option cannot accidentally create a durable session. WebUI audience connections still cannot mutate because the core contract is incomplete.

Two synthetic real-listener cases verify two subscribers with exactly one model call, correlated new-chat results and errors, no session creation from missing-session attach, active and idle stop, cancelled terminal output, shutdown of a signal-aware blocked local model, persisted text-history recovery after disconnect and credential/identity isolation on a replacement listener. The replacement-listener check reuses an open store and is not a process/store reopen acceptance. Input, answer and completion display facts are committed through the SQLite owner before their corresponding committed delivery. No interrupted turn is resumed automatically. Together with the prior transport/HTTP/SQLite/Python-oracle cases, nine cases, both strict TS programs and the diff check pass.

This remains a non-streaming ordinary-client development adapter with a dedicated loop and bus, not installed-client or WebUI core acceptance. Full process/store reopen, streaming/reasoning/progress, queued follow-ups and the remaining session/settings/media interfaces still require subsequent batches. Unsupported requests never fabricate success and unsafe confirmed continuation remains unexposed.
