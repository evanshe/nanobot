import { isDeepStrictEqual, toUSVString } from 'node:util';
import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { compareReleaseVersions, prereleaseVersion, releaseVersion, pythonVersionMatches } from './release-version.ts';
import { stripPythonWhitespace } from '../python-text.ts';
import contract from './release-contract.json' with { type: 'json' };
export type ReleaseArtifact = { filename: string; size: number; sha256: string };
export type ReleasePointer = { version: string; candidate_commit: string; manifest_sha256: string };
export type ReleaseCatalogue = { schema_version: 1; generation: number; stable: ReleasePointer | null; preview: ReleasePointer | null; withdrawn: Record<string, string> };
export type ReleaseManifest = { schema_version: 1; version: string; source_commit: string; candidate_commit: string; requires_python: string; artifacts: ReleaseArtifact[] };
export const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);
const keys = (raw: ConfigObject, allowed: readonly string[]) => { if (Object.keys(raw).some(key => !allowed.includes(key))) throw new Error('unexpected release record field'); };
const schema = (value: unknown) => { if (value !== undefined && value !== 1 && value !== true) throw new Error('invalid release schema'); };
export const commitIdentity = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
export const shaIdentity = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
/** Preserve strict integer-token validation despite JavaScript's unified number representation. */
export function releaseJson(bytes: Uint8Array): unknown { return JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes), function(key: string, value: unknown, context?: { source?: string }) { if (typeof value === 'string' && toUSVString(value) !== value) throw new Error('invalid Unicode in release metadata'); if (['size', 'revision', 'generation'].includes(key) && typeof value === 'number' && context?.source && !/^-?\d+$/.test(context.source)) return { invalid_integer_token: context.source }; return value; }); }
export function releaseFilenames(version: string): Set<string> {
  releaseVersion(version); const result = new Set(Object.values(contract.platforms).map(platform => `nanobot_ai-${version}-py3-none-${platform}.whl`)); result.add(`nanobot_ai-${version}.tar.gz`);
  for (const platform of Object.keys(contract.platforms)) { const name = 'nanobot-tui-' + platform + (platform.startsWith('win32-') ? '.exe' : '') + '.zip'; result.add(name); result.add(name + '.sha256'); } return result;
}
export function releaseArtifact(raw: unknown): ReleaseArtifact {
  if (!object(raw)) throw new Error('invalid release artifact'); keys(raw, ['filename', 'size', 'sha256']); if (typeof raw.filename !== 'string' || !/^[A-Za-z0-9_.-]{1,200}$/.test(raw.filename) || !integer(raw.size) || raw.size <= 0 || raw.size > 2 * 1024 ** 3 || !shaIdentity(raw.sha256)) throw new Error('invalid release artifact identity'); return { filename: raw.filename, size: raw.size, sha256: raw.sha256 };
}
function pointer(raw: unknown): ReleasePointer | null { if (raw === undefined || raw === null) return null; if (!object(raw)) throw new Error('invalid release pointer'); keys(raw, ['version', 'candidate_commit', 'manifest_sha256']); const version = releaseVersion(raw.version); if (!commitIdentity(raw.candidate_commit) || !shaIdentity(raw.manifest_sha256)) throw new Error('invalid release pointer identity'); return { version, candidate_commit: raw.candidate_commit, manifest_sha256: raw.manifest_sha256 }; }
export function releaseCatalogue(raw: unknown): ReleaseCatalogue {
  if (!object(raw)) throw new Error('invalid release catalogue'); keys(raw, ['schema_version', 'generation', 'stable', 'preview', 'withdrawn']); schema(raw.schema_version); if (!integer(raw.generation) || raw.generation <= 0) throw new Error('invalid release generation'); const stable = pointer(raw.stable), preview = pointer(raw.preview); if (stable && prereleaseVersion(stable.version) || preview && !/\.dev\d+$/.test(preview.version)) throw new Error('invalid release channel identity'); const withdrawn = raw.withdrawn === undefined ? {} : raw.withdrawn; if (!object(withdrawn) || Object.keys(withdrawn).length > 1000) throw new Error('invalid withdrawal catalogue'); const reasons: Record<string, string> = {};
  for (const [version, reason] of Object.entries(withdrawn)) { releaseVersion(version); if (typeof reason !== 'string' || !stripPythonWhitespace(reason) || [...reason].length > 2000) throw new Error('invalid withdrawal reason'); reasons[version] = reason; } return { schema_version: 1, generation: raw.generation, stable, preview, withdrawn: reasons };
}
const equal = isDeepStrictEqual;
export function validateCatalogueSuccessor(candidate: ReleaseCatalogue, previous: ReleaseCatalogue): void {
  if (candidate.generation < previous.generation || candidate.generation === previous.generation && !equal(candidate, previous)) throw new Error('release catalogue generation changed'); if (!Object.keys(previous.withdrawn).every(version => Object.hasOwn(candidate.withdrawn, version))) throw new Error('release catalogue reinstated a withdrawn version');
  for (const channel of ['stable', 'preview'] as const) { const old = previous[channel], next = candidate[channel]; if (old && (!next || compareReleaseVersions(next.version, old.version) < 0 || next.version === old.version && !equal(old, next))) throw new Error('release pointer changed a published identity'); }
}
export function releaseManifest(raw: unknown): ReleaseManifest {
  if (!object(raw)) throw new Error('invalid release manifest'); keys(raw, ['schema_version', 'version', 'source_commit', 'candidate_commit', 'requires_python', 'artifacts']); schema(raw.schema_version); const version = releaseVersion(raw.version); if (!commitIdentity(raw.source_commit) || !commitIdentity(raw.candidate_commit) || typeof raw.requires_python !== 'string' || !raw.requires_python || [...raw.requires_python].length > 200 || !Array.isArray(raw.artifacts) || raw.artifacts.length !== 16) throw new Error('invalid release manifest identity'); pythonVersionMatches('0.0.0', raw.requires_python); const artifacts = raw.artifacts.map(releaseArtifact), expected = releaseFilenames(version); if (artifacts.length !== expected.size || new Set(artifacts.map(artifact => artifact.filename)).size !== expected.size || !artifacts.every(artifact => expected.has(artifact.filename))) throw new Error('release manifest is incomplete'); return { schema_version: 1, version, source_commit: raw.source_commit, candidate_commit: raw.candidate_commit, requires_python: raw.requires_python, artifacts };
}
