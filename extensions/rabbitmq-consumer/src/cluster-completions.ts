import type mysql from "mysql2/promise";
import type { PluginLogger } from "../api.js";

type Push = (topic: string, historyId: number) => Promise<boolean>;

// Keep the answer and its delivery intent atomic. Do not hold a transaction during network I/O.
export async function commitWithCompletion(
  pool: mysql.Pool,
  namespace: string,
  historyId: number,
  topic: string,
  update: (connection: mysql.PoolConnection) => Promise<mysql.ResultSetHeader>,
) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const result = await update(connection);
    if (result.affectedRows > 0) {
      // Normal execution advances the deadline after the last text chunk. A crashed
      // process still leaves a deliverable record, even before the chat queue ACK.
      await connection.execute({
        sql: "INSERT INTO openclaw_completions(namespace, history_id, topic, next_attempt) VALUES(?,?,?,DATE_ADD(NOW(3),INTERVAL 120 SECOND))",
        values: [namespace, historyId, topic],
        timeout: 5000,
      });
    }
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback().catch(() => connection.destroy());
    throw error;
  } finally {
    connection.release();
  }
}

// Reserve briefly before posting. A process crash or HTTP failure leaves the row due for retry.
export async function deliverCompletions(pool: mysql.Pool, namespace: string, push: Push) {
  const [rows] = await pool.execute<mysql.RowDataPacket[]>({
    sql: "SELECT history_id,topic FROM openclaw_completions WHERE namespace=? AND next_attempt<=NOW(3) ORDER BY next_attempt,history_id LIMIT 8",
    values: [namespace],
    timeout: 5000,
  });
  await Promise.all(
    rows.map(async (row) => {
      const historyId = Number(row.history_id);
      const values = [namespace, historyId];
      const [claim] = await pool.execute<mysql.ResultSetHeader>({
        sql: "UPDATE openclaw_completions SET next_attempt=DATE_ADD(NOW(3), INTERVAL 60 SECOND), attempts=attempts+1 WHERE namespace=? AND history_id=? AND next_attempt<=NOW(3)",
        values,
        timeout: 5000,
      });
      if (claim.affectedRows === 1 && (await push(row.topic, historyId))) {
        await pool.execute({
          sql: "DELETE FROM openclaw_completions WHERE namespace=? AND history_id=?",
          values,
          timeout: 5000,
        });
      }
    }),
  );
  return rows.length;
}

export function startCompletionDelivery(
  pool: mysql.Pool,
  namespace: string,
  push: Push,
  logger: PluginLogger,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let requested = false;
  let running: Promise<void> | undefined;
  function wake() {
    if (stopped) {
      return;
    }
    if (running) {
      requested = true;
      return;
    }
    clearTimeout(timer);
    running = deliverCompletions(pool, namespace, async (topic, id) => {
      const sent = await push(topic, id);
      if (!sent) {
        logger.warn("[CLUSTER] Completion pending historyId=" + id);
      }
      return sent;
    })
      .then((count) => {
        if (count === 8) {
          requested = true;
        }
      })
      .catch(() => {
        logger.warn("[CLUSTER] Completion delivery unavailable, will retry");
      })
      .finally(() => {
        running = undefined;
        if (!stopped) {
          timer = setTimeout(wake, requested ? 0 : 5000);
          timer.unref();
          requested = false;
        }
      });
  }
  wake();
  return {
    wake,
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
