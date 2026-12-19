import { expect, it, vi } from "vitest";
import type { PluginRuntime } from "../../api.js";
import { observeAgentProgress } from "./agent-progress.js";
import type { RunProgress } from "./run-progress.js";

it("maps confirmed run events without leaking tool payloads or accepting chat events", () => {
  let listener: Parameters<PluginRuntime["events"]["onAgentEvent"]>[0] = () => {};
  const unsubscribe = vi.fn();
  const events = {
    onAgentEvent: (fn: typeof listener) => {
      listener = fn;
      return unsubscribe;
    },
  } satisfies Pick<PluginRuntime["events"], "onAgentEvent">;
  const progress: RunProgress = {
    identity: { taskId: "task", runId: "schedule-run", firedAt: 1 },
    stage: vi.fn(),
    heartbeat: vi.fn(),
    finish: vi.fn(),
  };
  const observer = observeAgentProgress(events, "test:sched", progress);
  const emit = (runId: string, stream: string, data: Record<string, unknown>) =>
    listener({
      runId,
      sessionKey: "test:sched",
      stream,
      data,
      seq: 1,
      ts: 1,
    });
  emit("model-run", "lifecycle", { phase: "start" });
  emit("chat-run", "tool", { phase: "start", args: "private" });
  observer.bind("model-run");
  emit("model-run", "thinking", { text: "private reasoning" });
  emit("model-run", "tool", { phase: "start", toolCallId: "call", args: "private" });
  emit("model-run", "tool", { phase: "result", toolCallId: "call", result: "private" });
  emit("model-run", "assistant", { delta: "private answer" });
  emit("model-run", "assistant", { delta: "more answer" });
  expect(vi.mocked(progress.stage).mock.calls).toEqual([
    ["started", "started"],
    ["tool", "tool:call"],
    ["tool_done", "tool_done:call"],
    ["writing"],
  ]);
  observer.stop();
  expect(unsubscribe).toHaveBeenCalledOnce();
});
