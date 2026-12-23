import type { PluginLogger, PluginRuntime } from "../api.js";
import { isTerminal } from "./cancellation-controller.js";
import type { ChatCancelMessage } from "./types.js";

export type PendingCancellation = ChatCancelMessage & { runId: string; sinceMs: number };
type Entry = {
  task: PendingCancellation;
  settled: boolean;
  onSettled?: () => Promise<void>;
};
type Options = {
  logger: PluginLogger;
  wait: (runId: string, timeoutMs: number) => ReturnType<PluginRuntime["subagent"]["waitForRun"]>;
  confirm: (task: PendingCancellation) => Promise<void>;
  escalate: (task: PendingCancellation) => Promise<void>;
  limit: number;
  intervalMs?: number;
  reviewMs?: number;
};

// Broker prefetch limits unacknowledged deliveries. A durable handoff can ACK a
// delivery earlier than its actual run ends, so account for those runs locally.
export function createCancellationReconciler(opts: Options) {
  const pending = new Map<string, Entry>();
  const queue = new Set<() => void>();
  let active = 0;
  const live = new Set<string>();
  let quarantined = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let checking = false;
  function admit() {
    while (queue.size) {
      if (!stopped && opts.limit > 0 && active + live.size + quarantined >= opts.limit) {
        break;
      }
      const next = queue.values().next().value;
      if (!next) {
        break;
      }
      queue.delete(next);
      active++;
      next();
    }
  }
  async function run<T>(fn: () => Promise<T>) {
    await new Promise<void>((resolve) => {
      queue.add(resolve);
      admit();
    });
    try {
      if (stopped) {
        throw new Error("RabbitMQ service stopped");
      }
      return await fn();
    } finally {
      active--;
      admit();
    }
  }
  function schedule() {
    if (!timer && !checking && !stopped && pending.size) {
      timer = setTimeout(() => {
        timer = undefined;
        void tick();
      }, opts.intervalMs ?? 30_000);
      timer.unref?.();
    }
  }
  async function check(entry: Entry) {
    const { task } = entry;
    try {
      if (!entry.settled) {
        let limit: ReturnType<typeof setTimeout> | undefined;
        try {
          const result = await Promise.race([
            opts.wait(task.runId, 1_000),
            new Promise<undefined>((resolve) => {
              limit = setTimeout(() => resolve(undefined), 3_000);
            }),
          ]);
          entry.settled = !!result && isTerminal(result);
        } catch {
          // An unavailable Gateway can never confirm settlement.
        } finally {
          clearTimeout(limit);
        }
      }
      if (stopped) {
        return;
      }
      if (entry.settled) {
        await opts.confirm(task);
        live.delete(task.runId);
        pending.delete(task.runId);
        opts.logger.info(
          `[CHAT_PIPELINE] Cancellation reconciled historyId=${task.historyId} runId=${task.runId}`,
        );
        if (entry.onSettled) {
          void entry
            .onSettled()
            .catch(() =>
              opts.logger.error(
                `[CHAT_PIPELINE] Late usage settlement requires review historyId=${task.historyId}`,
              ),
            );
        }
      } else if (Date.now() - task.sinceMs >= (opts.reviewMs ?? 600_000)) {
        await opts.escalate(task);
        pending.delete(task.runId);
        // Never spend the same live execution slot twice. After a process restart
        // the old worker is gone and manual review remains recorded in MySQL.
        if (live.delete(task.runId)) {
          quarantined++;
        }
        opts.logger.error(
          `[CHAT_PIPELINE] Cancellation needs manual review historyId=${task.historyId} runId=${task.runId} quarantined=${quarantined}`,
        );
      }
    } catch {
      opts.logger.warn(
        `[CHAT_PIPELINE] Cancellation reconciliation write pending historyId=${task.historyId}`,
      );
    }
  }
  async function tick() {
    checking = true;
    const batch = [...pending.values()].slice(0, 20);
    for (const entry of batch) {
      pending.delete(entry.task.runId);
      pending.set(entry.task.runId, entry);
    }
    await Promise.all(batch.map(check));
    checking = false;
    opts.logger.info(
      `[CHAT_PIPELINE] Cancellation reconciliation active=${active} pending=${pending.size} quarantined=${quarantined} queued=${queue.size}`,
    );
    admit();
    schedule();
  }
  return {
    run,
    track(task: PendingCancellation, onSettled?: () => Promise<void>) {
      if (stopped) {
        return;
      }
      const prior = pending.get(task.runId);
      if (onSettled) {
        live.add(task.runId);
      }
      if (!prior) {
        pending.set(task.runId, { task, settled: false, onSettled });
      } else if (onSettled) {
        prior.onSettled ??= onSettled;
      }
      schedule();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      pending.clear();
      live.clear();
      admit();
    },
  };
}
