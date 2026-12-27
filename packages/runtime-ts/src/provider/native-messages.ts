import { object } from '../config/decoder.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';
import type { ChatToolDelta, ChatUsage } from './values.ts';
import { chatUsage, replayChatArguments } from './values.ts';

export const nativeString = (value: Json | undefined): string => typeof value === 'string' ? value : '';
export const nativeRecords = (value: Json | undefined): ConfigObject[] => Array.isArray(value) ? value.filter(object) : [];
export const nativeObject = (value: Json | undefined): ConfigObject => object(value) ? value : {};
export function nativeArguments(raw: Json | undefined): ConfigObject {
  return JSON.parse(replayChatArguments(raw));
}
export function nativeFinish(reason: Json | undefined): string {
  switch (reason) {
    case 'end_turn': return 'stop';
    case 'tool_use': return 'tool_calls';
    case 'max_tokens': return 'length';
    default: return nativeString(reason) || 'stop';
  }
}

export function nativeUsage(input: Json | undefined, output: Json | undefined, read: Json | undefined, write: Json | undefined): ChatUsage | null {
  if (input === undefined && output === undefined) return null;
  const logicalInput = Number(input ?? 0) + Number(read ?? 0) + Number(write ?? 0);
  return chatUsage({ usage: { prompt_tokens: logicalInput, completion_tokens: output ?? 0, prompt_tokens_details: { cached_tokens: read ?? null, cache_write_tokens: write ?? null } } });
}

export type NativeCallbacks = {
  content: (text: string) => Promise<void>;
  reasoning: (text: string) => Promise<void>;
  tool: (delta: ChatToolDelta) => Promise<void>;
};

export function nativeThinking(message: ConfigObject, owner?: string): ConfigObject[] {
  if (!owner) return [];
  return nativeRecords(message.thinking_blocks).filter(block => block._provider_owner === owner);
}

export function normalizeNativeTurns(input: readonly ConfigObject[], format: {
  text: (value: Json) => ConfigObject;
  tool: (value: ConfigObject) => boolean;
  syntheticUser: Json;
}): ConfigObject[] {
  const result: ConfigObject[] = [];
  const blocks = (value: Json) => Array.isArray(value) ? value : [format.text(value)];
  for (const message of input) {
    const last = result.at(-1);
    if (last?.role === message.role) last.content = [...blocks(last.content), ...blocks(message.content)];
    else result.push(message);
  }
  const usesTools = (message: ConfigObject) => nativeRecords(message.content).some(format.tool);
  const tail = result.at(-1)?.role === 'assistant' ? result.pop() : undefined;
  if (!result.length && tail && !usesTools(tail)) result.push({ role: 'user', content: tail.content });
  const head = result[0];
  if (head?.role === 'assistant' && !usesTools(head)) result.unshift({ role: 'user', content: format.syntheticUser });
  return result;
}

export function nativeCacheTools(tools: readonly ConfigObject[], name: (tool: ConfigObject) => string): void {
  const lastBuiltin = tools.findLastIndex(tool => !name(tool).startsWith('mcp_'));
  for (const index of new Set([lastBuiltin, tools.length - 1])) {
    if (tools[index]) tools[index].cache_control = { type: 'ephemeral' };
  }
}
