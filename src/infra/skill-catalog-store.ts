import { createHash } from "node:crypto";
import type mysql from "mysql2/promise";
import type { CatalogSaveResult } from "./skill-catalog-client.js";
import {
  buildCatalogSnapshot,
  catalogSkillInputSchema,
  type CatalogSkillInput,
} from "./skill-catalog-input.js";
import { readUnifiedSnapshot, type UnifiedSkillSnapshot } from "./skills-unified.js";

export type CatalogWriteRequest = {
  userId: string;
  invocationId: string;
  input: unknown;
  signal?: AbortSignal;
};
const messages = {
  SKILL_INVALID:
    "Invalid skill input. Read the current skill and provide its version before editing.",
  SKILL_NOT_AVAILABLE: "The skill is unavailable or is not your personal skill.",
  SKILL_IDENTITY_UNAVAILABLE: "Sign into the website to establish the trusted skill owner mapping.",
  SKILL_EDIT_CONFLICT:
    "The skill already exists with different content or has a newer version. Read it before editing.",
  SKILL_SELECTION_AMBIGUOUS: "More than one personal skill has this slug. Use the exact skill ID.",
  SKILL_VERSION_INVALID: "The stored skill version failed validation.",
  SKILL_STORAGE_NOT_READY:
    "The configured skills database does not have the unified catalog schema.",
  SKILL_SAVE_UNCONFIRMED:
    "The save outcome is unknown. Retry identical input or inspect the skill before making another change.",
} as const;
type Code = keyof typeof messages;
class WriteError extends Error {
  constructor(readonly code: Code) {
    super(messages[code]);
  }
}
const reject = (code: Code): never => {
  throw new WriteError(code);
};
const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
type Row = mysql.RowDataPacket & {
  id: number;
  user_id: string | number;
  scope: string;
  slug: string;
  archived_at: unknown;
  draft_version: number;
  current_version: number;
  is_enable: number;
  category: string | null;
};

function build(input: CatalogSkillInput, previous?: UnifiedSkillSnapshot): UnifiedSkillSnapshot {
  try {
    return buildCatalogSnapshot(input, previous);
  } catch {
    return reject("SKILL_INVALID");
  }
}
async function loadVersion(
  db: mysql.PoolConnection,
  id: number,
  version: number,
): Promise<UnifiedSkillSnapshot> {
  const [rows] = await db.execute<mysql.RowDataPacket[]>(
    "SELECT version,snapshot_json,sha256,published_at FROM skill_versions WHERE skill_id=? AND version=?",
    [id, version],
  );
  if (!rows[0]?.published_at) {
    return reject("SKILL_VERSION_INVALID");
  }
  try {
    return readUnifiedSnapshot(rows[0].snapshot_json, rows[0].sha256);
  } catch {
    return reject("SKILL_VERSION_INVALID");
  }
}
function receipt(
  id: number,
  version: number,
  snapshot: UnifiedSkillSnapshot,
  enabled: boolean,
  action: "created" | "updated",
  replayed = false,
): CatalogSaveResult {
  return {
    ok: true,
    id,
    version,
    sha256: digest(JSON.stringify(snapshot)),
    scope: "personal",
    published: true,
    enabled,
    action,
    replayed,
    resourceCount: snapshot.resources.length,
    scriptCount: snapshot.scripts.length,
  };
}

async function projectAttachments(
  db: mysql.PoolConnection,
  id: number,
  next: UnifiedSkillSnapshot,
  previous?: UnifiedSkillSnapshot,
) {
  // Incremental edits do not require DELETE privileges unless a path is actually removed.
  for (const file of previous?.resources ?? []) {
    if (!next.resources.some((value) => value.path === file.path)) {
      await db.execute("DELETE FROM skill_resources WHERE skill_id=? AND path=?", [id, file.path]);
    }
  }
  for (const file of next.resources) {
    const old = previous?.resources.find((value) => value.path === file.path);
    if (old && JSON.stringify(old) === JSON.stringify(file)) {
      continue;
    }
    if (old) {
      await db.execute(
        "UPDATE skill_resources SET media_type=?,content=? WHERE skill_id=? AND path=?",
        [file.mediaType, file.content, id, file.path],
      );
    } else {
      await db.execute(
        "INSERT INTO skill_resources (skill_id,path,media_type,content) VALUES (?,?,?,?)",
        [id, file.path, file.mediaType, file.content],
      );
    }
  }
  for (const script of previous?.scripts ?? []) {
    if (!next.scripts.some((value) => value.script_name === script.script_name)) {
      await db.execute("DELETE FROM skill_scripts WHERE skill_id=? AND script_name=?", [
        id,
        script.script_name,
      ]);
    }
  }
  for (const script of next.scripts) {
    const old = previous?.scripts.find((value) => value.script_name === script.script_name);
    if (old && JSON.stringify(old) === JSON.stringify(script)) {
      continue;
    }
    if (old) {
      await db.execute(
        "UPDATE skill_scripts SET script_content=?,language=? WHERE skill_id=? AND script_name=?",
        [script.script_content, script.language, id, script.script_name],
      );
    } else {
      await db.execute(
        "INSERT INTO skill_scripts (skill_id,script_name,script_content,language) VALUES (?,?,?,?)",
        [id, script.script_name, script.script_content, script.language],
      );
    }
  }
}

/**
 * Uses the same pool as skill reads. No HTTP configuration, DDL, or additional receipt table.
 * The principal lock serializes one owner's retries; immutable versions make identical writes idempotent.
 */
export async function saveCatalogSkillDirect(
  request: CatalogWriteRequest,
  deps: { pool: () => Pick<mysql.Pool, "getConnection"> },
): Promise<CatalogSaveResult> {
  let db: mysql.PoolConnection | undefined;
  try {
    const parsed = catalogSkillInputSchema.safeParse(request.input);
    if (
      !parsed.success ||
      !/^[1-9]\d{0,15}$/u.test(request.userId) ||
      !Number.isSafeInteger(Number(request.userId)) ||
      !request.invocationId
    ) {
      return reject("SKILL_INVALID");
    }
    const input = parsed.data;
    const updating = input.expectedVersion !== undefined;
    if (
      (input.id !== undefined && !updating) ||
      (updating && input.id === undefined && input.name === undefined) ||
      (!updating && (!input.name || !input.description?.trim() || !input.content?.trim())) ||
      (input.resources !== undefined && input.resourceUpdates !== undefined) ||
      (input.scripts !== undefined && input.scriptUpdates !== undefined) ||
      Buffer.byteLength(JSON.stringify(input)) > 12_582_912
    ) {
      return reject("SKILL_INVALID");
    }
    const createdSnapshot = updating ? undefined : build(input);
    if (request.signal?.aborted) {
      return reject("SKILL_SAVE_UNCONFIRMED");
    }
    db = await deps.pool().getConnection();
    // Only this transaction uses READ COMMITTED; preserve the pool session default.
    await db.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
    await db.beginTransaction();
    const [principals] = await db.execute<mysql.RowDataPacket[]>(
      "SELECT account_id FROM skill_principals WHERE user_id=? FOR UPDATE",
      [request.userId],
    );
    const accountId: unknown = principals[0]?.account_id;
    if (typeof accountId !== "string" || !/^[A-Za-z0-9_-]{1,191}$/u.test(accountId)) {
      return reject("SKILL_IDENTITY_UNAVAILABLE");
    }
    let rows: Row[];
    if (input.id !== undefined) {
      [rows] = await db.execute<Row[]>("SELECT * FROM skills WHERE id=? FOR UPDATE", [input.id]);
    } else {
      if (input.name === undefined) {
        return reject("SKILL_INVALID");
      }
      [rows] = await db.execute<Row[]>(
        "SELECT * FROM skills WHERE user_id=? AND scope='personal' AND slug=? FOR UPDATE",
        [request.userId, input.name],
      );
    }
    if (rows.length > 1) {
      return reject("SKILL_SELECTION_AMBIGUOUS");
    }
    const row = rows[0];
    if (
      row &&
      (row.scope !== "personal" ||
        String(row.user_id) !== request.userId ||
        row.archived_at != null)
    ) {
      return reject("SKILL_NOT_AVAILABLE");
    }
    if (!row && updating) {
      return reject("SKILL_NOT_AVAILABLE");
    }
    let next: UnifiedSkillSnapshot;
    let previous: UnifiedSkillSnapshot | undefined;
    let version = 1;
    let id: number;
    const category = input.category ?? row?.category ?? null;
    if (row) {
      if (
        !Number.isSafeInteger(row.draft_version) ||
        row.draft_version < 1 ||
        row.current_version !== row.draft_version
      ) {
        return reject("SKILL_VERSION_INVALID");
      }
      const current = await loadVersion(db, row.id, row.current_version);
      previous = current;
      if (current.slug !== row.slug) {
        return reject("SKILL_VERSION_INVALID");
      }
      if (!updating) {
        next = createdSnapshot!;
        // A repeated create may confirm an unchanged version; it never overwrites.
        if (JSON.stringify(next) !== JSON.stringify(current) || category !== row.category) {
          return reject("SKILL_EDIT_CONFLICT");
        }
        await db.commit();
        return receipt(
          row.id,
          row.current_version,
          current,
          Boolean(row.is_enable),
          "created",
          true,
        );
      }
      if (input.expectedVersion === row.current_version - 1) {
        const base = await loadVersion(db, row.id, input.expectedVersion);
        const retry = build(input, base);
        if (JSON.stringify(retry) !== JSON.stringify(current) || category !== row.category) {
          return reject("SKILL_EDIT_CONFLICT");
        }
        await db.commit();
        return receipt(
          row.id,
          row.current_version,
          current,
          Boolean(row.is_enable),
          "updated",
          true,
        );
      }
      if (input.expectedVersion !== row.current_version || row.current_version >= 2_147_483_647) {
        return reject("SKILL_EDIT_CONFLICT");
      }
      next = build(input, current);
      version = row.current_version + 1;
      id = row.id;
    } else {
      next = createdSnapshot!;
      const [created] = await db.execute<mysql.ResultSetHeader>(
        "INSERT INTO skills (user_id,slug,name,description,content,source,category,is_enable,`references`,scope,card_visibility) VALUES (?,?,?,?,?,'workspace',?,1,?,'personal',NULL)",
        [
          request.userId,
          next.slug,
          next.name,
          next.description,
          next.content,
          category,
          next.references,
        ],
      );
      id = created.insertId;
      if (!Number.isSafeInteger(id) || id < 1) {
        return reject("SKILL_VERSION_INVALID");
      }
    }
    if (request.signal?.aborted) {
      return reject("SKILL_SAVE_UNCONFIRMED");
    }
    const raw = JSON.stringify(next);
    await db.execute(
      "INSERT INTO skill_versions (skill_id,version,snapshot_json,sha256,created_by,published_at) VALUES (?,?,?,?,?,NOW(3))",
      [id, version, raw, digest(raw), accountId],
    );
    await db.execute(
      "UPDATE skills SET current_version=?,draft_version=?,name=?,description=?,content=?,`references`=?,category=?,updated_at=NOW() WHERE id=?",
      [version, version, next.name, next.description, next.content, next.references, category, id],
    );
    await projectAttachments(db, id, next, previous);
    await db.execute(
      "INSERT INTO skill_catalog_audit (skill_id,version,actor_account_id,action) VALUES (?,?,?,?)",
      [id, version, accountId, "save"],
    );
    await db.commit();
    return receipt(
      id,
      version,
      next,
      row ? Boolean(row.is_enable) : true,
      row ? "updated" : "created",
    );
  } catch (error) {
    if (db) {
      await db.rollback().catch(() => {});
    }
    const sqlCode =
      error !== null && typeof error === "object" && "code" in error ? error.code : undefined;
    const code: Code =
      error instanceof WriteError
        ? error.code
        : sqlCode === "ER_NO_SUCH_TABLE" || sqlCode === "ER_BAD_FIELD_ERROR"
          ? "SKILL_STORAGE_NOT_READY"
          : "SKILL_SAVE_UNCONFIRMED";
    return {
      ok: false,
      code,
      message: messages[code],
      retryable: code === "SKILL_SAVE_UNCONFIRMED",
    };
  } finally {
    db?.release();
  }
}
