import path from "node:path";
import type mysql from "mysql2/promise";
import { z } from "zod";
import type { ClusterDatabase } from "./cluster-lease.js";
import { createWorkspace, scopeForTurn, type BlobStore } from "./cluster-workspace.js";

const absolute = z.string().refine((value) => path.isAbsolute(value));
const source = z.strictObject({
  stateDir: absolute,
  workspace: absolute,
  userId: z.string(),
  sessionId: z.string(),
  historyId: z.number().int().positive(),
  files: z.array(z.string()).max(512),
});

// Only initialize an unowned, empty head. Never replace a live or previously migrated session.
export async function seedConversation(
  db: ClusterDatabase,
  store: BlobStore,
  namespace: string,
  input: unknown,
) {
  const turn = source.parse(input);
  const scope = scopeForTurn(namespace, turn);
  const identity = [turn.historyId, turn.userId, turn.sessionId];
  const eligible = ` FROM ${db.table} h WHERE h.id=?
   AND CAST(h.user_id AS BINARY)=CAST(? AS BINARY) AND CAST(h.session_id AS BINARY)=CAST(? AS BINARY)
   AND JSON_UNQUOTE(JSON_EXTRACT(h.metadata,'$.completionStatus'))='completed'
   AND h.response IS NOT NULL AND h.response<>''
   AND NOT EXISTS(SELECT 1 FROM ${db.table} newer WHERE newer.user_id=h.user_id
     AND newer.session_id=h.session_id AND newer.id>h.id AND newer.response IS NOT NULL AND newer.response<>'')`;
  const [rows] = await db.pool.execute<mysql.RowDataPacket[]>("SELECT h.id" + eligible, identity);
  if (rows.length !== 1) {
    throw new Error("Expected the latest completed history row");
  }
  const workspace = createWorkspace(store, scope, turn.historyId, null);
  const manifest = await workspace.seed(turn.workspace, turn.stateDir, turn, turn.files);
  await db.pool.execute(
    "INSERT INTO openclaw_sessions (scope) VALUES (?) ON DUPLICATE KEY UPDATE scope=scope",
    [scope],
  );
  const [insert] = await db.pool.execute<mysql.ResultSetHeader>(
    "UPDATE openclaw_sessions SET version=1,history_id=?,manifest=? WHERE scope=? AND version=0 AND token IS NULL AND manifest IS NULL AND EXISTS(SELECT h.id" +
      eligible +
      ")",
    [turn.historyId, JSON.stringify(manifest), scope, ...identity],
  );
  if (insert.affectedRows !== 1) {
    throw new Error("Source history changed during migration");
  }
}
