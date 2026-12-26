import type { ConfigObject } from '../config/decoder.ts';
import type { GatewayConfiguration } from './configuration.ts';
import type { PreparedCommand } from './command-display.ts';
import { commandLocaleCode } from './command-locale.ts';
import { GatewayReadError } from './reads.ts';
import { mutateSettingsPairing, revokePairing, settingsPairing } from './settings-pairing.ts';
import copy from './pairing-command-copy.json' with { type: 'json' };
type Part = { key: keyof typeof copy; values: Record<string, string | number> };
/** Pairing authorization stays in the instance store; it never activates a channel. */
export class GatewayPairingCommands {
  readonly #configuration: GatewayConfiguration; readonly #changed: () => void;
  constructor(configuration: GatewayConfiguration, changed: () => void) { this.#configuration = configuration; this.#changed = changed; }
  prepare(args: string, locale: string | undefined, signal: AbortSignal, now = Date.now() / 1000): Promise<PreparedCommand> {
    const parts = args.split(/[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/u).filter(Boolean), sub = parts[0] ?? 'list', environment = this.#configuration.environment, language = commandLocaleCode(locale || environment.LC_ALL || environment.LC_MESSAGES || environment.LANG || 'en');
    return this.#configuration.run(async config => {
      signal.throwIfAborted(); const authorize = (path: string) => this.#configuration.authorizeStorage(path), line = (key: Part['key'], values: Part['values'] = {}): Part => ({ key, values });
      let result: Part[]; let changed = false;
      if (sub === 'list') {
        const requests = (await settingsPairing(config, now, authorize)).requests as ConfigObject[];
        result = requests.length ? [line('pairing.pending'), ...requests.map(row => line(Number(row.expires_in_seconds) > 0 ? 'pairing.entry' : 'pairing.expired_entry', { code: String(row.code), channel: String(row.channel), sender: String(row.sender_id), seconds: Number(row.expires_in_seconds) }))] : [line('pairing.empty')];
      } else if (sub === 'approve' || sub === 'deny') {
        if (parts.length < 2) result = [line('pairing.usage', { syntax: '/pairing ' + sub + ' <code>' })];
        else try {
          signal.throwIfAborted(); const mutation = await mutateSettingsPairing(config, sub, { code: parts[1] }, now, authorize), last = mutation.last_action as ConfigObject; changed = true;
          result = [sub === 'approve' ? line('pairing.approved', { code: parts[1], sender: String(last.sender_id), channel: String(last.channel) }) : line('pairing.denied', { code: parts[1] })];
        } catch (error) { if (!(error instanceof GatewayReadError) || error.status !== 404) throw error; result = [line(sub === 'approve' ? 'pairing.invalid' : 'pairing.not_found', { code: parts[1] })]; }
      } else if (sub === 'revoke') {
        if (![2, 3].includes(parts.length)) result = [line('pairing.revoke_usage')];
        else { const channel = parts.length === 3 ? parts[1] : 'websocket', sender = parts.at(-1)!; signal.throwIfAborted(); changed = await revokePairing(config, channel, sender, authorize); result = [line(changed ? 'pairing.revoked' : 'pairing.not_approved', { sender, channel })]; }
      } else result = [line('pairing.unknown', { syntax: '/pairing [list|approve <code>|deny <code>|revoke <user_id>|revoke <channel> <user_id>]' })];
      if (changed) try { this.#changed(); } catch { console.warn('Could not notify pairing change'); }
      return { event: { kind: 'command_result', command: '/pairing', parts: result }, text: result.map(part => { const translations: Readonly<Record<string, string>> = copy[part.key]; return (translations[language] ?? translations.en).replace(/\{(\w+)\}/g, (_match, key: string) => String(part.values[key])); }).join('\n'), selection: null };
    });
  }
}
