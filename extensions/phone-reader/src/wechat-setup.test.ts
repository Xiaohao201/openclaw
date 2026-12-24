import type { OpenClawConfig } from "openclaw/plugin-sdk/config-runtime";
import { describe, expect, it } from "vitest";
import { planWeChatSetup } from "./wechat-setup.js";

describe("WeChat server setup", () => {
  it("adds the WeChat tool and keeps the existing profile and plugin settings", () => {
    const previous: OpenClawConfig = {
      plugins: {
        allow: ["existing"],
        entries: {
          existing: { enabled: true },
          "phone-reader": { config: { serial: "device-a", adbPath: "custom-adb" } },
        },
      },
      tools: { profile: "coding", alsoAllow: ["existing_tool"], deny: ["other"] },
    };
    const original = structuredClone(previous);
    const result = planWeChatSetup(previous);
    expect(result.status).toBe("updated");
    expect(result.config).toEqual({
      plugins: {
        allow: ["existing", "phone-reader"],
        entries: {
          existing: { enabled: true },
          "phone-reader": { enabled: true, config: { serial: "device-a", adbPath: "custom-adb" } },
        },
      },
      tools: { profile: "coding", alsoAllow: ["existing_tool", "wechat_ui"], deny: ["other"] },
    });
    expect(previous).toEqual(original);
    expect(planWeChatSetup(result.config)).toEqual({ status: "unchanged", config: result.config });
  });

  it("extends a restrictive allowlist without replacing it or creating alsoAllow", () => {
    const result = planWeChatSetup({ tools: { allow: ["read", "phone_read"] } });
    expect(result.config.tools).toEqual({ allow: ["read", "phone_read", "wechat_ui"] });
    expect(result.config.plugins?.allow).toBeUndefined();
  });

  it("preserves existing device settings without writing agent grants", () => {
    const previous: OpenClawConfig = {
      plugins: {
        entries: {
          "phone-reader": {
            enabled: true,
            config: { serial: "phone", wechatUiAllowedAgents: ["service-a"] },
          },
        },
      },
      tools: { alsoAllow: ["group:plugins"] },
    };
    const original = structuredClone(previous);
    const result = planWeChatSetup(previous);
    expect(result.config).toEqual(original);
    expect(previous).toEqual(original);
  });

  it("does not turn empty lists into restrictive policies", () => {
    const result = planWeChatSetup({ plugins: { allow: [] }, tools: { allow: [] } });
    expect(result.config.plugins?.allow).toEqual([]);
    expect(result.config.tools).toEqual({ alsoAllow: ["wechat_ui"] });
  });

  it("keeps per-agent settings and never expands an existing plugin-level grant", () => {
    const agents = { list: [{ id: "other", tools: { allow: ["read"] } }] };
    const result = planWeChatSetup({ agents, tools: { allow: ["read", "phone-reader"] } });
    expect(result.config.agents).toEqual(agents);
    expect(result.config.tools).toEqual({ allow: ["read", "phone-reader"] });
  });

  it.each<OpenClawConfig>([
    { plugins: { enabled: false } },
    { plugins: { deny: ["phone-reader"] } },
    { plugins: { entries: { "phone-reader": { enabled: false } } } },
    { tools: { deny: ["wechat_ui"] } },
    { tools: { deny: ["phone-reader"] } },
    { tools: { deny: ["group:plugins"] } },
    { tools: { deny: ["wechat_*"] } },
  ])("preserves explicit disable and deny policies: %j", (config) => {
    expect(planWeChatSetup(config)).toEqual({ status: "blocked", config });
  });
});
