import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import type { PluginLogger, PluginRuntime } from "../api.js";
import { createCancellationReconciler } from "./cancellation-reconciler.js";
import type { ChatTurnOptions } from "./chat-pipeline.js";
import { describeHistoryDbError } from "./history-db-retry.js";
import type { HistoryManager } from "./history-manager.js";
import type { ChatCancelMessage, ChatTurnConfig } from "./types.js";

type Options = {
  history: Pick<
    HistoryManager,
    "claimChatRun" | "writeCancellation" | "pendingCancellations" | "getRecord"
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
  const supervisor = createCancellationReconciler({
    logger,
    limit,
    wait: (runId, timeoutMs) => runtime.waitForRun({ runId, timeoutMs }),
    confirm: (task) =>
      history.writeCancellation(
        task,
        {
          cancellationStatus: "cancelled",
          cancelledAt: new Date().toISOString(),
          cancelRequested: true,
        },
        task.runId,
      ),
    escalate: (task) =>
      history.writeCancellation(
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

  // A failed write cannot be converted into a successful delivery. Keep the
  // original unacknowledged during an outage, without replaying the prompt.
  async function durable<T>(write: () => Promise<T>): Promise<T> {
    let failures = 0;
    while (true) {
      signal.throwIfAborted();
      try {
        return await write();
      } catch (error) {
        signal.throwIfAborted();
        const retryMs = Math.min(30_000, 1000 * 2 ** Math.min(failures++, 5));
        if (failures === 1 || failures % 10 === 0) {
          logger.warn(
            `[RABBITMQ_CONSUMER] Cancellation persistence unavailable retryMs=${retryMs} ${describeHistoryDbError(error)}`,
          );
        }
        await delay(retryMs, undefined, { signal, ref: false });
      }
    }
  }
  async function recover() {
    let cursor = 0;
    for (;;) {
      signal.throwIfAborted();
      const rows = await history.pendingCancellations(owner, cursor);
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
    recover: () => durable(recover),
    run: supervisor.run,
    resolveLegacy: async (historyId: number) => {
      const row = await durable(() => history.getRecord(historyId, undefined, true));
      return row ? { historyId, userId: row.userId, sessionId: row.sessionId } : null;
    },
    observed: (turn: ChatCancelMessage) => {
      const cancelObservedAt = new Date().toISOString();
      return durable(() =>
        history.writeCancellation(turn, { cancelRequested: true, cancelObservedAt }),
      );
    },
    forTurn(turn: ChatCancelMessage): NonNullable<ChatTurnOptions["cancellation"]> {
      return {
        policy: { timeoutMs: config.cancelTimeoutMs, maxRetries: config.cancelMaxRetries },
        claim: (runId) => history.claimChatRun(turn, runId, owner),
        save: (fields, runId) => {
          const patch =
            runId === undefined && fields.cancellationStatus === "cancel_timeout"
              ? { ...fields, rabbitRunId: fields.cancelRunId, rabbitRunOwner: owner }
              : fields;
          const write = () => history.writeCancellation(turn, patch, runId);
          // Intermediate states are advisory and must never delay an abort.
          return fields.cancellationStatus === "cancel_timeout" ||
            fields.cancellationStatus === "cancelled"
            ? durable(write)
            : write();
        },
        track: (task, settled) => supervisor.track(task, settled),
      };
    },
    stop() {
      shutdown.abort();
      supervisor.stop();
    },
  };
}
