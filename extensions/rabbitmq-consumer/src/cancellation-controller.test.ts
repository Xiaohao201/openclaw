import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runWithCancellation } from "./cancellation-controller.js";

const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
const never = () => new Promise<never>(() => {});
function fixture(abort = vi.fn<() => boolean | Promise<boolean>>(() => false)) {
  const controller = new AbortController();
  const wait = vi.fn<() => Promise<{ status: "ok" | "timeout"; endedAt?: number }>>(async () => ({
    status: "timeout",
  }));
  const progress = vi.fn();
  const start = vi.fn(async () => ({ runId: "run" }));
  const execute = () =>
    runWithCancellation({
      signal: controller.signal,
      runId: "run",
      historyId: 23431,
      logger,
      start,
      wait,
      abort,
      turnTimeoutMs: 300_000,
      progress,
      onStarted: vi.fn(),
    });
  return { controller, wait, progress, abort, start, execute };
}

describe("RabbitMQ cancellation budget", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });
  it("bounds repeated rejections and hands off without inventing a terminal state", async () => {
    const f = fixture();
    const result = f.execute();
    await vi.advanceTimersByTimeAsync(1);
    f.controller.abort();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(f.abort).toHaveBeenCalledTimes(6);
    expect(f.progress).not.toHaveBeenCalledWith(
      expect.objectContaining({ cancellationStatus: "cancel_timeout" }),
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toMatchObject({ kind: "unconfirmed", runId: "run", attempts: 6 });
    expect(vi.getTimerCount()).toBe(0);
  });
  it("stops issuing aborts after acceptance but waits for a real terminal event", async () => {
    const f = fixture();
    f.abort.mockReturnValue(true);
    const result = f.execute();
    await vi.advanceTimersByTimeAsync(1);
    f.controller.abort();
    await vi.advanceTimersByTimeAsync(12_000);
    f.wait.mockResolvedValue({ status: "timeout", endedAt: 123 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await result).toMatchObject({ kind: "settled", result: { endedAt: 123 } });
    expect(f.abort).toHaveBeenCalledTimes(1);
    expect(f.progress).toHaveBeenCalledWith(
      expect.objectContaining({ cancellationStatus: "cancel_accepted" }),
    );
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(["start", "wait"] as const)("bounds a hung %s and hung abort", async (operation) => {
    const f = fixture();
    f.abort.mockImplementation(never);
    f[operation].mockImplementation(never);
    const result = f.execute();
    await vi.advanceTimersByTimeAsync(1);
    f.controller.abort();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await result).toMatchObject({ kind: "unconfirmed" });
    expect(f.abort.mock.calls.length).toBeLessThanOrEqual(6);
    expect(f.abort.mock.calls.length).toBeGreaterThan(0);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("does not apply the cancellation deadline to healthy long tasks", async () => {
    const f = fixture();
    const result = f.execute();
    await vi.advanceTimersByTimeAsync(90_000);
    f.wait.mockResolvedValue({ status: "ok" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await result).toMatchObject({ kind: "settled" });
    expect(f.abort).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
