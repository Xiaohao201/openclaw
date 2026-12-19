import type { RowDataPacket } from "mysql2/promise";
import { execute, query } from "../client/db-client.js";
import type { MySqlConfig } from "../client/types.js";
import type { ProgressSnapshot } from "./run-progress.js";

/** Each statement commits atomically. A lost acknowledgement is safe to retry. */
export async function writeProgress(db: MySqlConfig, row: ProgressSnapshot): Promise<void> {
  const inserted = await execute(
    db,
    `INSERT IGNORE INTO schedule_run_progress
      (uid, task_id, run_id, scheduled_ms, fired_ms, updated_ms, steps, revision, writer_id, closed)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM schedule_tasks
     WHERE id = ? AND uid = ? AND deleted = 0`,
    [
      row.uid,
      row.task_id,
      row.run_id,
      row.scheduled_ms,
      row.fired_ms,
      row.updated_ms,
      JSON.stringify(row.steps),
      row.revision,
      row.writer_id,
      row.closed,
      row.task_id,
      row.uid,
    ],
    { idempotent: true },
  );
  const updated = await execute(
    db,
    `UPDATE schedule_run_progress SET steps = ?, updated_ms = ?, revision = ?, closed = ?
     WHERE uid = ? AND task_id = ? AND run_id = ? AND writer_id = ?
       AND fired_ms = ? AND scheduled_ms = ? AND revision < ? AND updated_ms < ? AND closed = 0`,
    [
      JSON.stringify(row.steps),
      row.updated_ms,
      row.revision,
      row.closed,
      row.uid,
      row.task_id,
      row.run_id,
      row.writer_id,
      row.fired_ms,
      row.scheduled_ms,
      row.revision,
      row.updated_ms,
    ],
    { idempotent: true },
  );
  if (inserted.affectedRows || updated.affectedRows) {
    return;
  }
  const saved = await query<(RowDataPacket & { writer_id: string; revision: number | string })[]>(
    db,
    "SELECT writer_id, revision FROM schedule_run_progress WHERE uid = ? AND task_id = ? AND run_id = ?",
    [row.uid, row.task_id, row.run_id],
  );
  // Retry acknowledgement loss, but never advertise an absent row or another writer's data.
  if (saved[0]?.writer_id !== row.writer_id || Number(saved[0]?.revision) < row.revision) {
    throw new Error("Progress ownership or revision mismatch");
  }
}
