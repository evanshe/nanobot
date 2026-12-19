import type { Configuration } from '../config/index.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { defaultWorkspaceScope } from '../security/workspace.ts';
import { stripPythonWhitespace } from '../agent/skills.ts';
import { runtimeConfigPayload } from './runtime-settings.ts';
/** Internal settings domain fragment; never impersonates the complete SettingsPayload. */
export async function settingsSystemPayload(config: Configuration, options: { version: string; commit?: string | null; defaultAccessMode?: 'default' | 'full'; environment?: Readonly<Record<string, string | undefined>> }): Promise<ConfigObject> {
  const data = config.data, defaults = data.agents.defaults, tools = data.tools, execution = tools.exec, dream = defaults.dream;
  const scope = await defaultWorkspaceScope(config.workspacePath, tools.restrictToWorkspace, { home: config.userHome, environment: options.environment ?? {} });
  const normalized = stripPythonWhitespace(options.version), version = /^\d+\.\d+\.\d+(?:\.post\d+)?$/.test(normalized) ? normalized : 'latest', base = `https://nanobot.wiki/docs/${version}`;
  return { runtime_config: runtimeConfigPayload(data), runtime: { config_path: config.sourcePath, workspace_path: config.workspacePath, gateway_host: data.gateway.host, gateway_port: data.gateway.port, heartbeat: { enabled: data.gateway.heartbeat.enabled, interval_s: data.gateway.heartbeat.intervalS }, dream: { schedule: dream.cron ? `cron ${dream.cron} (legacy)` : `every ${dream.intervalH}h` } },
    advanced: { restrict_to_workspace: tools.restrictToWorkspace, workspace_sandbox: scope.payload().sandbox_status!, webui_allow_local_service_access: tools.webuiAllowLocalServiceAccess, allow_local_preview_access: tools.webuiAllowLocalServiceAccess, webui_default_access_mode: options.defaultAccessMode ?? 'default', private_service_protection_enabled: true, ssrf_whitelist_count: tools.ssrfWhitelist.length, mcp_server_count: Object.keys(tools.mcpServers).length, exec_enabled: execution.enable, exec_max_runtime_limit: execution.maxRuntimeLimit, exec_sandbox: execution.sandbox || null, exec_path_prepend_set: Boolean(execution.pathPrepend), exec_path_append_set: Boolean(execution.pathAppend) },
    version: { current: options.version, commit: options.commit ?? null }, docs: { version, base_url: base, chat_apps_url: base + '/getting-started/chat-apps', latest_url: 'https://nanobot.wiki/docs/latest' } };
}
