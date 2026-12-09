import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createToolResultProjector } from "./tool-result-archive.js";
import { installToolResultContextGuard } from "./tool-result-context-guard.js";

function toolContent(message: AgentMessage) {
  if (message.role !== "toolResult") {
    throw new Error("Expected a tool result");
  }
  return message.content;
}

describe("tool result archive", () => {
  let workspaceDir: string;
  beforeEach(async () => {
    workspaceDir = await mkdtemp(path.join(os.tmpdir(), "tool-context-"));
  });
  afterEach(async () => {
    await rm(workspaceDir, { recursive: true, force: true });
  });

  it("sends bounded evidence with recoverable originals and a stable prefix on the next tool round", async () => {
    const raw = "full database row\n".repeat(10000);
    const first: AgentMessage[] = [
      {
        role: "toolResult",
        toolCallId: "call1",
        toolName: "search",
        content: [{ type: "text", text: raw }],
        timestamp: 1,
        isError: false,
      },
    ];
    const originalBytes = JSON.stringify(first);
    const agent: {
      transformContext?: (messages: AgentMessage[], signal: AbortSignal) => Promise<AgentMessage[]>;
    } = {};
    installToolResultContextGuard({
      agent,
      contextWindowTokens: 1_000_000,
      projectMessages: createToolResultProjector(workspaceDir),
    });
    const projected = await agent.transformContext!(first, new AbortController().signal);
    expect(JSON.stringify(first)).toBe(originalBytes);
    const text = JSON.stringify(projected);
    expect(text.length).toBeLessThan(7000);
    const reference = /\.openclaw\/context\/tool-results\/[a-f0-9]+\.txt/u.exec(text)?.[0];
    expect(reference).toBeDefined();
    expect(await readFile(path.join(workspaceDir, reference!), "utf8")).toBe(raw);
    const second: AgentMessage[] = [
      ...first,
      { role: "user", content: "Now inspect row 42", timestamp: 2 },
    ];
    const next = await agent.transformContext!(second, new AbortController().signal);
    expect(JSON.stringify(next[0])).toBe(JSON.stringify(projected[0]));
    expect(next[1]).toBe(second[1]);
    const reloaded = await createToolResultProjector(workspaceDir)(JSON.parse(originalBytes));
    expect(JSON.stringify(reloaded)).toBe(JSON.stringify(projected));
    const repeated = await createToolResultProjector(workspaceDir)([
      first[0],
      { ...first[0], timestamp: 3 },
    ]);
    expect(toolContent(repeated[0])).toEqual(toolContent(repeated[1]));
    await writeFile(path.join(workspaceDir, reference!), "changed archive");
    await expect(createToolResultProjector(workspaceDir)(first)).rejects.toThrow("does not match");
    expect(JSON.stringify(first)).toBe(originalBytes);
  });

  it("does not shorten instructions, small tool results, or discard image blocks", async () => {
    const project = createToolResultProjector(workspaceDir);
    const user: AgentMessage = {
      role: "user",
      content: "requirements ".repeat(2000),
      timestamp: 1,
    };
    const tool: AgentMessage = {
      role: "toolResult",
      toolCallId: "x",
      toolName: "read",
      content: [{ type: "text", text: "small" }],
      timestamp: 2,
      isError: false,
    };
    const input = [user, tool];
    expect(await project(input)).toBe(input);
    const image = { type: "image" as const, data: "AA==", mimeType: "image/png" };
    const mixed: AgentMessage = {
      ...tool,
      content: [{ type: "text", text: "details ".repeat(5000) }, image],
    };
    const result = await project([mixed]);
    expect(toolContent(result[0])).toContainEqual(image);
    expect(result[0]).toMatchObject({ toolCallId: "x", isError: false });
  });
});
