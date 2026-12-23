import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks";

type DelaySampler = Pick<
  IntervalHistogram,
  "enable" | "disable" | "reset" | "count" | "max" | "percentile"
>;

/** One aggregate per window. Even a long stall produces at most one warning. */
export function startEventLoopMonitor(
  log: { warn: (message: string) => void; debug: (message: string) => void },
  histogram: DelaySampler = monitorEventLoopDelay({ resolution: 20 }),
): () => void {
  histogram.enable();
  const timer = setInterval(() => {
    if (histogram.count > 0) {
      const maxMs = Math.round(histogram.max / 1e6);
      const p99Ms = Math.round(histogram.percentile(99) / 1e6);
      const message = `event-loop delay maxMs=${maxMs} p99Ms=${p99Ms} samples=${histogram.count}`;
      if (maxMs >= 500) {
        log.warn(message);
      } else {
        log.debug(message);
      }
    }
    histogram.reset();
  }, 30_000);
  timer.unref();
  let stopped = false;
  return () => {
    if (!stopped) {
      stopped = true;
      clearInterval(timer);
      histogram.disable();
    }
  };
}
