import { Type } from "@sinclair/typebox";
import { z } from "zod";
import { catalogSkillInputSchema, saveCatalogSkill } from "../../infra/skill-catalog-client.js";
import { type AnyAgentTool, jsonResult, ToolInputError } from "./common.js";

const schema = Type.Unsafe({
  ...z.toJSONSchema(catalogSkillInputSchema, { target: "draft-7" }),
  anyOf: [
    { required: ["name", "description", "content"] },
    { required: ["id", "expectedVersion"] },
    { required: ["name", "expectedVersion"] },
  ],
});

export function createCatalogSkillSaveTool(options: {
  trustedUserId: () => number;
  sessionKey: string;
  saved: () => void;
}): AnyAgentTool {
  return {
    name: "skill_save",
    label: "Save skill",
    description:
      "Save a personal skill through the unified catalog. Create with name (stable slug), title (display name), description and content. Before editing, use skill_get and pass id and expectedVersion from that read. Omitted fields stay unchanged. resourceUpdates/scriptUpdates merge by path; resources/scripts replace full collections. Public skills use website draft/publish. Scripts are stored, not executed. Check the returned ID/version in the skill list; a receipt does not prove the business workflow ran. Already loaded skills remain unchanged until the next message.",
    parameters: schema,
    execute: async (toolCallId, input, signal) => {
      const result = await saveCatalogSkill({
        userId: String(options.trustedUserId()),
        invocationId: toolCallId ? JSON.stringify([options.sessionKey, toolCallId]) : "",
        input,
        signal,
      });
      if (!result.ok) {
        throw new ToolInputError(`${result.code}: ${result.message}`);
      }
      options.saved();
      return jsonResult({
        ...result,
        runtimeVerified: false,
        note: result.enabled
          ? "Saved to the personal catalog. Existing loaded files remain unchanged; the next message can use this version. Archived scripts have not been executed."
          : "Saved successfully; the skill remains disabled. Enable it in the website before use.",
      });
    },
  };
}
