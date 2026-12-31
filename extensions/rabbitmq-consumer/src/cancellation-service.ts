import { createHash } from "node:crypto";
import { hostname } from "node:os";
import type { PluginLogger, PluginRuntime } from "../api.js";
import { createCancellationOutbox } from "./cancellation-outbox.js";
import { createCancellationReconciler } from "./cancellation-reconciler.js";
import type { ChatTurnOptions } from "./chat-pipeline.js";
import { describeHistoryDbError, historyDbErrorCode, waitForRetry } from "./history-db-retry.js";
import type { HistoryManager } from "./history-manager.js";
import type { ChatCancelMessage, ChatTurnConfig } from "./types.js";

const MAX_ATTEMPTS = 5;
const MAX_RECENT_RECEIPTS = 1_024;
type Options = {
  history: Pick<
    HistoryManager,
    | "claimChatRun"
    | "writeCancellation"
    | "pendingCancellations"
    | "getRecord"
    | "checkCancellations"
  >;
  runtime: Pick<PluginRuntime["subagent"], "waitForRun">;
  logger: PluginLogger;
  config: ChatTurnConfig;
  stateDir: string;
  queue: string;
  limit: number;
};

export function createCancellationService({
  history,
  runtime,
  logger,
  config,
  stateDir,
  queue,
  limit,
}: Options) {
  const shutdown = new AbortController();
  const { signal } = shutdown;
  // Only the Gateway that owned the run can authoritatively observe its lifecycle.
  const owner = createHash("sha256")
    .update(JSON.stringify([hostname(), stateDir, queue]))
    .digest("hex");
  const outbox = createCancellationOutbox({ stateDir, owner, history, logger, signal });
  const writing = new Map<string, Promise<void>>();
  const recorded = new Set<string>();
  const supervisor = createCancellationReconciler({
    logger,
    limit,
    wait: (runId, timeoutMs) => runtime.waitForRun({ runId, timeoutMs }),
    confirm: (task) =>
      persist(
        task,
        {
          cancellationStatus: "cancelled",
          cancelledAt: new Date().toISOString(),
          cancelRequested: true,
        },
        task.runId,
      ),
    escalate: (task) =>
      persist(
        task,
        {
          cancellationStatus: "cancel_timeout",
          cancelReviewAt: new Date().toISOString(),
        },
        task.runId,
      ),
    intervalMs: config.reconcileIntervalMs,
    reviewMs: config.reviewMs,
  });

  async function bounded<T>(context: string, operation: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      signal.throwIfAborted();
      const started = Date.now();
      try {
        return await operation();
      } catch (error) {
        signal.throwIfAborted();
        const detail = `[RABBITMQ_CONSUMER] Cancellation persistence unavailable ${context} attempt=${attempt}/${MAX_ATTEMPTS} elapsedMs=${Date.now() - started} code=${historyDbErrorCode(error)}`;
        if (attempt >= MAX_ATTEMPTS) {
          logger.error(`${detail} retryMs=none`);
          throw error;
        }
        const retryMs = 1000 * 2 ** (attempt - 1);
        logger.warn(`${detail} retryMs=${retryMs}`);
        await waitForRetry(retryMs, signal);
      }
    }
  }

  // Rejecting a delivery would nack without requeue. Leave it with the broker
  // until shutdown if there is no safe place to store its cancellation.
  function park(context: string): Promise<never> {
    signal.throwIfAborted();
    logger.error(`[RABBITMQ_CONSUMER] Delivery unacknowledged until restart ${context}`);
    return new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }

  async function persist(turn: ChatCancelMessage, fields: Record<string, unknown>, runId?: string) {
    const state = fields.cancelReviewAt
      ? "review"
      : typeof fields.cancellationStatus === "string"
        ? fields.cancellationStatus
        : "observed";
    const context = `operation=writeCancellation historyId=${turn.historyId} state=${state}`;
    // A classifier handoff can create the run ID needed by a later confirmation.
    if (!outbox.matches(turn)) {
      try {
        await bounded(context, () => history.writeCancellation(turn, fields, runId));
        return;
      } catch {
        signal.throwIfAborted();
      }
    }
    try {
      await outbox.enqueue(turn, fields, runId);
    } catch (error) {
      await park(`${context} storageCode=${historyDbErrorCode(error)}`);
    }
  }
  async function recover() {
    await outbox.load();
    await outbox.drain(true);
    let cursor = 0;
    for (;;) {
      signal.throwIfAborted();
      const rows = await bounded(`operation=pendingCancellations afterId=${cursor}`, () =>
        history.pendingCancellations(owner, cursor),
      );
      for (const row of rows) {
        supervisor.track(row);
      }
      if (rows.length < 100) {
        return;
      }
      cursor = rows[rows.length - 1].historyId;
    }
  }
  return {
    signal,
    recover,
    async checkCancellations(this: void, messages: ChatCancelMessage[]) {
      await outbox.load();
      // A concurrent replay may remove a local receipt while the SELECT is in flight.
      const local = messages.filter(outbox.matches);
      const cancelled = await history.checkCancellations(messages);
      for (const turn of local) {
        cancelled.add(turn.historyId);
      }
      void outbox.drain(false).catch(() => {
        if (!signal.aborted) {
          logger.error("[RABBITMQ_CONSUMER] Cancellation recovery interrupted");
        }
      });
      return cancelled;
    },
    run: supervisor.run,
    resolveLegacy: async (historyId: number) => {
      signal.throwIfAborted();
      try {
        // getRecord already has a four-attempt budget. Never multiply it.
        const row = await history.getRecord(historyId, { logger }, true);
        return row ? { historyId, userId: row.userId, sessionId: row.sessionId } : null;
      } catch (error) {
        return park(`legacy historyId=${historyId} ${describeHistoryDbError(error)}`);
      }
    },
    // Only deduplicate the receipt. The consumer still signals every matching
    // active turn and its terminal writes have their own persistence path.
    observed: (turn: ChatCancelMessage): Promise<void> => {
      if (signal.aborted) {
        return Promise.reject(signal.reason);
      }
      const key = JSON.stringify([turn.historyId, turn.userId, turn.sessionId]);
      const pending = writing.get(key);
      if (pending) {
        return pending;
      }
      if (recorded.has(key)) {
        return Promise.resolve();
      }
      const cancelObservedAt = new Date().toISOString();
      const receipt = persist(turn, { cancelRequested: true, cancelObservedAt })
        .then(() => {
          if (signal.aborted) {
            return;
          }
          recorded.add(key);
          if (recorded.size > MAX_RECENT_RECEIPTS) {
            const oldest = recorded.values().next();
            if (!oldest.done) {
              recorded.delete(oldest.value);
            }
          }
        })
        .finally(() => writing.delete(key));
      writing.set(key, receipt);
      return receipt;
    },
    forTurn(turn: ChatCancelMessage): NonNullable<ChatTurnOptions["cancellation"]> {
      return {
        owner,
        policy: { timeoutMs: config.cancelTimeoutMs, maxRetries: config.cancelMaxRetries },
        claim: (runId) => history.claimChatRun(turn, runId, owner),
        save: (fields, runId) => {
          const patch =
            runId === undefined && fields.cancellationStatus === "cancel_timeout"
              ? { ...fields, rabbitRunId: fields.cancelRunId, rabbitRunOwner: owner }
              : fields;
          // Intermediate states are advisory and must never delay an abort.
          return fields.cancellationStatus === "cancel_timeout" ||
            fields.cancellationStatus === "cancelled"
            ? persist(turn, patch, runId)
            : history.writeCancellation(turn, patch, runId);
        },
        track: (task, settled) => supervisor.track(task, settled),
      };
    },
    stop() {
      shutdown.abort();
      writing.clear();
      recorded.clear();
      supervisor.stop();
    },
  };
}
