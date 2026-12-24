import fs from "node:fs/promises";
import path from "node:path";
import type { Skill } from "@mariozechner/pi-coding-agent";
import type mysql from "mysql2/promise";
import { resolveBundledSkillsDir } from "../agents/skills/bundled-dir.js";
import { createSyntheticSourceInfo } from "../agents/skills/skill-contract.js";
import type { SourceScope } from "../agents/skills/skill-contract.js";
import type {
  SkillEntry,
  ParsedSkillFrontmatter,
  OpenClawSkillMetadata,
  SkillInvocationPolicy,
  SkillExposure,
} from "../agents/skills/types.js";
import { loadConfig } from "../config/config.js";
import { parseFrontmatterBlock } from "../markdown/frontmatter.js";
import { mkdirPathWithinRoot, readFileWithinRoot } from "./fs-safe.js";
import { acquireMysqlPool } from "./mysql-pool.js";
import { saveCatalogSkillDirect, type CatalogWriteRequest } from "./skill-catalog-store.js";
import {
  observeSkillMaterialization,
  type SkillMaterializeTiming,
} from "./skill-materialize-timing.js";
import {
  getManagedResourcePaths,
  skillFileMatches,
  syncSkillFile,
  syncSkillResourceFiles,
} from "./skill-resource-files.js";
import {
  readSkillResources,
  replaceSkillResources,
  updateSkillResources,
  validateSkillResourceWrite,
  type SkillResourceWrite,
  withSkillTransaction,
} from "./skill-resource-store.js";
import {
  MAX_SKILL_RESOURCE_BYTES,
  resourceIndex,
  validateResourcePath,
  validateSkillResources,
  type SkillResource,
} from "./skill-resources.js";
import { resolveStorageSkillSlug, withStorageSkillIdentity } from "./skill-storage-identity.js";
import { getSkillsDbCachedUserId, setSkillsDbCache } from "./skills-db-cache.js";
import {
  assertLegacySkillWriter,
  fetchUnifiedSkills,
  readUnifiedSkillResource,
  rejectAmbiguousUnifiedSlugs,
  unifiedSkillsEnabled,
  type UnifiedSkillSnapshot,
} from "./skills-unified.js";

export interface SkillRow {
  id: number;
  user_id: number | null;
  name: string;
  /** Absent only in legacy in-memory adapters; database reads always project slug. */
  slug?: string;
  description: string | null;
  content: string | null;
  source: string;
  category: string | null;
  is_enable: number;
  references: string | null;
  scripts: string | null;
  created_at: Date;
  updated_at: Date;
  scope?: "public" | "personal" | null;
  current_version?: number | null;
  snapshot?: UnifiedSkillSnapshot;
}

export const PUBLIC_SKILL_OWNER_ID = 126;
export const PUBLIC_SKILL_NAMES = [
  "institution-violation-judgment",
  "gov-public-opinion-analysis-agent",
  "ai-public-opinion-brief",
  "ai-collaboration-diagnostic",
  "infringement-judgment",
] as const;

const rowSlug = (row: SkillRow): string => row.slug ?? row.name;
const publicSkillNames = new Set<string>(PUBLIC_SKILL_NAMES);
export const PUBLIC_SKILL_READ_ONLY =
  "Public skills are read-only in chat, including their scripts and attachments. Only website administrators can edit and publish them on the website.";

// Legacy storage uses a shared owner and reserved categories. Protect old public
// rows as well, without making those retired rows visible to more users.
export function isLegacySharedSkill(
  userId: number,
  slug: string,
  category?: string | null,
): boolean {
  return (
    userId === PUBLIC_SKILL_OWNER_ID &&
    (publicSkillNames.has(slug.toLowerCase()) ||
      /^(builtin|public)$/iu.test(category?.trim() ?? ""))
  );
}

export function canEditSkillInChat(row: SkillRow, userId: number): boolean {
  if (String(row.user_id) !== String(userId)) {
    return false;
  }
  return unifiedSkillsEnabled()
    ? row.scope === "personal"
    : row.scope !== "public" && !isLegacySharedSkill(userId, rowSlug(row), row.category);
}

const isPublicSkillRow = (row: SkillRow): boolean =>
  unifiedSkillsEnabled()
    ? row.scope === "public"
    : row.user_id === PUBLIC_SKILL_OWNER_ID &&
      (publicSkillNames.has(rowSlug(row)) || row.category === "builtin");
const SKILL_SELECT_COLUMNS =
  "id, user_id, COALESCE(slug, name) AS slug, name, description, content, source, category, is_enable, `references`, scripts, created_at, updated_at";

/**
 * Merge rows defensively even if a caller supplies a broader result set.
 * A user's private Skills remain visible alongside the administrator's public
 * skills. The public row always wins a same-name collision.
 */
export function mergeVisibleSkillRows(rows: SkillRow[], userId: number): SkillRow[] {
  const merged = new Map<string, SkillRow>();
  for (const row of rows) {
    if (row.is_enable === 1 && row.user_id === userId) {
      merged.set(rowSlug(row), row);
    }
  }
  for (const row of rows) {
    if (row.is_enable === 1 && isPublicSkillRow(row)) {
      merged.set(rowSlug(row), row);
    }
  }
  return [...merged.values()].toSorted((a, b) =>
    rowSlug(a) < rowSlug(b) ? -1 : rowSlug(a) > rowSlug(b) ? 1 : 0,
  );
}

interface MySqlConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
}

let pool: mysql.Pool | null = null;
let cachedEntries: SkillEntry[] | null = null;
let cacheLoadTime = 0;
const CACHE_TTL_MS = 5000;
const DEFAULT_SKILL_LIST_LIMIT = 50;
const MAX_SKILL_LIST_LIMIT = 100;
const MAX_SKILL_LIST_OFFSET = 2_147_483_647;
let publicSkillsSeeded = false;

function resolveConfig(): MySqlConfig {
  const cfg = loadConfig();
  const pluginEntries = cfg.plugins?.entries as Record<string, Record<string, unknown>> | undefined;
  const feedSearchConfig = pluginEntries?.["feed-search"]?.config as
    | Record<string, unknown>
    | undefined;
  const mysqlCfg = feedSearchConfig?.mysql as Record<string, unknown> | undefined;
  const env = process.env;
  const skillDatabase = env.SKILLS_MYSQL_DATABASE?.trim();
  if (skillDatabase && !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/u.test(skillDatabase)) {
    throw new Error("Invalid SKILLS_MYSQL_DATABASE");
  }

  // Skills need a writable account; use the unified deployment credentials.
  return {
    host: env.MYSQL_HOST ?? (mysqlCfg?.host as string) ?? "127.0.0.1",
    port: Number(env.MYSQL_PORT ?? mysqlCfg?.port ?? 3306),
    user: env.MYSQL_USER ?? (mysqlCfg?.user as string) ?? "",
    password: env.MYSQL_PASSWORD ?? (mysqlCfg?.password as string) ?? "",
    database:
      skillDatabase ?? env.MYSQL_DATABASE ?? (mysqlCfg?.database as string) ?? "superworker",
  };
}

function getPool(): mysql.Pool {
  if (pool) {
    return pool;
  }

  const config = resolveConfig();
  pool = acquireMysqlPool({
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    database: config.database,
  });

  return pool;
}

/** Unified saves reuse the exact connection settings used by the skill readers. */
export function saveSkillToCatalog(request: CatalogWriteRequest) {
  return saveCatalogSkillDirect(request, { pool: getPool });
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
  cachedEntries = null;
  publicSkillsSeeded = false;
  invalidateSkillsMaterializeCache();
}

function extractBundledSkillDescription(content: string): string {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(content)?.[1];
  const line = frontmatter?.split(/\r?\n/u).find((value) => /^description\s*:/u.test(value));
  return line?.replace(/^description\s*:\s*/u, "").trim() ?? "";
}

async function ensurePublicSkillRows(p: mysql.Pool): Promise<void> {
  if (unifiedSkillsEnabled() || publicSkillsSeeded) {
    return;
  }
  const bundledSkillsDir = resolveBundledSkillsDir();
  if (!bundledSkillsDir) {
    return;
  }

  for (const skillName of PUBLIC_SKILL_NAMES) {
    const content = await fs.readFile(path.join(bundledSkillsDir, skillName, "SKILL.md"), "utf8");
    await p.execute(
      `INSERT INTO skills
         (user_id, slug, name, description, content, source, category, is_enable, \`references\`, scripts, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'workspace', 'public', 1, '', NULL, NOW(), NOW())
       ON DUPLICATE KEY UPDATE id = id`,
      [
        PUBLIC_SKILL_OWNER_ID,
        skillName,
        parseFrontmatterBlock(content).title ?? skillName,
        extractBundledSkillDescription(content),
        content,
      ],
    );
  }
  publicSkillsSeeded = true;
}

async function fetchVisibleSkillRows(p: mysql.Pool, userId: number): Promise<SkillRow[]> {
  if (unifiedSkillsEnabled()) {
    return rejectAmbiguousUnifiedSlugs(await fetchUnifiedSkills(p, String(userId)));
  }
  await ensurePublicSkillRows(p);
  const placeholders = PUBLIC_SKILL_NAMES.map(() => "?").join(", ");
  const [rows] = await p.execute<mysql.RowDataPacket[]>(
    `SELECT ${SKILL_SELECT_COLUMNS}
       FROM skills
      WHERE is_enable = 1
        AND (user_id = ? OR (user_id = ? AND (category = 'builtin' OR COALESCE(slug, name) IN (${placeholders}))))
      ORDER BY name ASC`,
    [userId, PUBLIC_SKILL_OWNER_ID, ...PUBLIC_SKILL_NAMES],
  );
  return mergeVisibleSkillRows(rows as SkillRow[], userId);
}

export async function refreshSkillsCache(userId?: number): Promise<void> {
  if (unifiedSkillsEnabled() && userId === undefined) {
    cachedEntries = [];
    cacheLoadTime = Date.now();
    return;
  }
  const p = getPool();
  const skillRows =
    userId !== undefined
      ? await fetchVisibleSkillRows(p, userId)
      : await p
          .execute<mysql.RowDataPacket[]>(
            `SELECT ${SKILL_SELECT_COLUMNS} FROM skills WHERE is_enable = 1 ORDER BY name ASC`,
          )
          .then(([rows]) => rows as SkillRow[]);
  cachedEntries = skillRows.map((row) => rowToSkillEntry(row));
  cacheLoadTime = Date.now();
}

function rowToSkillEntry(
  row: SkillRow,
  realPaths?: { filePath: string; baseDir: string },
): SkillEntry {
  const name = rowSlug(row);
  const description = row.description ?? "";
  // Materialized skills point at real workspace files so `read`/`exec` work;
  // non-materialized callers (listings/CRUD) get the virtual `memory://` path.
  const filePath = realPaths?.filePath ?? `memory://skills/${name}/SKILL.md`;
  const baseDir = realPaths?.baseDir ?? `memory://skills/${name}`;

  const skill: Skill = {
    name,
    description,
    filePath,
    baseDir,
    source: row.source ?? "db",
    sourceInfo: createSyntheticSourceInfo(filePath, {
      source: row.source ?? "db",
      scope: "project" as SourceScope,
      origin: "top-level",
      baseDir,
    }),
    disableModelInvocation: false,
  };

  const frontmatter: ParsedSkillFrontmatter = {
    name,
    description,
  };

  const metadata: OpenClawSkillMetadata | undefined = row.category ? { emoji: "📋" } : undefined;

  const invocation: SkillInvocationPolicy = {
    userInvocable: true,
    disableModelInvocation: false,
  };

  const exposure: SkillExposure = {
    includeInRuntimeRegistry: true,
    includeInAvailableSkillsPrompt: true,
    userInvocable: true,
  };

  return { skill, frontmatter, metadata, invocation, exposure };
}

export async function preloadSkillsCache(userId?: string): Promise<void> {
  const numericUserId = userId ? Number(userId) : undefined;
  await refreshSkillsCache(numericUserId);
  setSkillsDbCache(cachedEntries, numericUserId);
}

export async function loadSkillEntriesFromDbAsync(userId?: string): Promise<SkillEntry[]> {
  if (unifiedSkillsEnabled()) {
    if (!userId) {
      return [];
    }
    // No positive TTL: every new selection must observe disablement and grants.
    const rows = rejectAmbiguousUnifiedSlugs(await fetchUnifiedSkills(getPool(), userId));
    return rows.map((row) => rowToSkillEntry(row));
  }
  const numericUserId = userId ? Number(userId) : undefined;
  if (
    !cachedEntries ||
    Date.now() - cacheLoadTime > CACHE_TTL_MS ||
    getSkillsDbCachedUserId() !== numericUserId
  ) {
    await refreshSkillsCache(numericUserId);
    setSkillsDbCache(cachedEntries, numericUserId);
  }
  return cachedEntries ?? [];
}

export async function listSkills(
  userId: number,
  opts?: { limit?: number; offset?: number },
): Promise<{ skills: SkillRow[]; total: number }> {
  const p = getPool();
  const limit = Number.isFinite(opts?.limit)
    ? Math.max(1, Math.min(MAX_SKILL_LIST_LIMIT, Math.floor(opts?.limit ?? 0)))
    : DEFAULT_SKILL_LIST_LIMIT;
  const offset = Number.isFinite(opts?.offset)
    ? Math.max(0, Math.min(MAX_SKILL_LIST_OFFSET, Math.floor(opts?.offset ?? 0)))
    : 0;

  if (unifiedSkillsEnabled()) {
    const rows = await fetchUnifiedSkills(p, String(userId));
    return { skills: rows.slice(offset, offset + limit), total: rows.length };
  }

  const [countRows] = await p.execute<mysql.RowDataPacket[]>(
    "SELECT COUNT(*) as total FROM skills WHERE user_id = ?",
    [userId],
  );
  const total = (countRows[0] as { total: number }).total ?? 0;

  // MySQL 8.0.22+ can reject prepared LIMIT/OFFSET values that mysql2 sends as
  // DOUBLE. These values are bounded integers, so inlining them is safe while
  // keeping the user id parameterized.
  const [rows] = await p.execute<mysql.RowDataPacket[]>(
    `SELECT id, user_id, COALESCE(slug, name) AS slug, name, description, content, source, category, is_enable, \`references\`, scripts, created_at, updated_at FROM skills WHERE user_id = ? ORDER BY name ASC LIMIT ${limit} OFFSET ${offset}`,
    [userId],
  );

  return { skills: rows as SkillRow[], total };
}

export async function getSkillById(
  id: number,
  userId: number,
  connection?: mysql.PoolConnection,
): Promise<SkillRow | null> {
  const p = connection ?? getPool();
  if (unifiedSkillsEnabled()) {
    return (await fetchUnifiedSkills(p, String(userId), { id }))[0] ?? null;
  }
  const [rows] = await p.execute<mysql.RowDataPacket[]>(
    "SELECT id, user_id, COALESCE(slug, name) AS slug, name, description, content, source, category, is_enable, `references`, scripts, created_at, updated_at FROM skills WHERE id = ? AND user_id = ?" +
      (connection ? " FOR UPDATE" : ""),
    [id, userId],
  );
  return (rows[0] as SkillRow) ?? null;
}

export async function getSkillResourcesForUser(
  id: number,
  userId: number,
): Promise<SkillResource[]> {
  const row = await getSkillById(id, userId);
  if (!row) {
    return [];
  }
  if (unifiedSkillsEnabled()) {
    return row.snapshot?.resources ?? [];
  }
  return (await readSkillResources(getPool(), [row.id])).get(row.id) ?? [];
}

/** Read one formal attachment using the same enabled/public visibility as materialization. */
export async function getSkillResourceForUser(
  name: string,
  resourcePath: string,
  userId: number,
  workspaceDir?: string,
): Promise<SkillResource | null> {
  const safePath = validateResourcePath(resourcePath);
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    throw new Error("Invalid skill user");
  }
  if (unifiedSkillsEnabled()) {
    // The legacy workspace may contain stale bytes or files from bundled seeds.
    return readUnifiedSkillResource(getPool(), String(userId), name, safePath);
  }
  const placeholders = PUBLIC_SKILL_NAMES.map(() => "?").join(", ");
  // Select the winning skill first: a missing public attachment must not fall back
  // to a different, private skill with the same slug.
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT resource.path, resource.media_type, ${workspaceDir ? "visible.user_id, visible.category, visible.slug" : "resource.content"}
       FROM skill_resources AS resource
       JOIN (
         SELECT id, user_id, category, COALESCE(slug, name) AS slug FROM skills
          WHERE COALESCE(slug, name) = ? AND is_enable = 1
            AND (user_id = ? OR (user_id = ? AND (category = 'builtin' OR COALESCE(slug, name) IN (${placeholders}))))
          ORDER BY (user_id = ?) DESC LIMIT 1
       ) AS visible ON visible.id = resource.skill_id
      WHERE resource.path = ? LIMIT 1`,
    [name, userId, PUBLIC_SKILL_OWNER_ID, ...PUBLIC_SKILL_NAMES, PUBLIC_SKILL_OWNER_ID, safePath],
  );
  if (!rows[0]) {
    return null;
  }
  if (workspaceDir) {
    const row = rows[0];
    const isPublic =
      row.user_id === PUBLIC_SKILL_OWNER_ID &&
      (row.category === "builtin" ||
        PUBLIC_SKILL_NAMES.includes(row.slug as (typeof PUBLIC_SKILL_NAMES)[number]));
    try {
      // Keep the workspace as the security boundary, including all directory segments.
      const local = await readFileWithinRoot({
        rootDir: workspaceDir,
        relativePath: path.join(
          isPublic ? ".openclaw-public-skills" : "skills",
          sanitizeSkillSegment(row.slug),
          safePath,
        ),
        maxBytes: MAX_SKILL_RESOURCE_BYTES,
      });
      return validateSkillResources([
        {
          path: safePath,
          mediaType: row.media_type,
          content: new TextDecoder("utf-8", { fatal: true }).decode(local.buffer),
        },
      ])[0];
    } catch {
      // Missing, unsafe, or invalid local copies fall back to the authorized DB read.
      return getSkillResourceForUser(name, safePath, userId);
    }
  }
  return validateSkillResources([
    {
      path: rows[0].path,
      mediaType: rows[0].media_type,
      content: rows[0].content,
    },
  ])[0];
}

/**
 * Look up a single skill by its (user_id, name) pair. Used by the agent-facing
 * save tool to upsert: update an existing same-named skill instead of inserting
 * a duplicate. Returns the first match (most recently updated) or null.
 */
export async function getSkillByName(name: string, userId: number): Promise<SkillRow | null> {
  const p = getPool();
  if (unifiedSkillsEnabled()) {
    return (
      rejectAmbiguousUnifiedSlugs(await fetchUnifiedSkills(p, String(userId), { slug: name }))[0] ??
      null
    );
  }
  const [rows] = await p.execute<mysql.RowDataPacket[]>(
    "SELECT id, user_id, COALESCE(slug, name) AS slug, name, description, content, source, category, is_enable, `references`, scripts, created_at, updated_at FROM skills WHERE COALESCE(slug, name) = ? AND user_id = ? ORDER BY updated_at DESC LIMIT 1",
    [name, userId],
  );
  return (rows[0] as SkillRow) ?? null;
}

export async function createSkill(
  data: {
    name: string;
    slug?: string;
    description?: string;
    content?: string;
    source?: string;
    category?: string;
    references?: string;
  } & SkillResourceWrite,
  userId: number,
  connection?: mysql.PoolConnection,
): Promise<SkillRow> {
  assertLegacySkillWriter();
  validateSkillResourceWrite(data);
  if ((data.resources !== undefined || data.resourceUpdates !== undefined) && !connection) {
    const row = await withSkillTransaction(getPool(), (conn) => createSkill(data, userId, conn));
    invalidateSkillsMaterializeCache();
    return row;
  }
  const p = connection ?? getPool();
  if (
    data.references !== undefined &&
    (typeof data.references !== "string" || data.references.length > 500)
  ) {
    throw new Error("Invalid legacy references");
  }
  const now = new Date();
  const slug = resolveStorageSkillSlug(data.name, data.content ?? "", data.slug);
  if (isLegacySharedSkill(userId, slug, data.category)) {
    throw new Error(PUBLIC_SKILL_READ_ONLY);
  }
  const content = withStorageSkillIdentity(data.content ?? "", slug, data.name);
  // `references` is NOT NULL with no default, so it must be supplied or the
  // INSERT fails under strict mode with "Field 'references' doesn't have a
  // default value". `source` must be a valid enum member (see skill-tool's
  // SKILL_SOURCE); default to 'workspace' rather than the invalid 'manual'.
  const [result] = await p.execute<mysql.ResultSetHeader>(
    "INSERT INTO skills (user_id, slug, name, description, content, source, category, is_enable, `references`, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)",
    [
      userId,
      slug,
      data.name,
      data.description ?? null,
      content,
      data.source ?? "workspace",
      data.category ?? null,
      data.references ?? "",
      now,
      now,
    ],
  );
  if (data.resources !== undefined) {
    await replaceSkillResources(p, result.insertId, data.resources);
  }
  if (data.resourceUpdates !== undefined) {
    await updateSkillResources(p, result.insertId, data.resourceUpdates);
  }
  const inserted = await getSkillById(result.insertId, userId, connection);
  if (!inserted) {
    throw new Error("Failed to retrieve inserted skill");
  }
  if (!connection) {
    invalidateSkillsMaterializeCache();
  }
  return inserted;
}

export async function updateSkill(
  id: number,
  data: Partial<{
    name: string;
    slug: string;
    description: string;
    content: string;
    source: string;
    category: string;
    is_enable: number;
    references: string;
  }> &
    SkillResourceWrite,
  userId: number,
  connection?: mysql.PoolConnection,
): Promise<SkillRow | null> {
  assertLegacySkillWriter();
  validateSkillResourceWrite(data);
  if ((data.resources !== undefined || data.resourceUpdates !== undefined) && !connection) {
    const row = await withSkillTransaction(getPool(), (conn) =>
      updateSkill(id, data, userId, conn),
    );
    invalidateSkillsMaterializeCache();
    return row;
  }
  const p = connection ?? getPool();
  const existing = await getSkillById(id, userId, connection);
  if (!existing) {
    return null;
  }
  const slug = rowSlug(existing);
  if (data.slug !== undefined && data.slug !== slug) {
    throw new Error("Skill slug is fixed after creation");
  }
  if (!canEditSkillInChat(existing, userId) || isLegacySharedSkill(userId, slug, data.category)) {
    throw new Error(PUBLIC_SKILL_READ_ONLY);
  }
  if (data.name !== undefined || data.content !== undefined) {
    const name =
      data.name ??
      (data.content ? parseFrontmatterBlock(data.content).title : undefined) ??
      existing.name;
    data = {
      ...data,
      name,
      content: withStorageSkillIdentity(data.content ?? existing.content ?? "", slug, name),
    };
  }
  const sets: string[] = [];
  const values: (string | number | null | Date)[] = [];

  if (data.name !== undefined) {
    sets.push("name = ?");
    values.push(data.name);
    // Old rows without a slug use the title as their identifier. Keep the
    // original identifier so a title edit cannot claim a reserved public slug.
    sets.push("slug = COALESCE(slug, ?)");
    values.push(slug);
  }
  if (data.description !== undefined) {
    sets.push("description = ?");
    values.push(data.description);
  }
  if (data.content !== undefined) {
    sets.push("content = ?");
    values.push(data.content);
  }
  if (data.source !== undefined) {
    sets.push("source = ?");
    values.push(data.source);
  }
  if (data.category !== undefined) {
    sets.push("category = ?");
    values.push(data.category);
  }
  if (data.is_enable !== undefined) {
    sets.push("is_enable = ?");
    values.push(data.is_enable);
  }
  if (data.references !== undefined) {
    if (typeof data.references !== "string" || data.references.length > 500) {
      throw new Error("Invalid legacy references");
    }
    sets.push("`references` = ?");
    values.push(data.references);
  }
  if (data.resources !== undefined) {
    await replaceSkillResources(p, id, data.resources);
  }
  if (data.resourceUpdates !== undefined) {
    await updateSkillResources(p, id, data.resourceUpdates);
  }

  if (sets.length === 0 && data.resources === undefined && data.resourceUpdates === undefined) {
    return getSkillById(id, userId);
  }

  sets.push("updated_at = ?");
  values.push(new Date());

  const queryValues: (string | number | boolean | null | Date)[] = [
    ...values,
    id,
    userId,
    slug,
    existing.category,
  ];
  // Do not overwrite identity changes made by another writer after validation.
  const [result] = await p.execute<mysql.ResultSetHeader>(
    `UPDATE skills SET ${sets.join(", ")} WHERE id = ? AND user_id = ? AND COALESCE(slug, name) = ? AND category <=> ?`,
    queryValues,
  );
  if (result.affectedRows === 0) {
    throw new Error("Skill changed during update; reload before saving");
  }

  if (!connection) {
    invalidateSkillsMaterializeCache();
  }
  return getSkillById(id, userId, connection);
}

export async function deleteSkill(id: number, userId: number): Promise<boolean> {
  assertLegacySkillWriter();
  const p = getPool();
  const existing = await getSkillById(id, userId);
  if (!existing) {
    return false;
  }
  if (!canEditSkillInChat(existing, userId)) {
    throw new Error(PUBLIC_SKILL_READ_ONLY);
  }
  const [result] = await p.execute<mysql.ResultSetHeader>(
    "DELETE FROM skills WHERE id = ? AND user_id = ? AND COALESCE(slug, name) = ? AND category <=> ?",
    [id, userId, rowSlug(existing), existing.category],
  );
  if (result.affectedRows > 0) {
    invalidateSkillsMaterializeCache();
  }
  return result.affectedRows > 0;
}

// ---------------------------------------------------------------------------
// Skill script materialization
//
// DB skills are catalog-only until their SKILL.md body (`skills.content`) and
// their linked executable scripts (`skill_scripts.script_content`) are written
// to a real workspace directory. Once materialized to
// `<workspaceDir>/skills/<name>/`, the agent's existing `read`/`exec`/`bash`
// tools can load and run them exactly like native OpenClaw skill bundles.
// ---------------------------------------------------------------------------

export interface SkillScriptRow {
  id: number;
  skill_id: number;
  script_name: string;
  script_content: string | null;
  language: string | null;
}

/** Fetch all skill scripts for the given skill ids, grouped by skill_id. */
export async function fetchSkillScripts(
  skillIds: number[],
): Promise<Map<number, SkillScriptRow[]>> {
  const map = new Map<number, SkillScriptRow[]>();
  if (skillIds.length === 0) {
    return map;
  }
  const p = getPool();
  const placeholders = skillIds.map(() => "?").join(",");
  const [rows] = await p.execute<mysql.RowDataPacket[]>(
    `SELECT id, skill_id, script_name, script_content, language FROM skill_scripts WHERE skill_id IN (${placeholders}) ORDER BY id ASC`,
    skillIds,
  );
  for (const row of rows as SkillScriptRow[]) {
    const arr = map.get(row.skill_id) ?? [];
    arr.push(row);
    map.set(row.skill_id, arr);
  }
  return map;
}

/**
 * Reduce a DB-provided name to a single safe path segment: strip directories,
 * reject traversal/empty, and keep only filename-safe characters. Prevents a
 * malicious/typo'd `skills.name` or `skill_scripts.script_name` from escaping
 * the skills directory via `../` or absolute paths.
 */
export function sanitizeSkillSegment(value: string | null | undefined): string {
  if (!value) {
    return "";
  }
  const base = path.basename(value.replaceAll("\\", "/").trim());
  if (!base || base === "." || base === "..") {
    return "";
  }
  return base.replaceAll(/[^\w.-]/g, "_");
}

type MaterializedSkills = { entries: SkillEntry[]; loadedAt: number; failedAt?: number };
const recent = new Map<string, MaterializedSkills>();
const pending = new Map<
  string,
  { generation: number; result: Promise<SkillEntry[]>; done: Promise<void> }
>();
let generation = 0;
const FAILURE_COOLDOWN_MS = 60_000;

function remember(key: string, snapshot: MaterializedSkills) {
  recent.delete(key);
  recent.set(key, snapshot);
  if (recent.size > 128) {
    const oldest = recent.keys().next();
    if (!oldest.done) {
      recent.delete(oldest.value);
    }
  }
}

function primeMaterializedSkills(snapshot: MaterializedSkills, userId: number) {
  cachedEntries = snapshot.entries;
  cacheLoadTime = snapshot.loadedAt;
  setSkillsDbCache(snapshot.entries, userId);
  return snapshot.entries;
}

/**
 * Force the next `materializeSkillsForUser` call to re-fetch from the DB instead
 * of short-circuiting on the in-process TTL/key cache. Call this right after a
 * skill write (create/update) so the freshly saved skill is materialized to disk
 * and primed into the cache on the next materialize, making it visible to the
 * very next turn's skills snapshot (no gateway restart required).
 */
export function invalidateSkillsMaterializeCache(): void {
  generation++;
  recent.clear();
  cachedEntries = null;
  setSkillsDbCache(null);
  cacheLoadTime = 0;
}

/**
 * Resolve the integer skills `user_id` for a run from its sessionKey/agentId.
 * Guardian sessionKeys look like `agent:<agentId>:<channel>:<userId>:<sessionId>`
 * (e.g. `agent:rabbitmq-1749:rabbitmq:1749:session_...`); falls back to the
 * trailing number of an agentId such as `rabbitmq-1749`.
 */
export function resolveSkillUserId(sessionKey?: string, agentId?: string): string | undefined {
  if (sessionKey) {
    const parts = sessionKey.split(":");
    if (parts[0] === "agent" && parts.length >= 4 && /^\d+$/.test(parts[3] ?? "")) {
      return parts[3];
    }
  }
  const trailing = agentId?.match(/-(\d+)$/)?.[1];
  return trailing ?? undefined;
}

/**
 * Fetch the user's enabled skills, write each skill's SKILL.md and linked
 * scripts into `<workspaceDir>/skills/<name>/`, prime the in-process cache with
 * real-path entries, and return them. Safe to call every turn: it short-circuits
 * within `CACHE_TTL_MS` for the same (user, workspace).
 */
export async function materializeSkillsForUser(
  workspaceDir: string,
  userId?: string,
): Promise<SkillEntry[]> {
  const numericUserId = userId ? Number(userId) : undefined;
  if (numericUserId === undefined || !Number.isSafeInteger(numericUserId) || numericUserId <= 0) {
    return [];
  }

  // Each unified selection must recheck the current catalog grants, including
  // a new selection that overlaps an earlier one.
  if (unifiedSkillsEnabled()) {
    return observeSkillMaterialization(numericUserId, (timing) =>
      doMaterializeSkills(workspaceDir, numericUserId, timing),
    );
  }

  const key = `${numericUserId}::${path.resolve(workspaceDir)}`;
  const cached = recent.get(key);
  if (
    cached &&
    (Date.now() - cached.loadedAt < CACHE_TTL_MS ||
      (cached.failedAt !== undefined && Date.now() - cached.failedAt < FAILURE_COOLDOWN_MS))
  ) {
    return primeMaterializedSkills(cached, numericUserId);
  }

  const prior = pending.get(key);
  const version = generation;
  if (prior?.generation === version) {
    return prior.result;
  }
  // The 12s timer bounds the caller only. Keep ownership until the real writes
  // finish, including across invalidations, so an older write cannot win a race.
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const result = observeSkillMaterialization(numericUserId, async (timing) => {
    try {
      await prior?.done;
      const entries = await doMaterializeSkills(workspaceDir, numericUserId, timing);
      if (version === generation && !unifiedSkillsEnabled()) {
        const snapshot = { entries, loadedAt: Date.now() };
        remember(key, snapshot);
        primeMaterializedSkills(snapshot, numericUserId);
      }
      return entries;
    } finally {
      finish();
      if (pending.get(key)?.done === done) {
        pending.delete(key);
      }
    }
  }).catch((error: unknown) => {
    if (version === generation) {
      remember(key, {
        entries: cached?.entries ?? [],
        loadedAt: cached?.loadedAt ?? 0,
        failedAt: Date.now(),
      });
    }
    throw error;
  });
  pending.set(key, { generation: version, result, done });
  return result;
}

async function doMaterializeSkills(
  workspaceDir: string,
  numericUserId: number,
  timing: SkillMaterializeTiming,
): Promise<SkillEntry[]> {
  const p = getPool();
  const skillRows = await timing.stage("skills_query", () =>
    fetchVisibleSkillRows(p, numericUserId),
  );
  const unified = unifiedSkillsEnabled();
  const scriptsBySkill = await timing.stage("scripts_query", () =>
    unified
      ? Promise.resolve(
          new Map(
            skillRows.map((row) => [
              row.id,
              (row.snapshot?.scripts ?? []).map((script, index) => ({
                ...script,
                id: index + 1,
                skill_id: row.id,
              })),
            ]),
          ),
        )
      : fetchSkillScripts(skillRows.map((r) => r.id)),
  );
  const resourcesBySkill = await timing.stage("resources_query", () =>
    unified
      ? Promise.resolve(new Map(skillRows.map((row) => [row.id, row.snapshot?.resources ?? []])))
      : readSkillResources(
          p,
          skillRows.map((r) => r.id),
        ),
  );

  return timing.stage("write_files", async () => {
    const skillsRoot = path.join(workspaceDir, "skills");
    const publicSkillsRoot = path.join(workspaceDir, ".openclaw-public-skills");
    const bundledSkillsDir = unified ? undefined : resolveBundledSkillsDir();
    const entries: SkillEntry[] = [];
    for (const row of skillRows) {
      const safeName = sanitizeSkillSegment(rowSlug(row));
      if (!safeName) {
        continue;
      }
      const isPublicSkill = isPublicSkillRow(row);
      const baseDir = unified
        ? path.join(
            workspaceDir,
            ".openclaw-catalog-skills",
            String(row.id),
            String(row.current_version),
          )
        : path.join(isPublicSkill ? publicSkillsRoot : skillsRoot, safeName);
      if (unified) {
        await mkdirPathWithinRoot({
          rootDir: workspaceDir,
          relativePath: path.relative(workspaceDir, baseDir),
        });
      } else {
        await fs.mkdir(baseDir, { recursive: true });
      }
      if ((await fs.lstat(baseDir)).isSymbolicLink()) {
        throw new Error("Skill directory cannot be a symlink");
      }
      const skillMdPath = path.join(baseDir, "SKILL.md");
      if (bundledSkillsDir && isPublicSkill && publicSkillNames.has(rowSlug(row))) {
        await fs.cp(path.join(bundledSkillsDir, rowSlug(row)), baseDir, {
          recursive: true,
          force: true,
          filter: async (source, destination) => {
            // The DB owns SKILL.md. Copy only changed bundled attachments.
            if (destination === skillMdPath) {
              return false;
            }
            if (!(await fs.lstat(source)).isFile()) {
              return true;
            }
            return !(await skillFileMatches(
              baseDir,
              path.relative(baseDir, destination),
              await fs.readFile(source),
            ));
          },
        });
      }
      const resources = resourcesBySkill.get(row.id) ?? [];
      const managedPaths = new Set(
        (await getManagedResourcePaths(baseDir)).map((file) => file.toLowerCase()),
      );
      const legacyScripts = (scriptsBySkill.get(row.id) ?? []).filter(
        (script) =>
          unified || !managedPaths.has(sanitizeSkillSegment(script.script_name).toLowerCase()),
      );
      const attachmentIndex = resourceIndex(
        resources,
        row.references,
        legacyScripts.map((script) =>
          unified ? script.script_name : sanitizeSkillSegment(script.script_name),
        ),
      );

      for (const script of legacyScripts) {
        const safeScript = unified
          ? validateResourcePath(script.script_name)
          : sanitizeSkillSegment(script.script_name);
        if (
          !safeScript ||
          ["skill.md", ".openclaw-resource-files.json"].includes(safeScript.toLowerCase())
        ) {
          continue;
        }
        if (
          resources.some((resource) => resource.path.toLowerCase() === safeScript.toLowerCase())
        ) {
          continue;
        }
        const scriptPath = path.join(baseDir, safeScript);
        await syncSkillFile({
          rootDir: workspaceDir,
          relativePath: path.relative(workspaceDir, scriptPath),
          data: script.script_content ?? "",
        });
        // Unified scripts are archived data. Only the legacy path marks scripts executable.
        if (!unified && process.platform !== "win32") {
          try {
            await fs.chmod(scriptPath, 0o755);
          } catch {
            // best-effort executable bit; non-fatal on filesystems that reject chmod
          }
        }
      }
      await syncSkillResourceFiles(baseDir, resources);
      await syncSkillFile({
        rootDir: baseDir,
        relativePath: "SKILL.md",
        data: withStorageSkillIdentity(
          (row.content ?? "") + attachmentIndex,
          rowSlug(row),
          row.name,
        ),
      });

      entries.push(rowToSkillEntry(row, { filePath: skillMdPath, baseDir }));
    }

    return entries;
  });
}
