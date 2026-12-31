import { randomUUID } from "node:crypto";
import type mysql from "mysql2/promise";
import { commitWithCompletion } from "./cluster-completions.js";
import type { StepResult } from "./cluster-workflow.js";
import {
  createWorkspace,
  scopeForTurn,
  type Manifest,
  type BlobStore,
} from "./cluster-workspace.js";
import { createHistoryMetadataPatch } from "./history-metadata.js";
import type { ChatCancelMessage } from "./types.js";

export type ClusterDatabase = { pool: mysql.Pool; table: string };
export type ClusterLease = NonNullable<Awaited<ReturnType<typeof acquireLease>>>;
const live = "scope=? AND token=? AND lease_until>NOW(3)";
const expires = "DATE_ADD(NOW(3), INTERVAL 60 SECOND)";
export class MissingMigration extends Error {
  constructor() {
    super("Previous session requires migration");
  }
}
export class StaleTurn extends Error {
  constructor() {
    super("Stale cluster turn");
  }
}

// The token fences a paused process even after the same worker id has reacquired the lease.
// No transaction or pooled connection is held while the model runs or storage is accessed.
export async function acquireLease(
  { pool, table }: ClusterDatabase,
  store: BlobStore,
  namespace: string,
  worker: string,
  turn: ChatCancelMessage,
  wake?: () => void,
) {
  const scope = scopeForTurn(namespace, turn);
  const token = randomUUID();
  await pool.execute({
    sql: "INSERT INTO openclaw_sessions (scope) VALUES (?) ON DUPLICATE KEY UPDATE scope=scope",
    values: [scope],
    timeout: 5000,
  });
  const [claim] = await pool.execute<mysql.ResultSetHeader>({
    sql: `UPDATE openclaw_sessions SET token=?, worker_id=?, lease_until=${expires}
      WHERE scope=? AND (token IS NULL OR lease_until<=NOW(3))`,
    values: [token, worker, scope],
    timeout: 5000,
  });
  if (claim.affectedRows !== 1) {
    return null;
  }
  const release = async () => {
    await pool.execute({
      sql: "UPDATE openclaw_sessions SET token=NULL, lease_until=NULL WHERE scope=? AND token=?",
      values: [scope, token],
      timeout: 5000,
    });
  };
  try {
    const [rows] = await pool.execute<mysql.RowDataPacket[]>({
      sql: "SELECT version,history_id,manifest FROM openclaw_sessions WHERE " + live,
      values: [scope, token],
      timeout: 5000,
    });
    const head = rows[0];
    if (!head) {
      throw new Error("Cluster lease lost");
    }
    if (Number(head.history_id) >= turn.historyId) {
      throw new StaleTurn();
    }
    const manifest = typeof head.manifest === "string" ? JSON.parse(head.manifest) : head.manifest;
    if (Number(head.history_id) !== (manifest?.historyId ?? 0)) {
      throw new Error("Inconsistent cluster head");
    }
    if (manifest === null) {
      const [previous] = await pool.execute<mysql.RowDataPacket[]>({
        sql: `SELECT id FROM ${table} WHERE user_id=? AND session_id=? AND id<?
          AND response IS NOT NULL AND response<>'' AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.completionStatus')),'completed')='completed' LIMIT 1`,
        values: [turn.userId, turn.sessionId, turn.historyId],
        timeout: 5000,
      });
      if (previous.length) {
        throw new MissingMigration();
      }
    }
    const workspace = createWorkspace(store, scope, turn.historyId, manifest);
    let version = Number(head.version);
    const active =
      "COALESCE(JSON_UNQUOTE(JSON_EXTRACT(h.metadata,'$.cancelRequested')),'false')<>'true'";
    const run = "JSON_UNQUOTE(JSON_EXTRACT(h.metadata,'$.rabbitRunId'))";
    async function publish(
      snapshot: Manifest,
      runId: string,
      final: { response: string; topic?: string } | { owner: string },
    ) {
      const completing = "response" in final;
      if (
        snapshot.scope !== scope ||
        snapshot.historyId !== turn.historyId ||
        snapshot.kind !== (completing ? "completed" : "recovery")
      ) {
        throw new Error("Wrong cluster manifest");
      }
      const patch = createHistoryMetadataPatch(
        completing
          ? {
              completionStatus: "completed",
              completedAt: new Date().toISOString(),
              clusterWorker: worker,
            }
          : { rabbitRunId: runId, rabbitRunOwner: final.owner, clusterWorker: worker },
      );
      if (!patch) {
        throw new Error("Missing cluster metadata");
      }
      // One InnoDB statement commits the history claim/answer and the matching immutable
      // checkpoint together. Cancellation, stale tokens and old versions match neither row.
      const update = async (db: mysql.Pool | mysql.PoolConnection) => {
        const [result] = await db.execute<mysql.ResultSetHeader>({
          sql: `UPDATE openclaw_sessions s JOIN ${table} h ON h.id=?
          SET s.manifest=?,s.history_id=?,s.version=s.version+1,
              h.metadata=${patch.expression}${completing ? ",h.response=?" : ""}
          WHERE s.scope=? AND s.token=? AND s.lease_until>NOW(3) AND s.version=?
            AND CAST(h.user_id AS BINARY)=CAST(? AS BINARY) AND CAST(h.session_id AS BINARY)=CAST(? AS BINARY)
            AND (h.response IS NULL OR h.response='') AND ${active}
            AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(h.metadata,'$.completionStatus')),'') NOT IN ('completed','failed')
            AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(h.metadata,'$.cancellationStatus')),'')<>'cancelled'
            AND ${run} ${completing ? "=?" : "IS NULL"}`,
          values: [
            turn.historyId,
            JSON.stringify(snapshot),
            turn.historyId,
            ...patch.values,
            ...(completing ? [final.response] : []),
            scope,
            token,
            version,
            turn.userId,
            turn.sessionId,
            ...(completing ? [runId] : []),
          ],
          timeout: 10000,
        });
        return result;
      };
      const result =
        completing && final.topic !== undefined
          ? await commitWithCompletion(pool, namespace, turn.historyId, final.topic, update)
          : await update(pool);
      if (result.affectedRows === 0) {
        if (!(await renew())) {
          throw new Error("Cluster lease lost");
        }
        return false;
      }
      version++;
      return true;
    }
    async function renew() {
      const [result] = await pool.execute<mysql.ResultSetHeader>({
        sql: `UPDATE openclaw_sessions SET lease_until=${expires} WHERE ${live}`,
        values: [scope, token],
        timeout: 5000,
      });
      return result.affectedRows === 1;
    }
    return {
      async inputs(results: StepResult[]) {
        const inputs = [];
        for (const step of results) {
          const child = scopeForTurn(namespace, {
            ...turn,
            sessionId: step.sessionId,
            historyId: step.historyId,
          });
          const [heads] = await pool.execute<mysql.RowDataPacket[]>({
            sql: "SELECT manifest FROM openclaw_sessions WHERE scope=? AND history_id=?",
            values: [child, step.historyId],
            timeout: 5000,
          });
          const raw = heads[0]?.manifest;
          const files = await workspace.importResults(
            child,
            step.historyId,
            typeof raw === "string" ? JSON.parse(raw) : raw,
          );
          inputs.push({ id: step.historyId, summary: step.response, files });
        }
        return inputs;
      },
      workspace,
      renew,
      release,
      previousKind: manifest?.kind as Manifest["kind"] | undefined,
      claim: (snapshot: Manifest, runId: string, owner: string) =>
        publish(snapshot, runId, { owner }),
      async ready() {
        await pool.execute({
          sql: "UPDATE openclaw_completions SET next_attempt=NOW(3) WHERE namespace=? AND history_id=? AND attempts=0",
          values: [namespace, turn.historyId],
          timeout: 5000,
        });
        wake?.();
      },
      async complete(snapshot: Manifest, runId: string, response: string, topic?: string) {
        if (!(await publish(snapshot, runId, { response, topic }))) {
          throw new Error("Cluster completion refused");
        }
      },
    };
  } catch (error) {
    await release();
    throw error;
  }
}
