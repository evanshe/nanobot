import { OutboundNetworkPolicy } from '../security/network.ts';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { mkdir, lstat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { ScopedHttpClient } from '../execution/http.ts';
import { atomicPrivateWrite } from '../session/files.ts';
import { canonicalStoragePath } from '../session/location.ts';
import { GatewayConfiguration } from './configuration.ts';
import type { GatewayInstallation } from './installation.ts';
import { readInstanceBytes, readScopedLocalBytes } from './settings-local-json.ts';
import { GatewayReadError } from './reads.ts';
import { integer, releaseArtifact, releaseCatalogue, releaseFilenames, releaseJson, releaseManifest, validateCatalogueSuccessor } from './release-models.ts';
import type { ReleaseArtifact, ReleaseCatalogue, ReleasePointer } from './release-models.ts';
import { compareReleaseVersions, prereleaseVersion, pythonVersionMatches, releaseVersion } from './release-version.ts';
import contract from './release-contract.json' with { type: 'json' };
export type GatewayReleaseMetadataOptions = { allowedOrigins?: readonly string[]; channelRoot: string; testOrigin?: string };
export function validateReleaseMetadataOptions(options: GatewayReleaseMetadataOptions): void { if (typeof options.channelRoot !== 'string' || !isAbsolute(options.channelRoot)) throw new TypeError('an explicit read-only installation channel root is required'); if (options.testOrigin !== undefined) { const url = new URL(options.testOrigin); if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || url.pathname !== '/' || url.username || url.password || url.search || url.hash) throw new TypeError('release metadata fixtures require an explicit loopback origin'); } }
type Selection = { schema_version: 1; channel: 'stable' | 'preview'; revision: number };
type Cache = { catalogue: ReleaseCatalogue; etag: string | null };
function cacheRecord(raw: unknown): Cache { if (!object(raw) || Object.keys(raw).some(key => !['catalogue', 'etag'].includes(key))) throw new Error('invalid release cache'); const etag = raw.etag ?? null; if (etag !== null && (typeof etag !== 'string' || [...etag].length > 200 || /[\r\n]/.test(etag))) throw new Error('invalid release cache ETag'); return { catalogue: releaseCatalogue(raw.catalogue), etag }; }
type Target = { version: string; artifact: ReleaseArtifact };
class ReleaseMetadataError extends Error { readonly code: 'unavailable' | 'publishing' | 'unsupported' | 'withdrawn'; constructor(code: ReleaseMetadataError['code']) { super('release metadata is ' + code); this.code = code; } }
function approvedUrl(raw: string, hosts: readonly string[] = contract.metadata_hosts): URL { const url = new URL(raw); if (url.protocol !== 'https:' || !hosts.includes(url.hostname) || url.username || url.password || /\/\/[^/?#]*@/.test(raw) || url.port && url.port !== '443' || url.hash || raw.includes('#')) throw new Error('release metadata URL is not approved'); return url; }
/** Discovery only: exact metadata reads and cache guards, with no artifact download or installation API. */
export class GatewayReleaseMetadata {
  readonly #configuration: GatewayConfiguration; readonly #installation: GatewayInstallation; readonly #channelRoot: string; readonly #testOrigin?: string; readonly #http: ScopedHttpClient; readonly #active = new Set<Promise<ConfigObject>>(); readonly #closing = new AbortController(); #closed = false; #channelIdentity?: string;
  constructor(configuration: GatewayConfiguration, installation: GatewayInstallation, options: GatewayReleaseMetadataOptions, allowedCidrs: readonly string[] = []) {
    this.#http = new ScopedHttpClient(new OutboundNetworkPolicy({ allowedCidrs, allowedOrigins: options.allowedOrigins }));
    validateReleaseMetadataOptions(options); if (options.testOrigin !== undefined) this.#testOrigin = new URL(options.testOrigin).origin;
    this.#configuration = configuration; this.#installation = installation; this.#channelRoot = options.channelRoot;
  }
  async #selection(): Promise<Selection> {
    if (await canonicalStoragePath(this.#channelRoot) !== this.#channelRoot) throw new Error('installation channel root changed');
    try { const info = await lstat(this.#channelRoot, { bigint: true }), identity = `${info.dev}:${info.ino}`; if (!info.isDirectory() || info.isSymbolicLink() || this.#channelIdentity && this.#channelIdentity !== identity) throw new Error('installation channel root changed'); this.#channelIdentity = identity; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || this.#channelIdentity) throw error; }
    const bytes = await readScopedLocalBytes(this.#channelRoot, ['channel.json'], 4097); if (!bytes) return { schema_version: 1, channel: 'stable', revision: 0 }; const raw = releaseJson(bytes); if (!object(raw) || Object.keys(raw).some(key => !['schema_version', 'channel', 'revision'].includes(key)) || raw.schema_version !== undefined && raw.schema_version !== 1 && raw.schema_version !== true || raw.channel !== undefined && !['stable', 'preview'].includes(String(raw.channel)) || raw.revision !== undefined && (!integer(raw.revision) || raw.revision < 0)) throw new Error('invalid installation channel record'); return { schema_version: 1, channel: (raw.channel ?? 'stable') as Selection['channel'], revision: typeof raw.revision === 'number' ? raw.revision || 0 : 0 };
  }
  async #read(url: string, maximum: number, signal: AbortSignal, etag: string | null = null): Promise<{ bytes: Buffer | null; etag: string | null }> {
    let target = url;
    for (let hop = 0; hop < 4; hop++) {
      const original = approvedUrl(target), transport = this.#testOrigin ? this.#testOrigin + '/metadata/' + encodeURIComponent(original.href) : original.href;
      const response = await this.#http.get(transport, { signal, maxBytes: maximum, timeoutMs: 20_000, allowLoopback: this.#testOrigin !== undefined, followRedirects: false, skipBodyForStatus: [301, 302, 303, 307, 308, 304], headers: { 'User-Agent': 'nanobot-release-check', 'Accept-Encoding': 'identity', ...(etag ? { 'If-None-Match': etag } : {}) } });
      if ([301, 302, 303, 307, 308].includes(response.status)) { const location = response.headers.location; if (!location) throw new Error('release redirect has no destination'); target = new URL(location, original).href; etag = null; continue; }
      if (response.status === 304 && etag !== null) return { bytes: null, etag }; if (response.status < 200 || response.status >= 300) throw new Error('release metadata request failed'); const observed = response.headers.etag; return { bytes: response.body, etag: typeof observed === 'string' ? observed : null };
    }
    throw new Error('too many release metadata redirects');
  }
  #cache(): Promise<Cache | null> { return this.#configuration.run(async config => { const path = join(config.runtimeDataDir, 'release-metadata/catalogue.json'); await this.#configuration.authorizeStorage(path); const bytes = await readInstanceBytes(config, ['release-metadata', 'catalogue.json'], 512 * 1024); if (!bytes) return null; return cacheRecord(releaseJson(bytes)); }); }
  async #catalogue(signal: AbortSignal): Promise<ReleaseCatalogue> {
    const previous = await this.#cache(), response = await this.#read(contract.catalogue_url, 256 * 1024, signal, previous?.etag ?? null); if (response.bytes === null && !previous) throw new Error('release catalogue returned no data'); const candidate: Cache = response.bytes === null ? previous! : { catalogue: releaseCatalogue(releaseJson(response.bytes)), etag: response.etag };
    if (candidate.etag !== null && ([...candidate.etag].length > 200 || /[\r\n]/.test(candidate.etag))) throw new Error('invalid release catalogue ETag');
    await this.#configuration.run(async config => { signal.throwIfAborted(); const root = join(config.runtimeDataDir, 'release-metadata'), path = join(root, 'catalogue.json'); await this.#configuration.authorizeStorage(path); const bytes = await readInstanceBytes(config, ['release-metadata', 'catalogue.json'], 512 * 1024); if (bytes) { validateCatalogueSuccessor(candidate.catalogue, cacheRecord(releaseJson(bytes)).catalogue); } await mkdir(root, { recursive: true, mode: 0o700 }); await this.#configuration.authorizeStorage(path); await atomicPrivateWrite(path, JSON.stringify(candidate) + '\n'); signal.throwIfAborted(); }); return candidate.catalogue;
  }
  #wheel(artifacts: readonly ReleaseArtifact[], requires: string): ReleaseArtifact {
    if (!pythonVersionMatches(this.#installation.python_version, requires)) throw new ReleaseMetadataError('unsupported');
    for (const tag of this.#installation.supported_tags) { const artifact = artifacts.find(item => item.filename.endsWith('-' + tag + '.whl')); if (artifact) return artifact; } throw new ReleaseMetadataError('unsupported');
  }
  async #stable(signal: AbortSignal, requested?: string): Promise<Target> {
    const response = await this.#read(contract.pypi_url + (requested ? '/' + releaseVersion(requested) : '') + '/json', 4 * 1024 * 1024, signal), raw = releaseJson(response.bytes!);
    if (!object(raw) || !object(raw.info) || typeof raw.info.name !== 'string' || typeof raw.info.requires_python !== 'string' || !Array.isArray(raw.urls) || !raw.urls.length || raw.urls.length > 100) throw new Error('invalid stable release metadata'); const version = releaseVersion(raw.info.version); if (raw.info.name.toLowerCase().replace(/[-_.]+/g, '-') !== 'nanobot-ai' || prereleaseVersion(version) || requested && version !== requested) throw new Error('stable release identity differs');
    const files = raw.urls.map(file => { if (!object(file) || typeof file.filename !== 'string' || !integer(file.size) || file.size <= 0 || file.size > 2 * 1024 ** 3 || typeof file.url !== 'string' || !object(file.digests) || Object.values(file.digests).some(value => typeof value !== 'string') || typeof file.yanked !== 'boolean' || file.requires_python !== undefined && file.requires_python !== null && typeof file.requires_python !== 'string') throw new Error('invalid stable release file'); return file; }); const required = new Set([...releaseFilenames(version)].filter(name => name.endsWith('.whl') || name.endsWith('.tar.gz'))); if (files.length !== required.size || new Set(files.map(file => file.filename)).size !== required.size || !files.every(file => required.has(String(file.filename)))) throw new ReleaseMetadataError('publishing'); if (files.some(file => file.yanked)) throw new ReleaseMetadataError('withdrawn'); if (!pythonVersionMatches(this.#installation.python_version, raw.info.requires_python)) throw new ReleaseMetadataError('unsupported');
    for (const tag of this.#installation.supported_tags) for (const file of files) { if (!String(file.filename).endsWith('-' + tag + '.whl')) continue; if (file.requires_python && !pythonVersionMatches(this.#installation.python_version, String(file.requires_python))) continue; const artifact = releaseArtifact({ filename: file.filename, size: file.size, sha256: (file.digests as ConfigObject).sha256 }), url = approvedUrl(String(file.url), ['files.pythonhosted.org']); if (decodeURIComponent(url.pathname.split('/').at(-1)!) !== artifact.filename) throw new Error('stable wheel URL differs'); return { version, artifact }; } throw new ReleaseMetadataError('unsupported');
  }
  async #fromPointer(pointer: ReleasePointer, signal: AbortSignal): Promise<Target> {
    const response = await this.#read(`${contract.release_download}/v${pointer.version}/release-manifest.json`, 64 * 1024, signal); if (createHash('sha256').update(response.bytes!).digest('hex') !== pointer.manifest_sha256) throw new Error('release manifest digest differs'); const manifest = releaseManifest(releaseJson(response.bytes!)); if (manifest.version !== pointer.version || manifest.candidate_commit !== pointer.candidate_commit) throw new Error('release manifest identity differs'); const artifact = this.#wheel(manifest.artifacts, manifest.requires_python); if (!prereleaseVersion(manifest.version)) { const stable = await this.#stable(signal, manifest.version); if (!isDeepStrictEqual(stable.artifact, artifact)) throw new Error('GitHub and PyPI artifacts differ'); } return { version: manifest.version, artifact };
  }
  async #discover(selection: Selection, signal: AbortSignal): Promise<{ target: Target | null; withdrawn: boolean }> {
    const current = this.#installation.version; if (selection.channel === 'stable' && !prereleaseVersion(current)) return { target: await this.#stable(signal), withdrawn: false }; let catalogue: ReleaseCatalogue;
    try { catalogue = await this.#catalogue(signal); } catch (error) { signal.throwIfAborted(); if (selection.channel !== 'stable') throw error; const target = await this.#stable(signal); if (compareReleaseVersions(target.version, current) <= 0) throw error; return { target, withdrawn: false }; }
    const withdrawn = Object.hasOwn(catalogue.withdrawn, current);
    try { if (selection.channel === 'stable') return { target: await this.#stable(signal), withdrawn }; const pointers = [catalogue.stable, catalogue.preview].filter((pointer): pointer is ReleasePointer => pointer !== null && !Object.hasOwn(catalogue.withdrawn, pointer.version)).sort((a, b) => compareReleaseVersions(a.version, b.version)); return { target: pointers.length ? await this.#fromPointer(pointers.at(-1)!, signal) : null, withdrawn }; } catch (error) { signal.throwIfAborted(); if (withdrawn) return { target: null, withdrawn: true }; throw error; }
  }
  check(query: URLSearchParams, signal?: AbortSignal): Promise<ConfigObject> { if (this.#closed) throw new Error('release metadata is closed'); const task = this.#check(new URLSearchParams(query), AbortSignal.any([this.#closing.signal, ...(signal ? [signal] : [])])); this.#active.add(task); void task.then(() => this.#active.delete(task), () => this.#active.delete(task)); return task; }
  async #check(query: URLSearchParams, signal: AbortSignal): Promise<ConfigObject> {
    let selection: Selection; try { selection = await this.#selection(); } catch { throw new GatewayReadError(500, 'version check failed'); } signal.throwIfAborted(); const status: ConfigObject = { channel: selection.channel, revision: selection.revision, currentVersion: this.#installation.version, state: 'unavailable' }, result: ConfigObject = { updateAvailable: null, releaseStatus: status };
    try { const { target, withdrawn } = await this.#discover(selection, signal); if (target && compareReleaseVersions(target.version, this.#installation.version) > 0) { result.updateAvailable = { currentVersion: this.#installation.version, latestVersion: target.version, releaseUrl: `https://github.com/HKUDS/nanobot/releases/tag/v${target.version}` }; status.state = 'available'; } else if (target) status.state = selection.channel === 'stable' && prereleaseVersion(this.#installation.version) ? 'waiting_stable' : compareReleaseVersions(this.#installation.version, target.version) > 0 ? 'ahead' : 'current'; if (withdrawn) status.state = 'withdrawn'; } catch (error) { signal.throwIfAborted(); status.state = error instanceof ReleaseMetadataError && error.code !== 'withdrawn' ? error.code : 'unavailable'; }
    signal.throwIfAborted(); try { if (!isDeepStrictEqual(await this.#selection(), selection)) throw new Error('installation channel changed'); } catch { throw new GatewayReadError(500, 'version check failed'); }
    if (query.get('channel_status') === '1') return { ...result, can_change_channel: false, installation_method: this.#installation.installation_method }; if (!['available', 'current', 'ahead'].includes(String(status.state))) throw new GatewayReadError(409, "No verified update result is available. Open this gateway's current WebUI to check its release channel."); return { updateAvailable: result.updateAvailable };
  }
  async close(): Promise<void> { this.#closed = true; this.#closing.abort(new Error('release metadata closed')); this.#http.close(); await Promise.allSettled([...this.#active]); }
}
