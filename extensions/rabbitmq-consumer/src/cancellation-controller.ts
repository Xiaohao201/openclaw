import type { PluginLogger, PluginRuntime } from "../api.js";

type WaitResult = Awaited<ReturnType<PluginRuntime["subagent"]["waitForRun"]>>;
export function isTerminal(result: WaitResult) {
  return result.status !== "timeout" || Number.isFinite(result.endedAt);
}

export type CancellationProgress = {
  cancellationStatus: "cancelling" | "cancel_accepted" | "cancel_timeout";
  cancelRunId: string;
  cancelAttempts: number;
  cancelObservedAt: string;
  cancelLastError?: "not-accepted" | "exception" | "abort_timeout";
};

export type CancellationPolicy = {
  timeoutMs: number;
  maxRetries: number;
};

type Outcome =
  | { kind: "settled"; runId: string; result: WaitResult }
  | { kind: "unconfirmed"; runId: string; attempts: number; state: CancellationProgress };

type Options = {
  signal?: AbortSignal;
  runId: string;
  historyId: number | string;
  logger: PluginLogger;
  turnTimeoutMs: number;
  policy?: CancellationPolicy;
  start: () => Promise<{ runId: string }>;
  onStarted: (runId: string) => void;
  abort: () => boolean | Promise<boolean>;
  wait: (runId: string, timeoutMs: number) => Promise<WaitResult>;
  progress: (state: CancellationProgress) => void;
};

// One cancellation budget spans both dispatch and wait. No deadline applies to healthy work.
export async function runWithCancellation(opts: Options): Promise<Outcome> {
  const { signal, logger, historyId } = opts;
  const { timeoutMs, maxRetries } = opts.policy ?? { timeoutMs: 60_000, maxRetries: 5 };
  let runId = opts.runId;
  let closed = false;
  let observedAt: string;
  let lastError: CancellationProgress["cancelLastError"];
  let attempts = 0;
  let accepted = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let sleep: ReturnType<typeof setTimeout> | undefined;
  let expire!: (outcome: Outcome) => void;
  const expired = new Promise<Outcome>((resolve) => {
    expire = resolve;
  });
  const snapshot = (
    cancellationStatus: CancellationProgress["cancellationStatus"],
  ): CancellationProgress => ({
    cancellationStatus,
    cancelRunId: runId,
    cancelObservedAt: observedAt,
    cancelAttempts: attempts,
    ...(lastError ? { cancelLastError: lastError } : {}),
  });
  const attempt = () => {
    if (closed || accepted) {
      return;
    }
    const current = ++attempts;
    let done = false;
    const finish = (reason?: CancellationProgress["cancelLastError"]) => {
      if (closed || accepted) {
        return;
      }
      // A late positive acknowledgement still stops any further requests.
      if (!reason) {
        accepted = true;
        clearTimeout(retry);
        clearTimeout(watchdog);
        opts.progress(snapshot("cancel_accepted"));
        logger.info(
          `[CHAT_PIPELINE] Cancellation accepted historyId=${historyId} runId=${runId} attempt=${current}`,
        );
        return;
      }
      if (done) {
        return;
      }
      done = true;
      clearTimeout(watchdog);
      lastError = reason;
      const delay =
        current <= maxRetries
          ? Math.round(1000 * 2 ** (current - 1) * (0.8 + Math.random() * 0.4))
          : undefined;
      logger.warn(
        `[CHAT_PIPELINE] Cancellation attempt failed historyId=${historyId} runId=${runId} attempt=${current} reason=${reason} nextRetryMs=${delay ?? "none"}`,
      );
      opts.progress(snapshot("cancelling"));
      if (delay !== undefined) {
        retry = setTimeout(attempt, delay);
      }
    };
    watchdog = setTimeout(() => finish("abort_timeout"), 3_000);
    void Promise.resolve()
      .then(() => opts.abort())
      .then(
        (ok) => finish(ok ? undefined : "not-accepted"),
        () => finish("exception"),
      );
  };
  const cancel = () => {
    observedAt = new Date().toISOString();
    opts.progress(snapshot("cancelling"));
    deadline = setTimeout(() => {
      const state = snapshot("cancel_timeout");
      logger.warn(
        `[CHAT_PIPELINE] Cancellation timeout historyId=${historyId} runId=${runId} attempts=${attempts} elapsedMs=${timeoutMs}`,
      );
      expire({ kind: "unconfirmed", runId, attempts, state });
    }, timeoutMs);
    attempt();
  };
  const observe = async (): Promise<Outcome> => {
    try {
      const started = await opts.start();
      if (closed) {
        return expired;
      }
      runId = started.runId;
      opts.onStarted(runId);
    } catch (error) {
      if (!signal?.aborted) {
        throw error;
      }
      // A lost start response can still leave a live run behind. The idempotency
      // key is also the Gateway run ID, so we can still wait for its outcome.
    }
    const windowMs = signal ? Math.min(2_000, opts.turnTimeoutMs) : opts.turnTimeoutMs;
    let nextLog = Date.now() + opts.turnTimeoutMs;
    for (;;) {
      if (closed) {
        return expired;
      }
      const before = Date.now();
      let result: WaitResult;
      try {
        result = await opts.wait(runId, windowMs);
      } catch (error) {
        if (!signal?.aborted) {
          throw error;
        }
        // An unavailable RPC is not evidence of settlement.
        result = { status: "timeout" };
      }
      if (isTerminal(result)) {
        return { kind: "settled", runId, result };
      }
      const remaining = windowMs - (Date.now() - before);
      if (!closed && signal && remaining > 0) {
        await new Promise<void>((resolve) => {
          sleep = setTimeout(resolve, remaining);
        });
      }
      if (!closed && Date.now() >= nextLog) {
        logger.info(`[CHAT_PIPELINE] Subagent still running historyId=${historyId} runId=${runId}`);
        nextLog = Date.now() + opts.turnTimeoutMs;
      }
    }
  };
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) {
    cancel();
  }
  try {
    return await Promise.race([observe(), expired]);
  } finally {
    closed = true;
    signal?.removeEventListener("abort", cancel);
    clearTimeout(retry);
    clearTimeout(deadline);
    clearTimeout(watchdog);
    clearTimeout(sleep);
  }
}
