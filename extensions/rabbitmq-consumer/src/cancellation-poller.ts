import type { PluginLogger } from "../api.js";
import { historyDbErrorCode } from "./history-db-retry.js";
import type { ChatCancelMessage } from "./types.js";

type Watch = {
  message: ChatCancelMessage;
  controller: AbortController;
  release: () => void;
  initial: boolean;
};

// One writer query serves every running turn in this consumer. Never overlap
// queries or let fresh deliveries bypass an outage backoff.
export function createCancellationPoller(opts: {
  check: (messages: ChatCancelMessage[]) => Promise<Set<number>>;
  logger: PluginLogger;
  intervalMs?: number;
}) {
  const interval = opts.intervalMs ?? 2_000;
  const watches = new Set<Watch>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let polling = false;
  let failures = 0;
  let retryAt = 0;
  let nextBatchAt = 0;
  function schedule(delay: number) {
    if (stopped || polling || !watches.size) {
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(
      () => {
        void poll();
      },
      Math.max(delay, retryAt - Date.now()),
    );
    timer.unref?.();
  }
  async function poll() {
    if (stopped || !watches.size) {
      return;
    }
    polling = true;
    const started = Date.now();
    const full = started >= nextBatchAt;
    const batch = [...watches].filter((entry) => full || entry.initial);
    try {
      if (!batch.length) {
        return;
      }
      const cancelled = await opts.check(batch.map((w) => w.message));
      if (stopped) {
        return;
      }
      if (failures) {
        opts.logger.info(
          `[RABBITMQ_CONSUMER] Cancellation DB recovered failures=${failures} elapsedMs=${Date.now() - started}`,
        );
      }
      failures = 0;
      retryAt = 0;
      if (full) {
        nextBatchAt = Date.now() + interval;
      }
      for (const entry of batch) {
        if (!watches.has(entry)) {
          continue;
        }
        if (cancelled.has(entry.message.historyId)) {
          entry.controller.abort();
        }
        entry.initial = false;
        entry.release();
      }
    } catch (error) {
      if (stopped) {
        return;
      }
      failures++;
      const delay = Math.min(30_000, interval * 2 ** Math.min(failures - 1, 5));
      retryAt = Date.now() + delay;
      opts.logger.warn(
        `[RABBITMQ_CONSUMER] Cancellation DB unavailable operation=checkCancellations affectedTasks=${batch.length} elapsedMs=${Date.now() - started} retryMs=${delay} code=${historyDbErrorCode(error)} consecutiveFailures=${failures}`,
      );
    } finally {
      polling = false;
      schedule([...watches].some((w) => w.initial) ? 0 : nextBatchAt - Date.now());
    }
  }
  return {
    watch(message: ChatCancelMessage, controller: AbortController) {
      let release!: () => void;
      const ready = new Promise<void>((resolve) => {
        release = resolve;
      });
      const entry: Watch = { message, controller, release, initial: true };
      const remove = () => {
        controller.signal.removeEventListener("abort", remove);
        watches.delete(entry);
        if (!watches.size) {
          clearTimeout(timer);
        }
        release();
      };
      if (stopped || controller.signal.aborted) {
        remove();
      } else {
        watches.add(entry);
        controller.signal.addEventListener("abort", remove, { once: true });
        schedule(0);
      }
      return { ready, remove };
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      for (const w of watches) {
        w.release();
      }
      watches.clear();
    },
  };
}
