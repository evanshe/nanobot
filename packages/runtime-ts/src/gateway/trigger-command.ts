import type { CommandPart } from '../bus/events.ts';
import { stripPythonWhitespace } from '../python-text.ts';
import type { GatewayAutomations } from './automations.ts';
import type { PreparedCommand } from './command-display.ts';
import { commandLocaleCode } from './command-locale.ts';
import translations from './trigger-command-copy.json' with { type: 'json' };

const copy: Readonly<Record<string, Readonly<Record<string, string>>>> = translations;

export async function prepareTriggerCommand(owner: GatewayAutomations, key: string, generation: string, receipt: string,
  args: string, locale: string | undefined, signal: AbortSignal): Promise<PreparedCommand> {
  const name = stripPythonWhitespace(args);
  const parts: CommandPart[] = [];
  if (!name) parts.push({ key: 'trigger.usage', values: {} }, { text: '' }, { key: 'palette.trigger.description', values: {} });
  else {
    const trigger = await owner.createTrigger(key, generation, name, receipt, signal);
    parts.push({ key: 'trigger.created', values: { name: trigger.name } }, { key: 'trigger.id', values: { id: trigger.id } },
      { text: '' }, { key: 'trigger.command', values: {} }, { text: owner.triggerCommand(trigger.id) });
  }
  const language = commandLocaleCode(locale ?? 'en');
  const text = parts.map(part => 'text' in part ? part.text : (copy[part.key][language] ?? copy[part.key].en)
    .replace(/\{(\w+)\}/gu, (match, field: string) => Object.hasOwn(part.values, field) ? String(part.values[field]) : match)).join('\n');
  return { event: { kind: 'command_result', command: '/trigger', parts }, text, selection: null };
}
