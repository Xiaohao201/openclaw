import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createCancellationService } from "./cancellation-service.js";
import type { HistoryManager } from "./history-manager.js";

const turn = { historyId: 42, userId: "user", sessionId: "chat" };
function fixture(stateDir = "test") {
  const history = {
    writeCancellation: vi.fn<HistoryManager["writeCancellation"]>().mockResolvedValue(undefined),
    getRecord: vi.fn<HistoryManager["getRecord"]>().mockResolvedValue(null),
    claimChatRun: vi.fn<HistoryManager["claimChatRun"]>().mockResolvedValue(true),
    pendingCancellations: vi.fn<HistoryManager["pendingCancellations"]>().mockResolvedValue([]),
    checkCancellations: vi.fn<HistoryManager["checkCancellations"]>().mockResolvedValue(new Set()),
  };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const waitForRun = vi.fn(async () => ({ status: "ok" as const }));
  const service = createCancellationService({
    history,
    runtime: { waitForRun },
    logger,
    stateDir,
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
async function tempState() {
  const dir = await mkdtemp(join(tmpdir(), "rabbit-cancel-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const timeout = Object.assign(new Error("private-host"), { code: "PROTOCOL_SEQUENCE_TIMEOUT" });
it("shares a durable receipt across duplicate controls without merging different turns", async () => {
  const { service, history } = fixture();
  let finish!: () => void;
  history.writeCancellation.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finish = resolve;
    }),
  );
  try {
    const first = service.observed(turn);
    const duplicate = service.observed({ ...turn });
    expect(duplicate).toBe(first);
    expect(history.writeCancellation).toHaveBeenCalledOnce();
    finish();
    await Promise.all([first, duplicate]);
    for (let i = 0; i < 100; i++) {
      await service.observed(turn);
    }
    expect(history.writeCancellation).toHaveBeenCalledOnce();
    await service.observed({ ...turn, sessionId: "other" });
    await service.observed({ ...turn, userId: "other" });
    await service.observed({ ...turn, historyId: 43 });
    await service.forTurn(turn).save({ cancellationStatus: "cancelled" }, "run");
    expect(history.writeCancellation).toHaveBeenCalledTimes(5);
  } finally {
    finish();
    service.stop();
  }
});

it("evicts old receipt identities without blocking a fresh cancellation", async () => {
  const { service, history } = fixture();
  try {
    for (let historyId = 1; historyId <= 1025; historyId++) {
      await service.observed({ ...turn, historyId });
    }
    await service.observed({ ...turn, historyId: 1025 });
    await service.observed({ ...turn, historyId: 1 });
    expect(history.writeCancellation).toHaveBeenCalledTimes(1026);
  } finally {
    service.stop();
  }
});

it("caps receipt writes at five and replays only cancellation metadata after restart", async () => {
  const dir = await tempState();
  vi.useFakeTimers();
  const { history, service, logger } = fixture(dir);
  history.writeCancellation.mockRejectedValue(timeout);
  const delivery = { ...turn, message: "private-prompt" };
  const pending = service.observed(delivery);
  try {
    await vi.advanceTimersByTimeAsync(15_000);
    expect(history.writeCancellation).toHaveBeenCalledTimes(5);
    await pending;
    await service.observed(turn);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(history.writeCancellation).toHaveBeenCalledTimes(5);
    const messages = JSON.stringify([logger.warn.mock.calls, logger.error.mock.calls]);
    expect(messages).toContain("historyId=42");
    expect(messages).toContain("operation=writeCancellation");
    expect(messages).toContain("attempt=5/5");
    expect(messages).toContain("PROTOCOL_SEQUENCE_TIMEOUT");
    expect(messages).not.toContain("private-host");
    const files = (await readdir(dir, { recursive: true })).filter((file) =>
      file.endsWith(".json"),
    );
    expect(files).toHaveLength(1);
    expect(await readFile(join(dir, files[0]), "utf8")).not.toContain("private-prompt");
  } finally {
    service.stop();
    await pending.catch(() => {});
  }
  const next = fixture(dir);
  try {
    await next.service.recover();
    await next.service.recover();
    expect(next.history.writeCancellation).toHaveBeenCalledExactlyOnceWith(
      turn,
      { cancelRequested: true, cancelObservedAt: expect.any(String) },
      undefined,
    );
    expect(next.history.claimChatRun).not.toHaveBeenCalled();
    expect(
      (await readdir(dir, { recursive: true })).filter((file) => file.endsWith(".json")),
    ).toHaveLength(0);
  } finally {
    next.service.stop();
  }
});
it("parks the delivery without acknowledging it when both stores fail", async () => {
  const dir = await tempState();
  const file = join(dir, "unwritable");
  await writeFile(file, "occupied");
  vi.useFakeTimers();
  const { history, service, logger } = fixture(file);
  history.writeCancellation.mockRejectedValue(timeout);
  const ack = vi.fn();
  const pending = service.observed(turn).then(ack);
  try {
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() =>
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("unacknowledged")),
    );
    expect(history.writeCancellation).toHaveBeenCalledTimes(5);
    expect(ack).not.toHaveBeenCalled();
  } finally {
    service.stop();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  }
});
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
it("keeps failed handoffs ordered and limits automatic replay after a writer check", async () => {
  const dir = await tempState();
  vi.useFakeTimers();
  const { service, history, logger } = fixture(dir);
  history.writeCancellation.mockRejectedValue(timeout);
  const hooks = service.forTurn(turn);
  try {
    await service.recover();
    const handoff = hooks.save({
      cancellationStatus: "cancel_timeout",
      cancelRequested: true,
      cancelRunId: "classifier",
    });
    await vi.advanceTimersByTimeAsync(15_000);
    await handoff;
    await hooks.save({ cancellationStatus: "cancelled", cancelRequested: true }, "classifier");
    expect(history.writeCancellation).toHaveBeenCalledTimes(5);
    expect(await service.checkCancellations([{ ...turn, sessionId: "wrong" }])).toEqual(new Set());
    await vi.waitFor(() =>
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("next=restart")),
    );
    for (let i = 0; i < 10; i++) {
      expect(await service.checkCancellations([turn])).toEqual(new Set([turn.historyId]));
    }
    expect(history.writeCancellation).toHaveBeenCalledTimes(6);
  } finally {
    service.stop();
  }
  const next = fixture(dir);
  try {
    await next.service.recover();
    expect(next.history.writeCancellation.mock.calls).toEqual([
      [
        turn,
        expect.objectContaining({ rabbitRunId: "classifier", rabbitRunOwner: expect.any(String) }),
        undefined,
      ],
      [turn, expect.objectContaining({ cancellationStatus: "cancelled" }), "classifier"],
    ]);
  } finally {
    next.service.stop();
  }
});

it("caps recovery at the failing page and does not repeat a legacy read budget", async () => {
  const { service, history, logger } = fixture(await tempState());
  vi.useFakeTimers();
  try {
    await service.recover();
    const page = Array.from({ length: 100 }, (_, i) => ({
      ...turn,
      historyId: i + 1,
      runId: "r" + i,
      sinceMs: Date.now(),
    }));
    history.pendingCancellations.mockResolvedValueOnce(page).mockRejectedValue(timeout);
    const failure = expect(service.recover()).rejects.toBe(timeout);
    await vi.advanceTimersByTimeAsync(15_000);
    await failure;
    expect(history.pendingCancellations.mock.calls.map(([, cursor]) => cursor)).toEqual([
      0, 0, 100, 100, 100, 100, 100,
    ]);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("operation=pendingCancellations afterId=100 attempt=5/5"),
    );
    history.getRecord.mockRejectedValue(timeout);
    const legacy = service.resolveLegacy(turn.historyId);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(history.getRecord).toHaveBeenCalledOnce();
    service.stop();
    await expect(legacy).rejects.toMatchObject({ name: "AbortError" });
  } finally {
    service.stop();
  }
});

it("replays a failed startup write on the next healthy writer check", async () => {
  const dir = await tempState();
  vi.useFakeTimers();
  const first = fixture(dir);
  first.history.writeCancellation.mockRejectedValue(timeout);
  try {
    const pending = first.service.observed(turn);
    await vi.advanceTimersByTimeAsync(15_000);
    await pending;
  } finally {
    first.service.stop();
  }
  const { service, history, logger } = fixture(dir);
  try {
    history.writeCancellation.mockRejectedValueOnce(timeout);
    await service.recover();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("next=writer-check"));
    expect(await service.checkCancellations([turn])).toEqual(new Set([42]));
    await vi.waitFor(() =>
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("recovered historyId=42")),
    );
    expect(history.writeCancellation).toHaveBeenCalledTimes(2);
    expect(await service.resolveLegacy(42)).toBeNull();
    expect(history.getRecord).toHaveBeenCalledWith(42, { logger }, true);
  } finally {
    service.stop();
  }
});
