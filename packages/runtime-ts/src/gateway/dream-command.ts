import type { Dream, DreamResult } from '../agent/dream.ts';
import type { DreamRevision } from '../agent/dream-files.ts';
import type { CommandPart } from '../bus/events.ts';
import type { PreparedCommand } from './command-display.ts';
import { commandLocaleCode } from './command-locale.ts';
import translations from './dream-command-copy.json' with { type: 'json' };

export const dreamCommandNames = ['/dream', '/dream-log', '/dream-restore', '/dream-prompt'] as const;
export type DreamCommandName = typeof dreamCommandNames[number];
const copy: Readonly<Record<string, Readonly<Record<string, string>>>> = translations;
const line = (key: string, values: Record<string, string | number> = {}): CommandPart => ({ key, values });
const text = (value: string): CommandPart => ({ text: value });
const guide = 'prompts/dream.md';
function prepared(command: DreamCommandName, locale: string | undefined, parts: readonly CommandPart[]): PreparedCommand {
  const language = commandLocaleCode(locale ?? 'en');
  const message = parts.map(part => 'text' in part ? part.text : (copy[part.key][language] ?? copy[part.key].en)
    .replace(/\{(\w+)\}/gu, (match, field: string) => Object.hasOwn(part.values, field) ? String(part.values[field]) : match)).join('\n');
  return { text: message, event: { kind: 'command_result', command, parts }, selection: null };
}
function select(rows: readonly DreamRevision[], input: string): DreamRevision | undefined {
  if (!/^[0-9a-f]{7,64}$/u.test(input)) return;
  const matches = rows.filter(row => row.id.startsWith(input));
  return matches.length === 1 ? matches[0] : undefined;
}
function files(revision: DreamRevision): string {
  return revision.changes.map(change => '`' + change.path + '`').join(', ');
}
function diff(revision: DreamRevision): string {
  const output = revision.changes.map(change => {
    const before = change.before?.split(/\r?\n/u).map(row => '-' + row).join('\n') ?? '';
    const after = change.after?.split(/\r?\n/u).map(row => '+' + row).join('\n') ?? '';
    return [`--- ${change.before === null ? '/dev/null' : 'a/' + change.path}`, `+++ ${change.after === null ? '/dev/null' : 'b/' + change.path}`, before, after].join('\n');
  }).join('\n');
  const bounded = output.length > 24_000 ? output.slice(0, 24_000) + '\n…' : output;
  const fence = '`'.repeat(Math.max(3, ...[...bounded.matchAll(/`+/gu)].map(match => match[0].length + 1)));
  return fence + 'diff\n' + bounded + '\n' + fence;
}

export async function prepareDreamCommand(dream: Dream, name: DreamCommandName, args: string, locale: string | undefined, signal: AbortSignal): Promise<PreparedCommand> {
  if (name === '/dream') return prepared(name, locale, [line('dream.started')]);
  if (name === '/dream-prompt') {
    const normalized = args.trim().toLowerCase();
    const locked = normalized === 'init' ? await dream.initializePrompt(signal) ? 'created' : 'exists'
      : normalized ? 'usage' : await dream.hasPrompt() ? 'custom' : 'default';
    return prepared(name, locale, [line(`dream.prompt.${locked}`, { path: guide, command: name })]);
  }
  const rows = await dream.revisions();
  const query = args.trim(), selected = query ? select(rows, query) : rows[0];
  if (name === '/dream-log') {
    if (!selected) return prepared(name, locale, [query ? line('dream.log.not_found', { sha: query }) : line('dream.log.empty')]);
    return prepared(name, locale, [
      line(query ? 'dream.log.selected' : 'dream.log.latest'), text(''),
      line('dream.log.details', { sha: selected.id, timestamp: selected.time }),
      line('dream.log.files', { files: files(selected) }), text(''),
      line('dream.log.undo', { sha: selected.id }), text(''), text(diff(selected)),
    ]);
  }
  if (!query) return prepared(name, locale, rows.length ? [
    line('dream.restore.list'), text(''),
    ...rows.map(row => text('- `' + row.id + '` ' + row.time)), text(''), line('dream.restore.guide'),
  ] : [line('dream.restore.empty')]);
  if (!selected) return prepared(name, locale, [line('dream.restore.not_found', { sha: query })]);
  try {
    const restored = await dream.restore(selected.id, signal);
    if (!restored) return prepared(name, locale, [line('dream.restore.not_found', { sha: query })]);
    return prepared(name, locale, [
      line('dream.restore.done', { sha: selected.id, new_sha: restored.id }),
      line('dream.restore.files', { files: files(restored) }), line('dream.restore.inspect', { sha: restored.id }),
    ]);
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof Error) || error.message !== 'Dream memory changed during the run') throw error;
    return prepared(name, locale, [line('dream.restore.dirty_file', { sha: selected.id, path: files(selected) }), line('dream.restore.retry')]);
  }
}
export function dreamCompletion(result: DreamResult, locale: string | undefined, elapsed: string): string {
  const key = result.incomplete ? 'dream.failed' : !result.hadInput ? 'dream.no_input' : result.changed ? 'dream.completed' : 'dream.unchanged';
  const parts = [line(key, { elapsed, error: result.incomplete ?? '' })];
  if (result.revision) parts.push(line('dream.commit', { sha: result.revision.id }));
  return prepared('/dream', locale, parts).text;
}
