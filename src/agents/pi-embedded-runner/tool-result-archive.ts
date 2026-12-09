import { createHash } from "node:crypto";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { readFileWithinRoot, SafeOpenError, writeFileWithinRoot } from "../../infra/fs-safe.js";

const INLINE_TOOL_RESULT_CHARS = 16_000;
const PREVIEW_HEAD_CHARS = 4_000;
const PREVIEW_TAIL_CHARS = 1_000;

/** A request-only view: the transcript and the agent's original messages remain unchanged. */
export function createToolResultProjector(workspaceDir: string) {
  const saved = new Map<string, Promise<string>>();
  const projected = new WeakMap<AgentMessage, AgentMessage>();

  const archive = (text: string): Promise<string> => {
    const hash = createHash("sha256").update(text).digest("hex");
    const previous = saved.get(hash);
    if (previous) {
      return previous;
    }
    const relativePath = `.openclaw/context/tool-results/${hash}.txt`;
    const pending = (async () => {
      try {
        const existing = await readFileWithinRoot({
          rootDir: workspaceDir,
          relativePath,
          rejectHardlinks: true,
        });
        if (existing.buffer.toString("utf8") !== text) {
          throw new Error("Tool result archive does not match its content");
        }
      } catch (error) {
        if (!(error instanceof SafeOpenError && error.code === "not-found")) {
          throw error;
        }
        await writeFileWithinRoot({ rootDir: workspaceDir, relativePath, data: text });
      }
      return relativePath;
    })();
    saved.set(hash, pending);
    return pending;
  };

  return async (messages: AgentMessage[]): Promise<AgentMessage[]> => {
    let changed = false;
    const result: AgentMessage[] = [];
    for (const message of messages) {
      if (message.role !== "toolResult" || !Array.isArray(message.content)) {
        result.push(message);
        continue;
      }
      const previous = projected.get(message);
      if (previous) {
        result.push(previous);
        changed = true;
        continue;
      }
      const text = message.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n");
      if (text.length <= INLINE_TOOL_RESULT_CHARS) {
        result.push(message);
        continue;
      }
      // Do not shorten anything until the complete returned text has a durable reference.
      const reference = await archive(text);
      const preview = `${text.slice(0, PREVIEW_HEAD_CHARS)}\n\n[Tool output excerpt: ${text.length} characters total. Full returned text saved at workspace-relative file ${reference}. Read selected lines with offset/limit or compute aggregates in code; do not print the entire file.]\n\n${text.slice(-PREVIEW_TAIL_CHARS)}`;
      const next: AgentMessage = {
        ...message,
        content: [
          { type: "text", text: preview },
          ...message.content.filter((block) => block.type !== "text"),
        ],
      };
      projected.set(message, next);
      result.push(next);
      changed = true;
    }
    return changed ? result : messages;
  };
}
