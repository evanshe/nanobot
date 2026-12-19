import { isDeepStrictEqual } from 'node:util';
import type { Configuration } from '../config/index.ts';
import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { GatewayConfiguration } from './configuration.ts';
import type { GatewayWorkspaces } from './workspaces.ts';
import { settingsModelsPayload } from './settings-models.ts';
import { settingsCapabilitiesPayload } from './settings-capabilities.ts';
import { settingsSystemPayload } from './settings-system.ts';
function activeSnapshot(config: Configuration): ConfigObject {
  const value: unknown = JSON.parse(JSON.stringify(config.data)); if (!object(value) || !object(value.agents) || !object(value.agents.defaults)) throw new Error('invalid settings snapshot');
  // The existing skills owner applies this field immediately to ContextBuilder.
  delete value.agents.defaults.disabledSkills; return value;
}
const restartBehavior: ConfigObject = { appearance: 'none', models: 'none', providers: 'none', runtime: 'engineRestart', browser: 'engineRestart', image: 'engineRestart', apps: 'engineRestart', advanced: 'appRestart' };
/** Complete masked read composition; no unimplemented settings operation is advertised. */
export class GatewaySettings {
  readonly #configuration: GatewayConfiguration; readonly #workspaces?: GatewayWorkspaces; readonly #baseline: ConfigObject; readonly #version: string; readonly #commit: string | null;
  private constructor(configuration: GatewayConfiguration, baseline: ConfigObject, options: { version: string; commit?: string | null; workspaces?: GatewayWorkspaces }) { this.#configuration = configuration; this.#baseline = baseline; this.#workspaces = options.workspaces; this.#version = options.version; this.#commit = options.commit ?? null; }
  static async create(configuration: GatewayConfiguration, options: { version: string; commit?: string | null; workspaces?: GatewayWorkspaces }): Promise<GatewaySettings> { return new GatewaySettings(configuration, await configuration.run(config => activeSnapshot(config)), options); }
  read(): Promise<ConfigObject> { return this.#configuration.run(config => this.project(config)); }
  /** Also usable by a serialized mutation while it owns this same config snapshot. */
  async project(config: Configuration): Promise<ConfigObject> {
    const workspaceState = await this.#workspaces?.payload(), pending = !isDeepStrictEqual(activeSnapshot(config), this.#baseline), sections = pending ? ['runtime'] : [];
    return { ...settingsModelsPayload(config), ...settingsCapabilitiesPayload(config, { environment: this.#configuration.environment }), ...await settingsSystemPayload(config, { version: this.#version, commit: this.#commit, defaultAccessMode: workspaceState?.default_access_mode === 'full' ? 'full' : 'default', environment: this.#configuration.environment }), requires_restart: pending, surface: 'browser', runtime_surface: 'browser', runtime_capabilities: { can_restart_engine: false, can_open_logs: false, can_export_diagnostics: false }, restart_behavior_by_section: { ...restartBehavior }, restart_required_sections: sections, apply_state: { status: pending ? 'pending' : 'idle', sections: [...sections] } };
  }
  async drain(): Promise<void> { await this.#configuration.drain(); }
}
