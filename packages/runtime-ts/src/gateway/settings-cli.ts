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
async function cachedApps(config: Configuration): Promise<Map<string, ConfigObject>> {
  const apps = new Map<string, ConfigObject>(); let rows = 0;
  for (const source of ['harness', 'public', 'extensions']) {
    const cache = await readSaved(config, source + '_registry_cache.json'); if (!cache) continue; if (!object(cache.data)) throw unsupported();
    const clis = cache.data.clis ?? []; if (!Array.isArray(clis)) throw unsupported(); rows += clis.length; if (rows > 2000) throw new GatewayReadError(413, 'CLI catalog read exceeds entry limit');
    for (const row of clis) { if (!object(row) || !row.name) continue; if (typeof row.name !== 'string') throw unsupported(); const key = row.name.toLowerCase(); apps.set(key, { ...apps.get(key), ...row }); }
  }
  return apps;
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
  if (!['1', 'true', 'yes'].includes((query.get('installed_only') ?? '').toLowerCase())) throw unsupported();
  const records = await installed(config), cached = await cachedApps(config), names = Object.keys(records).sort(compareNames); if (names.length > 256) throw new GatewayReadError(413, 'CLI app read exceeds configured entry limit');
  const rows: ConfigObject[] = [];
  for (const name of names) {
    const record = records[name]; if (!object(record)) throw unsupported(); const template = cached.get(name.toLowerCase()) ?? {};
    const entry: ConfigObject = { ...record }; for (const key of ['display_name', 'category', 'description', 'requires', 'logo_url', 'brand_color']) if (template[key]) entry[key] = template[key];
    const declaredStrategy = String(entry.strategy || 'bundled').toLowerCase(); if (declaredStrategy === 'pip') throw unsupported(); const strategy = ['bundled', 'npm', 'brew', 'uv'].includes(declaredStrategy) ? declaredStrategy : 'unsupported', supported = strategy !== 'unsupported';
    for (const value of [name, ...['display_name', 'category', 'description', 'requires', 'source', 'entry_point', 'logo_url', 'brand_color'].map(key => entry[key])]) if (value !== undefined && value !== null && (typeof value !== 'string' || value.length > 4096)) throw unsupported();
    const display = String(entry.display_name || name), category = String(entry.category || 'installed'), description = stripPythonWhitespace(String(entry.description || '').replace(/(?<![\p{L}\p{N}_])off[i\u0130\u0131]c[i\u0130\u0131]al[\s\u0085\u001c-\u001f]+/giu, '')), entryPoint = String(entry.entry_point || ''), source = String(entry.source || 'local'), skill = 'cli-app-' + (name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').replaceAll('_', '-') || 'app'), legacy = 'cli-app-' + (name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'app'), plugin = 'plugins/' + skill, canonical = [ 'plugins', skill, 'skills', skill, 'SKILL.md' ], canonicalPresent = await safeFile(config.workspacePath, canonical), legacyPresent = canonicalPresent ? false : await safeFile(config.workspacePath, ['skills', legacy, 'SKILL.md']), found = await available(entryPoint, environment), [logo, color] = brand(name, entry);
    const manifest: ConfigObject = { schema: 'agent-app.v1', id: name, display_name: display, ...(description ? { description } : {}), category, source: source === 'extensions' ? 'nanobot-extension' : 'cli-anything:' + source, ...(logo ? { logo_url: logo } : {}), ...(color ? { brand_color: color } : {}), capabilities: [{ type: 'cli', ...(entryPoint ? { entry_point: entryPoint } : {}), ...(['npm', 'brew', 'uv'].includes(strategy) ? { package: { manager: strategy } } : {}) }, { type: 'skill', path: `${plugin}/skills/${skill}/SKILL.md` }], install: { supported, strategy, managed_paths: [plugin], ...(entryPoint ? { verification: ['entry_point_available'] } : {}) }, remove: { supported, strategy, managed_paths: [plugin], verification: ['bundled', 'unsupported'].includes(strategy) ? ['nanobot_state_absent', 'managed_paths_absent'] : ['package_manager_ok', 'entry_point_absent', 'managed_paths_absent'] }, trust: { registry: source === 'extensions' ? 'nanobot-extension' : 'cli-anything', level: 'catalog', review_status: 'catalog_entry' } };
    rows.push({ name, display_name: display, category, description, requires: String(entry.requires || ''), source, entry_point: entryPoint, install_supported: supported, installed: true, available: found, status: found ? 'installed' : 'missing', logo_url: logo, brand_color: color, skill_installed: canonicalPresent || legacyPresent, manifest });
  }
  return { apps: rows, installed_count: rows.length, catalog_updated_at: null };
}
