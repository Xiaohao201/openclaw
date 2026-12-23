import { expect, it, vi } from "vitest";
import { startEventLoopMonitor } from "./event-loop-monitor.js";

it("aggregates stalls, resets windows and releases the sampler on shutdown", () => {
  vi.useFakeTimers();
  const histogram = {
    enable: vi.fn(),
    disable: vi.fn(),
    reset: vi.fn(),
    count: 100,
    max: 24_000_000,
    percentile: vi.fn(() => 21_000_000),
  };
  const log = { warn: vi.fn(), debug: vi.fn() };
  const stop = startEventLoopMonitor(log, histogram);
  try {
    expect(histogram.enable).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(30_000);
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.debug).toHaveBeenCalledOnce();
    histogram.max = 3_521_000_000;
    vi.advanceTimersByTime(30_000);
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("maxMs=3521 p99Ms=21"),
    );
    expect(histogram.reset).toHaveBeenCalledTimes(2);
    stop();
    vi.advanceTimersByTime(60_000);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(histogram.disable).toHaveBeenCalledOnce();
  } finally {
    stop();
    vi.useRealTimers();
  }
});
