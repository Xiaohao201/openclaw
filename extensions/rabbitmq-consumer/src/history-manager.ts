import type mysql from "mysql2/promise";
import { acquireMysqlPool } from "openclaw/plugin-sdk/mysql-pool";
import type { PendingCancellation } from "./cancellation-reconciler.js";
import {
  retryHistoryDbOperation,
  retryHistoryMetadataWrite,
  type HistoryDbContext,
} from "./history-db-retry.js";
import { createHistoryMetadataPatch } from "./history-metadata.js";
import { createKeyedSerialQueue } from "./keyed-serial-queue.js";
import type {
  CollaborationHistoryQueryResult,
  ChatCancelMessage,
  ChatMessage,
  HistoryDbConfig,
  WriterDbConfig,
  HistoryRecord,
  TurnUsageRecord,
} from "./types.js";

/**
 * MySQL error code for a column that does not exist. The token/cost columns are
 * added to history_messages by a one-off schema change (applied 2026-07); until
 * a database has it, usage writes must degrade to a warning instead of erroring
 * on every turn.
 */
const ER_BAD_FIELD_ERROR = "ER_BAD_FIELD_ERROR";
const ER_NO_SUCH_TABLE = "ER_NO_SUCH_TABLE";
const ER_TABLEACCESS_DENIED_ERROR = "ER_TABLEACCESS_DENIED_ERROR";
const DEFAULT_HISTORY_TABLE = "history_messages";
const ACTIVE_RESPONSE =
  " AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(CASE WHEN JSON_VALID(metadata) THEN metadata ELSE JSON_OBJECT() END, '$.cancelRequested')), 'false') <> 'true'";
function field(key: string) {
  return `JSON_UNQUOTE(JSON_EXTRACT(CASE WHEN JSON_VALID(metadata) THEN metadata ELSE JSON_OBJECT() END, '$.${key}'))`;
}
const UNFINISHED = ` AND COALESCE(${field("completionStatus")}, '') NOT IN ('completed','failed') AND COALESCE(${field("cancellationStatus")}, '') <> 'cancelled'`;
const RUN_ID = field("rabbitRunId");
// Avoid case-insensitive collations and MySQL's implicit numeric string coercion.
const MATCH_TURN =
  " WHERE id = ? AND CAST(user_id AS BINARY) = CAST(? AS BINARY) AND CAST(COALESCE(session_id, '') AS BINARY) = CAST(? AS BINARY)";
const MYSQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

function quoteTableIdentifier(tableName: string): string {
  if (!MYSQL_IDENTIFIER.test(tableName)) {
    throw new Error(`Invalid MySQL table identifier: ${JSON.stringify(tableName)}`);
  }
  return `\`${tableName}\``;
}

/** DECIMAL(16,8) in the schema — round here so MySQL never truncates silently. */
const roundCost = (value: number): number =>
  Number.isFinite(value) ? Math.round(value * 1e8) / 1e8 : 0;

const roundTokens = (value: number): number =>
  Number.isFinite(value) && value > 0 ? Math.round(value) : 0;

/**
 * Manages read/write access to the history_messages MySQL table.
 * Uses separate connection pools: reader for SELECT, writer for UPDATE/INSERT.
 * Falls back to the reader pool for writes when no writer config is provided.
 */
export class HistoryManager {
  private readonly readerConfig: HistoryDbConfig;
  private readonly writerConfig: WriterDbConfig | null;
  private readonly tableSql: string;
  private readonly historyDatabase: string | undefined;
  private clusterPool: mysql.Pool | null = null;
  private readerPool: mysql.Pool | null = null;
  private writerPool: mysql.Pool | null = null;
  private readonly metadataWrites = createKeyedSerialQueue();
  private readonly responseWrites = createKeyedSerialQueue();
  private readonly shutdown = new AbortController();

  constructor(
    readerConfig: HistoryDbConfig,
    writerConfig?: WriterDbConfig,
    tableName = DEFAULT_HISTORY_TABLE,
  ) {
    this.readerConfig = readerConfig;
    this.writerConfig = writerConfig ?? null;
    const database =
      tableName === DEFAULT_HISTORY_TABLE
        ? process.env.LOBSTER_HISTORY_DATABASE?.trim()
        : undefined;
    this.historyDatabase = database;
    this.tableSql = database
      ? `${quoteTableIdentifier(database)}.${quoteTableIdentifier(tableName)}`
      : quoteTableIdentifier(tableName);
  }

  private createPool(config: HistoryDbConfig | WriterDbConfig): mysql.Pool {
    return acquireMysqlPool({
      host: config.host,
      port: config.port,
      user: config.user,
      password: config.password,
      database: config.database,
    });
  }

  private getReaderPool(): mysql.Pool {
    if (!this.readerPool) {
      this.readerPool = this.createPool(this.readerConfig);
    }
    return this.readerPool;
  }

  private getWriterPool(): mysql.Pool {
    if (!this.writerPool && this.writerConfig) {
      this.writerPool = this.createPool(this.writerConfig);
    }
    // Fallback to reader pool when no dedicated writer is configured.
    return this.writerPool ?? this.getReaderPool();
  }

  clusterDatabase(useHistoryDatabase = false) {
    const writer = this.writerConfig ?? this.readerConfig;
    if (!useHistoryDatabase || this.historyDatabase === writer.database) {
      return { pool: this.getWriterPool(), table: this.tableSql };
    }
    if (!this.historyDatabase) {
      throw new Error("cluster.useHistoryDatabase requires LOBSTER_HISTORY_DATABASE");
    }
    // Keep unqualified cluster tables on the history schema without changing business queries.
    this.clusterPool ??= this.createPool({ ...writer, database: this.historyDatabase });
    return { pool: this.clusterPool, table: this.tableSql };
  }

  /** One consistent read per generation. Missing rows fall back independently during upgrades. */
  async getSystemPrompts(logger: { warn: (message: string) => void }) {
    try {
      const pool = this.getWriterPool();
      const [rows] = await pool.execute<mysql.RowDataPacket[]>({
        sql: "SELECT id, COALESCE(content, default_content) AS prompt FROM lobster_writing_prompt WHERE id IN (1, 2, 4)",
        timeout: 1500,
      });
      const prompts: { writing?: string; chat?: string; identity?: string } = {};
      for (const row of rows) {
        const value: unknown = row.prompt;
        const limit = row.id === 4 ? 1000 : row.id === 1 ? 4000 : 12000;
        if (
          typeof value !== "string" ||
          !value.trim() ||
          value.length > limit ||
          /\p{Cc}/u.test(value.replace(/[\r\n\t]/g, ""))
        ) {
          continue;
        }
        if (row.id === 1) {
          prompts.writing = value.trim();
        }
        if (row.id === 2) {
          prompts.chat = value.trim();
        }
        if (row.id === 4) {
          prompts.identity = value.trim();
        }
      }
      if (Object.keys(prompts).length > 0) {
        return prompts;
      }
    } catch {
      // Avoid logging database details or prompt text.
    }
    logger.warn("[SUHENG] System prompts unavailable; using built-in defaults.");
    return undefined;
  }

  /** Create this manager's isolated table by copying the deployed history schema. */
  async ensureTableLike(sourceTable = DEFAULT_HISTORY_TABLE): Promise<void> {
    const sourceTableSql = quoteTableIdentifier(sourceTable);
    const sql = `CREATE TABLE IF NOT EXISTS ${this.tableSql} LIKE ${sourceTableSql}`;
    try {
      await this.getReaderPool().execute(`SELECT 1 FROM ${this.tableSql} LIMIT 0`);
      return;
    } catch (error) {
      if ((error as { code?: string }).code !== ER_NO_SUCH_TABLE) {
        throw error;
      }
    }
    try {
      await this.getWriterPool().execute(sql);
    } catch (error) {
      if (!this.writerConfig || (error as { code?: string }).code !== ER_TABLEACCESS_DENIED_ERROR) {
        throw error;
      }
      // Deployments commonly split DML and read credentials. Some use the
      // reader/admin connection for one-time schema setup, so try it only when
      // the dedicated writer was explicitly denied CREATE.
      await this.getReaderPool().execute(sql);
    }
  }

  /** Insert the RabbitMQ envelope before the normal pipeline updates the row. */
  async createRecord(chatMsg: ChatMessage): Promise<void> {
    await this.getWriterPool().execute(
      `INSERT INTO ${this.tableSql} ` +
        "(id, session_id, user_id, message, response, tools_used, metadata, created_at) " +
        "VALUES (?, ?, ?, ?, NULL, NULL, NULL, NOW())",
      [chatMsg.historyId, chatMsg.sessionId, chatMsg.userId, chatMsg.message],
    );
  }

  /** Select by primary keys, then verify the complete identity before signalling any turn. */
  async checkCancellations(messages: ChatCancelMessage[]): Promise<Set<number>> {
    const expected = new Map(messages.map((m) => [m.historyId, m]));
    if (!expected.size) {
      return new Set();
    }
    const [rows] = await this.getWriterPool().execute<mysql.RowDataPacket[]>({
      sql: `SELECT id,user_id,session_id FROM ${this.tableSql} WHERE id IN (${messages.map(() => "?").join(",")}) AND ${field("cancelRequested")} = 'true'`,
      values: messages.map((m) => m.historyId),
      timeout: 3_000,
    });
    const found = new Set<number>();
    for (const row of rows) {
      const id = Number(row.id);
      const message = expected.get(id);
      if (
        message &&
        String(row.user_id) === message.userId &&
        String(row.session_id ?? "") === message.sessionId
      ) {
        found.add(id);
      }
    }
    return found;
  }

  /** Atomically bind a single dispatch to this row before crossing the Gateway RPC boundary. */
  async claimChatRun(turn: ChatCancelMessage, runId: string, owner: string) {
    const patch = createHistoryMetadataPatch({ rabbitRunId: runId, rabbitRunOwner: owner });
    if (!patch) {
      throw new Error("Missing run claim");
    }
    const [result] = await this.getWriterPool().execute<mysql.ResultSetHeader>({
      sql: `UPDATE ${this.tableSql} SET metadata = ${patch.expression}${MATCH_TURN}${UNFINISHED}${ACTIVE_RESPONSE} AND ${RUN_ID} IS NULL AND (response IS NULL OR response = '')`,
      values: [...patch.values, turn.historyId, turn.userId, turn.sessionId],
      timeout: 3_000,
    });
    return result.affectedRows === 1;
  }

  /** Queue progress behind earlier writes, and never regress an authoritative terminal state. */
  async writeCancellation(
    turn: ChatCancelMessage,
    fields: Record<string, unknown>,
    runId?: string,
  ) {
    const patch = createHistoryMetadataPatch(fields);
    if (!patch) {
      return;
    }
    const guard =
      runId !== undefined
        ? ` AND ${RUN_ID} = ?`
        : fields.cancellationStatus === "cancelled" ||
            fields.cancellationStatus === "cancel_timeout"
          ? ` AND ${RUN_ID} IS NULL`
          : ` AND ${field("cancelObservedAt")} IS NULL AND (${RUN_ID} IS NOT NULL OR response IS NULL OR response = '')`;
    await this.metadataWrites(String(turn.historyId), async () => {
      this.shutdown.signal.throwIfAborted();
      await this.getWriterPool().execute({
        sql: `UPDATE ${this.tableSql} SET metadata = ${patch.expression}${MATCH_TURN}${UNFINISHED}${guard}`,
        values: [
          ...patch.values,
          turn.historyId,
          turn.userId,
          turn.sessionId,
          ...(runId !== undefined ? [runId] : []),
        ],
        timeout: 3_000,
      });
    });
  }

  /** Keyset scan only during service recovery; steady-state polling uses primary keys. */
  async pendingCancellations(owner: string, after: number): Promise<PendingCancellation[]> {
    const [rows] = await this.getWriterPool().execute<mysql.RowDataPacket[]>({
      sql: `SELECT id,user_id,session_id,${RUN_ID} AS run_id,${field("cancelObservedAt")} AS observed FROM ${this.tableSql} WHERE id > ? AND ${field("rabbitRunOwner")} = ? AND ${RUN_ID} IS NOT NULL AND ${field("cancelRequested")} = 'true' AND ${field("cancelReviewAt")} IS NULL${UNFINISHED} ORDER BY id LIMIT 100`,
      values: [after, owner],
      timeout: 15_000,
    });
    return rows.map((row) => {
      const observed = Date.parse(String(row.observed));
      return {
        historyId: Number(row.id),
        sessionId: String(row.session_id ?? ""),
        userId: String(row.user_id),
        runId: String(row.run_id),
        sinceMs: Number.isFinite(observed) ? observed : Date.now(),
      };
    });
  }

  /** Fetch a history record by ID. Returns null if not found. */
  async getRecord(
    historyId: number,
    context?: HistoryDbContext,
    fromWriter = false,
  ): Promise<HistoryRecord | null> {
    const [rows] = await retryHistoryDbOperation(
      () =>
        (fromWriter ? this.getWriterPool() : this.getReaderPool()).execute<mysql.RowDataPacket[]>(
          `SELECT id, session_id, user_id, message, response, tools_used, metadata, created_at
       FROM ${this.tableSql} WHERE id = ?`,
          [historyId],
        ),
      { ...context, operation: "getRecord", historyId, signal: this.shutdown.signal },
    );

    if (!rows || rows.length === 0) {
      return null;
    }

    const row = rows[0];
    return {
      id: row.id,
      sessionId: String(row.session_id ?? ""),
      userId: String(row.user_id ?? ""),
      message: row.message ?? "",
      response: row.response ?? null,
      toolsUsed: row.tools_used ?? null,
      metadata: row.metadata ?? null,
      createdAt: row.created_at,
    };
  }

  /**
   * Read chat records for an AI collaboration diagnostic with authorization
   * enforced before history access. A user may always read their own rows;
   * cross-user access requires the authoritative legal_user_role.su flag.
   */
  async queryCollaborationHistory(params: {
    requesterUserId: string;
    targetUserId: string;
    startAt?: string;
    endAt?: string;
    beforeId?: number;
    limit?: number;
  }): Promise<CollaborationHistoryQueryResult> {
    const requesterUserId = params.requesterUserId.trim();
    const targetUserId = params.targetUserId.trim();
    if (!requesterUserId || !targetUserId) {
      return { status: "forbidden" };
    }

    const pool = this.getReaderPool();
    const isSelf = requesterUserId === targetUserId;
    if (!isSelf) {
      const [roleRows] = await pool.execute<mysql.RowDataPacket[]>(
        "SELECT su FROM legal_user_role WHERE id = ?",
        [requesterUserId],
      );
      if (Number(roleRows?.[0]?.su) !== 1) {
        return { status: "forbidden" };
      }
    }

    const clauses = ["user_id = ?"];
    const values: Array<string | number> = [targetUserId];
    if (params.startAt) {
      clauses.push("created_at >= ?");
      values.push(params.startAt);
    }
    if (params.endAt) {
      clauses.push("created_at < ?");
      values.push(params.endAt);
    }
    if (params.beforeId && Number.isInteger(params.beforeId) && params.beforeId > 0) {
      clauses.push("id < ?");
      values.push(params.beforeId);
    }

    const requestedLimit = params.limit ?? 50;
    const limit = Number.isFinite(requestedLimit)
      ? Math.min(100, Math.max(1, Math.floor(requestedLimit)))
      : 50;
    // Inline only the bounded integer to avoid prepared-statement LIMIT binding
    // incompatibilities. All user-controlled filters remain bound parameters.
    const fetchLimit = limit + 1;
    const [rows] = await pool.execute<mysql.RowDataPacket[]>(
      `SELECT id, session_id, message, response, created_at
       FROM ${this.tableSql}
       WHERE ${clauses.join(" AND ")}
       ORDER BY id DESC
       LIMIT ${fetchLimit}`,
      values,
    );
    const selectedRows = rows ?? [];
    const hasMore = selectedRows.length > limit;
    const pageRows = selectedRows.slice(0, limit);
    const records = pageRows.map((row) => ({
      id: Number(row.id),
      sessionId: typeof row.session_id === "string" ? row.session_id : "",
      message: typeof row.message === "string" ? row.message : "",
      response: typeof row.response === "string" ? row.response : null,
      createdAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
    }));
    const nextBeforeId = hasMore ? records.at(-1)?.id : undefined;
    return {
      status: "ok",
      access: isSelf ? "self" : "administrator",
      targetUserId,
      records,
      hasMore,
      ...(nextBeforeId ? { nextBeforeId } : {}),
    };
  }

  /** Update the response field for a history record. */
  async updateResponse(
    historyId: number,
    response: string,
    context?: HistoryDbContext,
    mode: "active" | "cancelled" = "active",
  ): Promise<void> {
    this.shutdown.signal.throwIfAborted();
    // A lost acknowledgement may follow a committed UPDATE. Repeating the same
    // assignment is safe, but an older retry must not overtake a newer answer.
    await this.responseWrites(String(historyId), () =>
      retryHistoryDbOperation(
        async () => {
          await this.getWriterPool().execute(
            `UPDATE ${this.tableSql} SET response = ? WHERE id = ?${mode === "active" ? ACTIVE_RESPONSE : ` AND COALESCE(${field("completionStatus")}, '') <> 'completed'`}`,
            [response, historyId],
          );
        },
        { ...context, operation: "updateResponse", historyId, signal: this.shutdown.signal },
      ),
    );
  }

  /**
   * Merge a patch into a record's `metadata` JSON. Independent writers touch
   * different keys — the work-process timeline (`{ steps: [...] }`), citation
   * sources (`{ citations: [...] }`), and the report-generator (`{ report }`) —
   * so assign only the supplied fields atomically on the writer connection.
   * Serialize each row's updates across retries so older snapshots cannot
   * overtake a newer terminal state. Callers keep persistence best-effort.
   */
  async updateMetadata(
    historyId: number,
    patch: Record<string, unknown>,
    context?: HistoryDbContext,
  ): Promise<void> {
    this.shutdown.signal.throwIfAborted();
    const update = createHistoryMetadataPatch(patch);
    if (!update) {
      return;
    }
    await this.metadataWrites(String(historyId), () =>
      retryHistoryMetadataWrite(
        async () => {
          // mysql2 evicts fatal connections. Reacquire from the pool on each attempt;
          // destroying the shared pool would disrupt other conversations.
          await this.getWriterPool().execute(
            `UPDATE ${this.tableSql} SET metadata = ${update.expression} WHERE id = ?${patch.completionStatus === "completed" ? ACTIVE_RESPONSE : ""}`,
            [...update.values, historyId],
          );
        },
        { ...context, historyId, signal: this.shutdown.signal },
      ),
    );
  }

  /**
   * Add one run's token/cost accounting to a history row.
   *
   * Accumulates (`col = col + ?`) rather than assigning: a single chat row can
   * be billed twice — once for the conversational turn, and again later when
   * the asynchronously generated report for that same turn finishes — and the
   * second write must not erase the first. `llm_provider`/`llm_model` keep the
   * FIRST writer's value (COALESCE) so the label reflects the conversation
   * itself; the full per-model detail goes to metadata.usage.
   *
   * Throws on failure (including a not-yet-migrated table, rewritten into an
   * actionable message). Callers treat usage accounting as best-effort and must
   * not fail a turn that already answered the user.
   */
  async addUsage(historyId: number, usage: TurnUsageRecord): Promise<void> {
    const pool = this.getWriterPool();
    try {
      await pool.execute(
        `UPDATE ${this.tableSql} SET
           input_tokens = COALESCE(input_tokens, 0) + ?,
           output_tokens = COALESCE(output_tokens, 0) + ?,
           cache_read_tokens = COALESCE(cache_read_tokens, 0) + ?,
           cache_write_tokens = COALESCE(cache_write_tokens, 0) + ?,
           total_tokens = COALESCE(total_tokens, 0) + ?,
           input_cost = COALESCE(input_cost, 0) + ?,
           output_cost = COALESCE(output_cost, 0) + ?,
           cache_read_cost = COALESCE(cache_read_cost, 0) + ?,
           cache_write_cost = COALESCE(cache_write_cost, 0) + ?,
           total_cost = COALESCE(total_cost, 0) + ?,
           llm_calls = COALESCE(llm_calls, 0) + ?,
           cost_currency = ?,
           llm_provider = COALESCE(llm_provider, ?),
           llm_model = COALESCE(llm_model, ?)
         WHERE id = ?`,
        [
          roundTokens(usage.inputTokens),
          roundTokens(usage.outputTokens),
          roundTokens(usage.cacheReadTokens),
          roundTokens(usage.cacheWriteTokens),
          roundTokens(usage.totalTokens),
          roundCost(usage.inputCost),
          roundCost(usage.outputCost),
          roundCost(usage.cacheReadCost),
          roundCost(usage.cacheWriteCost),
          roundCost(usage.totalCost),
          roundTokens(usage.calls),
          usage.currency,
          usage.provider ?? null,
          usage.model ?? null,
          historyId,
        ],
      );
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === ER_BAD_FIELD_ERROR) {
        throw new Error(
          `${this.tableSql} is missing the token/cost columns (input_tokens, output_tokens, ` +
            "cache_read_tokens, cache_write_tokens, total_tokens, input_cost, output_cost, " +
            "cache_read_cost, cache_write_cost, total_cost, cost_currency, llm_provider, " +
            "llm_model, llm_calls); add them before usage can be recorded",
          { cause: err },
        );
      }
      throw err;
    }
  }

  /** Close all connection pools. */
  async close(): Promise<void> {
    this.shutdown.abort();
    if (this.clusterPool) {
      await this.clusterPool.end();
      this.clusterPool = null;
    }
    if (this.readerPool) {
      await this.readerPool.end();
      this.readerPool = null;
    }
    if (this.writerPool) {
      await this.writerPool.end();
      this.writerPool = null;
    }
  }
}
