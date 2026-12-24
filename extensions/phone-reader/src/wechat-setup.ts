import { matchesGlob } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-runtime";
import { enablePluginInConfig } from "openclaw/plugin-sdk/provider-web-fetch";

const pluginId = "phone-reader";
const toolName = "wechat_ui";
const grants = [toolName, pluginId, "group:plugins"];

export function planWeChatSetup(config: OpenClawConfig): {
  status: "blocked" | "unchanged" | "updated";
  config: OpenClawConfig;
} {
  const tools = config.tools ?? {};
  const denied = tools.deny?.some((pattern) =>
    grants.some((name) => matchesGlob(name, pattern.trim().toLowerCase())),
  );
  if (denied || config.plugins?.entries?.[pluginId]?.enabled === false) {
    return { status: "blocked", config };
  }
  const enabled = enablePluginInConfig(config, pluginId);
  if (!enabled.enabled) {
    return { status: "blocked", config };
  }
  const next = enabled.config;
  // An empty plugin list is unrestricted. Adding just one ID would disable other plugins.
  if (config.plugins?.allow?.length === 0 && next.plugins) {
    next.plugins.allow = [];
  }
  const { allow, alsoAllow, ...other } = tools;
  const existing = allow?.length ? allow : (alsoAllow ?? []);
  if (!existing.some((name) => grants.includes(name.trim().toLowerCase()))) {
    const updated = [...existing, toolName];
    next.tools = allow?.length ? { ...other, allow: updated } : { ...other, alsoAllow: updated };
  }
  return isDeepStrictEqual(config, next)
    ? { status: "unchanged", config }
    : { status: "updated", config: next };
}
