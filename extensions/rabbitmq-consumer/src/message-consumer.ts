import type amqplib from "amqplib";
import type { PluginLogger } from "../api.js";
import { InvalidDelivery, routeTurn, scopeForTurn } from "../routing.js";
import { createCancellationPoller } from "./cancellation-poller.js";
import { createKeyedSerialQueue } from "./keyed-serial-queue.js";
import { parseCancel, parseMessage, parseWarmup } from "./message-handler.js";
import type { ChatCancelMessage, ChatMessage } from "./types.js";

export interface MessageConsumerDeps {
  routing?: { namespace: string; base: string; shardCount: number; service?: string };
  logger: PluginLogger;
  /** Best-effort per-user agent warmup (chat-pipeline.warmupAgent). */
  runWarmup: (userId: string) => Promise<unknown>;
  /** Full chat pipeline for one parsed message (chat-pipeline.processChatMessage). */
  runChat: (chatMsg: ChatMessage, abortSignal: AbortSignal) => Promise<unknown>;
  /** Authoritative writer-DB check; independent of control-queue delivery. */
  checkCancellations?: (messages: ChatCancelMessage[]) => Promise<Set<number>>;
  shutdown?: AbortSignal;
  resolveLegacy?: (historyId: number) => Promise<ChatCancelMessage | null>;
  cancellationPollMs?: number;
  onCancellationObserved?: (chatMsg: ChatCancelMessage) => Promise<void>;
}

type RegisteredTurn = {
  chatMsg: ChatMessage;
  identity: () => ChatCancelMessage;
  controller: AbortController;
  completion: Promise<void>;
  receipt: () => Promise<void> | undefined;
};

function matchesTurn(cancel: ChatCancelMessage, chatMsg: ChatCancelMessage): boolean {
  return (
    cancel.historyId === chatMsg.historyId &&
    cancel.userId === chatMsg.userId &&
    cancel.sessionId === chatMsg.sessionId
  );
}

/**
 * Build the RabbitMQ message handler with per-conversation serialization.
 *
 * With prefetch > 1 the broker hands us several messages at once. Different
 * conversation windows must run concurrently (the gateway schedules their
 * independent session lanes), but messages inside one window must stay strictly
 * ordered: the pipeline's
 * pre-processing (LLM topic pick, attachment download, DB writes) has variable
 * latency, so without this a later message could reach the session lane first —
 * reordering replies and burning the turn's waitForRun budget while queued.
 *
 * Parsing and key resolution happen synchronously (before the first await) so
 * broker delivery order becomes per-session chain order. Legacy messages with
 * no session id use their history id as an isolated lane instead of blocking
 * every other window owned by the same user. The returned promise
 * settles only after the message's queued turn fully completes, keeping the
 * caller's ack-on-success / nack-on-error semantics intact.
 */
export function createMessageConsumer(
  deps: MessageConsumerDeps,
): (msg: amqplib.ConsumeMessage, queue?: string) => Promise<void> {
  const enqueue = createKeyedSerialQueue();
  const poller = deps.checkCancellations
    ? createCancellationPoller({
        check: deps.checkCancellations,
        logger: deps.logger,
        intervalMs: deps.cancellationPollMs,
      })
    : undefined;
  deps.shutdown?.addEventListener("abort", () => poller?.stop(), { once: true });
  const registeredTurns = new Map<number, RegisteredTurn>();
  const pendingCancels = new Map<number, ChatCancelMessage>();

  return async (msg, queue) => {
    const validate = (turn: ChatCancelMessage, kind: "chat" | "cancel" | "warmup") => {
      const route = deps.routing;
      if (!route) {
        return;
      }
      if (route.service) {
        if (kind !== "chat" || !/^wf-[1-9]\d*-[1-9]\d*$/u.test(turn.sessionId)) {
          throw new InvalidDelivery();
        }
        scopeForTurn(route.namespace, turn);
      } else if (
        routeTurn(route.base, route, turn, kind === "cancel" ? "cancel" : "chat") !== queue
      ) {
        throw new InvalidDelivery();
      }
    };
    // Warmup envelopes carry no history id and must be handled before
    // parseMessage (which would reject them). Best-effort, fire silently.
    // A session-aware warmup stays ordered with that window's first chat turn,
    // without blocking the same user's other windows.
    const warmup = parseWarmup(msg.content);
    if (warmup) {
      validate({ ...warmup, sessionId: warmup.sessionId || "warmup", historyId: 1 }, "warmup");
      deps.logger.info(`[RABBITMQ_CONSUMER] Warmup request: userId=${warmup.userId}`);
      const lane = warmup.sessionId
        ? `user:${warmup.userId}:session:${warmup.sessionId}`
        : `user:${warmup.userId}:warmup`;
      return enqueue(lane, async () => {
        await deps.runWarmup(warmup.userId);
      });
    }

    // Cancellation is a control-plane message: handle it before the per-session
    // queue so it can interrupt the turn currently occupying that queue.
    const cancel = parseCancel(msg.content);
    if (cancel) {
      validate(cancel, "cancel");
      const registered = registeredTurns.get(cancel.historyId);
      if (registered && matchesTurn(cancel, registered.identity())) {
        deps.logger.info(
          `[RABBITMQ_CONSUMER] Cancelling message: historyId=${cancel.historyId}, ` +
            `userId=${cancel.userId}`,
        );
        registered.controller.abort();
        return registered.receipt() ?? Promise.resolve();
      } else if (
        registered &&
        (!registered.identity().userId || !registered.identity().sessionId)
      ) {
        // The writer can validate the full control while a legacy envelope is resolving.
        return deps.onCancellationObserved?.(cancel) ?? Promise.resolve();
      } else if (!registered) {
        // Chat and control messages use independent queues, so the control can
        // legitimately win the delivery race. Bound the pending set so stale
        // controls cannot grow memory indefinitely.
        pendingCancels.set(cancel.historyId, cancel);
        if (pendingCancels.size > 1_024) {
          const oldest = pendingCancels.keys().next().value;
          if (typeof oldest === "number") {
            pendingCancels.delete(oldest);
          }
        }
        // Another consumer may own the delivery. Persist only for this exact identity.
        return deps.onCancellationObserved?.(cancel) ?? Promise.resolve();
      } else {
        deps.logger.warn(
          `[RABBITMQ_CONSUMER] Ignored unmatched cancellation: historyId=${cancel.historyId}`,
        );
      }
      return Promise.resolve();
    }

    const chatMsg = parseMessage(msg.content, deps.logger);
    if (!chatMsg) {
      if (deps.routing) {
        throw new InvalidDelivery();
      }
      deps.logger.error("[RABBITMQ_CONSUMER] Failed to parse message");
      return Promise.resolve();
    }

    validate(chatMsg, "chat");
    const existing = registeredTurns.get(chatMsg.historyId);
    if (existing) {
      if (!matchesTurn({ ...chatMsg }, existing.chatMsg)) {
        if (deps.routing) {
          throw new InvalidDelivery();
        }
        return Promise.reject(new Error("Conflicting identity for active history id"));
      }
      // A redelivery must share both execution and cancellation with its original.
      return existing.completion;
    }

    deps.logger.info(
      `[RABBITMQ_CONSUMER] Received message: historyId=${chatMsg.historyId}, ` +
        `userId=${chatMsg.userId}`,
    );

    const lane = chatMsg.sessionId
      ? `user:${chatMsg.userId}:session:${chatMsg.sessionId}`
      : `user:${chatMsg.userId}:history:${chatMsg.historyId}`;
    const controller = new AbortController();
    let resolved = chatMsg;
    let receipt: Promise<void> | undefined;
    controller.signal.addEventListener(
      "abort",
      () => {
        receipt = deps.onCancellationObserved?.(resolved);
        // The delivery also awaits this promise. Handle early rejection during teardown.
        void receipt?.catch(() =>
          deps.logger.warn(
            `[RABBITMQ_CONSUMER] Cannot persist cancellation receipt historyId=${chatMsg.historyId}`,
          ),
        );
      },
      { once: true },
    );
    const pendingCancel = pendingCancels.get(chatMsg.historyId);
    if (pendingCancel) {
      pendingCancels.delete(chatMsg.historyId);
      if (matchesTurn(pendingCancel, chatMsg)) {
        controller.abort();
      } else {
        deps.logger.warn(
          `[RABBITMQ_CONSUMER] Ignored mismatched pending cancellation: ` +
            `historyId=${chatMsg.historyId}`,
        );
      }
    }
    let execution: Promise<unknown> | undefined;
    const laneDone = enqueue(lane, async () => {
      // Check once at actual start (not while queued behind another turn).
      if (deps.resolveLegacy && (!chatMsg.userId || !chatMsg.sessionId)) {
        const stored = await deps.resolveLegacy(chatMsg.historyId);
        if (stored) {
          resolved = {
            ...chatMsg,
            userId: chatMsg.userId || stored.userId,
            sessionId: chatMsg.sessionId || stored.sessionId,
          };
        }
      }
      const watch = poller?.watch(resolved, controller);
      try {
        if (watch) {
          await watch.ready;
        }
        deps.shutdown?.throwIfAborted();
        const running = deps.runChat(resolved, controller.signal);
        execution = running;
        // Cancellation releases the conversation lane, not the cleanup ownership.
        // The pipeline uses an isolated execution session and suppresses late output.
        let releaseLane!: () => void;
        const cancelled = new Promise<void>((resolve) => {
          releaseLane = resolve;
        });
        controller.signal.addEventListener("abort", releaseLane, { once: true });
        if (controller.signal.aborted) {
          releaseLane();
        }
        try {
          await Promise.race([running, cancelled]);
        } finally {
          controller.signal.removeEventListener("abort", releaseLane);
        }
      } finally {
        watch?.remove();
      }
    });
    // Allow the next turn into the conversation while retaining the original
    // delivery until its run has settled or durably transferred to reconciliation.
    const cleanup = () => {
      if (registeredTurns.get(chatMsg.historyId)?.controller === controller) {
        registeredTurns.delete(chatMsg.historyId);
      }
    };
    const completion = laneDone
      .then(async () => {
        if (deps.onCancellationObserved) {
          await execution;
          await receipt;
        }
      })
      .finally(() => {
        if (execution) {
          void execution.then(cleanup, cleanup);
        } else {
          cleanup();
        }
      });
    registeredTurns.set(chatMsg.historyId, {
      chatMsg,
      identity: () => resolved,
      controller,
      completion,
      receipt: () => receipt,
    });
    return completion;
  };
}
