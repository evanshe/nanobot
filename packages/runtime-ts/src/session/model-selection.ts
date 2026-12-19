import { object } from '../config/decoder.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';
import { stripPythonWhitespace } from '../python-text.ts';
export const SESSION_MODEL_KEYS = ['_nanobot_session_preset', '_nanobot_model_preset', '_nanobot_model_options'] as const;
export class SessionModelSelectionError extends Error {}
export type SessionModelSelection = Readonly<{ basePreset: string | null; reasoningEffort: string | null; codexFastMode: boolean | 'ultrafast' | null }>;
function name(value: Json | undefined): string { if (typeof value !== 'string' || !stripPythonWhitespace(value)) throw new SessionModelSelectionError('session model preset must be a non-empty string'); return stripPythonWhitespace(value); }
/** Canonical selection takes precedence over both legacy fields, matching Python. */
export function readSessionModelSelection(metadata: ConfigObject): SessionModelSelection {
  let basePreset: string | null = null, raw: Json = {};
  if (Object.hasOwn(metadata, SESSION_MODEL_KEYS[0])) { const record = metadata[SESSION_MODEL_KEYS[0]]; if (!object(record)) throw new SessionModelSelectionError('session preset must be an object'); if (record.base_preset !== undefined && record.base_preset !== null) basePreset = name(record.base_preset); raw = Object.hasOwn(record, 'overrides') ? record.overrides : {}; }
  else { if (Object.hasOwn(metadata, SESSION_MODEL_KEYS[1])) basePreset = name(metadata[SESSION_MODEL_KEYS[1]]); raw = Object.hasOwn(metadata, SESSION_MODEL_KEYS[2]) ? metadata[SESSION_MODEL_KEYS[2]] : {}; }
  if (!object(raw)) throw new SessionModelSelectionError('model_options must be an object'); if (Object.keys(raw).some(key => !['reasoning_effort', 'codex_fast_mode'].includes(key))) throw new SessionModelSelectionError('model_options contains unknown options');
  const effort = raw.reasoning_effort ?? null, fast = raw.codex_fast_mode ?? null;
  if (effort !== null && (typeof effort !== 'string' || !effort || [...effort].length > 256 || stripPythonWhitespace(effort) !== effort || /[\x00-\x1f\x7f]/.test(effort))) throw new SessionModelSelectionError('reasoning_effort must be a non-empty string or null');
  if (fast !== null && fast !== 'ultrafast' && typeof fast !== 'boolean') throw new SessionModelSelectionError('codex_fast_mode must be a boolean, "ultrafast", or null');
  return { basePreset, reasoningEffort: effort as string | null, codexFastMode: fast as SessionModelSelection['codexFastMode'] };
}
export function sessionModelSelectionMetadata(value: SessionModelSelection): ConfigObject {
  if (value.basePreset === null && value.reasoningEffort === null && value.codexFastMode === null) return {};
  const overrides: ConfigObject = {}; if (value.reasoningEffort !== null) overrides.reasoning_effort = value.reasoningEffort; if (value.codexFastMode !== null) overrides.codex_fast_mode = value.codexFastMode;
  return { _nanobot_session_preset: { base_preset: value.basePreset, overrides } };
}
