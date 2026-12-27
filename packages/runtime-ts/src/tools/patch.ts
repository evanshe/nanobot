import { relative } from 'node:path';
import { WorkspaceFiles, commitFileEdits } from '../execution/files.ts';
import type { WritableFile } from '../execution/files.ts';
import type { ConfigObject } from '../config/decoder.ts';
import type { RuntimeTool } from './registry.ts';

export function patchFileText(content: string, edit: ConfigObject, path: string, maximumBytes = Infinity): string {
  const source = content.replaceAll('\r\n', '\n'), replacement = String(edit.new_text ?? '').replaceAll('\r\n', '\n');
  if (typeof edit.new_text !== 'string') throw new Error(`new_text required for ${edit.action}: ${path}`);
  let result: string;
  if (edit.action === 'add') {
    result = source + (source && replacement && !source.endsWith('\n') && !replacement.startsWith('\n') ? '\n' : '') + replacement;
  } else {
    const old = typeof edit.old_text === 'string' ? edit.old_text.replaceAll('\r\n', '\n') : '';
    if (!old) throw new Error(`old_text required for replace: ${path}`);
    const position = source.indexOf(old);
    if (position < 0) throw new Error(`old_text not found in ${path}`);
    if (source.indexOf(old, position + 1) >= 0) throw new Error(`old_text appears multiple times in ${path}`);
    result = source.slice(0, position) + replacement + source.slice(position + old.length);
  }
  if (result && !result.endsWith('\n')) result += '\n';
  if (Buffer.byteLength(result) > maximumBytes) throw new Error('Patch exceeds file byte budget');
  return content.includes('\r\n') ? result.replaceAll('\n', '\r\n') : result;
}

/** Stage all structured edits before admitting any write, then use the shared rollback owner. */
export function createPatchTool(files: WorkspaceFiles): RuntimeTool {
  return {
    name: 'apply_patch', description: 'Apply ordered exact replacements or append text across files. Validates the complete patch before writes; dry_run validates without writing.',
    parameters: { type: 'object', properties: { edits: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'object', properties: { path: { type: 'string', minLength: 1 }, action: { type: 'string', enum: ['replace', 'add'] }, old_text: { type: ['string', 'null'] }, new_text: { type: ['string', 'null'] } }, required: ['path', 'action'], additionalProperties: false } }, dry_run: { type: 'boolean' } }, required: ['edits'], additionalProperties: false },
    async execute(args, signal) {
      const staged = new Map<string, { target: WritableFile; content: string; original: string | null }>();
      for (const edit of args.edits as ConfigObject[]) {
        signal.throwIfAborted();
        const path = (edit.path as string).trim(); if (!path || path.includes('\0')) throw new Error('Invalid patch path');
        const target = await files.editTarget(path), action = edit.action as string;
        const oldText = (edit.old_text as string | null) || '', newText = edit.new_text;
        if (action === 'replace' && !oldText) throw new Error(`old_text required for replace: ${path}`);
        if (typeof newText !== 'string') throw new Error(`new_text required for ${action}: ${path}`);
        let state = staged.get(target.path);
        if (!state) {
          const exists = await target.exists(); if (!exists && action === 'replace') throw new Error(`file to update does not exist: ${path}`);
          const original = exists ? new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(await target.readBytes({ maxBytes: 16 * 1024 * 1024, signal })) : null;
          state = { target, content: original ?? '', original };
        }
        state.content = patchFileText(state.content, edit, path, 16 * 1024 * 1024);
        staged.set(target.path, state);
      }
      const workspace = await files.displayWorkspace();
      const summaries = [...staged.values()].map(item => `- ${item.original === null ? 'add' : 'update'} ${workspace ? relative(workspace, item.target.path) : item.target.path}`);
      if (!args.dry_run) await commitFileEdits(new Map([...staged.values()].map(item => [item.target, item.content])), { signal });
      return { status: 'ok', content: `${args.dry_run ? 'Patch dry-run succeeded' : 'Patch applied'}:\n${summaries.join('\n')}` };
    },
  };
}
