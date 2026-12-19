import type { AgentRuntime } from './loop.ts';
import type { ConfigObject } from '../config/decoder.ts';
import type { ChatResponse } from '../provider/chat.ts';
import type { MemoryJournal } from './memory-journal.ts';
import { NO_EVENTS } from '../bus/index.ts';
import { archiveCheckpointPrompt } from './context.ts';
import { estimateAgentPromptBytes } from './requests.ts';
import { agentToolCallMessage } from './runner.ts';
import { RetryingAgentModel } from './retry.ts';
import { FallbackAgentModel } from './fallback.ts';
import { stripPythonWhitespace } from '../python-text.ts';
import { archiveReasoningText, buildRawMemoryCheckpoint, combineRawMemoryCheckpoint, normalizeMemoryHistoryEntry } from './memory-text.ts';
import prompts from './prompts.json' with { type: 'json' };
export type MemoryArchiveInput = Readonly<{ sourceMessages: readonly ConfigObject[]; history: readonly ConfigObject[]; runtime: AgentRuntime; sessionKey: string; tools?: readonly ConfigObject[]; previousSummary?: string | null; inputTokenBudget?: number; fallbackMaxTokens?: number; persist?: boolean }>;
/** Ordinary checkpoints only: no SessionState, tool executor, Dream or provider-native continuation. */
export class OrdinaryMemoryArchiver {
  readonly #journal: Pick<MemoryJournal, 'append' | 'rawArchive'>; readonly #controller = new AbortController(); readonly #operations = new Set<Promise<string | null>>(); #closed = false;
  constructor(journal: Pick<MemoryJournal, 'append' | 'rawArchive'>) { this.#journal = journal; }
  archive(input: MemoryArchiveInput, callerSignal?: AbortSignal): Promise<string | null> {
    if (this.#closed) throw new Error('memory archiver is closed');
    const signal = callerSignal ? AbortSignal.any([callerSignal, this.#controller.signal]) : this.#controller.signal; signal.throwIfAborted();
    const snapshot: MemoryArchiveInput = { ...input, runtime: Object.freeze({ ...input.runtime }), sourceMessages: structuredClone(input.sourceMessages), history: structuredClone(input.history), tools: structuredClone(input.tools ?? []) };
    const task = this.#archive(snapshot, signal); this.#operations.add(task); void task.finally(() => this.#operations.delete(task)).catch(() => {}); return task;
  }
  async #raw(input: MemoryArchiveInput, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted(); const raw = input.persist !== false ? await this.#journal.rawArchive(input.sourceMessages, { sessionKey: input.sessionKey, signal }) : buildRawMemoryCheckpoint(input.sourceMessages); signal.throwIfAborted();
    return combineRawMemoryCheckpoint(raw, input.previousSummary ?? null, input.fallbackMaxTokens ?? input.runtime.maxTokens);
  }
  async #archive(input: MemoryArchiveInput, signal: AbortSignal): Promise<string | null> {
    signal.throwIfAborted(); if (!input.sourceMessages.length) return null;
    let messages: ConfigObject[] = [...structuredClone(input.history), { role: 'user', content: archiveCheckpointPrompt(input.sourceMessages.length) }]; const tools = input.tools ?? [], runtime = input.runtime;
    if (input.inputTokenBudget !== undefined && (input.inputTokenBudget <= 0 || estimateAgentPromptBytes(messages, tools) > input.inputTokenBudget)) return this.#raw(input, signal);
    const retry = { mode: 'standard' as const, events: NO_EVENTS }, model = runtime.model instanceof FallbackAgentModel ? runtime.model.withRetry(retry) : new RetryingAgentModel(runtime.model, retry); let response: ChatResponse | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      try { response = await model.chatStream({ model: runtime.modelName, messages, tools, max_tokens: runtime.maxTokens, temperature: runtime.temperature, ...(runtime.reasoningEffort === undefined ? {} : { reasoning_effort: runtime.reasoningEffort }) }, undefined, signal); }
      catch (error) { signal.throwIfAborted(); if (error instanceof Error && error.name === 'AbortError') throw error; return this.#raw(input, signal); }
      signal.throwIfAborted();
      if (!response.tool_calls.length || !['tool_calls', 'function_call', 'stop'].includes(response.finish_reason) || attempt === 1) break;
      // These are explicit non-execution receipts. No tool registry or executor is available here.
      messages = [...messages, { role: 'assistant', content: response.content || '', tool_calls: response.tool_calls.map(agentToolCallMessage), ...(response.reasoning_content === null ? {} : { reasoning_content: archiveReasoningText(response.reasoning_content) }) }, ...response.tool_calls.map(call => ({ role: 'tool', tool_call_id: call.id, name: call.name, content: prompts.MEMORY_ARCHIVE_TOOL_RESULT }))];
    }
    if (!response || ['error', 'length'].includes(response.finish_reason) || response.tool_calls.length || !response.content || !stripPythonWhitespace(response.content)) return this.#raw(input, signal);
    const summary = normalizeMemoryHistoryEntry(response.content); if (!summary) return this.#raw(input, signal);
    if (input.persist !== false && summary !== '(nothing)') await this.#journal.append(summary, { sessionKey: input.sessionKey, signal });
    signal.throwIfAborted(); return summary;
  }
  async close(): Promise<void> { this.#closed = true; this.#controller.abort(new Error('memory archiver is closing')); await Promise.allSettled([...this.#operations]); }
}
