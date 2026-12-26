import { lstat } from 'node:fs/promises';
import { isAbsolute, relative, sep, join, dirname } from 'node:path';
import { canonicalStoragePath } from '../session/location.ts';
import { validateGatewayIsolation } from './isolation.ts';
import type { GatewayIsolation } from './isolation.ts';
import { GatewayReadError } from './reads.ts';
const contains = (root: string, path: string) => { const suffix = relative(root, path); return !suffix || suffix !== '..' && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix); };
const overlaps = (left: string, right: string) => contains(left, right) || contains(right, left);
/** An isolated pilot's operator-approved project roots remain a ceiling even for a full-access project. */
export class GatewayPathAuthority {
  readonly #identities = new Map<string, string>();
  readonly projectRoots: readonly string[];
  readonly #isolation: GatewayIsolation; readonly #media: string;
  private constructor(isolation: GatewayIsolation, projects: readonly string[]) { this.#isolation = isolation; this.projectRoots = Object.freeze([...projects]); this.#media = join(isolation.target.configRoot, 'media'); }
  static async create(isolation: GatewayIsolation, additional: readonly string[] = []): Promise<GatewayPathAuthority> {
    if (additional.length > 15) throw new GatewayReadError(400, 'at most sixteen isolated project roots are allowed');
    const projects = new Set([isolation.target.workspaceRoot]);
    for (const raw of additional) {
      const verified = await validateGatewayIsolation(isolation.source, { ...isolation.target, workspaceRoot: raw }); let info; try { info = await lstat(verified.target.workspaceRoot); } catch { throw new GatewayReadError(400, 'additional pilot project root must exist'); } if (!info.isDirectory()) throw new GatewayReadError(400, 'additional pilot project root must be a directory'); projects.add(verified.target.workspaceRoot);
    }
    for (const project of projects) if ([isolation.target.configRoot, isolation.target.stateRoot].some(root => overlaps(root, project))) throw new GatewayReadError(403, 'project roots must be separate from pilot configuration and state');
    const owner = new GatewayPathAuthority(isolation, [...projects]); await owner.activate(); return owner;
  }
  #roots(): string[] { return [...new Set([...Object.values(this.#isolation.source), ...Object.values(this.#isolation.target), ...this.projectRoots])]; }
  /** Pin newly created target directories without replacing any already verified identity. */
  async activate(): Promise<void> {
    await this.#pinned();
    for (const root of this.#roots()) { try { const info = await lstat(root, { bigint: true }); if (!this.#identities.has(root)) this.#identities.set(root, `${info.dev}:${info.ino}`); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } }
  }
  async #pinned(): Promise<void> {
    for (const root of this.#roots()) {
      if (await canonicalStoragePath(root) !== root) throw new GatewayReadError(403, 'isolated root identity changed');
      const expected = this.#identities.get(root); if (expected === undefined) continue;
      let info; try { info = await lstat(root, { bigint: true }); } catch { throw new GatewayReadError(403, 'isolated root identity changed'); }
      if (`${info.dev}:${info.ino}` !== expected) throw new GatewayReadError(403, 'isolated root identity changed');
    }
  }
  /** Managed instance files have their own authority; generic project reads never gain it. */
  async storage(raw: string): Promise<void> {
    await this.#pinned(); const path = await canonicalStoragePath(raw); if (path !== raw || ![this.#isolation.target.configRoot, this.#isolation.target.stateRoot].some(root => contains(root, path))) throw new GatewayReadError(403, 'managed state is outside the isolated pilot roots');
    try { const info = await lstat(path); if (!info.isFile() || info.nlink > 1) throw new GatewayReadError(403, 'managed state has shared or unsupported identity'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  /** Local-trigger metadata is managed state, not a general workspace or source-profile grant. */
  async automation(raw: string): Promise<void> {
    const root = join(this.#isolation.target.workspaceRoot, 'triggers');
    if (!contains(root, raw)) return this.storage(raw);
    await this.#pinned(); if (await canonicalStoragePath(raw) !== raw) throw new GatewayReadError(403, 'automation state has an aliased path');
    try { const info = await lstat(raw); if (!info.isFile() || info.nlink !== 1) throw new GatewayReadError(403, 'automation state has shared or unsupported identity'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  /** Dependency availability only; never grants content reads or process authority. */
  async command(raw: string): Promise<void> {
    await this.#pinned(); const path = await canonicalStoragePath(raw);
    if (Object.values(this.#isolation.source).some(root => contains(root, path)) || contains(this.#isolation.target.stateRoot, path)) throw new GatewayReadError(403, 'command metadata overlaps protected instance data');
    if (contains(join(this.#isolation.target.configRoot, 'mcp'), path)) return;
    if (contains(this.#isolation.target.configRoot, path)) throw new GatewayReadError(403, 'command metadata overlaps protected instance data');
    const binaries = ['/usr/bin', '/usr/local/bin', dirname(process.execPath)];
    if (binaries.some(root => dirname(path) === root)) return;
    if (binaries.some(root => dirname(raw) === root) && ['/usr/share/nodejs', '/usr/lib/node_modules', '/usr/local/lib/node_modules', join(dirname(process.execPath), '..', 'lib', 'node_modules')].some(root => contains(root, path))) return;
    await this.read(path);
  }
  async project(raw: string): Promise<void> {
    await this.#pinned(); const path = await canonicalStoragePath(raw);
    if (!this.projectRoots.some(root => contains(root, path))) throw new GatewayReadError(403, 'project is outside the isolated pilot roots');
    if ([...Object.values(this.#isolation.source), this.#isolation.target.configRoot, this.#isolation.target.stateRoot].some(root => overlaps(root, path))) throw new GatewayReadError(403, 'project overlaps protected instance data');
  }
  async write(raw: string): Promise<void> { await this.project(raw); await this.read(raw); }
  async read(raw: string): Promise<void> {
    await this.#pinned(); const path = await canonicalStoragePath(raw);
    if (Object.values(this.#isolation.source).some(root => contains(root, path)) || ![...this.projectRoots, this.#media].some(root => contains(root, path))) throw new GatewayReadError(403, 'file is outside the isolated pilot roots');
    // A copied pilot never borrows a multiply-linked file whose other name could be source/host data.
    let info; try { info = await lstat(path, { bigint: true }); } catch (error) { if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return; throw error; }
    if (info.isFile() && info.nlink > 1n) throw new GatewayReadError(403, 'shared file identity is outside the isolated pilot boundary');
  }
}
