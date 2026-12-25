import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { PluginLogger } from "../api.js";
import { historyDbErrorCode } from "./history-db-retry.js";
import type { HistoryManager } from "./history-manager.js";
import type { ChatCancelMessage } from "./types.js";

// A ChatMessage is structurally a ChatCancelMessage. Never serialize its prompt,
// attachments, or other unrelated properties into the recovery directory.
const recordSchema = z.object({
  turn: z.object({
    historyId: z.number().int().positive(),
    userId: z.string(),
    sessionId: z.string(),
  }),
  runId: z.string().optional(),
  fields: z
    .strictObject({
      cancelRequested: z.literal(true).optional(),
      cancelObservedAt: z.string().optional(),
      cancellationStatus: z.enum(["cancelled", "cancel_timeout"]).optional(),
      cancelledAt: z.string().optional(),
      cancelReviewAt: z.string().optional(),
      cancelRunId: z.string().optional(),
      cancelAttempts: z.number().int().nonnegative().optional(),
      cancelLastError: z.enum(["not-accepted", "exception", "abort_timeout"]).optional(),
      rabbitRunId: z.string().optional(),
      rabbitRunOwner: z.string().optional(),
    })
    .refine((fields) => fields.cancelRequested || fields.cancellationStatus),
});

type Entry = z.infer<typeof recordSchema>;
export function createCancellationOutbox(opts: {
  stateDir: string;
  owner: string;
  logger: PluginLogger;
  signal: AbortSignal;
  history: Pick<HistoryManager, "writeCancellation">;
}) {
  const dir = join(opts.stateDir, "rabbitmq-cancellations", opts.owner);
  const pending = new Map<string, Entry>();
  const attempted = new Set<string>();
  let loading: Promise<void> | undefined;
  let draining: Promise<void> | undefined;
  let sequence = 0;
  let ready = false;

  async function load() {
    const files = await readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return [];
      }
      throw error;
    });
    for (const file of files
      .filter((f) => f.isFile() && f.name.endsWith(".json"))
      .toSorted((a, b) => a.name.localeCompare(b.name))) {
      opts.signal.throwIfAborted();
      const path = join(dir, file.name);
      const raw = await readFile(path, "utf8");
      try {
        const record = recordSchema.parse(JSON.parse(raw));
        pending.set(path, record);
        ready = true;
      } catch {
        opts.logger.error(
          "[RABBITMQ_CONSUMER] Invalid cancellation recovery file retained for manual review",
        );
      }
    }
  }

  function matches(turn: ChatCancelMessage) {
    for (const { turn: stored } of pending.values()) {
      if (
        stored.historyId === turn.historyId &&
        stored.userId === turn.userId &&
        stored.sessionId === turn.sessionId
      ) {
        return true;
      }
    }
    return false;
  }

  async function enqueue(turn: ChatCancelMessage, fields: Record<string, unknown>, runId?: string) {
    const entry = recordSchema.parse({ turn, fields, runId });
    const path = join(
      dir,
      `${Date.now()}-${String(sequence++).padStart(10, "0")}-${randomUUID()}.json`,
    );
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const temp = path + ".tmp";
    try {
      await writeFile(temp, JSON.stringify(entry), { mode: 0o600, flag: "wx", flush: true });
      await rename(temp, path);
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
    pending.set(path, entry);
    ready = true;
    opts.logger.error(
      `[RABBITMQ_CONSUMER] Cancellation queued for recovery historyId=${turn.historyId} pending=${pending.size}`,
    );
  }

  // Retry a queued write once on startup and once on evidence of a healthy
  // writer. A permanently failing row stays on disk without a polling loop.
  async function replay(startup: boolean) {
    ready = false;
    const blocked = new Set<number>();
    // Entries added during this pass must wait for their own recovery signal.
    const batch = Array.from(pending);
    for (const [path, { turn, fields, runId }] of batch) {
      opts.signal.throwIfAborted();
      if (attempted.has(path) || blocked.has(turn.historyId)) {
        blocked.add(turn.historyId);
        continue;
      }
      try {
        await opts.history.writeCancellation(turn, fields, runId);
        await unlink(path);
        pending.delete(path);
        opts.logger.info(`[RABBITMQ_CONSUMER] Cancellation recovered historyId=${turn.historyId}`);
      } catch (error) {
        blocked.add(turn.historyId);
        if (!startup) {
          attempted.add(path);
        } else {
          ready = true;
        }
        opts.logger.error(
          `[RABBITMQ_CONSUMER] Cancellation recovery pending historyId=${turn.historyId} code=${historyDbErrorCode(error)} next=${startup ? "writer-check" : "restart"}`,
        );
      }
    }
  }

  return {
    load: () => (loading ??= load()),
    matches,
    enqueue,
    drain(startup: boolean) {
      if (!ready) {
        return Promise.resolve();
      }
      return (draining ??= replay(startup).finally(() => {
        draining = undefined;
      }));
    },
  };
}
