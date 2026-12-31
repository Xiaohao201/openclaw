import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type mysql from "mysql2/promise";
import type { PluginLogger } from "../api.js";

const heartbeatMs = 5_000;
const ttlSeconds = 20;

// A fresh suffix separates overlapping restarts and machines with the same host name.
export function createWorkerId(host = hostname()) {
  const name = host.replace(/[^a-zA-Z0-9._-]+/gu, "-").slice(0, 80);
  return (name || "worker") + "-" + randomUUID().slice(-12);
}

export function allocateShards(count: number, ids: readonly string[]) {
  if (!ids.length) {
    throw new Error("No live workers");
  }
  const members = ids.toSorted();
  return Array.from({ length: count }, (_, i) => members[i % members.length]);
}

type Member = { worker_id: string; shard_count: number };
type Registry = { join: () => Promise<Member[]>; leave: () => Promise<void> };
export type ShardMembership = {
  connected: () => () => void;
  standby: () => { owner: string; count: number } | undefined;
};

// Only the writer's clock determines liveness. Keep the topology separate from
// the per-conversation lease and never delete session history during a rebalance.
export const createWorkersTable = `CREATE TABLE IF NOT EXISTS openclaw_workers (
  group_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  worker_id VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  shard_count SMALLINT UNSIGNED NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  PRIMARY KEY (group_key, worker_id),
  KEY worker_expiry (group_key, expires_at)
) ENGINE=InnoDB`;

export async function workerRegistry(
  pool: mysql.Pool,
  base: string,
  config: { namespace: string; workerId: string; shardCount: number },
): Promise<Registry> {
  const group = createHash("sha256")
    .update(JSON.stringify([base, config.namespace]))
    .digest("hex");
  const { workerId, shardCount } = config;
  const exec = async (sql: string, values: (string | number)[]) => {
    const [result] = await pool.execute<mysql.ResultSetHeader>({ sql, values, timeout: 5000 });
    return result.affectedRows;
  };
  const list = async () => {
    const [rows] = await pool.execute<(mysql.RowDataPacket & Member)[]>({
      sql: "SELECT worker_id,shard_count FROM openclaw_workers WHERE group_key=? AND expires_at>NOW(3)",
      values: [group],
      timeout: 5000,
    });
    if (rows.some((row) => row.shard_count !== shardCount)) {
      throw new Error("Conflicting shardCount for this queue and namespace");
    }
    return rows;
  };
  try {
    await list();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ER_NO_SUCH_TABLE") {
      throw error;
    }
    await pool.query({ sql: createWorkersTable, timeout: 5000 });
    await list();
  }
  const ttl = `DATE_ADD(NOW(3), INTERVAL ${ttlSeconds} SECOND)`;
  return {
    async join() {
      const renewed = await exec(
        `UPDATE openclaw_workers SET expires_at=${ttl} WHERE group_key=? AND worker_id=?`,
        [group, workerId],
      );
      if (!renewed) {
        // Reuse one expired slot atomically. No DELETE grant or scheduled cleanup is needed.
        const reclaimed = await exec(
          `UPDATE openclaw_workers SET worker_id=?,shard_count=?,expires_at=${ttl}
           WHERE group_key=? AND expires_at<=NOW(3) LIMIT 1`,
          [workerId, shardCount, group],
        );
        if (!reclaimed) {
          await exec(
            `INSERT INTO openclaw_workers (group_key,worker_id,shard_count,expires_at) VALUES (?,?,?,${ttl})`,
            [group, workerId, shardCount],
          );
        }
      }
      return list();
    },
    async leave() {
      await exec(
        "UPDATE openclaw_workers SET expires_at=NOW(3) WHERE group_key=? AND worker_id=?",
        [group, workerId],
      );
    },
  };
}

/** Membership only chooses a preferred consumer. RabbitMQ remains the single-active arbiter. */
export function startBalancer(
  registry: Registry,
  workerId: string,
  count: number,
  logger: PluginLogger,
) {
  const connected = new Set<number>();
  let plan: { owners: string[]; count: number; validUntil: number } | undefined;
  let registered = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> | undefined;
  let generation = 0;
  let failed = false;
  async function withdraw() {
    if (registered) {
      await registry.leave();
      registered = false;
    }
  }
  async function refresh() {
    const current = generation;
    try {
      if (connected.size !== count) {
        await withdraw();
        return;
      }
      registered = true;
      // The pool may be saturated. A delayed response must not extend a stale plan.
      const validUntil = performance.now() + ttlSeconds * 1_000 - heartbeatMs;
      const members = await registry.join();
      if (stopped || current !== generation || performance.now() >= validUntil) {
        return;
      }
      if (
        !members.some((m) => m.worker_id === workerId) ||
        members.some((m) => m.shard_count !== count)
      ) {
        throw new Error("Inconsistent worker membership");
      }
      const owners = allocateShards(
        count,
        members.map((m) => m.worker_id),
      );
      if (plan?.count !== members.length || owners.some((id, i) => plan?.owners[i] !== id)) {
        const primary = owners.flatMap((id, i) => (id === workerId ? [i] : []));
        logger.info(
          `[CLUSTER] Auto balance worker=${workerId} online=${members.length} preferred=[${primary.join(",")}]`,
        );
      }
      plan = { owners, count: members.length, validUntil };
      failed = false;
    } catch {
      plan = undefined;
      if (!failed) {
        logger.warn(
          "[CLUSTER] Worker registry unavailable or inconsistent. Keeping current subscriptions.",
        );
      }
      failed = true;
    }
  }
  function schedule() {
    if (stopped) {
      return;
    }
    timer = setTimeout(() => {
      pending = refresh().finally(schedule);
    }, heartbeatMs);
    timer.unref();
  }
  schedule();
  return {
    shard(id: number): ShardMembership {
      return {
        connected() {
          connected.add(id);
          generation++;
          return () => {
            connected.delete(id);
            plan = undefined;
            generation++;
          };
        },
        standby() {
          if (stopped || !plan || performance.now() >= plan.validUntil) {
            return undefined;
          }
          const owner = plan.owners[id];
          return owner && owner !== workerId ? { owner, count: plan.count } : undefined;
        },
      };
    },
    async close() {
      stopped = true;
      clearTimeout(timer);
      await pending;
      await withdraw().catch(() =>
        logger.warn("[CLUSTER] Worker registration will expire automatically"),
      );
    },
  };
}
