import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type mysql from "mysql2/promise";
import { z } from "zod";
import type { ClusterDatabase } from "../src/cluster-lease.js";
import {
  manifestSchema,
  readRegular,
  safePath,
  scopeForTurn,
  type BlobStore,
  type Manifest,
} from "../src/cluster-workspace.js";
import {
  digest,
  fetchArchiveFile,
  readArchive,
  receiptFor,
  type ArchiveFile,
  type Catalog,
  type Source,
} from "./minio-archive.js";

type Identity = { userId: string; sessionId: string; historyId: number };
type Candidate = Identity & {
  scope: string;
  checkpointPath: string;
  answerHash: string;
  manifest: Manifest;
};
type Review = { userId: string; sessionId: string; historyId: string; reason: string };
export type Plan = {
  receipt: string;
  candidates: Candidate[];
  review: Review[];
  archiveOnly: string[];
};
const entry = z.object({ sessionId: z.string().min(1), sessionFile: z.string().optional() });
const index = z.record(z.string(), z.unknown());
const header = z.object({ type: z.literal("session"), id: z.string().min(1) });
const assigned = z.array(
  z.strictObject({
    userId: z.string(),
    sessionId: z.string(),
    files: z.array(z.string().refine((s) => safePath(s) && !s.startsWith("runs/"))).min(1),
  }),
);
const status = "JSON_UNQUOTE(JSON_EXTRACT(h.metadata,'$.completionStatus'))";
const eligible =
  "h.response IS NOT NULL AND h.response<>'' AND (" +
  status +
  " IS NULL OR " +
  status +
  "='completed')" +
  " AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(h.metadata,'$.cancelRequested')),'false')<>'true'" +
  " AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(h.metadata,'$.cancellationStatus')),'')<>'cancelled'" +
  " AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(h.metadata,'$.clusterReviewRequired')),'false')<>'true'";
const workspacePrefix = (user: string) => "workspace/rabbitmq-" + user + "/";
const ref = ({ sha256, bytes }: ArchiveFile) => ({ sha256, bytes });

function lastAnswer(bytes: Buffer, expectedId?: string) {
  const lines = bytes.toString("utf8").trimEnd().split("\n");
  const first = header.parse(JSON.parse(lines[0]));
  if (expectedId !== undefined && first.id !== expectedId) {
    throw new Error("Transcript identity mismatch");
  }
  let last: unknown;
  let user = false;
  const ids = new Set<string>();
  for (const line of lines.slice(1)) {
    const record = JSON.parse(line);
    if (
      typeof record.type !== "string" ||
      record.type === "session" ||
      typeof record.id !== "string" ||
      ids.has(record.id) ||
      (record.parentId != null && !ids.has(record.parentId))
    ) {
      throw new Error("Invalid session chain");
    }
    ids.add(record.id);
    if (record.type === "message") {
      last = record.message;
      if (record.message?.role === "user") {
        user = true;
      }
    }
  }
  const answer = z
    .object({
      role: z.literal("assistant"),
      stopReason: z.literal("stop"),
      content: z.union([
        z.string(),
        z.array(z.object({ type: z.string(), text: z.string().optional() })),
      ]),
    })
    .parse(last);
  const text =
    typeof answer.content === "string"
      ? answer.content
      : answer.content
          .filter((x) => x.type === "text")
          .map((x) => x.text)
          .join("");
  if (!user || !text.trim()) {
    throw new Error("Incomplete session");
  }
  return digest(text);
}

function isEmpty(row: mysql.RowDataPacket | undefined) {
  return (
    !row ||
    (Number(row.version) === 0 &&
      Number(row.history_id) === 0 &&
      row.manifest === null &&
      !Number(row.busy))
  );
}
async function head(db: ClusterDatabase, scope: string) {
  const [rows] = await db.pool.execute<mysql.RowDataPacket[]>(
    "SELECT version,history_id,manifest,token IS NOT NULL AS busy FROM openclaw_sessions WHERE scope=?",
    [scope],
  );
  return rows[0];
}
function matchesHead(row: mysql.RowDataPacket | undefined, c: Candidate) {
  return (
    row &&
    Number(row.version) === 1 &&
    Number(row.history_id) === c.historyId &&
    !Number(row.busy) &&
    isDeepStrictEqual(
      typeof row.manifest === "string" ? JSON.parse(row.manifest) : row.manifest,
      c.manifest,
    )
  );
}

// A flat pre-checkpoint session has no history id. Only the canonical session index plus an
// exact match to the latest database answer can bind it to a window. Preserve its original bytes.
export async function planMigration(
  db: ClusterDatabase,
  source: Source,
  namespace: string,
  catalog: Catalog,
  bindings: unknown = [],
): Promise<Plan> {
  const files = new Map(catalog.files.map((f) => [f.path, f]));
  const review: Review[] = [];
  const candidates: Candidate[] = [];
  const [rows] = await db.pool.query<mysql.RowDataPacket[]>(
    "SELECT h.id,h.user_id,h.session_id," +
      status +
      " AS status, SHA2(h.response,256) AS answerHash, (" +
      eligible +
      ") AS eligible " +
      "FROM " +
      db.table +
      " h JOIN (SELECT MAX(id) AS id FROM " +
      db.table +
      " GROUP BY BINARY user_id,BINARY session_id) latest ON latest.id=h.id ORDER BY h.id",
  );
  const identities = rows.map((row) => ({
    userId: String(row.user_id ?? ""),
    sessionId: String(row.session_id ?? ""),
    historyId: Number(row.id),
  }));
  const scopes = new Map<string, number>();
  for (const id of identities) {
    try {
      const scope = scopeForTurn(namespace, id);
      scopes.set(scope, (scopes.get(scope) ?? 0) + 1);
    } catch {
      /* Report invalid identities below without accessing their paths. */
    }
  }
  const assignments = assigned.parse(bindings);
  const owners = new Map<string, ArchiveFile[]>();
  const runOwners = new Map<string, mysql.RowDataPacket | null>();
  for (const file of catalog.files) {
    const match = /^workspace\/rabbitmq-([a-z0-9_-]+)\/(runs\/([1-9]\d*)\/.+)$/u.exec(file.path);
    if (!match || !safePath(match[2])) {
      continue;
    }
    const run = match[3];
    if (!runOwners.has(run)) {
      const [rows] = await db.pool.execute<mysql.RowDataPacket[]>(
        "SELECT user_id,session_id FROM " + db.table + " WHERE id=?",
        [run],
      );
      runOwners.set(run, rows[0] ?? null);
    }
    const owner = runOwners.get(run);
    if (!owner || String(owner.user_id) !== match[1]) {
      continue;
    }
    const key = JSON.stringify([match[1], String(owner.session_id)]);
    const group = owners.get(key) ?? [];
    group.push(file);
    owners.set(key, group);
  }
  const indexes = new Map<string, z.infer<typeof index>>();
  const used = new Set<string>();
  const read = async (f: ArchiveFile) => {
    const bytes = await readRegular(path.join(source.stateDir, f.path));
    if (digest(bytes) !== f.sha256) {
      throw new Error("Source changed");
    }
    return bytes;
  };
  for (const [i, row] of rows.entries()) {
    const id = identities[i];
    const { userId, sessionId, historyId } = id;
    const reject = (reason: string) =>
      review.push({ userId, sessionId, historyId: String(row.id), reason });
    let scope: string;
    try {
      scope = scopeForTurn(namespace, id);
    } catch {
      reject("invalid-identity");
      continue;
    }
    if (scopes.get(scope) !== 1) {
      reject("case-collision");
      continue;
    }
    if (/^wf-\d+-\d+$/iu.test(sessionId)) {
      reject("workflow-review");
      continue;
    }
    if (!Number(row.eligible)) {
      reject("latest-not-completed");
      continue;
    }
    const base = "agents/rabbitmq-" + userId + "/sessions/";
    const ix = files.get(base + "sessions.json");
    if (!ix || !catalog.directories.includes(workspacePrefix(userId).slice(0, -1))) {
      reject("missing-source");
      continue;
    }
    let file: ArchiveFile | undefined;
    try {
      let entries = indexes.get(userId);
      if (!entries) {
        entries = index.parse(JSON.parse((await read(ix)).toString("utf8")));
        indexes.set(userId, entries);
      }
      const key = (
        "agent:rabbitmq-" +
        userId +
        ":rabbitmq:" +
        userId +
        ":" +
        sessionId
      ).toLowerCase();
      const record = entry.parse(entries[key]);
      const dir = path.join(source.stateDir, base);
      const local = record.sessionFile ?? path.join(dir, record.sessionId + ".jsonl");
      if (!path.isAbsolute(local)) {
        throw new Error("Ambiguous index");
      }
      const name = path.relative(dir, local).split(path.sep).join("/");
      const frozen = name === sessionId + "/" + historyId + ".completed.jsonl";
      const flat = /^[a-zA-Z0-9_-]+\.jsonl$/u.test(name) && name === record.sessionId + ".jsonl";
      const numbered = name === sessionId + "/" + historyId + ".jsonl";
      if (!flat && !frozen && !numbered) {
        throw new Error("Unsupported snapshot");
      }
      if (
        flat &&
        Object.entries(entries).some(([otherKey, value]) => {
          if (otherKey === key) {
            return false;
          }
          const other = entry.safeParse(value);
          return (
            other.success &&
            (other.data.sessionId === record.sessionId ||
              (other.data.sessionFile !== undefined &&
                path.relative(local, other.data.sessionFile) === ""))
          );
        })
      ) {
        reject("ambiguous-legacy-index");
        continue;
      }
      if (frozen && row.status !== "completed") {
        throw new Error("Incomplete frozen snapshot");
      }
      file = files.get(base + name);
      if (!file || files.has(file.path + ".lock")) {
        throw new Error("No quiescent session file");
      }
      const answer = lastAnswer(await read(file), frozen ? undefined : record.sessionId);
      if (!frozen && answer !== row.answerHash) {
        reject("legacy-answer-mismatch");
        continue;
      }
    } catch {
      reject("index-or-transcript-review");
      continue;
    }
    const selected = [...(owners.get(JSON.stringify([userId, sessionId])) ?? [])];
    for (const mapping of assignments.filter(
      (m) => m.userId === userId && m.sessionId === sessionId,
    )) {
      for (const name of mapping.files) {
        const item = files.get(workspacePrefix(userId) + name);
        if (!item) {
          throw new Error("Missing explicitly assigned attachment");
        }
        selected.push(item);
      }
    }
    const manifest = manifestSchema.safeParse({
      version: 1,
      scope,
      historyId,
      kind: "completed",
      checkpoint: ref(file),
      files: selected
        .map((f) => ({ ...ref(f), path: f.path.slice(workspacePrefix(userId).length) }))
        .toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    });
    if (!manifest.success) {
      reject("artifact-quota-or-path");
      continue;
    }
    const candidate = {
      ...id,
      scope,
      checkpointPath: file.path,
      answerHash: String(row.answerHash),
      manifest: manifest.data,
    };
    const prior = await head(db, scope);
    if (!isEmpty(prior) && !matchesHead(prior, candidate)) {
      reject("already-initialized-or-busy");
      continue;
    }
    candidates.push(candidate);
    used.add(file.path);
    for (const item of selected) {
      used.add(item.path);
    }
  }
  if (
    assignments.some(
      (m) => !candidates.some((c) => c.userId === m.userId && c.sessionId === m.sessionId),
    )
  ) {
    throw new Error("An attachment assignment has no eligible conversation");
  }
  return {
    receipt: receiptFor(catalog),
    candidates,
    review,
    archiveOnly: catalog.files.map((f) => f.path).filter((key) => !used.has(key)),
  };
}

async function initialize(db: ClusterDatabase, c: Candidate) {
  const { scope, historyId, userId, sessionId, answerHash, manifest } = c;
  await db.pool.execute(
    "INSERT INTO openclaw_sessions(scope) VALUES(?) ON DUPLICATE KEY UPDATE scope=scope",
    [scope],
  );
  const [write] = await db.pool.execute<mysql.ResultSetHeader>(
    "UPDATE openclaw_sessions SET version=1,history_id=?,manifest=? WHERE scope=? AND version=0 AND history_id=0 AND token IS NULL AND manifest IS NULL " +
      "AND EXISTS (SELECT h.id FROM " +
      db.table +
      " h WHERE h.id=? AND BINARY h.user_id=BINARY ? AND BINARY h.session_id=BINARY ? AND SHA2(h.response,256)=? AND " +
      eligible +
      " AND NOT EXISTS (SELECT 1 FROM " +
      db.table +
      " n WHERE n.user_id=h.user_id AND n.session_id=h.session_id AND n.id>h.id))",
    [historyId, JSON.stringify(manifest), scope, historyId, userId, sessionId, answerHash],
  );
  if (write.affectedRows !== 1) {
    throw new Error("Conversation changed during migration: " + scope);
  }
}

export async function activate(
  db: ClusterDatabase,
  target: BlobStore,
  archive: BlobStore,
  namespace: string,
  plan: Plan,
  verifyOnly: boolean,
  beforePublish?: () => Promise<void>,
) {
  // All archive chunks must be readable before publishing even the first head.
  const catalog = await readArchive(archive, namespace, plan.receipt);
  // The read-back may be long. Reject resumed writers before publishing any head.
  await beforePublish?.();
  const records = new Map(catalog.files.map((file) => [file.path, file]));
  for (const c of plan.candidates) {
    if (scopeForTurn(namespace, c) !== c.scope) {
      throw new Error("Wrong migration namespace");
    }
    const current = await head(db, c.scope);
    const publish = !verifyOnly && isEmpty(current);
    if (!publish && !matchesHead(current, c)) {
      throw new Error("Conflicting or missing cluster head: " + c.scope);
    }
    const objects = [
      { ...c.manifest.checkpoint, path: c.checkpointPath },
      ...c.manifest.files.map((f) => ({ ...f, path: workspacePrefix(c.userId) + f.path })),
    ];
    for (const item of objects) {
      const key = c.scope + "/" + item.sha256;
      const record = records.get(item.path);
      if (!record || record.sha256 !== item.sha256 || record.bytes !== item.bytes) {
        throw new Error("Invalid source reference");
      }
      if (publish) {
        const buffers: Buffer[] = [];
        await fetchArchiveFile(archive, namespace, record, async (bytes) => {
          buffers.push(bytes);
        });
        await target.put(key, Buffer.concat(buffers));
      }
      if (digest(await target.get(key, item.bytes)) !== item.sha256) {
        throw new Error("Runtime object verification failed");
      }
    }
    if (publish) {
      await initialize(db, c);
    }
    if (!matchesHead(await head(db, c.scope), c)) {
      throw new Error("Migration verification failed: " + c.scope);
    }
  }
}
