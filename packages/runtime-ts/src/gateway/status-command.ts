import type { ContextBuilder } from '../agent/context.ts';
import { estimateAgentPromptBytes } from '../agent/requests.ts';
import { isPathWithin } from '../security/paths.ts';
import { validateWorkspaceScopePayload, withWorkspaceScope, WorkspaceScopeError } from '../security/workspace.ts';
import type { WorkspaceDefaults } from '../security/workspace.ts';
import { object } from '../config/decoder.ts';
import copy from './status-command-copy.json' with { type: 'json' };
import { commandLocaleCode } from './command-locale.ts';
import { storedGatewayUsage } from './usage.ts';
import { GatewayReadError } from './reads.ts';
import { resolveConfigEnvVars } from '../config/index.ts';
import type { SessionRecord } from '../session/records.ts';
import type { SessionState } from '../session/state.ts';
import { sessionModelHistory } from '../agent/history.ts';
import { stripPythonWhitespace } from '../python-text.ts';
import type { ConfigObject } from '../config/decoder.ts';
import type { PreparedCommand } from './command-display.ts';
import type { GatewayConfiguration } from './configuration.ts';
import type { DevelopmentModelRuntime } from './development-model-runtime.ts';
type Part = Readonly<{ key: keyof typeof copy; values: Record<string, string | number> }>;
const line = (key: Part['key'], values: Part['values'] = {}): Part => ({ key, values });
type StatusOptions = { configuration: GatewayConfiguration; runtime: Pick<DevelopmentModelRuntime, 'snapshot'>; state: Pick<SessionState, 'projectHistory'>; version: string; estimate: (session: SessionRecord, history: readonly ConfigObject[], signal?: AbortSignal) => Promise<number>; startedAt?: number; now?: () => number };
/** Pure status facts from the current isolated owners; never invoke a model or a configured remote usage service. */
export class GatewayStatusCommands {
  readonly #options: StatusOptions; readonly #startedAt: number; readonly #now: () => number;
  constructor(options: StatusOptions) { this.#options = options; this.#now = options.now ?? Date.now; this.#startedAt = options.startedAt ?? this.#now(); }
  async prepare(session: SessionRecord, activeTasks: number, locale?: string, signal?: AbortSignal): Promise<PreparedCommand> {
    signal?.throwIfAborted(); session = structuredClone(session); const environment = this.#options.configuration.environment;
    const current = await this.#options.configuration.run(input => { const config = resolveConfigEnvVars(input, { ...environment }), snapshot = this.#options.runtime.snapshot(config, { metadata: session.metadata, environment }); return { snapshot, search: config.data.tools.web.search }; }); signal?.throwIfAborted();
    const usage = storedGatewayUsage(session.metadata._last_usage), history = await sessionModelHistory(session, { dataDirectory: '', view: 'text', preserveNullContent: true, signal }), captured = session.policy.persist ? await this.#options.state.projectHistory(session.key, reader => reader.latestContextUsage(session.generation), signal) : null;
    let tokens: number | null = captured?.[0] ?? null; const window = captured?.[1] ?? current.snapshot.contextWindowTokens, recorded = captured !== null && !captured[2];
    if (!captured) { try { const estimated = await this.#options.estimate(session, history, signal); if (Number.isSafeInteger(estimated) && estimated > 0) tokens = estimated; } catch (error) { signal?.throwIfAborted(); if (error instanceof GatewayReadError) throw error; } } signal?.throwIfAborted();
    const incoming = typeof usage?.prompt_tokens === 'number' ? usage.prompt_tokens : 0, outgoing = typeof usage?.completion_tokens === 'number' ? usage.completion_tokens : 0, cached = typeof usage?.cached_tokens === 'number' ? usage.cached_tokens : 0, parts: Part[] = [line('status.version', { version: this.#options.version }), line('status.model', { model: current.snapshot.modelName }), line('status.tokens', { incoming, outgoing })];
    if (cached && incoming) parts.push(line('status.cache', { percent: Number(BigInt(cached) * 100n / BigInt(incoming)) }));
    if (tokens !== null && window > 0) { const ratio = (100n * BigInt(tokens) + BigInt(window) / 2n) / BigInt(window); parts.push(line(recorded ? 'status.context_recorded' : 'status.context', { used: tokens, total: window, percent: ratio > 100n ? 100 : Number(ratio) })); }
    else if (typeof usage?.context_tokens === 'number') parts.push(line('status.context_previous', { used: usage.context_tokens })); else parts.push(line('status.context_unavailable'));
    const elapsed = Math.max(Math.floor((this.#now() - this.#startedAt) / 1000), 0), hours = Math.floor(elapsed / 3600), minutes = Math.floor(elapsed % 3600 / 60), seconds = elapsed % 60;
    parts.push(line('status.session', { count: history.length }), line('status.uptime', { uptime: `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}` }), line('status.tasks', { count: activeTasks }));
    const provider = stripPythonWhitespace(current.search.provider || 'duckduckgo').toLowerCase(); parts.push(line('search.provider', { provider }));
    if (provider === 'tavily') { parts.push(line('search.unavailable', { error: current.search.apiKey || environment.TAVILY_API_KEY ? 'Usage reporting is not implemented by this gateway' : 'TAVILY_API_KEY not configured' })); } else parts.push(line('search.unsupported'));
    const language = commandLocaleCode(locale || environment.LC_ALL || environment.LC_MESSAGES || environment.LANG || 'en'); return { event: { kind: 'command_result', command: '/status', parts }, text: parts.map(part => { const translations: Readonly<Record<string, string>> = copy[part.key]; return (translations[language] ?? translations.en).replace(/\{(\w+)\}/g, (_match, key: string) => String(part.values[key])); }).join('\n'), selection: null };
  }
}

/** A status estimate must revalidate scope immediately before reading context. */
export async function estimateGatewayStatusPrompt(context: ContextBuilder, session: SessionRecord, history: readonly ConfigObject[], defaults: WorkspaceDefaults, signal?: AbortSignal): Promise<number> {
  signal?.throwIfAborted();
  try {
    const scope = await validateWorkspaceScopePayload(session.metadata.workspace_scope, defaults);
    if (!defaults.authorizeProject && (!scope.restrictToWorkspace || !await isPathWithin(scope.projectPath, defaults.defaultWorkspace, defaults))) throw new GatewayReadError(501, 'only restricted projects within the configured development workspace are implemented');
    return await withWorkspaceScope(scope, async () => { const transcript = await context.buildTranscript({ history, currentMessage: '[token-probe]', sessionSummary: object(session.metadata._last_summary) && typeof session.metadata._last_summary.text === 'string' ? { text: session.metadata._last_summary.text, last_active: typeof session.metadata._last_summary.last_active === 'string' ? session.metadata._last_summary.last_active : session.updatedAt } : null }, { projectWorkspace: scope.projectPath, channel: 'websocket', includeMemory: session.policy.persist, hasCron: false }); signal?.throwIfAborted(); return estimateAgentPromptBytes(transcript); });
  } catch (error) { if (error instanceof WorkspaceScopeError) throw new GatewayReadError(error.status, error.message); throw error; }
}
