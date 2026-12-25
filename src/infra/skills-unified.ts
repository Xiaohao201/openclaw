import { createHash } from "node:crypto";
import type mysql from "mysql2/promise";
import { z } from "zod";
import {
  validateResourcePath,
  validateSkillResources,
  type SkillResource,
} from "./skill-resources.js";
import { isStorageSkillSlug } from "./skill-storage-identity.js";
import type { SkillRow } from "./skills-mysql.js";

/** Explicit compatibility mode; it never runs database migrations or seed imports. */
export const unifiedSkillsEnabled = (): boolean => process.env.SKILLS_UNIFIED_ENABLED === "true";

export function assertLegacySkillWriter(): void {
  if (unifiedSkillsEnabled()) {
    throw new Error(
      "SKILL_WRITE_REQUIRES_CATALOG: manage versioned skills in the website or application",
    );
  }
}

const plainText = (maximum: number) =>
  z
    .string()
    .refine(
      (value) => !value.includes("\0") && Buffer.byteLength(value, "utf8") <= maximum,
      "Invalid skill text",
    );
const snapshotSchema = z
  .object({
    schema: z.literal(1),
    name: plainText(800).refine((value) => !!value.trim()),
    slug: z.string().refine(isStorageSkillSlug),
    description: plainText(16_000),
    content: plainText(262_144).refine((value) => !!value.trim()),
    resources: z
      .array(
        z
          .object({
            path: z.string(),
            mediaType: z.string(),
            content: z.string(),
          })
          .strict(),
      )
      .max(64),
    scripts: z
      .array(
        z
          .object({
            script_name: z.string(),
            script_content: plainText(1_048_576),
            language: z.string().max(100).nullable(),
          })
          .strict(),
      )
      .max(64),
    references: plainText(262_144),
    requiredCapabilities: z.array(z.string().min(1).max(100)).max(64),
  })
  .strict();

export type UnifiedSkillSnapshot = z.infer<typeof snapshotSchema>;
export type UnifiedSkillRow = SkillRow & {
  scope: "public" | "personal";
  current_version: number;
  sha256: string;
  snapshot: UnifiedSkillSnapshot;
};

export function readUnifiedSnapshot(raw: unknown, digest: unknown): UnifiedSkillSnapshot {
  if (
    typeof raw !== "string" ||
    Buffer.byteLength(raw, "utf8") > 12_582_912 ||
    typeof digest !== "string" ||
    !/^[a-f0-9]{64}$/u.test(digest) ||
    createHash("sha256").update(raw, "utf8").digest("hex") !== digest
  ) {
    throw new Error("SKILL_VERSION_INVALID");
  }
  const snapshot = snapshotSchema.parse(JSON.parse(raw));
  snapshot.resources = validateSkillResources(snapshot.resources);
  const paths = new Set(snapshot.resources.map((resource) => resource.path.toLowerCase()));
  let scriptBytes = 0;
  for (const script of snapshot.scripts) {
    validateResourcePath(script.script_name);
    const scriptPath = script.script_name.toLowerCase();
    if (
      [...paths].some(
        (existing) =>
          existing === scriptPath ||
          existing.startsWith(scriptPath + "/") ||
          scriptPath.startsWith(existing + "/"),
      )
    ) {
      throw new Error("SKILL_VERSION_INVALID");
    }
    paths.add(scriptPath);
    scriptBytes += Buffer.byteLength(script.script_content, "utf8");
  }
  if (scriptBytes > 4_194_304) {
    throw new Error("SKILL_VERSION_INVALID");
  }
  return snapshot;
}

const identifiers = z.array(z.number().int().positive().safe()).max(200);
const visibilitySchema = z
  .object({
    masterIds: identifiers,
    slaveIds: identifiers,
    groupIds: identifiers.optional(),
    accountIds: identifiers.optional(),
  })
  .strict();
type Visibility = z.infer<typeof visibilitySchema>;

function parseVisibility(value: unknown): Visibility | null {
  if (value === null || value === undefined) {
    return { masterIds: [], slaveIds: [] };
  }
  try {
    return visibilitySchema.parse(typeof value === "string" ? JSON.parse(value) : value);
  } catch {
    return null;
  }
}

type Principal = {
  accountId: string;
  admin: boolean;
  masters: Set<number>;
  slaves: Set<number>;
  groups: Set<number>;
};
type Database = Pick<mysql.Pool, "execute">;

async function publicPrincipal(db: Database, userId: string): Promise<Principal | null> {
  const [identities] = await db.execute<mysql.RowDataPacket[]>(
    "SELECT account_id FROM skill_principals WHERE user_id = ? LIMIT 1",
    [userId],
  );
  const accountId = identities[0]?.account_id;
  if (typeof accountId !== "string" || !/^[A-Za-z0-9_-]{1,191}$/u.test(accountId)) {
    return null;
  }
  const admins = new Set(
    (process.env.SKILL_ADMIN_ACCOUNT_IDS ?? "126,1749")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
  );
  if (admins.has(accountId)) {
    return { accountId, admin: true, masters: new Set(), slaves: new Set(), groups: new Set() };
  }
  const [grants] = await db.execute<mysql.RowDataPacket[]>(
    "SELECT masterId, slaveId FROM entity_auth WHERE uid = ?",
    [accountId],
  );
  const [groups] = await db.execute<mysql.RowDataPacket[]>(
    "SELECT DISTINCT groupId FROM legal_user_group WHERE uid = ?",
    [accountId],
  );
  return {
    accountId,
    admin: false,
    masters: new Set(grants.map((grant) => Number(grant.masterId))),
    slaves: new Set(grants.map((grant) => Number(grant.slaveId))),
    groups: new Set(groups.map((group) => Number(group.groupId))),
  };
}

function visiblePublic(value: unknown, principal: Principal | null): boolean {
  const visibility = parseVisibility(value);
  if (!principal || !visibility) {
    return false;
  }
  if (principal.admin) {
    return true;
  }
  return (
    (!visibility.masterIds.length &&
      !visibility.slaveIds.length &&
      !visibility.groupIds?.length &&
      !visibility.accountIds?.length) ||
    !!visibility.accountIds?.some((id) => String(id) === principal.accountId) ||
    visibility.masterIds.some((id) => principal.masters.has(id)) ||
    visibility.slaveIds.some((id) => principal.slaves.has(id)) ||
    !!visibility.groupIds?.some((id) => principal.groups.has(id))
  );
}

/** Old OpenClaw reads published catalog versions, never mutable draft fields. */
export async function fetchUnifiedSkills(
  db: Database,
  userId: string,
  selector: { id?: number; slug?: string } = {},
): Promise<UnifiedSkillRow[]> {
  if (!/^[1-9]\d{0,15}$/u.test(userId) || !Number.isSafeInteger(Number(userId))) {
    throw new Error("Invalid skill user");
  }
  if (selector.id !== undefined && (!Number.isSafeInteger(selector.id) || selector.id <= 0)) {
    throw new Error("Invalid skill ID");
  }
  const conditions: string[] = [];
  const values: (string | number)[] = [userId];
  if (selector.id !== undefined) {
    conditions.push("s.id = ?");
    values.push(selector.id);
  }
  if (selector.slug !== undefined) {
    conditions.push("s.slug = ?");
    values.push(selector.slug);
  }
  const [rows] = await db.execute<mysql.RowDataPacket[]>(
    `SELECT s.*, v.snapshot_json, v.sha256, v.published_at
       FROM skills AS s JOIN skill_versions AS v
         ON v.skill_id = s.id AND v.version = s.current_version
      WHERE s.is_enable = 1 AND s.archived_at IS NULL AND v.published_at IS NOT NULL
        AND (s.scope = 'public' OR (s.scope = 'personal' AND s.user_id = ?))
        ${conditions.length ? "AND " + conditions.join(" AND ") : ""}
      ORDER BY s.id ASC`,
    values,
  );
  const principal = rows.some((row) => row.scope === "public")
    ? await publicPrincipal(db, userId)
    : null;
  const visible = rows.filter(
    (row) =>
      row.is_enable === 1 &&
      row.archived_at == null &&
      row.published_at != null &&
      Number.isSafeInteger(row.id) &&
      row.id > 0 &&
      Number.isSafeInteger(row.current_version) &&
      row.current_version > 0 &&
      (selector.id === undefined || row.id === selector.id) &&
      (selector.slug === undefined || row.slug === selector.slug) &&
      (row.scope === "personal"
        ? String(row.user_id) === userId
        : row.scope === "public" && visiblePublic(row.card_visibility, principal)),
  );
  return visible
    .map((row) => {
      const snapshot = readUnifiedSnapshot(row.snapshot_json, row.sha256);
      if (snapshot.slug !== row.slug) {
        throw new Error("SKILL_VERSION_INVALID");
      }
      return {
        ...row,
        name: snapshot.name,
        slug: snapshot.slug,
        description: snapshot.description,
        content: snapshot.content,
        references: snapshot.references,
        snapshot,
      } as UnifiedSkillRow;
    })
    .toSorted((left, right) => left.id - right.id);
}

/** The old slug protocol cannot safely choose between two independently owned IDs. */
export function rejectAmbiguousUnifiedSlugs(rows: UnifiedSkillRow[]): UnifiedSkillRow[] {
  const names = new Set<string>();
  for (const row of rows) {
    if (names.has(row.slug!)) {
      throw new Error("SKILL_SELECTION_AMBIGUOUS: select by ID in AgentScope");
    }
    names.add(row.slug!);
  }
  return rows.toSorted((left, right) =>
    left.slug! < right.slug! ? -1 : left.slug! > right.slug! ? 1 : 0,
  );
}

export async function readUnifiedSkillResource(
  db: Database,
  userId: string,
  slug: string,
  resourcePath: string,
): Promise<SkillResource | null> {
  const safePath = validateResourcePath(resourcePath);
  const rows = rejectAmbiguousUnifiedSlugs(await fetchUnifiedSkills(db, userId, { slug }));
  const snapshot = rows[0]?.snapshot;
  const resource = snapshot?.resources.find((entry) => entry.path === safePath);
  if (resource) {
    return resource;
  }
  // Source text is read from the same authorized published version, never executed.
  const script = snapshot?.scripts.find((entry) => entry.script_name === safePath);
  return script
    ? { path: script.script_name, mediaType: "text/plain", content: script.script_content }
    : null;
}
