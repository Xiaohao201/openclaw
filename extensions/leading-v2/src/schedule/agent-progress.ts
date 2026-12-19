import type { PluginRuntime } from "../../api.js";
import type { RunProgress } from "./run-progress.js";

/** Never copy model text, tool names/arguments/results, or errors into public progress. */
export function observeAgentProgress(
  events: Pick<PluginRuntime["events"], "onAgentEvent"> | undefined,
  sessionKey: string,
  progress: RunProgress | undefined,
): { bind: (runId: string) => void; stop: () => void } {
  let runId: string | undefined;
  let started = false;
  let lastPhase: string | undefined;
  const pending: Parameters<Parameters<PluginRuntime["events"]["onAgentEvent"]>[0]>[0][] = [];
  const accept = (event: (typeof pending)[number]) => {
    if (!progress || event.runId !== runId) {
      return;
    }
    const { stream, data } = event;
    if (stream === "lifecycle" && data.phase === "start") {
      if (!started) {
        progress.stage("started", "started");
      }
      started = true;
    } else if (stream === "tool" && (data.phase === "start" || data.phase === "result")) {
      if (!started) {
        progress.stage("started", "started");
      }
      started = true;
      const stage = data.phase === "start" ? "tool" : "tool_done";
      progress.stage(
        stage,
        typeof data.toolCallId === "string" ? `${stage}:${data.toolCallId}` : undefined,
      );
      lastPhase = "tool";
    } else if (stream === "assistant" && typeof data.delta === "string" && data.delta.trim()) {
      if (!started) {
        progress.stage("started", "started");
      }
      started = true;
      if (lastPhase !== "writing") {
        progress.stage("writing");
      }
      lastPhase = "writing";
    }
  };
  const unsubscribe = progress
    ? events?.onAgentEvent((event) => {
        if (runId) {
          accept(event);
        }
        // Buffer only public event metadata until dispatch returns its runtime identity.
        else if (event.sessionKey === sessionKey && pending.length < 256) {
          pending.push({
            ...event,
            data: {
              phase: event.data.phase,
              toolCallId: event.data.toolCallId,
              delta: typeof event.data.delta === "string" && event.data.delta.trim() ? "text" : "",
            },
          });
        }
      })
    : undefined;
  return {
    bind(id) {
      runId = id;
      for (const event of pending) {
        accept(event);
      }
      pending.length = 0;
    },
    stop() {
      unsubscribe?.();
      pending.length = 0;
    },
  };
}
