import { readScopedLocalBytes } from './settings-local-json.ts';
import { marketplaceSource } from './marketplace-models.ts';
import type { MarketplaceOrigins } from './marketplace-models.ts';
import { lstat, mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { AgentSkillsSnapshot, stripPythonWhitespace } from '../agent/skills.ts';
import type { SkillDocument, SkillInspection } from '../agent/skills.ts';
import type { ContextBuilder } from '../agent/context.ts';
import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { saveConfig } from '../config/index.ts';
import type { Configuration } from '../config/index.ts';
import { isPathWithin } from '../security/paths.ts';
import { GatewayConfiguration } from './configuration.ts';
import { GatewayReadError } from './reads.ts';
const compare = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const validName = (name: string): void => { if (!name || name === '.' || name === '..' || /[\\/\0]/.test(name)) throw new GatewayReadError(400, 'invalid skill name'); };
const quote = (value: string) => /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\"'\"'") + "'";
function installOptions(metadata: ConfigObject): ConfigObject[] {
  let raw = metadata.metadata; if (typeof raw === 'string') try { raw = JSON.parse(raw); } catch { raw = null; }
  const data = object(raw) ? Object.hasOwn(raw, 'nanobot') ? raw.nanobot : raw.openclaw : null, install = object(data) ? data.install : null;
  return Array.isArray(install) ? install.flatMap(item => {
    if (!object(item) || !['brew', 'apt'].includes(String(item.kind))) return [];
    const value = item.kind === 'brew' ? item.formula : item.package; if (typeof value !== 'string' || !stripPythonWhitespace(value)) return [];
    return [{ id: typeof item.id === 'string' ? item.id : item.kind, kind: item.kind, label: typeof item.label === 'string' ? item.label : `Install with ${item.kind}`, command: `${item.kind === 'brew' ? 'brew install' : 'sudo apt-get install -y'} ${quote(stripPythonWhitespace(value))}` }];
  }) : [];
}
function row(skill: SkillInspection, disabled: readonly string[]): ConfigObject {
  const doc = skill.document, description = doc.metadata?.description;
  return { name: doc.name, description: typeof description === 'string' && stripPythonWhitespace(description) ? stripPythonWhitespace(description) : doc.name, source: doc.source, enabled: !disabled.includes(doc.name), deletable: doc.source === 'workspace', available: skill.available, unavailable_reason: [...skill.requirements.missing_bins.map(name => `CLI: ${name}`), ...skill.requirements.missing_env.map(name => `ENV: ${name}`)].join(', ') };
}
export type GatewaySkillsOptions = { configuration: GatewayConfiguration; workspace: string; builtinDirectory: string; context: ContextBuilder; environment?: Readonly<Record<string, string | undefined>>; pluginDocuments?: readonly SkillDocument[] | (() => readonly SkillDocument[]) };
/** Local catalog and enabled-state administration; no package installer is composed. */
export class GatewaySkills {
  readonly #configuration: GatewayConfiguration; readonly #workspace: string; readonly #builtin: string; readonly #context: ContextBuilder;
  readonly #environment: Readonly<Record<string, string | undefined>>; readonly #plugins: () => readonly SkillDocument[];
  private constructor(options: GatewaySkillsOptions) {
    this.#configuration = options.configuration; this.#workspace = options.workspace; this.#builtin = options.builtinDirectory; this.#context = options.context; this.#environment = Object.freeze({ ...options.environment }); const plugins = options.pluginDocuments; this.#plugins = typeof plugins === 'function' ? plugins : () => structuredClone(plugins ?? []);
  }
  static async create(options: GatewaySkillsOptions): Promise<GatewaySkills> {
    const workspace = await realpath(options.workspace); if (await realpath(options.context.workspace) !== workspace) throw new GatewayReadError(409, 'skill context workspace does not match');
    const owner = new GatewaySkills({ ...options, workspace, builtinDirectory: await realpath(options.builtinDirectory) });
    await owner.#run(config => owner.#context.setDisabledSkills(config.data.agents.defaults.disabledSkills)); return owner;
  }
  #run<T>(operation: (config: Configuration) => Promise<T> | T): Promise<T> { return this.#configuration.run(async config => { if (await realpath(config.workspacePath) !== this.#workspace) throw new GatewayReadError(409, 'skill configuration workspace changed'); return operation(config); }); }
  async #catalog(): Promise<SkillInspection[]> { const snapshot = await AgentSkillsSnapshot.load({ workspace: this.#workspace, builtinDirectory: this.#builtin, environment: this.#environment, pluginDocuments: this.#plugins(), authorizeRead: path => this.#context.authorizeRead(path) }); return (await snapshot.catalog()).sort((a, b) => Number(b.document.source === 'workspace') - Number(a.document.source === 'workspace') || compare(a.document.name, b.document.name)); }
  #payload(catalog: readonly SkillInspection[], config: Configuration): ConfigObject { return { skills: catalog.map(skill => row(skill, config.data.agents.defaults.disabledSkills)) }; }
  marketplaceOrigins(): Promise<MarketplaceOrigins> { return this.#run(async () => { const origins = new Map<string, readonly [string, string] | null>(); for (const skill of await this.#catalog()) { const doc = skill.document; origins.set(doc.name, null); if (doc.source !== 'workspace') continue; try { const path = join(this.#workspace, 'skills', doc.name, '.nanobot-origin.json'); await this.#context.authorizeRead(path); const bytes = await readScopedLocalBytes(this.#workspace, ['skills', doc.name, '.nanobot-origin.json'], 4097); if (!bytes) continue; const receipt: unknown = JSON.parse(bytes.toString()); if (!object(receipt) || receipt.skill_id !== doc.name) continue; if (receipt.provider === 'skills_sh' && typeof receipt.source === 'string' && marketplaceSource(receipt.source)) origins.set(doc.name, ['skills_sh', receipt.source.toLowerCase()]); else if (receipt.provider === 'skillhub' && receipt.source === '') origins.set(doc.name, ['skillhub', '']); } catch { /* An unreadable receipt remains an existing skill with unknown origin; it cannot authorize replacement. */ } } return origins; }); }
  read(): Promise<ConfigObject> { return this.#run(async config => this.#payload(await this.#catalog(), config)); }
  detail(name: string): Promise<ConfigObject> { validName(name); return this.#run(async config => { const skill = (await this.#catalog()).find(skill => skill.document.name === name); if (!skill) throw new GatewayReadError(404, 'skill not found'); return { ...row(skill, config.data.agents.defaults.disabledSkills), requirements: skill.requirements, install_options: installOptions(skill.document.metadata ?? {}), raw_markdown: skill.document.content }; }); }
  update(payload: ConfigObject): Promise<ConfigObject> {
    if (Object.keys(payload).some(key => !['name', 'enabled'].includes(key)) || typeof payload.name !== 'string' || typeof payload.enabled !== 'boolean') throw new GatewayReadError(400, 'invalid skill update'); const name = payload.name, enabled = payload.enabled; validName(name);
    return this.#run(async config => {
      const catalog = await this.#catalog(); if (!catalog.some(skill => skill.document.name === name)) throw new GatewayReadError(404, 'skill not found');
      const disabled = new Set(config.data.agents.defaults.disabledSkills); if (enabled) disabled.delete(name); else disabled.add(name); const next = [...disabled].sort(compare);
      if (JSON.stringify(next) !== JSON.stringify([...config.data.agents.defaults.disabledSkills].sort(compare))) { config.data.agents.defaults.disabledSkills = next; await saveConfig(config); }
      this.#context.setDisabledSkills(next); return { ...this.#payload(catalog, config), last_action: { name, enabled, deleted: false } };
    });
  }
  delete(payload: ConfigObject, localBrowser = false): Promise<ConfigObject> {
    if (!localBrowser) throw new GatewayReadError(403, 'remote skill deletion is disabled');
    if (Object.keys(payload).some(key => key !== 'name') || typeof payload.name !== 'string') throw new GatewayReadError(400, 'invalid skill delete'); const name = payload.name; validName(name);
    return this.#run(async config => {
      const skill = (await this.#catalog()).find(skill => skill.document.name === name); if (!skill) throw new GatewayReadError(404, 'skill not found'); if (skill.document.source !== 'workspace') throw new GatewayReadError(403, 'built-in skills cannot be deleted');
      const workspace = await realpath(this.#workspace), root = await realpath(join(workspace, 'skills')); if (!await isPathWithin(root, workspace)) throw new GatewayReadError(403, 'skills directory must stay inside the workspace');
      const target = join(root, name), info = await lstat(target); if (!info.isDirectory() && !info.isSymbolicLink()) throw new GatewayReadError(404, 'skill directory was not found');
      const staging = await mkdtemp(join(root, '.nanobot-delete-')), staged = join(staging, name); let moved = false, committed = false;
      try {
        await rename(target, staged); moved = true;
        const next = config.data.agents.defaults.disabledSkills.filter(value => value !== name);
        if (next.length !== config.data.agents.defaults.disabledSkills.length) { config.data.agents.defaults.disabledSkills = next; await saveConfig(config); }
        committed = true; this.#context.setDisabledSkills(next); await rm(staging, { recursive: true }); return { ...this.#payload(await this.#catalog(), config), last_action: { name, enabled: false, deleted: true } };
      } catch (error) { if (moved && !committed) { try { await rename(staged, target); moved = false; } catch (restore) { throw new AggregateError([error, restore], 'skill rollback failed; staged content was preserved'); } } throw error; }
      finally { if (!moved) await rm(staging, { recursive: true }); }
    });
  }
  async drain(): Promise<void> { await this.#configuration.drain(); }
}
