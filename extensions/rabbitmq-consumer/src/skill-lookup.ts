import type mysql from "mysql2/promise";
import { acquireMysqlPool } from "openclaw/plugin-sdk/mysql-pool";
import type { PluginLogger } from "../api.js";
import { cancellableRead } from "./cancellable-read.js";
import type { HistoryDbConfig } from "./types.js";
import { resolveVersionedSkills, type SkillRef } from "./versioned-skills.js";

/** Minimal skills projection needed to inject a custom skill into the chat agent. */
export interface ResolvedSkill {
  id: number;
  name: string;
  /** The skill's instruction body; injected into the agent context. */
  content: string;
  /** Optional human description, shown to the agent alongside the body. */
  description: string | null;
}

/** Safe projection exposed to the loopback debug picker; instruction content stays server-side. */
export type SkillSummary = Pick<ResolvedSkill, "id" | "name" | "description">;

/** Hard cap on how many skills we resolve for one turn (mirrors the producer cap). */
const MAX_SKILLS = 20;

/** Versioned skill selections belong to the AgentScope queue, including debug calls. */
function assertLegacyLookup(): void {
  if (process.env.SKILLS_UNIFIED_ENABLED === "true") {
    throw new Error("SKILL_PROTOCOL_MISMATCH");
  }
}

/**
 * Resolve custom `skills` rows by id for a skill-driven chat turn. Mirrors
 * ReportTemplateLookup: the skills table lives in the same history DB
 * (superworker), so this reuses the HistoryDbConfig pool pattern.
 *
 * Ownership is enforced: a user may only activate their OWN enabled skills
 * (user_id = uid AND is_enable = 1). Ids that don't exist, are disabled, or
 * belong to another user are simply omitted from the result — the caller then
 * injects only what resolved (or nothing, degrading to an ordinary turn).
 */
export class SkillLookup {
  private readonly config: HistoryDbConfig;
  private pool: mysql.Pool | null = null;

  constructor(historyDbConfig: HistoryDbConfig) {
    const database = process.env.SKILLS_MYSQL_DATABASE?.trim();
    if (database && !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/u.test(database))
      throw new Error("Invalid SKILLS_MYSQL_DATABASE");
    this.config = { ...historyDbConfig, ...(database ? { database } : {}) };
  }

  private async getPool(): Promise<mysql.Pool> {
    if (!this.pool) {
      this.pool = acquireMysqlPool({
        host: this.config.host,
        port: this.config.port,
        user: this.config.user,
        password: this.config.password,
        database: this.config.database,
      });
    }
    return this.pool;
  }

  async resolveVersions(
    refs: SkillRef[],
    userId: string,
    signal?: AbortSignal,
  ): Promise<ResolvedSkill[]> {
    if (process.env.SKILLS_UNIFIED_ENABLED !== "true") throw new Error("SKILL_CATALOG_DISABLED");
    return resolveVersionedSkills(await this.getPool(), userId, refs, signal);
  }

  /** Validate an administrator-published name before a queue message can select it. */
  async isPublishedPublicSkill(name: string): Promise<boolean> {
    assertLegacyLookup();
    const pool = await this.getPool();
    const [rows] = await pool.execute<mysql.RowDataPacket[]>(
      "SELECT id FROM skills WHERE user_id = ? AND COALESCE(slug, name) = ? AND category = 'builtin' AND is_enable = 1 LIMIT 1",
      [126, name],
    );
    return rows.length > 0;
  }

  /** List enabled skills owned by one user without exposing their instruction bodies. */
  async listForUser(userId: string, logger: PluginLogger): Promise<SkillSummary[]> {
    assertLegacyLookup();
    const normalizedUserId = userId.trim();
    if (!normalizedUserId) {
      return [];
    }

    try {
      const pool = await this.getPool();
      const [rows] = await pool.execute<mysql.RowDataPacket[]>(
        `SELECT id, name, description
           FROM skills
          WHERE is_enable = 1
            AND user_id = ?
          ORDER BY id DESC
          LIMIT 100`,
        [normalizedUserId],
      );
      return rows.map((row) => ({
        id: Number(row.id),
        name: typeof row.name === "string" ? row.name : "",
        description: typeof row.description === "string" ? row.description : null,
      }));
    } catch (error) {
      logger.error(`[SKILL_LOOKUP] List failed for user ${normalizedUserId}`);
      throw error;
    }
  }

  /**
   * Resolve the enabled skills owned by the user for the given ids, preserving
   * the caller's id order (so the agent sees skills in the order the user
   * selected them). Returns [] on empty input, all-unresolvable ids, or error —
   * the caller treats an empty result as "no skills this turn".
   */
  async resolveMany(
    skillIds: number[],
    userId: string,
    logger: PluginLogger,
    signal?: AbortSignal,
  ): Promise<ResolvedSkill[]> {
    assertLegacyLookup();
    // De-dupe + cap defensively; the producer already bounds this, but the
    // lookup must never build an unbounded IN(...) list from a rogue message.
    const ids = [...new Set(skillIds.filter((n) => Number.isInteger(n) && n > 0))].slice(
      0,
      MAX_SKILLS,
    );
    if (ids.length === 0) {
      return [];
    }

    try {
      const pool = await this.getPool();
      const placeholders = ids.map(() => "?").join(", ");
      const [rows] = await cancellableRead(
        pool,
        `SELECT id, name, content, description
           FROM skills
          WHERE id IN (${placeholders})
            AND is_enable = 1
            AND user_id = ?`,
        [...ids, userId],
        signal,
      );

      // Index resolved rows by id, then emit in the caller's requested order.
      const byId = new Map<number, ResolvedSkill>();
      for (const row of rows) {
        byId.set(Number(row.id), {
          id: Number(row.id),
          name: typeof row.name === "string" ? row.name : "",
          content: typeof row.content === "string" ? row.content : "",
          description: typeof row.description === "string" ? row.description : null,
        });
      }

      const resolved: ResolvedSkill[] = [];
      for (const id of ids) {
        const row = byId.get(id);
        if (row) {
          resolved.push(row);
        }
      }

      if (resolved.length < ids.length) {
        logger.warn(
          `[SKILL_LOOKUP] ${ids.length - resolved.length}/${ids.length} skill id(s) ` +
            `not found / not visible for user ${userId}`,
        );
      }
      return resolved;
    } catch {
      logger.error(`[SKILL_LOOKUP] Lookup failed for user ${userId}`);
      return [];
    }
  }

  async close(): Promise<void> {
    if (this.pool) {
      await this.pool.end();
      this.pool = null;
    }
  }
}
