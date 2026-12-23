import { afterEach, expect, it, vi } from "vitest";
import { createCancellationService } from "./cancellation-service.js";
import type { HistoryManager } from "./history-manager.js";

const turn = { historyId: 42, userId: "user", sessionId: "chat" };
function fixture() {
  const history = {
    writeCancellation: vi.fn<HistoryManager["writeCancellation"]>().mockResolvedValue(undefined),
    getRecord: vi.fn<HistoryManager["getRecord"]>().mockResolvedValue(null),
    claimChatRun: vi.fn<HistoryManager["claimChatRun"]>().mockResolvedValue(true),
    pendingCancellations: vi.fn<HistoryManager["pendingCancellations"]>().mockResolvedValue([]),
  };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const waitForRun = vi.fn(async () => ({ status: "ok" as const }));
  const service = createCancellationService({
    history,
    runtime: { waitForRun },
    logger,
    stateDir: "test",
    queue: "test",
    limit: 1,
    config: {
      cancelTimeoutMs: 60_000,
      cancelMaxRetries: 5,
      cancellationPollMs: 2000,
      turnTimeoutMs: 300_000,
      reconcileIntervalMs: 30_000,
      reviewMs: 600_000,
    },
  });
  return { history, service, waitForRun, logger };
}
afterEach(() => {
  vi.useRealTimers();
});
it("recovers only the claiming gateway's pages and waits for confirmation", async () => {
  vi.useFakeTimers();
  const { history, service, waitForRun } = fixture();
  try {
    await service.forTurn(turn).claim("run");
    const owner = history.claimChatRun.mock.calls[0][2];
    const page = Array.from({ length: 100 }, (_, i) => ({
      ...turn,
      historyId: i + 1,
      runId: "run-" + i,
      sinceMs: Date.now(),
    }));
    history.pendingCancellations.mockResolvedValueOnce(page);
    await service.recover();
    expect(history.pendingCancellations.mock.calls).toEqual([
      [owner, 0],
      [owner, 100],
    ]);
    expect(history.writeCancellation).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(waitForRun).toHaveBeenCalledTimes(20);
    expect(history.writeCancellation).toHaveBeenCalledWith(
      page[0],
      expect.objectContaining({ cancellationStatus: "cancelled" }),
      "run-0",
    );
  } finally {
    service.stop();
  }
  expect(vi.getTimerCount()).toBe(0);
});
it("binds a pending classifier to the recovery owner without claiming a chat dispatch", async () => {
  const { history, service } = fixture();
  try {
    await service.recover();
    const owner = history.pendingCancellations.mock.calls[0][0];
    await service
      .forTurn(turn)
      .save({ cancellationStatus: "cancel_timeout", cancelRunId: "classifier" });
    expect(history.writeCancellation).toHaveBeenCalledWith(
      turn,
      expect.objectContaining({ rabbitRunId: "classifier", rabbitRunOwner: owner }),
      undefined,
    );
    expect(history.claimChatRun).not.toHaveBeenCalled();
  } finally {
    service.stop();
  }
});
it("does not acknowledge a failed receipt and interrupts persistence backoff on shutdown", async () => {
  const { history, service, logger } = fixture();
  history.writeCancellation.mockRejectedValue(new Error("private-host"));
  const receipt = service.observed(turn);
  await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledOnce());
  expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("private-host");
  service.stop();
  await expect(receipt).rejects.toMatchObject({ name: "AbortError" });
  expect(history.writeCancellation).toHaveBeenCalledOnce();
});
it("keeps advisory writes off the abort path and retries a failed durable handoff", async () => {
  const { history, service } = fixture();
  try {
    const hooks = service.forTurn(turn);
    history.writeCancellation.mockRejectedValueOnce(new Error("offline"));
    await expect(hooks.save({ cancellationStatus: "cancelling" }, "run")).rejects.toThrow(
      "offline",
    );
    history.writeCancellation.mockRejectedValueOnce(new Error("offline"));
    await hooks.save({ cancellationStatus: "cancel_timeout" }, "run");
    expect(history.writeCancellation).toHaveBeenCalledTimes(3);
    expect(history.claimChatRun).not.toHaveBeenCalled();
  } finally {
    service.stop();
  }
});
