import { afterEach, describe, expect, it, vi } from "vitest";
import { waitForAgentJob } from "../gateway/server-methods/agent-job.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import {
  createSubscribedSessionHarness,
  emitAssistantLifecycleErrorAndEnd,
} from "./pi-embedded-subscribe.e2e-harness.js";

describe("managed lifecycle recovery", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["ok", "error", "timeout"])(
    "waits through compaction until the owner's final %s outcome",
    async (status) => {
      vi.useFakeTimers();
      const runId = `managed-compaction-recovery-${status}`;
      const harness = createSubscribedSessionHarness({ runId, lifecycleTerminalOwner: "caller" });
      const settled = vi.fn();
      const wait = waitForAgentJob({ runId, timeoutMs: 600_000 }).then(settled);
      try {
        harness.emit({ type: "agent_start" });
        emitAssistantLifecycleErrorAndEnd({
          emit: harness.emit,
          errorMessage: "400 Range of input length should be [1, 983616]",
          provider: "qwen",
          model: "qwen3.8-flash",
        });
        harness.emit({ type: "auto_compaction_start", reason: "overflow" });
        await vi.advanceTimersByTimeAsync(240_000);
        expect(settled).not.toHaveBeenCalled();
        harness.emit({ type: "auto_compaction_end", aborted: false, willRetry: true });
        harness.emit({ type: "agent_start" });
        await vi.advanceTimersByTimeAsync(20_000);
        expect(settled).not.toHaveBeenCalled();
        emitAgentEvent({
          runId,
          stream: "lifecycle",
          data: {
            phase: status === "error" ? "error" : "end",
            aborted: status === "timeout",
            endedAt: Date.now(),
          },
        });
        await vi.advanceTimersByTimeAsync(16_000);
        await wait;
        expect(settled).toHaveBeenCalledWith(expect.objectContaining({ status }));
      } finally {
        harness.subscription.unsubscribe();
        await vi.runOnlyPendingTimersAsync();
      }
    },
  );
});
