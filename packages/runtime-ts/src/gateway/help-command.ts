import triggerCatalog from './trigger-command-catalog.json' with { type: 'json' };
import dreamCatalog from './dream-command-catalog.json' with { type: 'json' };
import { dreamCommandNames } from './dream-command.ts';
import type { DreamCommandName } from './dream-command.ts';
import catalog from './command-catalog.json' with { type: 'json' };
import copy from './help-command-copy.json' with { type: 'json' };
import { commandLocaleCode } from './command-locale.ts';
import { namedCommandArguments } from './model-command.ts';
import type { PreparedCommand } from './command-display.ts';
import type { ConfigObject } from '../config/decoder.ts';
export type InvalidMediaCommand = Readonly<{ kind: 'invalid'; command: string; acceptsArguments: boolean }>;
export type GatewayCommandRequest = Readonly<{ kind: 'dream'; name: DreamCommandName; args: string }> | Readonly<{ kind: 'model'; args: string }> | Readonly<{ kind: 'trigger'; args: string }> | Readonly<{ kind: 'pairing'; args: string }> | Readonly<{ kind: 'help' }> | Readonly<{ kind: 'status' }> | Readonly<{ kind: 'new' }> | Readonly<{ kind: 'compact' }>;
export function gatewayCommandRequest(content: string): GatewayCommandRequest | null {
  for (const name of dreamCommandNames) {
    const argumentsText = namedCommandArguments(content, name);
    if (argumentsText !== null && (name !== '/dream' || argumentsText === '')) return { kind: 'dream', name, args: argumentsText };
  }
  const trigger = namedCommandArguments(content, '/trigger');
  if (trigger !== null) return { kind: 'trigger', args: trigger };
  const pairing = namedCommandArguments(content, '/pairing'); if (pairing !== null) return { kind: 'pairing', args: pairing }; const args = namedCommandArguments(content, '/model'); return args !== null ? { kind: 'model', args } : namedCommandArguments(content, '/help') === '' ? { kind: 'help' } : namedCommandArguments(content, '/status') === '' ? { kind: 'status' } : namedCommandArguments(content, '/new') === '' ? { kind: 'new' } : namedCommandArguments(content, '/compact') === '' ? { kind: 'compact' } : null; }
/** Truthful catalog and read-only help; unsupported core commands remain separate owners. */
export class GatewayHelpCommands {
  readonly #entries: readonly typeof catalog[number][];
  readonly #environment: Readonly<Record<string, string | undefined>>;
  constructor(environment: Readonly<Record<string, string | undefined>> = {}, dream = false, triggers = false) { this.#environment = Object.freeze({ ...environment }); this.#entries = [...catalog, ...dream ? dreamCatalog : [], ...triggers ? triggerCatalog : []]; }
  invalid(command: string, acceptsArguments: boolean, locale?: string): PreparedCommand {
    const key = acceptsArguments ? 'invalid.command' : 'invalid.args', language = commandLocaleCode(locale || this.#environment.LC_ALL || this.#environment.LC_MESSAGES || this.#environment.LANG || 'en'), translations: Readonly<Record<string, string>> = copy[key];
    return { event: { kind: 'command_result', command, parts: [{ key, values: { command } }] }, text: (translations[language] ?? translations.en).replaceAll('{command}', command), selection: null };
  }
  palette(): ConfigObject { return { commands: structuredClone([...this.#entries]) }; }
  async prepare(locale?: string): Promise<PreparedCommand> {
    const parts = [{ key: 'help.title', values: {} }, ...this.#entries.map(spec => ({ key: `palette.${spec.command.slice(1)}.description`, values: {}, prefix: (spec.arg_hint ? `${spec.command} ${spec.arg_hint}` : spec.command) + ' — ' }))], language = commandLocaleCode(locale || this.#environment.LC_ALL || this.#environment.LC_MESSAGES || this.#environment.LANG || 'en'), translations: Readonly<Record<string, Readonly<Record<string, string>>>> = copy;
    return { event: { kind: 'command_result', command: '/help', parts }, text: parts.map(part => ('prefix' in part ? part.prefix : '') + (translations[part.key][language] ?? translations[part.key].en)).join('\n'), selection: null };
  }
}
