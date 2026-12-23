import { z } from "zod";

export const wechatAgentPatternSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z0-9][a-z0-9_-]*\*?$/);

export const wechatAllowedAgentsSchema = z.array(wechatAgentPatternSchema).max(128);

/** Grants come only from host configuration and the runtime's agent identity, never tool args. */
export function isWeChatAgentAllowed(agentId: string | undefined, patterns: readonly string[]) {
  if (!agentId || !/^[a-z0-9][a-z0-9_-]*$/.test(agentId)) {
    return false;
  }
  return patterns.some((pattern) => {
    if (!pattern.endsWith("*")) {
      return agentId === pattern;
    }
    const prefix = pattern.slice(0, -1);
    return agentId.length > prefix.length && agentId.startsWith(prefix);
  });
}
