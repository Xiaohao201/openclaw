import { createHash } from "node:crypto";
import { isIPv4 } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { PluginLogger } from "../api.js";
import { createWorkerId } from "./auto-balance.js";
import { startCompletionDelivery } from "./cluster-completions.js";
import {
  acquireLease,
  MissingMigration,
  StaleTurn,
  type ClusterDatabase,
  type ClusterLease,
} from "./cluster-lease.js";
import { serviceName } from "./cluster-workflow.js";
import { createDirectoryStore, createNasStore, type BlobStore } from "./cluster-workspace.js";
import { createHistoryMetadataPatch } from "./history-metadata.js";
import type { MercureEventPusher } from "./mercure-pusher.js";
import type { ChatCancelMessage } from "./types.js";

export const minioStorage = z
  .strictObject({
    kind: z.literal("minio"),
    bucket: z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u),
    prefix: z
      .string()
      .regex(/^[a-z0-9][a-z0-9_-]{0,62}$/u)
      .optional(),
    region: z.string().regex(/^[a-z0-9-]{1,64}$/u),
    endpoint: z.string().regex(/^https?:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::[1-9]\d{0,4})?$/u),
    allowInsecureHttp: z.boolean().optional(),
  })
  .refine(({ endpoint, allowInsecureHttp }) => {
    if (!URL.canParse(endpoint)) {
      return false;
    }
    const url = new URL(endpoint);
    if (url.protocol === "https:") {
      return true;
    }
    // An operator must explicitly opt in to plaintext on an isolated private network.
    return (
      allowInsecureHttp === true &&
      isIPv4(url.hostname) &&
      /^(?:127|10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\./u.test(url.hostname)
    );
  }, "Expected a MinIO HTTPS API origin or explicitly enabled private IPv4 HTTP");

const settings = z
  .strictObject({
    enabled: z.literal(true),
    relay: z.literal(false).optional(),
    useHistoryDatabase: z.boolean().optional(),
    namespace: z.string().regex(/^[a-z0-9_-]{1,48}$/u),
    autoBalance: z.boolean().optional(),
    workerId: z
      .string()
      .regex(/^[a-zA-Z0-9._-]{1,96}$/u)
      .optional(),
    shardCount: z.number().int().min(1).max(256),
    shards: z.array(z.number().int().nonnegative()).max(32).optional(),
    workflow: z
      .strictObject({
        timeoutSeconds: z.number().int().min(30).max(86400).optional(),
        allowed: z.array(serviceName).min(1).max(32),
        services: z.array(serviceName).max(32),
      })
      .refine(
        (w) =>
          new Set(w.services).size === w.services.length &&
          w.services.every((name) => w.allowed.includes(name)),
      )
      .optional(),
    storage: z.discriminatedUnion("kind", [
      minioStorage,
      z.strictObject({ kind: z.literal("nas"), root: z.string().min(1) }),
      z.strictObject({ kind: z.literal("directory"), root: z.string().min(1) }),
      z.strictObject({
        kind: z.literal("oss"),
        bucket: z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u),
        region: z.string().regex(/^[a-z0-9-]{1,64}$/u),
        endpoint: z.string().regex(/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u),
      }),
    ]),
  })
  .transform((s, ctx) => {
    if (s.autoBalance) {
      if (s.workerId !== undefined || s.shards !== undefined || s.shardCount > 32) {
        ctx.addIssue({
          code: "custom",
          message: "autoBalance requires 1–32 shards. Omit workerId and shards.",
        });
        return z.NEVER;
      }
      return {
        ...s,
        workerId: createWorkerId(),
        shards: Array.from({ length: s.shardCount }, (_, i) => i),
      };
    }
    const { workerId, shards } = s;
    if (
      !workerId ||
      !shards ||
      (!shards.length && !s.workflow?.services.length) ||
      new Set(shards).size !== shards.length ||
      shards.some((id) => id >= s.shardCount)
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Manual mode requires a workerId and valid shard assignments",
      });
      return z.NEVER;
    }
    return { ...s, workerId, shards };
  });
export type ClusterSettings = z.infer<typeof settings>;
export function clusterSettings(raw: unknown) {
  if (raw === undefined || z.object({ enabled: z.literal(false) }).safeParse(raw).success) {
    return undefined;
  }
  return settings.parse(raw);
}

export async function withHeartbeat<T>(
  lease: Pick<ClusterLease, "renew" | "release">,
  shutdown: AbortSignal,
  run: (signal: AbortSignal) => Promise<T>,
) {
  const lost = new AbortController();
  const signal = AbortSignal.any([lost.signal, shutdown]);
  const stop = () => lost.abort(new Error("Cluster lease expired"));
  let timeout = setTimeout(stop, 45000);
  let interval: ReturnType<typeof setTimeout>;
  const renew = async () => {
    const started = Date.now();
    if (!(await lease.renew().catch(() => false))) {
      stop();
      return;
    }
    if (signal.aborted || Date.now() - started >= 45000) {
      stop();
      return;
    }
    clearTimeout(timeout);
    timeout = setTimeout(stop, 45000 - (Date.now() - started));
    interval = setTimeout(() => void renew(), 15000);
  };
  interval = setTimeout(() => void renew(), 15000);
  try {
    signal.throwIfAborted();
    const result = await run(signal);
    signal.throwIfAborted();
    return result;
  } finally {
    clearTimeout(interval);
    clearTimeout(timeout);
    lost.abort();
    await lease.release();
  }
}

// A redelivery after dispatch must not start a second model or repeat external operations.
async function markUnsettled(db: ClusterDatabase, turn: ChatCancelMessage, review: boolean) {
  const patch = createHistoryMetadataPatch({
    completionStatus: "failed",
    completedAt: new Date().toISOString(),
    clusterReviewRequired: review,
  });
  if (!patch) {
    throw new Error("Missing failure metadata");
  }
  const [result] = await db.pool.execute<import("mysql2/promise").ResultSetHeader>({
    sql: `UPDATE ${db.table} SET metadata=${patch.expression}
      WHERE id=? AND CAST(user_id AS BINARY)=CAST(? AS BINARY) AND CAST(session_id AS BINARY)=CAST(? AS BINARY)
        AND (response IS NULL OR response='') AND JSON_EXTRACT(metadata,'$.completionStatus') IS NULL
        AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.cancelRequested')),'false')<>'true'
        AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.cancellationStatus')),'')<>'cancelled'`,
    values: [...patch.values, turn.historyId, turn.userId, turn.sessionId],
    timeout: 5000,
  });
  return result.affectedRows > 0;
}

export async function openClusterStore(config: ClusterSettings): Promise<BlobStore> {
  if (config.storage.kind === "nas") {
    return createNasStore(config.storage.root, config.namespace);
  }
  if (config.storage.kind === "directory") {
    return createDirectoryStore(config.storage.root);
  }
  const store = (await import("./cluster-oss.runtime.js")).createPrivateStore(config.storage);
  if (config.storage.kind === "minio") {
    // Check both permissions before consuming deliveries. Every restart reuses one harmless object.
    const probe = Buffer.from("openclaw-storage-probe/v1/" + config.namespace);
    const sha = createHash("sha256").update(probe).digest("hex");
    const key = sha + "/" + sha;
    try {
      await store.put(key, probe);
      if (!(await store.get(key, probe.length)).equals(probe)) {
        throw new Error("MinIO storage probe mismatch");
      }
    } catch (error) {
      store.close?.();
      throw new Error(
        "MinIO startup check failed. Verify API endpoint, private bucket and permissions.",
        { cause: error },
      );
    }
  }
  return store;
}

export async function createCluster(
  config: ClusterSettings,
  db: ClusterDatabase,
  logger: PluginLogger,
  pusher?: Pick<MercureEventPusher, "pushDone">,
) {
  await db.pool.execute(
    "SELECT scope,version,manifest,worker_id,token,lease_until,history_id FROM openclaw_sessions LIMIT 0",
  );
  await db.pool.execute(
    "SELECT namespace,history_id,topic,next_attempt,attempts FROM openclaw_completions LIMIT 0",
  );
  const store = await openClusterStore(config);
  const delivery = pusher
    ? startCompletionDelivery(
        db.pool,
        config.namespace,
        (topic, id) => pusher.pushDone(topic, id),
        logger,
      )
    : undefined;
  return {
    async close() {
      await delivery?.stop();
      store.close?.();
    },
    async run(
      turn: ChatCancelMessage,
      shutdown: AbortSignal,
      work: (lease: ClusterLease, loss: AbortSignal) => Promise<void>,
      onReview: () => Promise<void>,
    ) {
      let lease: ClusterLease | null = null;
      try {
        while (!lease) {
          shutdown.throwIfAborted();
          lease = await acquireLease(
            db,
            store,
            config.namespace,
            config.workerId,
            turn,
            delivery?.wake,
          );
          if (!lease) {
            await delay(500, undefined, { signal: shutdown });
          }
        }
      } catch (err) {
        if (err instanceof MissingMigration) {
          logger.error(
            "[CLUSTER] Migrate existing session before retrying historyId=" + turn.historyId,
          );
          if (await markUnsettled(db, turn, true)) {
            await onReview();
          }
          return;
        }
        if (!(err instanceof StaleTurn)) {
          throw err;
        }
        if (await markUnsettled(db, turn, true)) {
          logger.warn(
            "[CLUSTER] Interrupted or out-of-order turn, review required historyId=" +
              turn.historyId,
          );
          await onReview();
        }
        return;
      }
      const owned = lease;
      await withHeartbeat(owned, shutdown, async (loss) => {
        await work(owned, loss);
        loss.throwIfAborted();
        if (!(await owned.renew())) {
          throw new Error("Lost cluster ownership");
        }
        // The legacy pipeline reports some failures in-band. Ensure these cannot be replayed.
        if (await markUnsettled(db, turn, true)) {
          logger.warn("[CLUSTER] Unsettled turn historyId=" + turn.historyId);
        }
      });
    },
  };
}
