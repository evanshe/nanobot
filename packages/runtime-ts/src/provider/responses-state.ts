import { createHash } from 'node:crypto';
import { object } from '../config/decoder.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';
import type { ChatResponse } from './chat.ts';
import { responsesBody } from './responses.ts';
import { replayChatArguments } from './values.ts';

export type ProviderConversationState = {
  kind: string; provider: string; model: string; version: number;
  payload: ConfigObject; pending_messages: ConfigObject[];
};
export type ResponsesCapture = { completed?: ConfigObject; readonly items: Map<number, ConfigObject> };

const kind = 'openai_responses';
const version = 1;
const maximumStateBytes = 4 * 1024 * 1024;
export const responseItems = (value: Json | undefined): ConfigObject[] => Array.isArray(value) ? value.filter(object) : [];

function canonical(value: Json): Json {
  if (Array.isArray(value)) return value.map(canonical);
  if (!object(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}

export function responseFingerprint(value: Json): string {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

export function responseInputFingerprint(items: readonly ConfigObject[]): string {
  return responseFingerprint(items.map(item => {
    const { id: _id, ...rest } = item;
    if (rest.type === 'reasoning') delete rest.status;
    return rest;
  }));
}

export function snapshotCapture(capture: ResponsesCapture): ConfigObject[] {
  const fromDone = responseItems(capture.completed?.output);
  if (!capture.items.size) return fromDone;
  const items = new Map(fromDone.map((item, index) => [index, item]));
  for (const [index, item] of capture.items) {
    const prior = items.get(index);
    if (!prior || prior.type !== item.type) items.set(index, item);
    else items.set(index, { ...item, ...prior });
  }
  return [...items.entries()].sort(([left], [right]) => left - right).map(([, item]) => item);
}

export function responsesContinuation(body: ConfigObject, state: ProviderConversationState | undefined, owner: string | undefined, session: string | undefined): { canonical: ConfigObject[]; replayed: boolean } {
  const items = responseItems(body.input);
  const sameOwner = state?.kind === kind && state.version === version && state.provider === owner && state.model === body.model &&
    session && state.payload.session === responseFingerprint(session) && state.payload.instructions === responseFingerprint(body.instructions ?? null);
  if (sameOwner && state) {
    const count = state.payload.input_count, retained = responseItems(state.payload.replay_items);
    if (typeof count === 'number' && Number.isSafeInteger(count) && count > 0 && count < items.length && retained.length &&
        state.payload.input_fingerprint === responseInputFingerprint(items.slice(0, count))) {
      body.input = [...retained, ...items.slice(count)];
      return { canonical: items, replayed: true };
    }
  }
  return { canonical: items, replayed: false };
}

const replayable = new Set(['message', 'function_call', 'function_call_output', 'reasoning', 'compaction', 'compaction_summary']);
const compaction = new Set(['compaction', 'compaction_summary']);
function materialize(item: ConfigObject): ConfigObject {
  const { id: _id, ...wire } = item;
  if (wire.type === 'reasoning') delete wire.status;
  return wire;
}

export function prepareResponsesCompaction(body: ConfigObject, state: ProviderConversationState, threshold: number): { request: ConfigObject; resume(capture: ResponsesCapture): ConfigObject[] | undefined } | undefined {
  const tokens = state.payload.context_tokens;
  if (typeof tokens !== 'number' || tokens < threshold) return;
  const previous = responseItems(state.payload.replay_items);
  const pending = responseItems(body.input).slice(previous.length);
  const outstanding = new Set(pending.filter(item => item.type === 'function_call_output').map(item => item.call_id));
  const history: ConfigObject[] = [], calls: ConfigObject[] = [];
  for (const item of previous) {
    if (item.type === 'function_call' && outstanding.has(item.call_id)) calls.push(item);
    else history.push(item);
  }
  const request = { ...body, input: [...history, { type: 'compaction_trigger' }] };
  return { request, resume(capture) {
    if (!capture.completed || capture.completed.status && capture.completed.status !== 'completed') return;
    const compacted = snapshotCapture(capture).at(-1);
    if (!compacted || !compaction.has(String(compacted.type)) || typeof compacted.encrypted_content !== 'string' || !compacted.encrypted_content) return;
    const retained: ConfigObject[] = [];
    let remaining = 256_000;
    for (const item of history.toReversed()) {
      if (item.type !== undefined && item.type !== 'message' || !['user', 'developer', 'system'].includes(String(item.role))) continue;
      const size = [...JSON.stringify(item)].length;
      if (size > remaining && retained.length) continue;
      retained.push(item);
      remaining -= size;
      if (remaining <= 0) break;
    }
    return [...retained.reverse(), materialize(compacted), ...calls, ...pending];
  } };
}

export function retainedResponsesInput(input: readonly ConfigObject[], output: readonly ConfigObject[]): ConfigObject[] {
  const usable = output.filter(item => replayable.has(String(item.type))).map(materialize);
  const boundary = usable.findLastIndex(item => compaction.has(String(item.type)));
  return boundary >= 0 ? usable.slice(boundary) : [...input, ...usable];
}

export function captureResponsesState(response: ChatResponse, capture: ResponsesCapture, body: ConfigObject, canonicalInput: readonly ConfigObject[], owner: string | undefined, session: string | undefined): ProviderConversationState | undefined {
  if (!owner || !session || !capture.completed || capture.completed.status && capture.completed.status !== 'completed' ||
      !['stop', 'tool_calls', 'function_call'].includes(response.finish_reason) || typeof body.model !== 'string') return;
  const output = snapshotCapture(capture);
  if (!output.length) return;
  const assistant: ConfigObject = { role: 'assistant', content: response.content, reasoning_content: response.reasoning_content,
    tool_calls: response.tool_calls.map(call => ({ id: call.id, function: { name: call.name, arguments: replayChatArguments(call.arguments) } })) };
  const next = responsesBody({ messages: [assistant] }, [assistant], body.model, { temperature: false });
  const prefix = [...canonicalInput, ...responseItems(next.input)];
  const retained = retainedResponsesInput(responseItems(body.input), output);
  if (!prefix.length || !retained.length || Buffer.byteLength(JSON.stringify(retained)) > maximumStateBytes) return;
  return {
    kind, version, provider: owner, model: body.model, pending_messages: [],
    payload: {
      session: responseFingerprint(session), instructions: responseFingerprint(body.instructions ?? null),
      input_count: prefix.length, input_fingerprint: responseInputFingerprint(prefix),
      replay_items: retained, context_tokens: response.usage?.total_tokens ?? null,
    },
  };
}
