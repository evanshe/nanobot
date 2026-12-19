# Stage 5 public WebUI admission frontier

This is an implementation/acceptance map, not permission to advertise core. The public TS listener still advertises no capabilities and refuses WebUI mutation/chat admission. The tested internal authenticated composition can render a basic real application turn, recover a missed stream on automatic reconnect and reload committed history; that narrower result does not satisfy the full contract.

The source of truth is [client_contract.py](../nanobot/webui/client_contract.py). Its assessment requires protocol overlap **and** `webui.core.v1`; matching package versions do not substitute for either. Existing optional names cannot waive unrelated mandatory interfaces. A feature is optional only when its actual control and request path are gated or have a verified compatible fallback.

## Required owners that still prevent public core

| Owner/interface | Current evidence | Remaining required implementation/acceptance |
| --- | --- | --- |
| Authentication/bootstrap/terminal | Actual credentials, audience boundary, instance pin, process restart, public refusal and internal authenticated browser success | Complete contract before public WebUI admission; packaged local/remote application bootstrap acceptance |
| Sessions/thread/context/trace | Fifteen authenticated HTTP patterns including these reads; real generated text/reasoning/tool/raster history and context; Python comparison; missed-stream/restart recovery | Canonical backfill, fragmented paging, encoded/shared context/snapshots and richer imported facts; model/preset/handle/session controls |
| Chat lifecycle | Restricted configured-root/subproject new_chat and staged set_workspace_scope, attach, durable fork subset, receipts, streams/reasoning/tools/model requests, stop, actual browser display/reconnect | Queued follow-up/injection admission, general scope changes, complete command/notification/event coverage, general media-bearing fork and temporary media/model-selection/general workspace paths (private text/reasoning/model/tool streaming and real reload privacy now pass) |
| Shared settings | Complete authenticated `/api/settings` read, masked model/provider/capability/system domains and reversible pending baseline; shared config FIFO and validated low-level runtime leaves | Correlated update now returns complete payload for three implemented startup runtime leaves; remaining runtime fields plus model/provider/OAuth/order/search/network/transcription/image/channel/MCP/CLI/feature owners and truthful apply/restart state |
| Supporting settings reads | Context exposes strict saved last usage | Provider models/model API, usage, CLI apps/MCP presets/features/pairing/version-check payloads; no fake empty configured services or usage |
| Session/sidebar/workspace/skills mutations | Nine internal actions: session.delete, sidebar.update, workspace.favorite/resolve_project, skill.update/delete, star_prompt.claim/dismiss, settings.runtime_config.update (three startup fields) | Automation-aware delete; general workspace ownership; skill marketplace/search/trending/install/integration; all mutations remain publicly blocked |
| Files/attachments/background | Owned bounded staging; durable raster admission and signed egress; actual client upload/receipt | General document/video/audio and local-file inspection/preview, temporary preview, background image decode/sanitize/style persistence; configured disabled tools/services must remain disabled |
| Automation management | No public or internal WebUI automation facade claimed | Core list/result/session automation associations and create/update/delete/toggle; optional automation-chat name does not waive this entire owner |
| Remote profiles/assets | Browser executable resources come from local checkout; separate TS data listener and isolated test bridge | Privately installed same-checkout compiled TUI render/resume now passes (5.5j); packaged release/remote-profile bootstrap and transport remain; remote credential/profile mutations; no real SSH credentials/services |
| Recovery | Committed reconnect/history works independently of continuation | Earlier deferred write-capable confirmed continuation remains prohibited; do not count it as implemented or enable it through a compatibility workaround |

Missing routes/actions remain explicit unsupported. Their current failure does not turn them into optional interfaces. Background absence may legitimately be 404 for a real owner with no image; a nonexistent owner is not evidence that a copied preference is absent.

## Existing named optional domains

| Existing name(s) | Verified consumer boundary / limit |
| --- | --- |
| `webui.subagents.v1`, `webui.subagents.events.v1`, `webui.subagents.history.v1` | [ThreadShell](../webui/src/components/thread/ThreadShell.tsx) passes the flags to [SubagentTasks](../webui/src/components/thread/SubagentTasks.tsx); disabled state suppresses controls and task reads/live subscriptions. No subagent capability is advertised by TS. |
| `webui.prompt-navigation.v1` | [usePromptHistory](../webui/src/hooks/usePromptHistory.ts) gates index/page navigation and falls back to already loaded user anchors. This can defer prompt-index navigation, not ordinary committed thread recovery. |
| `webui.model-options.v1` | [useSessionModelOptions](../webui/src/hooks/useSessionModelOptions.ts) gates option controls and catalog loading. This can defer per-message option overrides, not base provider/model/settings management. |
| `webui.model-preset-save.v1` | [useSettingsController](../webui/src/components/settings/useSettingsController.ts) selects optimized save parameters. The older full-payload preset create/update path remains required; this is not an option to omit presets. |
| `webui.sandbox-settings.v1` | [SettingsPage](../webui/src/components/settings/SettingsPage.tsx) gates sandbox settings controls; [useSandboxNotice](../webui/src/components/thread/useSandboxNotice.ts) suppresses requests when disabled. This does not waive runtime/network safety settings in general. |
| `webui.update-flow.v1`, `webui.update-channels.v1`, `webui.update-jobs.settle-handoff.v1` and declared update plan/job/preparation/execution/retry names | [ClientProvider](../webui/src/providers/ClientProvider.tsx) disables the new update flow/channel providers, whose requests respect enabled state. Other declared sub-capabilities require their own action-path checks before advertising. No update capability or process handoff is enabled; ordinary version/settings metadata is a separate gap. |
| `webui.context-graph.references.v1` | [fetchWebuiThread](../webui/src/lib/api.ts) requests `references-v1` even without a capability test and accepts the normal inline response. Representation optimization does not waive correct graph/history content. TS currently supports only bounded inline model-request graphs. |
| `webui.attachments.binary.v1` | The actual upload helper requires an issued connection upload capability. The string is declared by Python, but no verified two-sided string gate has been established for omitting general core media. Do not use this name to call raster-only coverage complete media acceptance. |
| `webui.automation-chat.v1` | Declared by Python; no complete two-sided consumer-gate audit is claimed here. Ordinary automation CRUD remains required independently. |

There is no existing optional name here for all settings, all remote profiles, general temporary chat, workspace changes, core media, sidebar or skill CRUD. Do not invent a capability merely to relabel an unfinished required interface or reopen an unsafe earlier-stage route.

## Quantitative scope

The corrected generated inventory contains **176 provenance references: 51 HTTP paths, 62 mutation calls/wrappers, 47 inbound-event declarations and 16 outbound-action declarations**. It preserves repeated consumers and dynamic wrappers. URL-root API/WebUI/auth expressions are included; development gallery fixture data and executable module import/glob paths are excluded. The earlier 211 count included 34 module/asset references and one gallery fixture and must not be used as a core endpoint denominator.

There are ten distinct declared outbound action names across those sources: attach, discard_temporary_chat, fork_chat, message, new_chat, new_temporary_chat, set_sidebar_state, set_workspace_scope, transcribe_audio and webui_request. Public TS currently admits only five ordinary-client types (new_chat/fork_chat/attach/message/set_workspace_scope); the explicitly tested internal WebUI composition additionally routes temporary creation/disposal and correlated mutations. Public WebUI admission remains zero. These counts describe the frontier, not a completion percentage.
