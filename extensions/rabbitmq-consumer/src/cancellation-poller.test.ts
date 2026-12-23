import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCancellationPoller } from "./cancellation-poller.js";
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
function watch(count: number) {
  const check = vi.fn<() => Promise<Set<number>>>().mockResolvedValue(new Set());
  const poller = createCancellationPoller({ check, logger });
  const turns = Array.from({ length: count }, (_, i) => {
    const controller = new AbortController();
    const watch = poller.watch({ historyId: i + 1, userId: "u", sessionId: "s" }, controller);
    return { controller, ...watch };
  });
  return { check, poller, turns };
}
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});
it("checks new deliveries without rechecking all active runs or starving the next batch", async () => {
  const { check, poller } = watch(10);
  await vi.advanceTimersByTimeAsync(1_500);
  const next = { historyId: 11, userId: "u", sessionId: "s" };
  poller.watch(next, new AbortController());
  await vi.advanceTimersByTimeAsync(0);
  expect(check).toHaveBeenLastCalledWith([next]);
  await vi.advanceTimersByTimeAsync(500);
  expect(check).toHaveBeenCalledTimes(3);
  poller.stop();
});
it("batches 100 start checks and recurring checks, applies only matching ids", async () => {
  const { check, poller, turns } = watch(100);
  await vi.advanceTimersByTimeAsync(0);
  expect(check).toHaveBeenCalledTimes(1);
  expect(await Promise.all(turns.map((t) => t.ready))).toHaveLength(100);
  check.mockResolvedValue(new Set([8]));
  await vi.advanceTimersByTimeAsync(2_000);
  expect(check).toHaveBeenCalledTimes(2);
  expect(turns.filter((t) => t.controller.signal.aborted)).toEqual([turns[7]]);
  poller.stop();
  expect(vi.getTimerCount()).toBe(0);
});
it("keeps nine starts closed during an outage and shares backoff with later arrivals", async () => {
  const { check, poller, turns } = watch(9);
  check.mockRejectedValue(new Error("private-host"));
  const started = vi.fn();
  void turns[0].ready.then(started);
  await vi.advanceTimersByTimeAsync(0);
  expect(logger.warn).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("private-host");
  poller.watch({ historyId: 10, userId: "u", sessionId: "t" }, new AbortController());
  await vi.advanceTimersByTimeAsync(1_000);
  expect(check).toHaveBeenCalledTimes(1);
  expect(started).not.toHaveBeenCalled();
  check.mockResolvedValue(new Set([2]));
  await vi.advanceTimersByTimeAsync(2_000);
  expect(started).toHaveBeenCalledOnce();
  expect(turns[1].controller.signal.aborted).toBe(true);
  poller.stop();
  expect(vi.getTimerCount()).toBe(0);
});
it("does not apply stale results to a re-registered turn", async () => {
  const { check, poller, turns } = watch(1);
  let finish!: (result: Set<number>) => void;
  check.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await vi.advanceTimersByTimeAsync(0);
  turns[0].remove();
  const next = new AbortController();
  poller.watch({ historyId: 1, userId: "u", sessionId: "s" }, next);
  finish(new Set([1]));
  await vi.advanceTimersByTimeAsync(1);
  expect(next.signal.aborted).toBe(false);
  poller.stop();
});
