import { parseArgs } from "node:util";
import { readConfigFileSnapshotForWrite, updateConfig } from "openclaw/plugin-sdk/config-runtime";
import { planWeChatSetup } from "./src/wechat-setup.js";

async function configureWeChat() {
  const { values } = parseArgs({
    options: { "allow-agent": { type: "string", multiple: true } },
    strict: true,
    allowPositionals: false,
  });
  const options = { allowAgents: values["allow-agent"] };
  const { snapshot } = await readConfigFileSnapshotForWrite();
  if (!snapshot.exists || !snapshot.valid) {
    throw new Error(
      "Missing or invalid Gateway config. Check OPENCLAW_CONFIG_PATH and run openclaw config validate.",
    );
  }
  const plan = planWeChatSetup(snapshot.sourceConfig, options);
  if (plan.status === "blocked") {
    console.warn("[phone-reader] Skipped WeChat setup due to an explicit disable or deny policy.");
    return;
  }
  if (plan.status === "updated") {
    // The SDK checks for concurrent edits and preserves references in the source config.
    await updateConfig((current) => planWeChatSetup(current, options).config);
  }
  console.log(
    `[phone-reader] Gateway configuration ${plan.status} (wechat_ui: owners and explicitly allowed agents).`,
  );
}

await configureWeChat();
