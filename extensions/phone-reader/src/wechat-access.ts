import { z } from "zod";

// Keep older Gateway configurations loadable during migration to standard tool policies.
const wechatAgentPatternSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z0-9][a-z0-9_-]*\*?$/);

export const wechatAllowedAgentsSchema = z.array(wechatAgentPatternSchema).max(128);
