import { createHash } from 'node:crypto';
import { object } from '../config/decoder.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';

export type ChatCompatibility = Readonly<{
  name: string;
  thinkingStyle: string;
  gatewayReasoningStyle: string;
  reasoningRemap: readonly (readonly [string, string])[];
  implicitReasoningModels: readonly string[];
  modelOverrides: readonly (readonly [string, ConfigObject])[];
  maxCompletionTokens: boolean;
  stripHistoryReasoning: boolean;
  reasoningAsContent: boolean;
  supportsPromptCaching: boolean;
  builtinModels: readonly ConfigObject[];
  kimi3Models: readonly string[];
}>;

const kimiThinking = ['kimi-k2.5', 'kimi-k2.6', 'kimi-k2.7', 'kimi-k2.7-code', 'kimi-k2.7-code-highspeed', 'k2.6-code-preview'];
const kimiAlways = ['kimi-k2.7-code', 'kimi-k2.7-code-highspeed'];
const mimoThinking = ['mimo-v2.5-pro', 'mimo-v2.5', 'mimo-v2-pro', 'mimo-v2-omni'];
const qwenThinking = ['qwen3.7-max', 'qwen3.7-plus', 'qwen3.6-max-preview', 'qwen3.6-plus', 'qwen3.6-flash', 'qwen3.5-plus', 'qwen3.5-flash'];
const glmThinking = ['glm-4.6', 'glm-4.7', 'glm-5', 'glm-5.1', 'glm-5.2'];

export function providerModelKey(value: string): string {
  return value.replaceAll('-', '_').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').replace(/([a-z])([A-Z])/g, '$1_$2').replace(/([0-9])([A-Z])/g, '$1_$2').replace(/([a-z])([0-9])/g, '$1_$2').toLowerCase();
}

export function compatibleToolId(id: string): string {
  return /^[A-Za-z0-9]{9}$/u.test(id) ? id : createHash('sha1').update(id).digest('hex').slice(0, 9);
}

const hasImage = (value: Json | undefined): boolean => Array.isArray(value) && value.some(item => object(item) && item.type === 'image_url');

export function prepareCompatibleMessage(message: ConfigObject, model: string, compatibility?: ChatCompatibility): void {
  if (!compatibility) return;
  if (compatibility.stripHistoryReasoning) delete message.reasoning_content;
  if (compatibility.name === 'deepseek' && Array.isArray(message.content) && !hasImage(message.content) && !(message.role === 'assistant' && message.tool_calls)) {
    const slug = model.toLowerCase().split('/').at(-1)!;
    const modelInfo = compatibility.builtinModels.find(entry => entry.id === slug || Array.isArray(entry.aliases) && entry.aliases.includes(slug));
    if (!Array.isArray(modelInfo?.input_modalities) || !modelInfo.input_modalities.includes('image')) {
      const text = message.content.map(block => object(block) && typeof block.text === 'string' ? block.text : '').join('');
      message.content = text || JSON.stringify(message.content);
    }
  }
  if (compatibility.name === 'gemini' && message.role === 'assistant' && Array.isArray(message.tool_calls)) {
    const first = message.tool_calls.find(object);
    if (first) {
      const extras = object(first.extra_content) ? first.extra_content : {}, google = object(extras.google) ? extras.google : {};
      if (!google.thought_signature) first.extra_content = { ...extras, google: { ...google, thought_signature: 'skip_thought_signature_validator' } };
    }
  }
}

export function configureChatBody(body: ConfigObject, model: string, reasoning: string | undefined, compatibility: ChatCompatibility): void {
  const lower = model.toLowerCase(), slug = lower.split('/').at(-1)!, name = compatibility.name;
  const override = compatibility.modelOverrides.find(([pattern]) => lower.includes(pattern));
  if (override) Object.assign(body, override[1]);
  if (name === 'moonshot' && ['kimi-k2.5', 'kimi-k2.6'].includes(slug)) delete body.temperature;
  if (compatibility.implicitReasoningModels.some(pattern => lower.includes(pattern))) delete body.reasoning_effort;

  let effort = reasoning?.toLowerCase().replace(/^minimum$/u, 'minimal');
  let wire = reasoning;
  if (effort !== undefined) {
    if (compatibility.kimi3Models.includes(slug)) {
      if (['none', 'minimal'].includes(effort)) wire = undefined;
      else { effort = ['low', 'high', 'max'].includes(effort) ? effort : 'max'; wire = effort; }
    }
    if (name === 'dashscope' && effort === 'minimal') wire = 'minimum';
    if (name === 'deepseek' && effort === 'minimal') effort = wire = 'low';

    const implicit = compatibility.implicitReasoningModels.some(pattern => lower.includes(pattern));
    const remap = !implicit && compatibility.reasoningRemap.find(([value]) => value === effort);
    if (remap) { wire = remap[1]; effort = wire || 'none'; }

    if (implicit || !wire || effort === 'none' || kimiThinking.includes(slug)) delete body.reasoning_effort;
    else body.reasoning_effort = wire;

    const enabled = !['none', 'minimal'].includes(effort);
    const modelStyle = kimiThinking.includes(slug) || mimoThinking.includes(slug) ? 'thinking_type' : qwenThinking.includes(slug) ? 'enable_thinking' : '';
    const providerStyle = compatibility.thinkingStyle || (name === 'zhipu' && glmThinking.includes(slug) ? 'thinking_type' : '');
    if (enabled || !kimiAlways.includes(slug)) {
      const styles = [providerStyle, modelStyle];
      if (styles.includes('thinking_type')) body.thinking = { type: enabled ? 'enabled' : 'disabled' };
      if (styles.includes('enable_thinking')) body.enable_thinking = enabled;
      if (styles.includes('reasoning_split')) body.reasoning_split = enabled;
      if (modelStyle && compatibility.gatewayReasoningStyle === 'reasoning_effort') body.reasoning = { effort };
    }
    if (enabled && (compatibility.thinkingStyle || modelStyle)) fillReasoning(body);
  }
  if (name === 'deepseek' && !['none', 'minimal'].includes(effort ?? '') && (slug === 'deepseek-flash' || /deepseek-v4|deepseek-reasoner/u.test(lower))) fillReasoning(body);

  if (compatibility.supportsPromptCaching && /^(?:anthropic\/|claude)/iu.test(model)) {
    const messages = Array.isArray(body.messages) ? body.messages.filter(object) : [];
    const cacheControl = { type: 'ephemeral' };
    const mark = (message: ConfigObject) => {
      if (typeof message.content === 'string') message.content = [{ type: 'text', text: message.content, cache_control: cacheControl }];
      else if (Array.isArray(message.content)) {
        const last = message.content.at(-1);
        if (object(last)) message.content = [...message.content.slice(0, -1), { ...last, cache_control: cacheControl }];
      }
    };
    if (messages[0]?.role === 'system') mark(messages[0]);
    if (messages.length >= 3) mark(messages[messages.length - 2]);
    if (Array.isArray(body.tools)) {
      const tools = body.tools.filter(object);
      const lastBuiltin = tools.findLastIndex(tool => !String(object(tool.function) ? tool.function.name : tool.name).startsWith('mcp_'));
      const markers = new Set([lastBuiltin, tools.length - 1]);
      for (const index of markers) if (tools[index]) tools[index].cache_control = cacheControl;
    }
  }
}

function fillReasoning(body: ConfigObject): void {
  if (!Array.isArray(body.messages)) return;
  for (const message of body.messages) if (object(message) && message.role === 'assistant' && !Object.hasOwn(message, 'reasoning_content')) message.reasoning_content = '';
}
