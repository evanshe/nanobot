/** Execution extensions are independent of ordinary chat, saved settings and scoped tools. */
export const USER_SHELL_CAPABILITY = "webui.user-shell.v1";
export const CLI_EXECUTION_CAPABILITY = "webui.cli-apps.execution.v1";
export const MCP_EXECUTION_CAPABILITY = "webui.mcp.execution.v1";
export const AUTOMATION_CHAT_CAPABILITY = "webui.automation-chat.v1";
export function messageCapabilities(value: { userShell?: unknown; cliApps?: unknown; mcpPresets?: unknown; intent?: unknown; modelOptions?: unknown }): string[] {
  const requirements: string[] = [];
  if (value.modelOptions !== undefined) requirements.push("webui.model-options.v1");
  if (value.userShell !== undefined && value.userShell !== false) requirements.push(USER_SHELL_CAPABILITY);
  if (value.cliApps !== undefined && (!Array.isArray(value.cliApps) || value.cliApps.length)) requirements.push(CLI_EXECUTION_CAPABILITY);
  if (value.mcpPresets !== undefined && (!Array.isArray(value.mcpPresets) || value.mcpPresets.length)) requirements.push(MCP_EXECUTION_CAPABILITY);
  if (value.intent !== undefined) requirements.push(AUTOMATION_CHAT_CAPABILITY);
  return requirements;
}
export function gatewayCapabilities(terminal: unknown): string[] {
  if (!terminal || typeof terminal !== "object" || !("webui" in terminal)) return [];
  const webui = terminal.webui;
  if (!webui || typeof webui !== "object" || !("capabilities" in webui) || !Array.isArray(webui.capabilities) || !webui.capabilities.every((item: unknown) => typeof item === "string")) return [];
  return [...new Set<string>(webui.capabilities)];
}

export const PROVIDER_OAUTH_CAPABILITY = "webui.provider-oauth.v1";
export const PLUGIN_EXECUTION_CAPABILITY = "webui.plugins.execution.v1";
export const FEATURE_EXECUTION_CAPABILITY = "webui.features.execution.v1";
export const CHANNEL_EXECUTION_CAPABILITY = "webui.channels.execution.v1";
export const AUTOMATION_EXECUTION_CAPABILITY = "webui.automation-execution.v1";
export const SKILL_PACKAGE_CAPABILITY = "webui.skill-package-install.v1";
export const PROVIDER_PROTOCOLS_CAPABILITY = "webui.provider-protocols.v1";
export const TASK_RECOVERY_CAPABILITY = "webui.task-recovery.v1";
export const TRACING_EXECUTION_CAPABILITY = "webui.tracing.execution.v1";
export const PYTHON_TOOLS_CAPABILITY = "webui.python-tools.execution.v1";
export const IMAGE_GENERATION_CAPABILITY = "webui.image-generation.execution.v1";
export const NETWORK_ROUTING_CAPABILITY = "webui.network-routing.execution.v1";
const runtimeActivations = new Map<string, string>([["agents.defaults.langfuse_enabled", TRACING_EXECUTION_CAPABILITY], ["agents.defaults.dream.enabled", "webui.dream.v1"], ["tools.my.enable", PYTHON_TOOLS_CAPABILITY], ["tools.cli_apps.enable", CLI_EXECUTION_CAPABILITY], ["tools.webui_allow_remote_package_install", FEATURE_EXECUTION_CAPABILITY]]);
export function runtimeActivationCapability(path: string): string | null { return runtimeActivations.get(path) ?? null; }
const enabled = (value: unknown): boolean => value === true || value === 1 || typeof value === "string" && /^(true|yes|1)$/i.test(value.replace(/^[\s\x1c-\x1f\u0085]+|[\s\x1c-\x1f\u0085]+$/g, ""));
/** Ordinary saved preferences and archive installation remain independent of these engines. */
export function mutationExecutionCapability(action: string, payload: Record<string, unknown>): string | null {
  if (/^recovery\.(continue|dismiss)$/.test(action)) return TASK_RECOVERY_CAPABILITY;
  if (action === "settings.image_generation.update" && enabled(payload.enabled)) return IMAGE_GENERATION_CAPABILITY;
  if (action === "settings.runtime_config.update" && payload.values && typeof payload.values === "object" && !Array.isArray(payload.values)) for (const [path, value] of Object.entries(payload.values)) { const capability = runtimeActivationCapability(path); if (capability && enabled(value)) return capability; }
  if (/^settings\.cli_app\.(install|update|uninstall|test)$/.test(action)) return CLI_EXECUTION_CAPABILITY;
  if (/^settings\.mcp\.(test|reconnect|oauth_start|oauth_complete|oauth_cancel)$/.test(action)) return MCP_EXECUTION_CAPABILITY;
  if (/^settings\.mcp\.(enable|disable)$/.test(action) && typeof payload.name === "string" && /^(plugin-|cli-app-)/i.test(payload.name.replace(/^[\s\x1c-\x1f\u0085]+|[\s\x1c-\x1f\u0085]+$/g, ""))) return PLUGIN_EXECUTION_CAPABILITY;
  if (/^settings\.provider\.oauth_(login|complete|logout)$/.test(action)) return PROVIDER_OAUTH_CAPABILITY;
  if (/^settings\.feature\.(enable|disable)$/.test(action)) return FEATURE_EXECUTION_CAPABILITY;
  if (/^settings\.channel\.(connect\.(start|poll|cancel)|configure|validate|enable|disable)$/.test(action)) return CHANNEL_EXECUTION_CAPABILITY;
  if (action === "automation.run") return AUTOMATION_EXECUTION_CAPABILITY;
  if (action === "skill.install" && (payload.provider == null || payload.provider === "skills_sh")) return SKILL_PACKAGE_CAPABILITY;
  return null;
}
