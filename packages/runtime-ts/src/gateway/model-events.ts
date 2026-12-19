import type { AgentEvent } from '../bus/index.ts';
import type { ConfigObject } from '../config/decoder.ts';
/** Live model metadata is not a persisted display fact and consumes no turn sequence. */
export function turnModelFrame(event: Extract<AgentEvent, { kind: 'turn_model_updated' }>): ConfigObject | null {
  const model = event.model.trim(); if (!model) return null;
  const preset = event.modelPreset?.trim(), window = event.contextWindowTokens;
  return { event: 'turn_model_updated', model_name: model, ...(preset ? { model_preset: preset } : {}), ...(typeof window === 'number' && Number.isSafeInteger(window) && window > 0 ? { context_window_tokens: window } : {}), ...(event.fallback === true ? { fallback: true, ...(event.reauthProvider ? { reauth_provider: event.reauthProvider } : {}) } : {}) };
}

export function runtimeModelFrame(event: Extract<AgentEvent, { kind: 'runtime_model_updated' }>): ConfigObject | null {
  const model = event.model?.trim(); if (!model) return null;
  const preset = event.modelPreset?.trim(); return { event: 'runtime_model_updated', model_name: model, ...(preset ? { model_preset: preset } : {}) };
}
