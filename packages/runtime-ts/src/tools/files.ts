import { splitPythonLines as lines } from '../python-text.ts';
import { basename, extname, join, matchesGlob } from 'node:path';
import type { ConfigObject } from '../config/decoder.ts';
import type { RuntimeTool } from './registry.ts';
import type { AgentToolResult } from '../agent/runner.ts';
import { createPatchTool } from './patch.ts';
import { WorkspaceFiles } from '../execution/files.ts';

const ignored = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', 'dist', 'build', '.tox', '.mypy_cache', '.pytest_cache', '.ruff_cache', '.coverage', 'htmlcov']);
const ok = (content: string): AgentToolResult => ({ status: 'ok', content });
const error = (content: string): AgentToolResult => ({ status: 'error', content });
const string = { type: 'string' };
const positive = { type: 'integer', minimum: 1 };
const boolean = { type: 'boolean' };
const schema = (properties: ConfigObject, required: string[]): ConfigObject => ({ type: 'object', properties, required, additionalProperties: false });
function text(bytes: Buffer): string {
  if (bytes.includes(0)) throw new Error('Binary files are not supported by the text tools');
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}
/** Text-only pilot tools. All effects stay behind WorkspaceFiles authorization. */
export function createFileTools(files: WorkspaceFiles): RuntimeTool[] {
  const tools: RuntimeTool[] = [
    createPatchTool(files),
    {
      name: 'read_file', description: 'Read a UTF-8 text file with line numbers and optional pagination.', concurrencySafe: true,
      parameters: schema({ path: { ...string, minLength: 1 }, offset: positive, limit: { ...positive, maximum: 100000 } }, ['path']),
      async execute(args, signal) {
        const path = args.path as string, offset = (args.offset as number | undefined) ?? 1, limit = (args.limit as number | undefined) ?? 2000;
        const source = await files.readFile(path), raw = await source.readBytes({ maxBytes: 100 * 1024 * 1024, signal });
        if (!raw.length) return ok(`(Empty file: ${path})`);
        const content = lines(text(raw).replace(/^\uFEFF/, ''));
        if (!content.length) return ok(`(Empty file: ${path})`);
        if (offset > content.length) return error(`Error: offset ${offset} is beyond end of file (${content.length} lines)`);
        const selected: string[] = []; let size = 0, lineTruncated = false;
        for (let index = offset - 1; index < Math.min(content.length, offset - 1 + limit); index++) {
          signal.throwIfAborted(); const line = `${index + 1}| ${content[index]}`;
          if (size + [...line].length + (selected.length ? 1 : 0) > 128000) {
            if (!selected.length) { selected.push([...line].slice(0, 128000).join('')); lineTruncated = true; }
            break;
          }
          selected.push(line); size += [...line].length + (selected.length > 1 ? 1 : 0);
        }
        const end = offset - 1 + selected.length;
        return ok(selected.join('\n') + (lineTruncated ? `\n\n(Line ${offset} truncated; its remaining characters are not shown. Use exec with a targeted command to inspect the omitted content.)` : '') + (end < content.length ? `\n\n(Showing lines ${offset}-${end} of ${content.length}. Use offset=${end + 1} to continue.)` : `\n\n(End of file — ${content.length} lines total)`));
      },
    },
    {
      name: 'write_file', description: 'Create or replace a UTF-8 text file, creating parent directories.',
      parameters: schema({ path: { ...string, minLength: 1 }, content: string }, ['path', 'content']),
      async execute(args, signal) {
        const target = await files.editTarget(args.path as string), content = args.content as string;
        await target.write(content, { createParents: true, signal });
        return ok(`Successfully wrote ${[...content].length} characters to ${target.path}`);
      },
    },
    {
      name: 'edit_file', description: 'Replace exact UTF-8 text in one file. Use occurrence, line_hint or replace_all to select repeated matches.',
      parameters: schema({ path: { ...string, minLength: 1 }, old_text: string, new_text: string, replace_all: boolean, occurrence: positive, line_hint: positive, expected_replacements: positive }, ['path', 'old_text', 'new_text']),
      async execute(args, signal) {
        const target = await files.editTarget(args.path as string), exists = await target.exists();
        const oldText = (args.old_text as string).replaceAll('\r\n', '\n'), newText = (args.new_text as string).replaceAll('\r\n', '\n');
        if (exists && oldText === newText) return error('Error: new_text must be different from old_text.');
        if (!exists && oldText) return error(`Error: File not found: ${args.path}`);
        const raw = exists ? await target.readBytes({ maxBytes: 1024 * 1024 * 1024, signal }) : Buffer.alloc(0);
        const original = text(raw), content = original.replaceAll('\r\n', '\n');
        if (!oldText) {
          if (content.trim()) return error(`Error: Cannot create file — ${args.path} already exists and is not empty.`);
          await target.write(args.new_text as string, { createParents: true, signal }); return ok(`Patch applied:\n- ${exists ? 'update' : 'add'} ${args.path}`);
        }
        const matches: { start: number; end: number; line: number; lastLine: number }[] = [];
        for (let index = 0; (index = content.indexOf(oldText, index)) >= 0; index += oldText.length) {
          const line = content.slice(0, index).split('\n').length;
          matches.push({ start: index, end: index + oldText.length, line, lastLine: line + (oldText.endsWith('\n') ? oldText.slice(0, -1) : oldText).split('\n').length - 1 });
        }
        if (!matches.length) return error(`Error: old_text not found in ${args.path}. Re-read the file and provide exact text.`);
        if ([Boolean(args.replace_all), args.occurrence !== undefined, args.line_hint !== undefined].filter(Boolean).length > 1) return error('Error: occurrence, line_hint, and replace_all=true are mutually exclusive.');
        if (matches.length > 1 && !args.replace_all && args.occurrence === undefined && args.line_hint === undefined) return ok(`Warning: old_text appears ${matches.length} times at ${matches.slice(0, 3).map(match => `line ${match.line}`).join(', ')}${matches.length > 3 ? ', ...' : ''}. Provide more context, set occurrence to choose one match, or set replace_all=true.`);
        const selected = args.replace_all ? matches : args.occurrence !== undefined ? matches.slice((args.occurrence as number) - 1, args.occurrence as number) : args.line_hint !== undefined ? matches.filter(match => match.line <= (args.line_hint as number) && match.lastLine >= (args.line_hint as number)) : matches.slice(0, 1);
        if (!selected.length || (!args.replace_all && selected.length !== 1)) return error('Error: selection does not identify one text match.');
        if (args.expected_replacements !== undefined && selected.length !== args.expected_replacements) return error(`Error: expected ${args.expected_replacements} replacements but would make ${selected.length}.`);
        let result = content;
        for (const match of [...selected].reverse()) {
          let end = match.end;
          if (!newText && (!match.start || content[match.start - 1] === '\n') && !oldText.endsWith('\n') && content[end] === '\n') end++;
          const replacement = ['.md', '.mdx', '.markdown'].includes(extname(target.path).toLowerCase()) ? newText : newText.split('\n').map((line, index, all) => index === all.length - 1 && content.slice(match.end).split('\n')[0].trim() ? line : line.trimEnd()).join('\n');
          result = result.slice(0, match.start) + replacement + result.slice(end);
        }
        await target.write(original.includes('\r\n') ? result.replaceAll('\n', '\r\n') : result, { signal });
        return ok(`Patch applied:\n- update ${args.path}`);
      },
    },
    {
      name: 'list_dir', description: 'List workspace directory contents, skipping common noise directories.', concurrencySafe: true,
      parameters: schema({ path: string, recursive: boolean, max_entries: { ...positive, maximum: 100000 } }, ['path']),
      async execute(args, signal) {
        const cap = (args.max_entries as number | undefined) ?? 200, recursive = Boolean(args.recursive);
        const result = await files.listDirectory(args.path as string, { recursive, ignored, limit: cap, signal });
        if (!result.total) return ok(`Directory ${args.path} is empty`);
        return ok(result.entries.map(entry => recursive ? entry.path + (entry.isDirectory ? '/' : '') : `${entry.isDirectory ? '📁' : '📄'} ${basename(entry.path)}`).join('\n') + (result.total > cap ? `\n\n(truncated, showing first ${cap} of ${result.total} entries)` : ''));
      },
    },
    {
      name: 'find_files', description: 'Find files by a relative path glob in the workspace. Results are bounded and sorted by path.', concurrencySafe: true,
      parameters: schema({ path: string, glob: string, include_dirs: boolean, head_limit: { ...positive, maximum: 10000 } }, []),
      async execute(args, signal) {
        const result = await files.listDirectory((args.path as string | undefined) ?? '.', { recursive: true, ignored, limit: 100000, maxPaths: 100000, signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) });
        if (result.total > 100000) return error('Error: search path budget exceeded');
        const pattern = (args.glob as string | undefined) ?? '**/*';
        const selected = result.entries.filter(entry => (args.include_dirs || !entry.isDirectory) && (matchesGlob(entry.path, pattern) || matchesGlob(basename(entry.path), pattern)));
        return ok(selected.slice(0, (args.head_limit as number | undefined) ?? 200).map(entry => entry.path + (entry.isDirectory ? '/' : '')).join('\n') || 'No matching files found.');
      },
    },
    {
      name: 'grep', description: 'Search literal text in UTF-8 workspace files; binary and oversized files are skipped.', concurrencySafe: true,
      parameters: schema({ path: string, pattern: string, case_insensitive: boolean, glob: string, head_limit: { ...positive, maximum: 10000 } }, ['pattern']),
      async execute(args, signal) {
        const tree = await files.searchTree((args.path as string | undefined) ?? '.'), cap = (args.head_limit as number | undefined) ?? 250;
        const entries = tree.isDirectory ? (await files.listDirectory((args.path as string | undefined) ?? '.', { recursive: true, ignored, limit: 100000, maxPaths: 100000, signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) })).entries.filter(entry => !entry.isDirectory).map(entry => entry.path) : [basename(tree.root)];
        let outputChars = 0;
        const results: string[] = [], query = args.case_insensitive ? (args.pattern as string).toLowerCase() : args.pattern as string;
        if (entries.length >= 100000) return error('Error: search path budget exceeded');
        await tree.withBytesReader(async read => {
          for (const entry of entries) {
            signal.throwIfAborted();
            if (args.glob && !matchesGlob(entry, args.glob as string) && !matchesGlob(basename(entry), args.glob as string)) continue;
            const source = await read(tree.isDirectory ? join(tree.root, entry) : tree.root, 1024 * 1024);
            if (!source?.data) continue;
            let content: string; try { content = text(source.data); } catch { continue; }
            for (const [index, line] of lines(content).entries()) if ((args.case_insensitive ? line.toLowerCase() : line).includes(query)) {
              const result = `${entry}:${index + 1}:${line}`;
              if (outputChars + result.length > 128000) { if (!results.length) results.push(result.slice(0, 128000)); return; }
              results.push(result); outputChars += result.length + 1; if (results.length >= cap) return;
            }
          }
        }, { signal });
        return ok(results.join('\n') || 'No matches found.');
      },
    },
  ];
  for (const tool of tools) if (['write_file', 'edit_file', 'apply_patch'].includes(tool.name)) { tool.fileEditWorkspace = () => files.displayWorkspace(); tool.fileEditTargets = async (args, signal) => { const paths = tool.name === 'apply_patch' ? (args.edits as ConfigObject[]).map(edit => edit.path) : [args.path], targets = []; for (const path of paths) { signal.throwIfAborted(); if (typeof path !== 'string' || !path.trim()) continue; try { targets.push(await files.editTarget(path)); } catch { signal.throwIfAborted(); } } return targets; }; }
  return tools;
}
