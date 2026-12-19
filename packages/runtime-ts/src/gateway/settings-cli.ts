import { constants } from 'node:fs';
import { lstat, open, access, stat, realpath } from 'node:fs/promises';
import { join, delimiter, isAbsolute } from 'node:path';
import type { Configuration, ConfigObject } from '../config/index.ts';
import { object } from '../config/decoder.ts';
import { GatewayReadError } from './reads.ts';
import { stripPythonWhitespace } from '../agent/skills.ts';
import metadata from './settings-cli-brands.json' with { type: 'json' };
const unsupported = () => new GatewayReadError(501, 'CLI app read requires an unimplemented integration owner');
async function exists(path: string): Promise<boolean> { try { await lstat(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; } }
async function safeFile(root: string, parts: readonly string[]): Promise<boolean> {
  let path = root;
  for (const [index, part] of parts.entries()) { path = join(path, part); let info; try { info = await lstat(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; } if (info.isSymbolicLink()) throw unsupported(); if (index === parts.length - 1) return info.isFile(); if (!info.isDirectory()) return false; }
  return false;
}
async function readSaved(config: Configuration, filename: string): Promise<ConfigObject | undefined> {
  const directory = join(config.runtimeDataDir, 'cli-apps');
  if (!await exists(directory)) return undefined;
  const info = await lstat(directory); if (!info.isDirectory() || info.isSymbolicLink()) throw unsupported();
  let file; try { file = await open(join(directory, filename), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; if ((error as NodeJS.ErrnoException).code === 'ELOOP') throw unsupported(); throw error; }
  try {
    if (process.platform !== 'linux' || await realpath(`/proc/self/fd/${file.fd}`) !== join(await realpath(config.runtimeDataDir), 'cli-apps', filename)) throw unsupported();
    const info = await file.stat(); if (!info.isFile() || info.size > 1024 * 1024) throw unsupported();
    const bytes = Buffer.alloc(1024 * 1024 + 1); let size = 0; while (size < bytes.length) { const read = await file.read(bytes, size, bytes.length - size, size); if (!read.bytesRead) break; size += read.bytesRead; } if (size > 1024 * 1024) throw unsupported();
    let raw: unknown; try { raw = JSON.parse(bytes.subarray(0, size).toString()); } catch { throw unsupported(); } if (!object(raw)) throw unsupported(); return raw;
  } finally { await file.close(); }
}
async function installed(config: Configuration): Promise<ConfigObject> { const raw = await readSaved(config, 'installed.json'); return raw ? object(raw.apps) ? raw.apps : raw : {}; }
async function cachedApps(config: Configuration): Promise<{ apps: Map<string, ConfigObject>; fresh: boolean; updated: string | null }> {
  const apps = new Map<string, ConfigObject>(); let rows = 0, fresh = true; const updated: string[] = [];
  for (const source of ['harness', 'public', 'extensions']) {
    const cache = await readSaved(config, source + '_registry_cache.json'); if (!cache) { fresh = false; continue; } if (!object(cache.data)) throw unsupported();
    const stamp = typeof cache._cached_at === 'number' || typeof cache._cached_at === 'string' ? Number(cache._cached_at) : 0; if (!Number.isFinite(stamp) || Date.now() / 1000 - stamp >= config.data.tools.cliApps.catalogTtlSeconds) fresh = false;
    if (object(cache.data.meta) && typeof cache.data.meta.updated === 'string') updated.push(cache.data.meta.updated);
    const clis = cache.data.clis ?? []; if (!Array.isArray(clis)) throw unsupported(); rows += clis.length; if (rows > 2000) throw new GatewayReadError(413, 'CLI catalog read exceeds entry limit');
    for (const row of clis) { if (!object(row) || !row.name) continue; if (typeof row.name !== 'string') throw unsupported(); const key = row.name.toLowerCase(); const previous = apps.get(key), previousSource = previous?._source; apps.set(key, { ...previous, ...row, _source: typeof previousSource === 'string' && previousSource !== source ? previousSource + '+' + source : source }); }
  }
  return { apps, fresh, updated: updated.length ? updated.sort(compareNames).at(-1)! : null };
}
function compareNames(a: string, b: string): number { const left = [...a], right = [...b]; for (let index = 0; index < Math.min(left.length, right.length); index++) { const difference = left[index].codePointAt(0)! - right[index].codePointAt(0)!; if (difference) return difference; } return left.length - right.length; }
function brand(name: string, entry: ConfigObject): [string | null, string | null] {
  const declared = stripPythonWhitespace(String(entry.logo_url || '')); if (declared.startsWith('https://') || declared.startsWith('/')) return [declared, stripPythonWhitespace(String(entry.brand_color || '')) || null];
  const aliases: Readonly<Record<string, string>> = metadata.aliases, brands: Readonly<Record<string, readonly string[]>> = metadata.brands, domains: Readonly<Record<string, readonly string[]>> = metadata.domains, seen = new Set<string>();
  for (const value of [name, String(entry.display_name || name), String(entry.entry_point || '').replace(/^cli-anything-/, '')]) {
    let key = value.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replaceAll('_', '-').replace(/^-+|-+$/g, '');
    while (key && !seen.has(key)) { seen.add(key); const lookup = Object.hasOwn(aliases, key) ? aliases[key] : key; if (Object.hasOwn(brands, lookup)) { const [slug, color] = brands[lookup]; return [`https://cdn.simpleicons.org/${slug}/${color.replace(/^#/, '')}`, color]; } if (Object.hasOwn(domains, lookup)) { const [domain, color] = domains[lookup]; return [`https://www.google.com/s2/favicons?domain=${domain}&sz=64`, color]; } const parts = key.split('-'); if (parts.length <= 1 || !metadata.trailing_words.includes(parts.at(-1)!)) break; key = parts.slice(0, -1).join('-'); }
  }
  return [null, null];
}
async function available(entry: string, environment: Readonly<Record<string, string | undefined>>): Promise<boolean> {
  if (!entry) return false; if (!/^[a-zA-Z0-9._+-]+$/.test(entry)) throw unsupported();
  const search = environment.PATH; if (!search || search.split(delimiter).some(directory => !directory || !isAbsolute(directory))) throw unsupported();
  for (const directory of search.split(delimiter)) { const path = join(directory, entry); try { await access(path, constants.X_OK); if ((await stat(path)).isFile()) return true; } catch (error) { if (!['ENOENT', 'EACCES', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; } }
  return false;
}
/** Saved installation records only: never installs or executes an app. */
export async function settingsCliApps(config: Configuration, query: URLSearchParams, environment: Readonly<Record<string, string | undefined>>): Promise<ConfigObject> {
  const installedOnly = ['1', 'true', 'yes'].includes((query.get('installed_only') ?? '').toLowerCase());
  const records = await installed(config), catalog = await cachedApps(config), cached = catalog.apps, names = Object.keys(records).sort(compareNames); if (names.length > 256) throw new GatewayReadError(413, 'CLI app read exceeds configured entry limit');
  if (!installedOnly && !catalog.fresh) throw new GatewayReadError(501, 'CLI catalog refresh is not implemented');
  const installedView = installedOnly || cached.size === 0 && names.length > 0, entries: [string, ConfigObject, boolean][] = [];
  if (installedView) for (const name of names) { const record = records[name]; if (!object(record)) throw unsupported(); const template = cached.get(name.toLowerCase()) ?? {}, entry: ConfigObject = { ...record }; for (const key of ['display_name', 'category', 'description', 'requires', 'logo_url', 'brand_color']) if (template[key]) entry[key] = template[key]; entries.push([name, entry, true]); }
  else for (const value of cached.values()) { if (typeof value.name !== 'string') throw unsupported(); const manager = String(value.package_manager || '').toLowerCase(), requested = String(value.install_strategy || '').toLowerCase(); let strategy: string; if (manager === 'bundled' || requested === 'bundled') strategy = 'bundled'; else if (['npm', 'brew', 'uv', 'pip'].includes(manager)) strategy = manager; else if (value.npm_package) strategy = 'npm'; else { if (value.install_cmd) throw unsupported(); strategy = 'unsupported'; } entries.push([value.name, { ...value, strategy, source: value._source || 'harness' }, Object.hasOwn(records, value.name)]); }
  const rows: ConfigObject[] = [];
  for (const [name, entry, isInstalled] of entries) {
    const declaredStrategy = String(entry.strategy || 'bundled').toLowerCase(); if (declaredStrategy === 'pip') throw unsupported(); const strategy = ['bundled', 'npm', 'brew', 'uv'].includes(declaredStrategy) ? declaredStrategy : 'unsupported', strategySupported = strategy !== 'unsupported', supported = strategySupported && (installedView || !['|', '&&', '||', ';', '$(', '`', '>', '<'].some(value => String(entry.install_cmd || '').includes(value)));
    if (!installedView && ['brew', 'uv'].includes(strategy) && entry.uninstall_cmd) throw unsupported();
    for (const value of [name, ...['display_name', 'category', 'description', 'requires', 'source', 'entry_point', 'logo_url', 'brand_color', ...(!installedView ? ['version', 'npm_package', 'install_cmd', 'uninstall_cmd'] : [])].map(key => entry[key])]) if (value !== undefined && value !== null && (typeof value !== 'string' || value.length > 4096)) throw unsupported();
    const display = String(entry.display_name || name), category = String(entry.category || (installedView ? 'installed' : 'uncategorized')), description = stripPythonWhitespace(String(entry.description || '').replace(/(?<![\p{L}\p{N}_])off[i\u0130\u0131]c[i\u0130\u0131]al[\s\u0085\u001c-\u001f]+/giu, '')), entryPoint = String(entry.entry_point || ''), source = String(entry.source || 'local'), skill = 'cli-app-' + (name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').replaceAll('_', '-') || 'app'), legacy = 'cli-app-' + (name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'app'), plugin = 'plugins/' + skill, canonical = [ 'plugins', skill, 'skills', skill, 'SKILL.md' ], canonicalPresent = await safeFile(config.workspacePath, canonical), legacyPresent = canonicalPresent ? false : await safeFile(config.workspacePath, ['skills', legacy, 'SKILL.md']), found = await available(entryPoint, environment), [logo, color] = brand(name, entry);
    const manifest: ConfigObject = { schema: 'agent-app.v1', id: name, display_name: display, ...(!installedView && entry.version ? { version: String(entry.version) } : {}), ...(description ? { description } : {}), category, source: source === 'extensions' ? 'nanobot-extension' : 'cli-anything:' + source, ...(logo ? { logo_url: logo } : {}), ...(color ? { brand_color: color } : {}), capabilities: [{ type: 'cli', ...(entryPoint ? { entry_point: entryPoint } : {}), ...(['npm', 'brew', 'uv'].includes(strategy) ? { package: { manager: strategy, ...(!installedView && strategy === 'npm' && stripPythonWhitespace(String(entry.npm_package || '')) ? { name: stripPythonWhitespace(String(entry.npm_package)) } : {}) } } : {}) }, { type: 'skill', path: `${plugin}/skills/${skill}/SKILL.md` }], install: { supported, strategy, managed_paths: [plugin], ...(entryPoint ? { verification: ['entry_point_available'] } : {}) }, remove: { supported: strategySupported, strategy, managed_paths: [plugin], verification: ['bundled', 'unsupported'].includes(strategy) ? ['nanobot_state_absent', 'managed_paths_absent'] : ['package_manager_ok', 'entry_point_absent', 'managed_paths_absent'] }, trust: { registry: source === 'extensions' ? 'nanobot-extension' : 'cli-anything', level: 'catalog', review_status: 'catalog_entry' } };
    rows.push({ name, display_name: display, category, description, requires: String(entry.requires || ''), source, entry_point: entryPoint, install_supported: supported, installed: isInstalled, available: found, status: isInstalled ? found ? 'installed' : 'missing' : !supported ? 'unsupported' : found ? 'available' : 'not_installed', logo_url: logo, brand_color: color, skill_installed: canonicalPresent || legacyPresent, manifest });
  }
  if (!installedView) rows.sort((a, b) => compareNames(String(a.category), String(b.category)) || compareNames(String(a.display_name).toLowerCase(), String(b.display_name).toLowerCase()));
  return { apps: rows, installed_count: rows.filter(row => row.installed === true).length, catalog_updated_at: installedView ? null : catalog.updated, ...(!installedOnly ? { catalog_refresh_pending: false } : {}) };
}
