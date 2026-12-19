import { commandLocaleCode } from './command-locale.ts';
import type { PreparedCommand } from './command-display.ts';
import copy from './model-command-copy.json' with { type: 'json' };
import type { Configuration } from '../config/index.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { readSessionModelSelection, SessionModelSelectionError } from '../session/model-selection.ts';
import type { SessionModelSelection } from '../session/model-selection.ts';
import { stripPythonWhitespace } from '../python-text.ts';
import { resolveSessionPresetName } from './development-model.ts';
import type { DevelopmentModelRuntime } from './development-model-runtime.ts';
import type { GatewayConfiguration } from './configuration.ts';
import { GatewayReadError } from './reads.ts';
type ModelPart = Readonly<{ key: keyof typeof copy; values: Record<string, string | number> }>;
const line = (key: keyof typeof copy, values: Record<string, string | number> = {}): ModelPart => ({ key, values });
function codepointOrder(left: string, right: string): number { const a = Array.from(left, char => char.codePointAt(0)!), b = Array.from(right, char => char.codePointAt(0)!); for (let index = 0; index < Math.min(a.length, b.length); index++) if (a[index] !== b[index]) return a[index] - b[index]; return a.length - b.length; }
function render(parts: readonly ModelPart[], locale: string): string { return parts.map(part => { const translations: Readonly<Record<string, string>> = copy[part.key], template = translations[commandLocaleCode(locale)] ?? translations.en; return template.replace(/\{(\w+)\}/g, (_match, key: string) => String(part.values[key])); }).join('\n'); }
function prepare(config: Configuration, runtime: DevelopmentModelRuntime, metadata: ConfigObject, args: string, locale: string, environment: Readonly<Record<string, string | undefined>>): PreparedCommand {
  const available = line('model.options', { names: ['default', ...Object.keys(config.data.modelPresets).filter(name => name !== 'default').sort(codepointOrder)].map(name => '`' + name + '`').join(', ') }), name = stripPythonWhitespace(args);
  const done = (parts: readonly ModelPart[], selection: SessionModelSelection | null = null, switchedPreset: string | null = null): PreparedCommand => ({ event: { kind: 'command_result', command: '/model', parts, ...(switchedPreset === null ? {} : { switchedPreset }) }, text: render(parts, locale), selection });
  let current: SessionModelSelection | undefined;
  if (!name) {
    try { current = readSessionModelSelection(metadata); } catch (error) { if (!(error instanceof SessionModelSelectionError)) throw error; return done([line('model.invalid', { error: error.message }), available, line('model.hint')]); }
  }
  const requested = name || current?.basePreset;
  if (requested) { try { resolveSessionPresetName(config, requested); } catch (error) { if (!(error instanceof GatewayReadError) || error.status !== 400) throw error; return done([line('model.notFound', { preset: requested }), available, ...(!name ? [line('model.hint')] : [])]); } }
  if (!name) { const selected = runtime.snapshot(config, { metadata, environment }); return done([line('model.current', { model: selected.modelName }), line('model.preset', { preset: selected.modelPreset ?? 'default' }), available]); }
  const canonical = resolveSessionPresetName(config, name), selection: SessionModelSelection = { basePreset: canonical, reasoningEffort: null, codexFastMode: null }, selected = runtime.snapshot(config, { metadata: { _nanobot_session_preset: { base_preset: canonical, overrides: {} } }, environment });
  return done([line('model.switched', { preset: canonical }), line('model.scope'), line('model.name', { model: selected.modelName }), line('model.window', { tokens: selected.contextWindowTokens }), line('model.max', { tokens: selected.maxTokens })], selection, canonical);
}
/** Recognize the existing command transport spelling; other slash commands remain unsupported. */
export function namedCommandArguments(content: string, expected: string): string | null {
  const text = stripPythonWhitespace(content), space = text.indexOf(' '), token = space < 0 ? text : text.slice(0, space), at = token.lastIndexOf('@');
  const command = at > 0 && /^[A-Za-z0-9_]+$/.test(token.slice(at + 1)) ? token.slice(0, at) : token;
  return command.toLowerCase() === expected ? space < 0 ? '' : text.slice(space + 1) : null;
}
export const modelCommandArguments = (content: string): string | null => namedCommandArguments(content, '/model');
/** Prepare a validated command receipt and proposed session choice; never write or execute a model. */
export class GatewayModelCommands {
  readonly #configuration: GatewayConfiguration; readonly #runtime: DevelopmentModelRuntime;
  constructor(configuration: GatewayConfiguration, runtime: DevelopmentModelRuntime) { this.#configuration = configuration; this.#runtime = runtime; }
  prepare(metadata: ConfigObject, args: string, locale?: string): Promise<PreparedCommand> {
    const input = structuredClone(metadata), environment = this.#configuration.environment, selectedLocale = locale || environment.LC_ALL || environment.LC_MESSAGES || environment.LANG || 'en';
    return this.#configuration.run(config => prepare(config, this.#runtime, input, args, selectedLocale, environment));
  }
}
