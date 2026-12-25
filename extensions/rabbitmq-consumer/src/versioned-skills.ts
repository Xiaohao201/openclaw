import { createHash } from "node:crypto";
import type mysql from "mysql2/promise";
import { z } from "zod";
import { cancellableRead } from "./cancellable-read.js";
import type { ResolvedSkill } from "./skill-lookup.js";

export const skillRefsSchema = z
  .array(
    z
      .object({
        id: z.number().int().positive().safe(),
        version: z.number().int().positive().safe(),
        sha256: z.string().regex(/^[a-f0-9]{64}$/u),
      })
      .strict(),
  )
  .max(20)
  .refine((refs) => new Set(refs.map((ref) => ref.id)).size === refs.length);
export type SkillRef = z.infer<typeof skillRefsSchema>[number];

const text = (max: number) =>
  z.string().refine((value) => !value.includes("\0") && Buffer.byteLength(value, "utf8") <= max);
const safePath = z
  .string()
  .min(1)
  .max(240)
  .refine(
    (value) =>
      !/[\\:]/u.test(value) &&
      Array.from(value).every((char) => char.charCodeAt(0) >= 0x20) &&
      !value.startsWith("/") &&
      value.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
  );
const snapshotSchema = z
  .object({
    schema: z.literal(1),
    name: text(800),
    slug: z
      .string()
      .refine(
        (value) =>
          /^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,99}$/u.test(value) &&
          !value.endsWith(".") &&
          !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(value),
      ),
    description: text(16_000),
    content: text(262_144),
    references: text(262_144),
    resources: z
      .array(
        z
          .object({
            path: safePath,
            mediaType: z.enum(["text/plain", "text/markdown", "application/json", "text/html"]),
            content: text(1_048_576),
          })
          .strict(),
      )
      .max(64),
    scripts: z
      .array(
        z
          .object({
            script_name: safePath,
            script_content: text(1_048_576),
            language: z.string().max(100).nullable(),
          })
          .strict(),
      )
      .max(64),
    requiredCapabilities: z.array(z.string().min(1).max(100)).max(64),
  })
  .strict();
const ids = z.array(z.number().int().positive().safe()).max(200);
const visibilitySchema = z
  .object({
    masterIds: ids,
    slaveIds: ids,
    groupIds: ids.optional(),
    accountIds: ids.optional(),
  })
  .strict();

/** Fixed versions are instructions, not permission snapshots: check current grants every turn. */
export async function resolveVersionedSkills(
  pool: mysql.Pool,
  userId: string,
  input: SkillRef[],
  signal?: AbortSignal,
): Promise<ResolvedSkill[]> {
  const refs = skillRefsSchema.parse(input);
  if (!/^[1-9]\d{0,15}$/u.test(userId) || !Number.isSafeInteger(Number(userId))) {
    throw new Error("SKILL_UNAVAILABLE");
  }
  const read = async (sql: string, values: Array<string | number> = []) =>
    (await cancellableRead(pool, sql, values, signal))[0];
  let principal:
    | {
        accountId: string;
        admin: boolean;
        masters: Set<number>;
        slaves: Set<number>;
        groups: Set<number>;
      }
    | undefined;
  const canUsePublic = async (raw: unknown) => {
    let visibility: z.infer<typeof visibilitySchema>;
    try {
      visibility = visibilitySchema.parse(
        raw == null
          ? { masterIds: [], slaveIds: [] }
          : typeof raw === "string"
            ? JSON.parse(raw)
            : raw,
      );
    } catch {
      return false;
    }
    if (!principal) {
      const rows = await read("SELECT account_id FROM skill_principals WHERE user_id=? LIMIT 1", [
        userId,
      ]);
      const accountId = rows[0]?.account_id;
      if (typeof accountId !== "string" || !/^[A-Za-z0-9_-]{1,191}$/u.test(accountId)) {
        return false;
      }
      const admin = (process.env.SKILL_ADMIN_ACCOUNT_IDS ?? "126,1749")
        .split(",")
        .map((v) => v.trim())
        .includes(accountId);
      const grants = admin
        ? []
        : await read("SELECT masterId,slaveId FROM entity_auth WHERE uid=?", [accountId]);
      const groups = admin
        ? []
        : await read("SELECT DISTINCT groupId FROM legal_user_group WHERE uid=?", [accountId]);
      principal = {
        accountId,
        admin,
        masters: new Set(grants.map((v) => Number(v.masterId))),
        slaves: new Set(grants.map((v) => Number(v.slaveId))),
        groups: new Set(groups.map((v) => Number(v.groupId))),
      };
    }
    // Account grants refer to the verified mapping, which can differ from the chat user ID.
    const { accountId, admin, masters, slaves, groups } = principal;
    return (
      admin ||
      (!visibility.masterIds.length &&
        !visibility.slaveIds.length &&
        !visibility.groupIds?.length &&
        !visibility.accountIds?.length) ||
      !!visibility.accountIds?.some((id) => String(id) === accountId) ||
      visibility.masterIds.some((id) => masters.has(id)) ||
      visibility.slaveIds.some((id) => slaves.has(id)) ||
      !!visibility.groupIds?.some((id) => groups.has(id))
    );
  };
  const selected: ResolvedSkill[] = [];
  let totalBytes = 0;
  for (const ref of refs) {
    const rows = await read(
      `SELECT s.id,s.user_id,s.scope,s.slug,s.is_enable,s.archived_at,s.card_visibility,
      v.version,v.snapshot_json,v.sha256,v.published_at
      FROM skills s JOIN skill_versions v ON v.skill_id=s.id AND v.version=? WHERE s.id=? LIMIT 1`,
      [ref.version, ref.id],
    );
    const row = rows[0];
    if (
      !row ||
      Number(row.id) !== ref.id ||
      Number(row.version) !== ref.version ||
      Number(row.is_enable) !== 1 ||
      row.archived_at != null ||
      row.published_at == null ||
      !(row.scope === "personal"
        ? String(row.user_id) === userId
        : row.scope === "public" && (await canUsePublic(row.card_visibility)))
    ) {
      throw new Error("SKILL_UNAVAILABLE");
    }
    if (
      typeof row.snapshot_json !== "string" ||
      Buffer.byteLength(row.snapshot_json, "utf8") > 12_582_912 ||
      row.sha256 !== ref.sha256 ||
      createHash("sha256").update(row.snapshot_json, "utf8").digest("hex") !== ref.sha256
    ) {
      throw new Error("SKILL_VERSION_INVALID");
    }
    let snapshot: z.infer<typeof snapshotSchema>;
    try {
      snapshot = snapshotSchema.parse(JSON.parse(row.snapshot_json));
    } catch {
      throw new Error("SKILL_VERSION_INVALID");
    }
    if (snapshot.slug !== row.slug || !snapshot.content.trim() || !snapshot.name.trim()) {
      throw new Error("SKILL_VERSION_INVALID");
    }
    // Unknown capability contracts must not silently degrade into an ordinary turn.
    if (snapshot.requiredCapabilities.length) {
      throw new Error("SKILL_CAPABILITY_UNAVAILABLE");
    }
    // Inline pinned reference material prevents a later publication changing this queued turn.
    // Archived scripts are not executed or materialized by this reader.
    const content = [
      snapshot.content,
      snapshot.references,
      ...snapshot.resources.map(
        (resource) =>
          `\n<skill-reference path=${JSON.stringify(resource.path)}>\n${resource.content}\n</skill-reference>`,
      ),
    ]
      .filter(Boolean)
      .join("\n\n");
    totalBytes += Buffer.byteLength(content, "utf8");
    if (totalBytes > 1_048_576) {
      throw new Error("SKILL_CONTEXT_TOO_LARGE");
    }
    selected.push({ id: ref.id, name: snapshot.name, description: snapshot.description, content });
  }
  signal?.throwIfAborted();
  return selected;
}
