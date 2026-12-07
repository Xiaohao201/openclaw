import { Type } from "@sinclair/typebox";
import { z } from "zod";
import type { CatalogSaveResult } from "../../infra/skill-catalog-client.js";
import { catalogSkillInputSchema } from "../../infra/skill-catalog-input.js";
import type { CatalogWriteRequest } from "../../infra/skill-catalog-store.js";
import { type AnyAgentTool, jsonResult, ToolInputError } from "./common.js";

const schema = Type.Unsafe(z.toJSONSchema(catalogSkillInputSchema, { target: "draft-7" }));

export function createCatalogSkillSaveTool(options: {
  trustedUserId: () => number;
  sessionKey: string;
  save: (request: CatalogWriteRequest) => Promise<CatalogSaveResult>;
  saved: () => void;
}): AnyAgentTool {
  return {
    name: "skill_save",
    label: "Save skill",
    description:
      "Save a personal skill through the unified catalog. Create with name (stable slug), title (display name), description and content. Before editing, use skill_get and pass id and expectedVersion from that read; update that same ID instead of creating a duplicate. Omitted fields stay unchanged. resourceUpdates merges document attachments (.md/.txt/.json/.html) using path, mediaType, content. Python and other source files must use scriptUpdates with script_name, script_content and language (for example python). Never put a .py file in resourceUpdates or rename it to .txt. scriptUpdates merges by script_name; resources/scripts replace full collections. Scripts are archived as text, never executed by this tool. Correct the named field on SKILL_INVALID; repeating identical invalid input will not help. Public skills use website draft/publish. Check the returned ID/version in the skill list; a receipt does not prove the business workflow ran. Already loaded skills remain unchanged until the next message.",
    parameters: schema,
    execute: async (toolCallId, input, signal) => {
      const result = await options.save({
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
