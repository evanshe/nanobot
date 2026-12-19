import { mkdir, open } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { object } from '../config/decoder.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';
import { atomicPrivateWrite } from '../session/files.ts';
import type { SessionState } from '../session/state.ts';
import { GatewayReadError } from './reads.ts';
const maxBytes = 256 * 1024;
const clean = (value: Json | undefined, length = 512): string | null => typeof value === 'string' && value.trim() ? [...value.trim()].slice(0, length).join('') : null;
const entries = (value: Json | undefined): [string, Json][] => object(value) ? Object.entries(value).slice(0, 2000) : [];
const list = (value: Json | undefined, length = 512): string[] => [...new Set(Array.isArray(value) ? value.slice(0, 2000).map(item => clean(item, length)).filter((item): item is string => item !== null) : [])];
const truthy = (value: Json | undefined): boolean => Array.isArray(value) ? value.length > 0 : object(value) ? Object.keys(value).length > 0 : Boolean(value);
const titles = (value: Json | undefined): ConfigObject => Object.fromEntries(entries(value).flatMap(([key, value]) => { const k = clean(key), v = clean(value, 160); return k && v ? [[k, v]] : []; }));
export function normalizeSidebar(raw: ConfigObject): ConfigObject {
  const tabs: ConfigObject = {}, claimed = new Set<string>();
  const workbench = object(raw.workbench) ? raw.workbench : {};
  if (workbench.version === 1) for (const [rawKey, value] of entries(workbench.tabs)) {
    const key = clean(rawKey); if (!key || !object(value)) continue;
    const panes = list(value.paneKeys).filter(pane => !claimed.has(pane)).slice(0, 4), explicit = value.explicit === true;
    if (!panes.length || !explicit && panes.length === 1) continue;
    const requested = list(value.layoutPaneKeys).filter(pane => panes.includes(pane));
    for (const pane of panes) claimed.add(pane);
    const layout = typeof value.layout === 'string' && ['columns', 'rows', 'grid', 'bsp', 'main-stack'].includes(value.layout) ? value.layout : 'columns';
    const ratios = Array.isArray(value.splitRatios) ? value.splitRatios.slice(0, 3).filter((ratio): ratio is number => typeof ratio === 'number' && Number.isFinite(ratio)).map(ratio => Math.round(Math.max(0.05, Math.min(0.95, ratio)) * 10000) / 10000) : [];
    tabs[key] = { explicit, title: clean(value.title, 160), paneKeys: panes, layoutPaneKeys: [...requested, ...panes.filter(pane => !requested.includes(pane))], layout, splitRatios: ratios };
  }
  const view = object(raw.view) ? raw.view : {};
  return { schema_version: 1, pinned_keys: list(raw.pinned_keys), session_order: list(raw.session_order), title_overrides: titles(raw.title_overrides), project_name_overrides: titles(raw.project_name_overrides), tags_by_key: Object.fromEntries(entries(raw.tags_by_key).flatMap(([key, value]) => { const k = clean(key), tags = list(value, 40).slice(0, 12); return k && tags.length ? [[k, tags]] : []; })), collapsed_groups: Object.fromEntries(entries(raw.collapsed_groups).flatMap(([key, value]) => { const k = clean(key); return k ? [[k, truthy(value)]] : []; })), workbench: { version: 1, tabs }, view: { density: ['comfortable', 'compact'].includes(String(view.density)) ? view.density : 'comfortable', show_archived: truthy(view.show_archived), sort: ['updated_desc', 'created_desc', 'title_asc', 'manual'].includes(String(view.sort)) ? view.sort : 'updated_desc' }, updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : null };
}
/** Config-scoped preferences and SQLite archives share one ordered async owner. */
export class GatewaySidebarState {
  readonly #path: string; readonly #state: SessionState; #tail: Promise<unknown> = Promise.resolve();
  constructor(path: string, state: SessionState) { this.#path = path; this.#state = state; }
  #serial<T>(operation: () => Promise<T>): Promise<T> { const task = this.#tail.catch(() => {}).then(operation); this.#tail = task; return task; }
  async #raw(tolerate = false): Promise<ConfigObject | null> {
    let file; try { file = await open(this.#path, 'r'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    try {
      const buffer = Buffer.alloc(maxBytes + 1); let bytesRead = 0;
      while (bytesRead < buffer.length) { const result = await file.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead); if (!result.bytesRead) break; bytesRead += result.bytesRead; }
      if (bytesRead > maxBytes) throw new GatewayReadError(400, 'sidebar state is too large');
      const value: unknown = JSON.parse(buffer.subarray(0, bytesRead).toString()); if (!object(value)) throw new GatewayReadError(400, 'sidebar state must be an object'); return value;
    } catch (error) { if (tolerate) return null; throw error; } finally { await file.close(); }
  }
  async #persist(state: ConfigObject): Promise<ConfigObject> {
    const updated = { ...state, updated_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z') }, encoded = JSON.stringify(updated, null, 2) + '\n';
    if (Buffer.byteLength(encoded) > maxBytes) throw new GatewayReadError(400, 'sidebar state is too large');
    await mkdir(dirname(this.#path), { recursive: true }); await atomicPrivateWrite(this.#path, encoded); return updated;
  }
  async #import(raw: ConfigObject | null): Promise<void> {
    if (await this.#state.archivesImported()) return;
    await this.#state.importArchives(list(raw?.archived_keys));
    if (raw && Object.hasOwn(raw, 'archived_keys')) await this.#persist(normalizeSidebar(raw));
  }
  read(): Promise<ConfigObject> { return this.#serial(async () => { const raw = await this.#raw(await this.#state.archivesImported()); await this.#import(raw); return { ...normalizeSidebar(await this.#raw(true) ?? {}), archived_keys: await this.#state.archivedKeys() }; }); }
  write(raw: ConfigObject): Promise<ConfigObject> { return this.#serial(async () => {
    const existing = await this.#raw(await this.#state.archivesImported()); await this.#import(existing);
    const normalized = normalizeSidebar(raw), previous = await this.#raw(true); normalized.updated_at = typeof previous?.updated_at === 'string' ? previous.updated_at : null;
    const preferences = previous && isDeepStrictEqual(previous, normalized) ? normalized : await this.#persist(normalized);
    let archived = await this.#state.archivedKeys();
    if (Object.hasOwn(raw, 'archived_keys')) { const target = list(raw.archived_keys); if (!isDeepStrictEqual([...target].sort(), [...archived].sort())) archived = await this.#state.setArchivedKeys(target); }
    return { ...preferences, archived_keys: archived };
  }); }
  async drain(): Promise<void> { await Promise.allSettled([this.#tail]); }
}
