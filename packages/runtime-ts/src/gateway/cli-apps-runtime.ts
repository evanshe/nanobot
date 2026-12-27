import { constants } from 'node:fs';
import { access, lstat, mkdir, readFile, readdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { AgentTools, AgentToolResult } from '../agent/runner.ts';
import type { RuntimeContextBlock } from '../agent/context.ts';
import type { SkillDocument } from '../agent/skills.ts';
import type { Configuration } from '../config/index.ts';
import { object } from '../config/decoder.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';
import { ProcessSupervisor } from '../execution/processes.ts';
import type { ProcessResult } from '../execution/processes.ts';
import { atomicPrivateWrite } from '../session/files.ts';
import { canonicalStoragePath } from '../session/location.ts';
import { ToolRegistry } from '../tools/registry.ts';
import { currentToolWorkspace } from '../security/workspace.ts';
import type { GatewayConfiguration } from './configuration.ts';
import type { GatewayExtensionSandbox } from './extension-sandbox.ts';
import type { GatewayPathAuthority } from './path-authority.ts';
import type { CliGrant, CliGrantRegistry } from './cli-access.ts';
import type { GatewayInstallation } from './installation.ts';
import { readInstanceBytes, readInstanceJson } from './settings-local-json.ts';
import { settingsCliApps } from './settings-cli.ts';
import { discoverWorkspacePlugins, packageFingerprint, pluginPackageUnavailable } from './settings-mcp-local.ts';
import { GatewayReadError } from './reads.ts';

type CliAction = 'install' | 'update' | 'uninstall' | 'test';
type AppPaths = { name: string; plugin: string; skill: string; activation: string; data: string; installs: string; receipts: string };
const inside = (root: string, path: string) => path === root || path.startsWith(root + sep);
const safeName = (name: string) => name.replaceAll('_', '-');
const cmdpath = (entry: string) => entry.split('/').at(-1) ?? '';
const message = (result: ProcessResult) => [result.stdout.toString().trim(), result.stderr.toString().trim()].filter(Boolean).join('\n').slice(0, 16000);

export class GatewayCliAppsRuntime {
  readonly #grants: CliGrantRegistry;
  readonly #configuration: GatewayConfiguration;
  readonly #sandbox: GatewayExtensionSandbox;
  readonly #paths: GatewayPathAuthority;
  readonly #owner = new ProcessSupervisor();
  readonly #installation: GatewayInstallation;
  #tail: Promise<unknown> = Promise.resolve();
  #closed = false;
  #enabled = false;
  #skills: SkillDocument[] = [];
  #installed = new Set<string>();

  constructor(grants: CliGrantRegistry, configuration: GatewayConfiguration, sandbox: GatewayExtensionSandbox, paths: GatewayPathAuthority, installation: GatewayInstallation) {
    this.#grants = grants;
    this.#configuration = configuration;
    this.#sandbox = sandbox;
    this.#paths = paths;
    this.#installation = installation;
  }

  get enabled(): boolean { return this.#enabled; }
  skills(): readonly SkillDocument[] { return this.#enabled ? this.#skills : []; }

  #serial<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.#tail.catch(() => {}).then(() => {
      if (this.#closed) throw new GatewayReadError(503, 'CLI app manager is closed');
      return operation();
    });
    this.#tail = task;
    return task;
  }

  #grant(name: unknown): CliGrant {
    if (typeof name !== 'string' || !Object.hasOwn(this.#grants, name)) {
      throw new GatewayReadError(403, 'CLI app is outside the selected profile grant');
    }
    return this.#grants[name];
  }

  #locations(config: Configuration, name: string): AppPaths {
    const id = 'cli-app-' + safeName(name), root = join(config.runtimeDataDir, 'cli-apps'), plugin = join(config.workspacePath, 'plugins', id);
    const workspaceId = createHash('sha256').update(config.workspacePath).digest('hex').slice(0, 12);
    const activation = join(config.runtimeDataDir, 'plugin-data', workspaceId, id, 'enabled');
    return { name: id, plugin, skill: join(plugin, 'skills', id, 'SKILL.md'), activation, data: join(root, 'data', name), installs: join(root, 'packages', name), receipts: join(root, 'installed.json') };
  }

  async #records(config: Configuration): Promise<ConfigObject> {
    await this.#paths.storage(this.#locations(config, '').receipts);
    const data = await readInstanceJson(config, ['cli-apps', 'installed.json']);
    return data ? object(data.apps) ? data.apps : data : {};
  }

  #document(location: AppPaths, name: string, grant: CliGrant): SkillDocument {
    return { name: location.name, path: location.skill, source: 'plugin', content:
      '---\nname: ' + location.name + '\ndescription: Use the installed CLI app ' + name + '\n---\n# ' + grant.displayName +
      '\n\nUse the run_cli_app tool with name "' + name + '". Inspect --help for available input options.\n' };
  }

  async refresh(config: Configuration, records?: ConfigObject): Promise<void> {
    this.#enabled = config.data.tools.cliApps.enable;
    const rows = records ?? await this.#records(config), installed = new Set<string>(), skills: SkillDocument[] = [];
    for (const name of Object.keys(rows)) if (Object.hasOwn(this.#grants, name)) {
      installed.add(name);
      skills.push(this.#document(this.#locations(config, name), name, this.#grants[name]));
    }
    this.#installed = installed;
    const plugins = skills.length ? await discoverWorkspacePlugins(config, new Set(), this.#pluginAuthority())
      .catch(error => { if (!pluginPackageUnavailable(error)) throw error; return []; }) : [];
    const owners = new Set(skills.map(skill => 'plugin-' + skill.name));
    this.#skills = plugins.filter(plugin => owners.has(String(plugin.row.name)) && plugin.row.enabled === true).flatMap(plugin => plugin.skills);
  }

  async #workspacePackage(config: Configuration, file: string): Promise<string> {
    const path = isAbsolute(file) ? file : resolve(config.workspacePath, file);
    await this.#paths.read(path);
    if (!inside(config.workspacePath, path) || await canonicalStoragePath(path) !== path) {
      throw new GatewayReadError(403, 'CLI package is outside the isolated workspace');
    }
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1 || info.size > 128 * 1024 * 1024) throw new GatewayReadError(400, 'Invalid CLI package file');
    return path;
  }

  async #command(executable: string, args: readonly string[], config: Configuration, signal: AbortSignal, options: {
    data?: string; code?: string; cwd?: string; env?: Record<string, string>; timeout: number;
  }): Promise<ProcessResult> {
    signal.throwIfAborted();
    const prepared = await this.#sandbox.command(executable, args, {
      cwd: options.cwd ?? config.workspacePath, env: options.env, dataDirectory: options.data, managedCode: options.code, bindNode: true,
    });
    return this.#owner.run(prepared.argv, { cwd: prepared.cwd, env: prepared.environment, signal, timeoutMs: options.timeout, maxOutputBytes: 1024 * 1024 });
  }

  async #installPackage(config: Configuration, grant: CliGrant, file: string, slot: string, signal: AbortSignal): Promise<{ executable: string; version: string }> {
    const { strategy, entryPoint, managerArgs } = grant, manager = grant.manager ?? (strategy === 'pip' ? 'python3' : strategy);
    const options = { data: slot, env: {
      NPM_CONFIG_CACHE: join(slot, '.npm-cache'), UV_CACHE_DIR: join(slot, '.uv-cache'), HOMEBREW_CACHE: join(slot, '.brew-cache'),
      HOMEBREW_PREFIX: slot, HOMEBREW_CELLAR: join(slot, 'Cellar'), HOMEBREW_NO_AUTO_UPDATE: '1',
    }, timeout: config.data.tools.cliApps.installTimeout * 1000 };
    const uvEnvironment = join(slot, 'environment');
    if (strategy === 'uv') {
      const created = await this.#command(manager, [...managerArgs, 'venv', '--offline', '--python', '/usr/bin/python3', uvEnvironment], config, signal, options);
      if (created.code !== 0) throw new GatewayReadError(502, 'CLI package environment could not be prepared');
    }
    const argv = strategy === 'npm' ? ['install', '--prefix', slot, '--offline', '--ignore-scripts', '--no-audit', '--no-fund', file]
      : strategy === 'pip' ? ['-m', 'pip', 'install', '--no-deps', '--no-index', '--prefix', slot, file]
        : strategy === 'uv' ? ['pip', 'install', '--offline', '--no-deps', '--python', join(uvEnvironment, 'bin/python'), file]
          : ['install', file];
    const installed = await this.#command(manager, [...managerArgs, ...argv], config, signal, options);
    if (installed.code !== 0) throw new GatewayReadError(502, 'CLI package installation failed');
    let executable = join(strategy === 'uv' ? uvEnvironment : slot, strategy === 'npm' ? 'node_modules/.bin' : 'bin', entryPoint);
    if (strategy === 'pip') {
      try { await lstat(executable); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        executable = join(slot, 'local/bin', entryPoint);
      }
    }
    const resolved = await canonicalStoragePath(executable);
    if (!inside(slot, resolved)) throw new GatewayReadError(403, 'CLI package entry point escapes its installation');
    await this.#paths.storage(resolved);
    await access(resolved, constants.X_OK);
    let version = grant.version;
    if (strategy === 'npm') for (let dir = dirname(resolved); dir !== slot && inside(slot, dir); dir = dirname(dir)) {
      const manifest = join(dir, 'package.json');
      await this.#paths.storage(manifest);
      const info = await lstat(manifest).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      });
      if (!info?.isFile() || info.size > 1024 * 1024) continue;
      const data: unknown = JSON.parse(await readFile(manifest, 'utf8'));
      if (object(data) && typeof data.version === 'string' && data.version.length <= 128) { version = data.version; break; }
    }
    return { executable, version };
  }

  async #run(config: Configuration, name: string, record: ConfigObject, args: readonly string[], signal: AbortSignal, cwd?: string, timeout?: number): Promise<ProcessResult> {
    const grant = this.#grant(name), location = this.#locations(config, name);
    const code = typeof record.install_generation === 'string' && /^[a-f0-9-]{36}$/u.test(record.install_generation)
      ? join(location.installs, record.install_generation) : undefined;
    const executable = typeof record.entry_point_path === 'string' && code && inside(code, record.entry_point_path)
      ? record.entry_point_path : grant.strategy === 'bundled' ? grant.entryPoint : undefined;
    if (!executable) throw new GatewayReadError(409, 'CLI app installation is unavailable');
    const env: Record<string, string> = {};
    if (code && grant.strategy === 'pip') {
      const lib = join(dirname(dirname(executable)), 'lib');
      await this.#paths.storage(join(lib, '.sandbox-boundary'));
      const bindings = (await readdir(lib, { withFileTypes: true })).filter(item => item.isDirectory() && /^python\d+\.\d+$/u.test(item.name));
      env.PYTHONPATH = bindings.flatMap(item => ['site-packages', 'dist-packages'].map(subdirectory => join(lib, item.name, subdirectory))).join(':');
    }
    return this.#command(executable, args, config, signal, { cwd, env, data: location.data, code,
      timeout: Math.min(600, Math.max(1, timeout ?? config.data.tools.cliApps.runTimeout)) * 1000,
    });
  }

  async #save(config: Configuration, records: ConfigObject): Promise<void> {
    const path = this.#locations(config, '').receipts;
    await this.#paths.storage(path);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await atomicPrivateWrite(path, JSON.stringify({ schema_version: 1, apps: records }, null, 2) + '\n');
    await this.refresh(config, records);
  }

  #pluginAuthority() {
    return { read: (path: string) => this.#paths.read(path), storage: (path: string) => this.#paths.storage(path) };
  }

  async #writeSkill(config: Configuration, location: AppPaths, name: string, grant: CliGrant): Promise<string> {
    const exists = await lstat(location.plugin).then(() => true, error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    });
    if (exists) throw new GatewayReadError(409, 'CLI app plugin directory is already in use');
    await this.#paths.write(location.skill);
    await mkdir(dirname(location.plugin), { recursive: true, mode: 0o700 });
    await mkdir(location.plugin, { mode: 0o700 });
    try {
      await mkdir(dirname(location.skill), { recursive: true, mode: 0o700 });
      await atomicPrivateWrite(location.skill, this.#document(location, name, grant).content);
      const manifest = join(location.plugin, 'plugin.json');
      await this.#paths.write(manifest);
      await atomicPrivateWrite(manifest, JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: location.name,
        extensions: { 'dev.nanobot': { displayName: grant.displayName, category: 'CLI app' } },
      }) + '\n');
      const plugins = await discoverWorkspacePlugins(config, new Set(), this.#pluginAuthority(), [location.name]);
      const plugin = plugins.find(item => item.root === location.plugin);
      if (!plugin?.activation) throw new GatewayReadError(409, 'CLI app plugin changed before activation');
      await this.#paths.storage(location.activation);
      await mkdir(dirname(location.activation), { recursive: true, mode: 0o700 });
      await atomicPrivateWrite(location.activation, plugin.activation);
      return plugin.activation;
    } catch (error) {
      await rm(location.plugin, { recursive: true, force: true });
      throw error;
    }
  }

  async #pluginReceipt(config: Configuration, location: AppPaths, record: ConfigObject): Promise<string | undefined> {
    await this.#paths.storage(location.activation);
    const marker = record.plugin_activation ?? (await readInstanceBytes(config, relative(config.runtimeDataDir, location.activation).split(sep)))?.toString();
    if (typeof marker !== 'string') return;
    try {
      const claim: unknown = JSON.parse(marker);
      if (object(claim) && claim.root === location.plugin && typeof claim.fingerprint === 'string' && /^[a-f0-9]{64}$/u.test(claim.fingerprint)) return claim.fingerprint;
    } catch { /* Older or changed markers do not attest to directory contents. */ }
  }

  async #ownedPlugin(config: Configuration, path: string, fingerprint: string | undefined): Promise<boolean> {
    if (!fingerprint) return false;
    try {
      await this.#paths.write(path);
      const identity = await lstat(path);
      if (!identity.isDirectory() || identity.isSymbolicLink() || await canonicalStoragePath(path) !== path) return false;
      const snapshot = await packageFingerprint(config, ['plugins', basename(path)], this.#pluginAuthority());
      return snapshot.fingerprint === fingerprint;
    } catch (error) { if (!pluginPackageUnavailable(error)) throw error; return false; }
  }

  async #retire(location: AppPaths, record: ConfigObject | undefined): Promise<void> {
    const generation = record?.install_generation;
    if (typeof generation !== 'string' || !/^[a-f0-9-]{36}$/u.test(generation)) return;
    const slot = join(location.installs, generation);
    await this.#paths.storage(join(slot, '.sandbox-boundary'));
    await rm(slot, { recursive: true, force: true });
  }

  async action(config: Configuration, action: CliAction, name: string): Promise<ConfigObject> {
    return this.#serial(async (): Promise<ConfigObject> => {
      const grant = this.#grant(name), location = this.#locations(config, name);
      const records = await this.#records(config), previous = Object.hasOwn(records, name) ? records[name] : undefined;
      const installed = object(previous) ? previous : undefined;
      const signal = new AbortController().signal;
      if (action === 'test') {
        const record = installed ?? (grant.strategy === 'bundled' ? {} : undefined);
        if (!record) throw new GatewayReadError(404, 'CLI app is not installed');
        const result = await this.#run(config, name, record, ['--help'], signal, undefined, 15);
        return { ok: result.code === 0, message: result.code === 0 ? 'CLI app responded.' : 'CLI app test failed.', output: message(result) };
      }
      if (action === 'uninstall') {
        if (!installed) throw new GatewayReadError(404, 'CLI app is not installed');
        const fingerprint = await this.#pluginReceipt(config, location, installed);
        const disabled = location.plugin + '.removed-' + randomUUID();
        let moved = false, kept = false;
        if (await this.#ownedPlugin(config, location.plugin, fingerprint)) {
          await this.#paths.write(disabled);
          await rename(location.plugin, disabled);
          moved = true;
        } else {
          kept = await lstat(location.plugin).then(() => true, error => {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            return false;
          });
        }
        try {
          delete records[name];
          await this.#save(config, records);
        } catch (error) {
          if (moved) await rename(disabled, location.plugin);
          throw error;
        }
        if (moved) {
          if (await this.#ownedPlugin(config, disabled, fingerprint)) await rm(disabled, { recursive: true, force: true });
          else kept = true;
        }
        await this.#paths.storage(location.activation);
        await Promise.all([this.#retire(location, installed), rm(location.activation, { force: true })]);
        return { ok: true, message: kept ? 'CLI app uninstalled. Modified workspace plugin files were retained.' : 'CLI app uninstalled.', installed: false };
      }
      if (action === 'update' && !installed) throw new GatewayReadError(404, 'CLI app is not installed');
      if (action === 'install' && installed) return { ok: true, message: 'CLI app is already installed.', installed: true };
      const generation = grant.strategy === 'bundled' ? undefined : randomUUID();
      const slot = generation ? join(location.installs, generation) : undefined;
      const record: ConfigObject = {
        source: 'extensions', strategy: grant.strategy, entry_point: cmdpath(grant.entryPoint),
        display_name: grant.displayName, version: grant.version, installed_at: Math.floor(Date.now() / 1000),
      };
      let newSkill = false;
      try {
        if (slot) {
          const file = await this.#workspacePackage(config, (action === 'update' && grant.updateFile ? grant.updateFile : grant.packageFile)!);
          const result = await this.#installPackage(config, grant, file, slot, signal);
          record.entry_point_path = result.executable;
          record.version = result.version;
          record.install_generation = generation!;
        } else {
          const result = await this.#run(config, name, record, ['--help'], signal, undefined, 15);
          if (result.code !== 0) throw new GatewayReadError(502, 'CLI app did not respond to its installation check');
        }
        if (!installed) {
          record.plugin_activation = await this.#writeSkill(config, location, name, grant);
          newSkill = true;
        } else if (typeof installed.plugin_activation === 'string') record.plugin_activation = installed.plugin_activation;
        Object.defineProperty(records, name, { value: record, enumerable: true, configurable: true, writable: true });
        await this.#save(config, records);
      } catch (error) {
        if (slot) await this.#retire(location, record.install_generation ? record : { install_generation: generation! });
        if (newSkill) {
          await this.#paths.storage(location.activation);
          await Promise.all([rm(location.activation, { force: true }), rm(location.plugin, { recursive: true, force: true })]);
        }
        throw error;
      }
      await this.#retire(location, installed);
      return { ok: true, message: action === 'update' ? 'CLI app updated.' : 'CLI app installed.', installed: true };
    });
  }

  async read(config: Configuration, query: URLSearchParams): Promise<ConfigObject> {
    const records = await this.#records(config), grants = Object.entries(this.#grants).map(([name, grant]) => ({
      name, display_name: grant.displayName, version: grant.version, category: 'Extensions', _source: 'extensions',
      entry_point: cmdpath(grant.entryPoint), package_manager: grant.strategy,
    }));
    return settingsCliApps(config, query, {}, { grants, installation: this.#installation, canExecute: async name => {
      const record = Object.hasOwn(records, name) ? records[name] : undefined;
      if (!object(record)) return false;
      if (typeof record.entry_point_path !== 'string') return this.#grants[name]?.strategy === 'bundled' && await this.#sandbox.available(this.#grants[name].entryPoint);
      try {
        await this.#paths.storage(await canonicalStoragePath(record.entry_point_path));
        await access(record.entry_point_path, constants.X_OK);
        return true;
      } catch { return false; }
    } });
  }

  mentions(value: Json | undefined): ConfigObject[] {
    if (!Array.isArray(value) || value.length > 8) throw new GatewayReadError(400, 'Invalid CLI app mention list');
    const selected = new Set<string>();
    for (const row of value) {
      if (!object(row) || typeof row.name !== 'string') throw new GatewayReadError(400, 'Invalid CLI app mention');
      this.#grant(row.name);
      if (!this.#enabled || !this.#installed.has(row.name)) throw new GatewayReadError(409, 'CLI app is not installed');
      selected.add(row.name);
    }
    return [...selected].map(name => ({ name, display_name: this.#grants[name].displayName, entry_point: cmdpath(this.#grants[name].entryPoint) }));
  }

  context(value: Json | undefined): RuntimeContextBlock | undefined {
    if (!Array.isArray(value) || !value.length) return;
    const names = value.filter(object).map(app => String(app.name)).filter(name => this.#installed.has(name));
    return names.length ? { source: 'cli_apps', content: 'Selected CLI apps: ' + names.join(', ') + '. Use run_cli_app to invoke an installed app.' } : undefined;
  }

  toolsForTurn(base: AgentTools, mentions: Json | undefined): AgentTools {
    if (!this.#enabled || !this.#installed.size) return base;
    const selected = Array.isArray(mentions) && mentions.length ? new Set(mentions.filter(object).map(row => row.name)) : null;
    const names = [...this.#installed].filter(name => !selected || selected.has(name));
    const registry = new ToolRegistry([{
      name: 'run_cli_app', description: 'Execute an approved installed CLI app in the isolated workspace and return its output.',
      parameters: { type: 'object', required: ['name'], additionalProperties: false, properties: { name: { type: 'string', enum: names },
        args: { type: 'array', maxItems: 128, items: { type: 'string', maxLength: 4096 } }, json: { type: 'boolean' },
        working_dir: { type: 'string', maxLength: 4096 }, timeout: { type: 'integer', minimum: 1, maximum: 600 },
      } },
      execute: (args, signal): Promise<AgentToolResult> => this.#configuration.run(config => this.#serial(async () => {
        const name = String(args.name), records = await this.#records(config), record = Object.hasOwn(records, name) ? records[name] : undefined;
        if (!config.data.tools.cliApps.enable || !object(record)) return { status: 'error', content: 'CLI app is not installed or enabled.' };
        const argv = Array.isArray(args.args) ? args.args as string[] : [];
        if (args.json === true && !argv.includes('--json')) argv.unshift('--json');
        const scope = await currentToolWorkspace(config.workspacePath, { sandboxRestrictsWorkspace: true });
        const project = scope.projectPath ?? config.workspacePath;
        if (project !== config.workspacePath) throw new GatewayReadError(403, 'CLI apps require the selected profile workspace');
        const working = typeof args.working_dir === 'string' ? resolve(project, args.working_dir) : project;
        if (!inside(project, working)) throw new GatewayReadError(403, 'CLI app working directory is outside the current project');
        const result = await this.#run(config, name, record, argv, signal, working, typeof args.timeout === 'number' ? args.timeout : undefined);
        return { status: result.code === 0 ? 'ok' : 'error', content: 'CLI app ' + name + ' exited ' + String(result.code) + '.\n' + message(result) };
      })),
    }]);
    if (!names.length) return base;
    return { definitions: [...base.definitions, ...registry.definitions],
      validate: (name, args) => (name === 'run_cli_app' ? registry : base).validate(name, args),
      execute: (name, args, signal, activity) => (name === 'run_cli_app' ? registry : base).execute(name, args, signal, activity),
      concurrencySafe: name => name !== 'run_cli_app' && (base.concurrencySafe?.(name) ?? false),
    };
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#owner.close();
    await Promise.allSettled([this.#tail]);
  }
}
