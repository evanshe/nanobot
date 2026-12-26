import { isAbsolute, relative, sep } from 'node:path';
import type { ConfigObject } from '../config/decoder.ts';
import type { WritableFile, FileSnapshot } from './file-handles.ts';
import { stripPythonWhitespace } from '../python-text.ts';
import { fileTextDiff } from './file-diff.ts';
export type FileEditSource = { fileEditTargets?: (args: ConfigObject, signal: AbortSignal) => Promise<readonly WritableFile[]>; fileEditWorkspace?: () => Promise<string | null> };
export type FileEditTracker = { call: string; tool: string; target: WritableFile; display: string; before: FileSnapshot };
const payload = (tracker: FileEditTracker, phase: 'start' | 'end' | 'error', status: string, added = 0, deleted = 0, approximate = false): ConfigObject => ({ version: 1, call_id: tracker.call, tool: tracker.tool, path: tracker.display, absolute_path: tracker.target.path, phase, added, deleted, approximate, status });
/** Only authorized write capabilities can supply activity snapshots; raw arguments never open files here. */
export async function prepareFileEdits(source: FileEditSource, args: ConfigObject, call: string, tool: string, signal: AbortSignal): Promise<FileEditTracker[]> {
  if (!source.fileEditTargets) return []; const workspace = await source.fileEditWorkspace?.(), unique = new Map<string, WritableFile>(); for (const target of await source.fileEditTargets(args, signal)) unique.set(target.path, target); const trackers: FileEditTracker[] = [];
  for (const target of unique.values()) { signal.throwIfAborted(); const path = workspace ? relative(workspace, target.path) : target.path, display = workspace && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path) ? path.split(sep).join('/') : target.path; trackers.push({ call, tool, target, display, before: await target.snapshot(2 * 1024 * 1024) }); }
  signal.throwIfAborted(); return trackers;
}
export const startFileEdits = (trackers: readonly FileEditTracker[]): ConfigObject[] => trackers.map(tracker => payload(tracker, 'start', 'editing', 0, 0, true));
export const errorFileEdits = (trackers: readonly FileEditTracker[], error: string): ConfigObject[] => trackers.map(tracker => ({ ...payload(tracker, 'error', 'error'), ...(stripPythonWhitespace(error) ? { error: [...stripPythonWhitespace(error)].slice(0, 240).join('') } : {}) }));
export async function endFileEdits(trackers: readonly FileEditTracker[], signal: AbortSignal): Promise<ConfigObject[]> {
  const edits: ConfigObject[] = []; for (const tracker of trackers) { signal.throwIfAborted(); const after = await tracker.target.snapshot(2 * 1024 * 1024), text = tracker.before.text !== null && after.text !== null ? await fileTextDiff(tracker.before.text, after.text, tracker.display, signal) : null; edits.push({ ...payload(tracker, 'end', 'done', text?.added ?? 0, text?.deleted ?? 0), ...(!text ? { binary: true } : {}), ...(tracker.before.exists && !after.exists ? { operation: 'delete' } : !tracker.before.exists && after.exists ? { operation: 'create' } : {}), ...(text?.diff ? { diff: text.diff } : {}) }); } return edits;
}
