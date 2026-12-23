import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCancellationReconciler } from "./cancellation-reconciler.js";

const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});
const item = (n: number) => ({
  historyId: n,
  runId: "run-" + n,
  userId: "u",
  sessionId: "s",
  sinceMs: Date.now(),
});
function fixture() {
  const wait = vi
    .fn<() => Promise<{ status: "ok" | "timeout"; endedAt?: number }>>()
    .mockResolvedValue({ status: "timeout" });
  const confirm = vi.fn(async () => {});
  const escalate = vi.fn(async () => {});
  const reconcile = createCancellationReconciler({ logger, wait, confirm, escalate, limit: 1 });
  return { wait, confirm, escalate, reconcile };
}
it("keeps the execution slot while a late cancellation is unconfirmed, then settles once", async () => {
  const { wait, confirm, reconcile } = fixture();
  const late = vi.fn(async () => {});
  const task = item(1);
  reconcile.track(task, late);
  reconcile.track(task);
  const work = vi.fn(async () => {});
  const result = reconcile.run(work);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(work).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
  wait.mockResolvedValue({ status: "timeout", endedAt: 999 });
  await vi.advanceTimersByTimeAsync(30_000);
  await result;
  expect(work).toHaveBeenCalledOnce();
  expect(late).toHaveBeenCalledOnce();
  expect(confirm).toHaveBeenCalledOnce();
  expect(wait).toHaveBeenCalledTimes(2);
  reconcile.stop();
  expect(vi.getTimerCount()).toBe(0);
});
it("allows new work while reconciling historical runs from a prior process", async () => {
  const { reconcile } = fixture();
  reconcile.track(item(1));
  const work = vi.fn(async () => {});
  const result = reconcile.run(work);
  await vi.advanceTimersByTimeAsync(0);
  expect(work).toHaveBeenCalledOnce();
  await result;
  reconcile.stop();
});
it("limits recovery batches, rotates entries, and escalates unresolved runs", async () => {
  const { wait, confirm, escalate, reconcile } = fixture();
  for (let i = 1; i <= 22; i++) {
    reconcile.track(item(i));
  }
  await vi.advanceTimersByTimeAsync(30_000);
  expect(wait).toHaveBeenCalledTimes(20);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(wait).toHaveBeenCalledWith("run-22", expect.any(Number));
  await vi.advanceTimersByTimeAsync(600_000);
  expect(escalate).toHaveBeenCalledTimes(22);
  expect(confirm).not.toHaveBeenCalled();
  const count = wait.mock.calls.length;
  await vi.advanceTimersByTimeAsync(120_000);
  expect(wait).toHaveBeenCalledTimes(count);
  reconcile.stop();
});
it("does not lose a terminal result on a transient write failure", async () => {
  const { wait, confirm, reconcile } = fixture();
  wait.mockResolvedValueOnce({ status: "ok" });
  confirm.mockRejectedValueOnce(new Error("offline"));
  reconcile.track(item(1));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(wait).toHaveBeenCalledTimes(1);
  expect(confirm).toHaveBeenCalledTimes(2);
  reconcile.stop();
});
