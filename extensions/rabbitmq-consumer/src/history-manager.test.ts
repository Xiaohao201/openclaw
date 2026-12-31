import mysql from "mysql2/promise";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HistoryDbConfig, TurnUsageRecord } from "./types.js";

const { mockExecute } = vi.hoisted(() => ({
  mockExecute: vi.fn<(...args: unknown[]) => Promise<[unknown[], unknown]>>(),
}));

vi.mock("mysql2/promise", () => ({
  default: {
    createPool: vi.fn(() => ({
      execute: mockExecute,
      end: vi.fn(async () => {}),
    })),
  },
}));

const { HistoryManager } = await import("./history-manager.js");

const DB_CONFIG: HistoryDbConfig = {
  host: "127.0.0.1",
  port: 3306,
  user: "tester",
  password: "secret",
  database: "superworker",
};

describe("HistoryManager retried reads and response writes", () => {
  let manager: InstanceType<typeof HistoryManager>;
  const context = { userId: "42", logger: { warn: vi.fn() } };

  beforeEach(() => {
    vi.useFakeTimers();
    mockExecute.mockReset();
    manager = new HistoryManager(DB_CONFIG);
  });

  afterEach(async () => {
    await manager.close();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("reads current writing settings and falls back safely without logging prompt text", async () => {
    mockExecute
      .mockResolvedValueOnce([
        [
          { id: 2, prompt: "原系统" },
          { id: 4, prompt: "身份" },
          { id: 1, prompt: "  客户汇报  " },
        ],
        undefined,
      ])
      .mockResolvedValueOnce([
        [
          { id: 1, prompt: "x".repeat(4001) },
          { id: 2, prompt: "新版" },
        ],
        undefined,
      ])
      .mockRejectedValueOnce(new Error("private database error"));
    expect(await manager.getSystemPrompts(context.logger)).toEqual({
      writing: "客户汇报",
      chat: "原系统",
      identity: "身份",
    });
    expect(await manager.getSystemPrompts(context.logger)).toEqual({ chat: "新版" });
    expect(await manager.getSystemPrompts(context.logger)).toBeUndefined();
    expect(JSON.stringify(context.logger.warn.mock.calls)).not.toContain("private database error");
  });

  it("checks the entire batch against each original user and session on the writer", async () => {
    mockExecute.mockResolvedValueOnce([
      [
        { id: 42, user_id: "u", session_id: "s" },
        { id: 43, user_id: "other", session_id: "s" },
      ],
      undefined,
    ]);
    const result = await manager.checkCancellations([
      { historyId: 42, userId: "u", sessionId: "s" },
      { historyId: 43, userId: "u", sessionId: "s" },
    ]);
    expect([...result]).toEqual([42]);
    expect(mockExecute).toHaveBeenCalledOnce();
    expect(mockExecute.mock.calls[0][0]).toMatchObject({ values: [42, 43], timeout: 3000 });
  });

  it("guards the dispatch claim and cancellation updates by history identity, execution and terminal state", async () => {
    const identity = { historyId: 42, userId: "u", sessionId: "s" };
    mockExecute.mockResolvedValue([{ affectedRows: 1 } as unknown as unknown[], undefined]);
    expect(await manager.claimChatRun(identity, "run", "worker")).toBe(true);
    await manager.writeCancellation(
      identity,
      { cancelRequested: true, cancellationStatus: "cancelled" },
      "run",
    );
    for (const [statement] of mockExecute.mock.calls) {
      expect(statement).toMatchObject({
        sql: expect.stringContaining("CAST(user_id AS BINARY)"),
        values: expect.arrayContaining(["u", "s", 42]),
      });
      const sql = (statement as { sql: string }).sql;
      expect(sql).toContain("CAST(COALESCE(session_id, '') AS BINARY)");
      expect(sql).toContain("completionStatus");
      expect(sql).toContain("rabbitRunId");
    }
  });

  it("recovers the original cancellation identity and deadline after restart", async () => {
    mockExecute.mockResolvedValueOnce([
      [
        {
          id: 42,
          user_id: 7,
          session_id: "s",
          run_id: "run",
          observed: "2026-01-01T00:00:00.000Z",
        },
      ],
      undefined,
    ]);
    expect(await manager.pendingCancellations("worker", 0)).toEqual([
      {
        historyId: 42,
        userId: "7",
        sessionId: "s",
        runId: "run",
        sinceMs: Date.parse("2026-01-01T00:00:00.000Z"),
      },
    ]);
  });

  it("recovers a history read and identifies the database operation", async () => {
    mockExecute.mockRejectedValueOnce(
      Object.assign(new Error("private host"), { code: "ECONNRESET" }),
    );
    mockExecute.mockResolvedValueOnce([[{ id: 42, user_id: "42", message: "hello" }], undefined]);
    const result = manager.getRecord(42, context);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ id: 42, userId: "42", message: "hello" });
    expect(mockExecute).toHaveBeenCalledTimes(2);
    expect(context.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("operation=getRecord"),
    );
    expect(JSON.stringify(context.logger.warn.mock.calls)).not.toContain("private host");
  });

  it("does not retry a successful read of a missing row", async () => {
    mockExecute.mockResolvedValueOnce([[], undefined]);
    expect(await manager.getRecord(42, context)).toBeNull();
    expect(mockExecute).toHaveBeenCalledTimes(1);
  });

  it("checks durable cancellation in the response UPDATE and allows only explicit frozen cancellation writes", async () => {
    mockExecute.mockResolvedValue([[], undefined]);
    await manager.updateResponse(42, "late", context);
    expect(mockExecute.mock.calls[0][0]).toContain("$.cancelRequested");
    await manager.updateResponse(42, "frozen partial", context, "cancelled");
    expect(mockExecute.mock.calls[1][0]).not.toContain("$.cancelRequested");
    await manager.updateMetadata(42, { completionStatus: "completed" }, context);
    expect(mockExecute.mock.calls[2][0]).toContain("$.cancelRequested");
  });

  it("keeps an older response retry ahead of a newer response without blocking other rows", async () => {
    mockExecute.mockRejectedValueOnce(
      Object.assign(new Error("reset after commit"), { code: "ECONNRESET" }),
    );
    mockExecute.mockResolvedValue([[], undefined]);
    const first = manager.updateResponse(42, "first answer", context);
    const next = manager.updateResponse(42, "new answer", context);
    const other = manager.updateResponse(43, "independent", context);
    await vi.advanceTimersByTimeAsync(0);
    await other;
    await vi.runAllTimersAsync();
    await Promise.all([first, next]);
    expect(mockExecute.mock.calls.map((call) => call[1])).toEqual([
      ["first answer", 42],
      ["independent", 43],
      ["first answer", 42],
      ["new answer", 42],
    ]);
    expect(context.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("operation=updateResponse"),
    );
  });

  it.each(["getRecord", "updateResponse"] as const)(
    "bounds retries for %s and cancels them on close",
    async (operation) => {
      mockExecute.mockRejectedValue(
        Object.assign(new Error("private SQL"), { code: "ECONNRESET" }),
      );
      const run = () =>
        operation === "getRecord"
          ? manager.getRecord(42, context)
          : manager.updateResponse(42, "answer", context);
      const exhausted = run().catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      expect(await exhausted).toMatchObject({ operation, code: "ECONNRESET", attempts: 4 });
      expect(mockExecute).toHaveBeenCalledTimes(4);
      const cancelled = run().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      await manager.close();
      expect(await cancelled).toMatchObject({ name: "AbortError" });
      expect(vi.getTimerCount()).toBe(0);
      await expect(run()).rejects.toMatchObject({ name: "AbortError" });
      expect(mockExecute).toHaveBeenCalledTimes(5);
    },
  );

  it("does not retry an INSERT whose commit acknowledgement was lost", async () => {
    const error = Object.assign(new Error("reset after commit"), { code: "ECONNRESET" });
    mockExecute.mockRejectedValueOnce(error);
    await expect(
      manager.createRecord({
        historyId: 42,
        sessionId: "test",
        userId: "42",
        message: "hello",
        useMemory: true,
        useWebsearch: false,
      }),
    ).rejects.toBe(error);
    expect(mockExecute).toHaveBeenCalledTimes(1);
  });
});

describe("HistoryManager.updateMetadata", () => {
  let manager: InstanceType<typeof HistoryManager>;

  beforeEach(() => {
    mockExecute.mockReset();
    manager = new HistoryManager(DB_CONFIG);
  });

  afterEach(async () => {
    await manager.close();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("acquires a shared pool for the configured database", async () => {
    mockExecute.mockResolvedValue([[], undefined]);
    await manager.updateMetadata(42, { steps: [] });
    expect(mysql.createPool).toHaveBeenCalledWith(DB_CONFIG);
  });

  it("updates only supplied JSON fields in one atomic statement with bound values", async () => {
    mockExecute.mockResolvedValue([[], undefined]);
    const key = 'quoted".field';
    const value = { text: "O'Reilly", list: [1, null, false] };
    await manager.updateMetadata(42, { [key]: value, nullable: null });
    expect(mockExecute).toHaveBeenCalledTimes(1);
    const [sql, params] = mockExecute.mock.calls[0];
    expect(sql).toContain("JSON_SET(");
    expect(sql).toContain("JSON_VALID(metadata)");
    expect(sql).not.toContain(key);
    expect(sql).not.toContain(value.text);
    expect(params).toEqual([
      `$.${JSON.stringify(key)}`,
      JSON.stringify(value),
      '$."nullable"',
      "null",
      42,
    ]);
  });

  it("normalizes legacy metadata on the writer without reading or overwriting sibling fields", async () => {
    mockExecute.mockResolvedValue([[], undefined]);
    await manager.updateMetadata(42, { steps: [] });
    expect(mockExecute).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(
        "CASE WHEN JSON_VALID(metadata) THEN CASE WHEN JSON_TYPE(metadata) = 'OBJECT' THEN metadata ELSE JSON_OBJECT() END ELSE JSON_OBJECT() END",
      ),
      ['$."steps"', "[]", 42],
    );
    expect(mockExecute.mock.calls[0][0]).not.toContain("SELECT");
  });

  it("does not issue a query for an empty patch or unsupported JSON values", async () => {
    await manager.updateMetadata(42, {});
    await manager.updateMetadata(42, { omitted: undefined });
    await expect(manager.updateMetadata(42, { invalid: BigInt(1) })).rejects.toThrow();
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it("keeps a retry ahead of the same row's terminal state while other rows can progress", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    mockExecute.mockRejectedValueOnce(Object.assign(new Error("reset"), { code: "ECONNRESET" }));
    mockExecute.mockResolvedValue([[], undefined]);
    const patch = { steps: [{ status: "running" }] };
    const running = manager.updateMetadata(42, patch);
    patch.steps[0].status = "mutated";
    const terminal = manager.updateMetadata(42, { steps: [{ status: "completed" }] });
    const other = manager.updateMetadata(43, { citations: [] });
    await vi.advanceTimersByTimeAsync(0);
    await other;
    expect(mockExecute).toHaveBeenCalledTimes(2);
    await vi.runAllTimersAsync();
    await Promise.all([running, terminal]);
    const params = mockExecute.mock.calls.map((call) => call[1] as unknown[]);
    expect(params.map((values) => values.at(-1))).toEqual([42, 43, 42, 42]);
    expect(params[0]).toEqual(params[2]);
    expect(params[0][1]).toBe('[{"status":"running"}]');
    expect(params[3][1]).toBe('[{"status":"completed"}]');
    expect(mysql.createPool).toHaveBeenCalledTimes(1);
  });

  it("allows the next snapshot after retry exhaustion", async () => {
    vi.useFakeTimers();
    const error = Object.assign(new Error("reset"), { code: "ECONNRESET" });
    mockExecute.mockRejectedValue(error);
    const failed = manager.updateMetadata(42, { steps: [] }).catch((cause: unknown) => cause);
    await vi.runAllTimersAsync();
    expect(await failed).toMatchObject({ code: "ECONNRESET", attempts: 4 });
    mockExecute.mockResolvedValueOnce([[], undefined]);
    await manager.updateMetadata(42, { steps: [{ status: "completed" }] });
    expect(mockExecute).toHaveBeenCalledTimes(5);
  });

  it("cancels pending retries and queued writes on shutdown without reopening the pool", async () => {
    vi.useFakeTimers();
    mockExecute.mockRejectedValue(Object.assign(new Error("reset"), { code: "ECONNRESET" }));
    const first = manager.updateMetadata(42, { steps: [] }).catch((error: unknown) => error);
    const queued = manager.updateMetadata(42, { steps: [] }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    await manager.close();
    expect(await first).toMatchObject({ name: "AbortError" });
    expect(await queued).toMatchObject({ name: "AbortError" });
    expect(mockExecute).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    await expect(manager.updateMetadata(42, { steps: [] })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(mysql.createPool).toHaveBeenCalledTimes(1);
  });
});

describe("HistoryManager.addUsage", () => {
  let manager: InstanceType<typeof HistoryManager>;

  const USAGE: TurnUsageRecord = {
    inputTokens: 3_000,
    outputTokens: 400,
    cacheReadTokens: 2_000,
    cacheWriteTokens: 0,
    totalTokens: 5_400,
    inputCost: 0.003,
    outputCost: 0.0012,
    cacheReadCost: 0.0004,
    cacheWriteCost: 0,
    totalCost: 0.0046,
    currency: "CNY",
    provider: "qwen",
    model: "qwen3.6-plus",
    calls: 2,
  };

  /** The last UPDATE issued, as [sql, params]. */
  function lastUpdate(): { sql: string; params: unknown[] } {
    const call = mockExecute.mock.calls
      .toReversed()
      .find((c) => typeof c[0] === "string" && c[0].includes("UPDATE `history_messages`"));
    if (!call) {
      throw new Error("no UPDATE executed");
    }
    return { sql: call[0] as string, params: call[1] as unknown[] };
  }

  beforeEach(() => {
    mockExecute.mockReset();
    manager = new HistoryManager(DB_CONFIG);
  });

  afterEach(async () => {
    await manager.close();
    vi.clearAllMocks();
  });

  it("does not retry a usage increment after an ambiguous connection failure", async () => {
    const error = Object.assign(new Error("reset after commit"), { code: "ECONNRESET" });
    mockExecute.mockRejectedValueOnce(error);
    await expect(manager.addUsage(42, USAGE)).rejects.toBe(error);
    expect(mockExecute).toHaveBeenCalledTimes(1);
  });

  it("accumulates onto existing values so a later report write cannot erase the chat turn", async () => {
    mockExecute.mockResolvedValueOnce([[], undefined]);

    await manager.addUsage(42, USAGE);

    const { sql, params } = lastUpdate();
    // Every numeric column must add, never assign.
    for (const col of [
      "input_tokens",
      "output_tokens",
      "cache_read_tokens",
      "cache_write_tokens",
      "total_tokens",
      "input_cost",
      "output_cost",
      "cache_read_cost",
      "cache_write_cost",
      "total_cost",
      "llm_calls",
    ]) {
      expect(sql).toContain(`${col} = COALESCE(${col}, 0) + ?`);
    }
    // Provider/model keep the first writer's value.
    expect(sql).toContain("llm_provider = COALESCE(llm_provider, ?)");
    expect(sql).toContain("llm_model = COALESCE(llm_model, ?)");
    expect(params).toEqual([
      3_000,
      400,
      2_000,
      0,
      5_400,
      0.003,
      0.0012,
      0.0004,
      0,
      0.0046,
      2,
      "CNY",
      "qwen",
      "qwen3.6-plus",
      42,
    ]);
  });

  it("rounds costs to the DECIMAL(16,8) the column stores", async () => {
    mockExecute.mockResolvedValueOnce([[], undefined]);

    await manager.addUsage(42, { ...USAGE, totalCost: 0.123456789123, inputCost: Number.NaN });

    const { params } = lastUpdate();
    expect(params[9]).toBe(0.12345679);
    // A non-finite cost must land as 0, never as NaN (which MySQL rejects).
    expect(params[5]).toBe(0);
  });

  it("sends NULL, not undefined, when the provider/model are unknown", async () => {
    mockExecute.mockResolvedValueOnce([[], undefined]);

    await manager.addUsage(42, { ...USAGE, provider: undefined, model: undefined });

    const { params } = lastUpdate();
    expect(params[12]).toBeNull();
    expect(params[13]).toBeNull();
  });

  it("rewrites a missing-column failure into an actionable hint", async () => {
    mockExecute.mockRejectedValueOnce(
      Object.assign(new Error("Unknown column 'input_tokens'"), { code: "ER_BAD_FIELD_ERROR" }),
    );

    await expect(manager.addUsage(42, USAGE)).rejects.toThrow(/missing the token\/cost columns/);
  });

  it("propagates other DB errors unchanged", async () => {
    mockExecute.mockRejectedValueOnce(
      Object.assign(new Error("Deadlock found"), { code: "ER_LOCK_DEADLOCK" }),
    );

    await expect(manager.addUsage(42, USAGE)).rejects.toThrow(/Deadlock found/);
  });
});

describe("HistoryManager.queryCollaborationHistory", () => {
  let manager: InstanceType<typeof HistoryManager>;

  beforeEach(() => {
    manager = new HistoryManager(DB_CONFIG);
  });

  afterEach(async () => {
    await manager.close();
    vi.clearAllMocks();
  });

  it("lets a user read only their own rows without an administrator lookup", async () => {
    mockExecute.mockResolvedValueOnce([
      [
        {
          id: 8,
          session_id: "session-a",
          message: "问题",
          response: "回答",
          created_at: new Date("2026-08-01T00:00:00.000Z"),
        },
      ],
      undefined,
    ]);

    const result = await manager.queryCollaborationHistory({
      requesterUserId: "42",
      targetUserId: "42",
      limit: 20,
    });

    expect(result).toMatchObject({ status: "ok", access: "self", targetUserId: "42" });
    expect(mockExecute).toHaveBeenCalledOnce();
    expect(mockExecute.mock.calls[0]?.[0]).toContain("WHERE user_id = ?");
    expect(mockExecute.mock.calls[0]?.[0]).toMatch(/LIMIT 21\s*$/u);
    expect(mockExecute.mock.calls[0]?.[1]).toEqual(["42"]);
  });

  it("denies cross-user reads before querying history when requester is not an administrator", async () => {
    mockExecute.mockResolvedValueOnce([[{ su: 0 }], undefined]);

    const result = await manager.queryCollaborationHistory({
      requesterUserId: "42",
      targetUserId: "99",
      limit: 20,
    });

    expect(result).toEqual({ status: "forbidden" });
    expect(mockExecute).toHaveBeenCalledOnce();
    expect(mockExecute).toHaveBeenCalledWith("SELECT su FROM legal_user_role WHERE id = ?", ["42"]);
  });

  it("allows a database-confirmed administrator to query another user's rows", async () => {
    mockExecute.mockResolvedValueOnce([[{ su: 1 }], undefined]);
    mockExecute.mockResolvedValueOnce([
      [
        {
          id: 18,
          session_id: "session-b",
          message: "别人的问题",
          response: "别人的回答",
          created_at: new Date("2026-08-02T00:00:00.000Z"),
        },
      ],
      undefined,
    ]);

    const result = await manager.queryCollaborationHistory({
      requesterUserId: "1",
      targetUserId: "99",
      startAt: "2026-08-01T00:00:00.000Z",
      endAt: "2026-09-01T00:00:00.000Z",
      beforeId: 30,
      limit: 10,
    });

    expect(result).toMatchObject({
      status: "ok",
      access: "administrator",
      targetUserId: "99",
    });
    expect(mockExecute.mock.calls[1]?.[0]).toContain("created_at >= ?");
    expect(mockExecute.mock.calls[1]?.[0]).toContain("created_at < ?");
    expect(mockExecute.mock.calls[1]?.[0]).toContain("id < ?");
    expect(mockExecute.mock.calls[1]?.[0]).toMatch(/LIMIT 11\s*$/u);
    expect(mockExecute.mock.calls[1]?.[1]).toEqual([
      "99",
      "2026-08-01T00:00:00.000Z",
      "2026-09-01T00:00:00.000Z",
      30,
    ]);
  });

  it.each([
    [undefined, 51],
    [0, 2],
    [-5, 2],
    [2.9, 3],
    [1000, 101],
    [Number.NaN, 51],
    [Number.POSITIVE_INFINITY, 51],
  ])("uses a bounded integer SQL limit for %s", async (limit, fetchLimit) => {
    mockExecute.mockResolvedValueOnce([[], undefined]);

    await manager.queryCollaborationHistory({
      requesterUserId: "42",
      targetUserId: "42",
      limit,
    });

    expect(mockExecute.mock.calls[0]?.[0]).toMatch(new RegExp(`LIMIT ${fetchLimit}\\s*$`, "u"));
    expect(mockExecute.mock.calls[0]?.[1]).toEqual(["42"]);
  });

  it("uses the extra row only to detect the next page", async () => {
    mockExecute.mockResolvedValueOnce([
      [8, 7, 6].map((id) => ({
        id,
        session_id: "session-a",
        message: "question",
        response: null,
        created_at: new Date("2026-08-01T00:00:00.000Z"),
      })),
      undefined,
    ]);

    const result = await manager.queryCollaborationHistory({
      requesterUserId: "42",
      targetUserId: "42",
      limit: 2,
    });

    expect(result).toMatchObject({
      status: "ok",
      records: [{ id: 8 }, { id: 7 }],
      hasMore: true,
      nextBeforeId: 7,
    });
  });
});

describe("HistoryManager test-table isolation", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("creates and uses an isolated history table", async () => {
    const manager = new HistoryManager(DB_CONFIG, undefined, "history_test");
    mockExecute.mockRejectedValueOnce(
      Object.assign(new Error("Table does not exist"), { code: "ER_NO_SUCH_TABLE" }),
    );
    mockExecute.mockResolvedValue([[], undefined]);

    await manager.ensureTableLike("history_messages");
    await manager.createRecord({
      historyId: 1_234,
      sessionId: "session-test",
      userId: "user-test",
      message: "测试消息",
      useMemory: true,
      useWebsearch: false,
    });
    await manager.updateResponse(1_234, "测试回答");

    expect(mockExecute.mock.calls.map((call) => call[0])).toEqual([
      "SELECT 1 FROM `history_test` LIMIT 0",
      "CREATE TABLE IF NOT EXISTS `history_test` LIKE `history_messages`",
      expect.stringContaining("INSERT INTO `history_test`"),
      expect.stringContaining("UPDATE `history_test` SET response = ? WHERE id = ? AND"),
    ]);
    expect(mockExecute.mock.calls[2]?.[1]).toEqual([
      1_234,
      "session-test",
      "user-test",
      "测试消息",
    ]);

    await manager.close();
  });

  it("falls back to the reader connection when the writer cannot create tables", async () => {
    const manager = new HistoryManager(DB_CONFIG, { ...DB_CONFIG, user: "writer" }, "history_test");
    mockExecute.mockRejectedValueOnce(
      Object.assign(new Error("Table does not exist"), { code: "ER_NO_SUCH_TABLE" }),
    );
    mockExecute.mockRejectedValueOnce(
      Object.assign(new Error("CREATE command denied"), {
        code: "ER_TABLEACCESS_DENIED_ERROR",
      }),
    );
    mockExecute.mockResolvedValueOnce([[], undefined]);

    await manager.ensureTableLike("history_messages");

    expect(mockExecute).toHaveBeenCalledTimes(3);
    expect(mockExecute.mock.calls[0]?.[0]).toBe("SELECT 1 FROM `history_test` LIMIT 0");
    expect(mockExecute.mock.calls[1]?.[0]).toBe(
      "CREATE TABLE IF NOT EXISTS `history_test` LIKE `history_messages`",
    );
    expect(mockExecute.mock.calls[2]?.[0]).toBe(
      "CREATE TABLE IF NOT EXISTS `history_test` LIKE `history_messages`",
    );
    await manager.close();
  });

  it("does not require CREATE permission after the isolated table already exists", async () => {
    const manager = new HistoryManager(DB_CONFIG, undefined, "history_test");
    mockExecute.mockResolvedValueOnce([[], undefined]);

    await manager.ensureTableLike("history_messages");

    expect(mockExecute).toHaveBeenCalledOnce();
    expect(mockExecute).toHaveBeenCalledWith("SELECT 1 FROM `history_test` LIMIT 0");
    await manager.close();
  });

  it.each(["history-test", "history_test; DROP TABLE skills", "", "1history_test"])(
    "rejects unsafe table identifier %j",
    (tableName) => {
      expect(() => new HistoryManager(DB_CONFIG, undefined, tableName)).toThrow(
        /Invalid MySQL table identifier/,
      );
      expect(mockExecute).not.toHaveBeenCalled();
    },
  );
});

// Pool policy and cross-owner lifecycle are covered by the shared pool tests.
vi.mock("openclaw/plugin-sdk/mysql-pool", async () => {
  const { default: mysql } = await import("mysql2/promise");
  return {
    acquireMysqlPool: (config: import("mysql2/promise").PoolOptions) => mysql.createPool(config),
  };
});

it("routes cluster state to the history schema on the writer only when opted in", async () => {
  vi.stubEnv("LOBSTER_HISTORY_DATABASE", "fixture_history");
  const writer = { ...DB_CONFIG, user: "writer", host: "writer.test" };
  const manager = new HistoryManager(DB_CONFIG, writer);
  try {
    vi.mocked(mysql.createPool).mockClear();
    mockExecute.mockReset().mockResolvedValue([[], undefined]);
    const normal = manager.clusterDatabase();
    expect(mysql.createPool).toHaveBeenLastCalledWith(writer);
    vi.stubEnv("LOBSTER_HISTORY_DATABASE", "changed_after_start");
    const cluster = manager.clusterDatabase(true);
    expect(cluster.table).toBe("`fixture_history`.`history_messages`");
    expect(cluster.pool).not.toBe(normal.pool);
    expect(mysql.createPool).toHaveBeenLastCalledWith({ ...writer, database: "fixture_history" });
    expect(manager.clusterDatabase(true).pool).toBe(cluster.pool);
    await manager.getSystemPrompts({ warn: vi.fn() });
    expect(manager.clusterDatabase().pool).toBe(normal.pool);
    await manager.getRecord(1);
    expect(mysql.createPool).toHaveBeenLastCalledWith(DB_CONFIG);
    expect(mysql.createPool).toHaveBeenCalledTimes(3);
    await manager.close();
    expect(cluster.pool.end).toHaveBeenCalledOnce();
    expect(normal.pool.end).toHaveBeenCalledOnce();
  } finally {
    await manager.close();
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  }
});

it("requires an explicit history schema for opt-in and reuses a matching writer", async () => {
  vi.stubEnv("LOBSTER_HISTORY_DATABASE", undefined);
  const missing = new HistoryManager(DB_CONFIG);
  vi.stubEnv("LOBSTER_HISTORY_DATABASE", DB_CONFIG.database);
  const same = new HistoryManager(DB_CONFIG);
  try {
    expect(() => missing.clusterDatabase(true)).toThrow(/LOBSTER_HISTORY_DATABASE/);
    expect(same.clusterDatabase(true).pool).toBe(same.clusterDatabase().pool);
  } finally {
    await missing.close();
    await same.close();
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  }
});

it("routes production history into its own database without moving role lookups", async () => {
  vi.stubEnv("LOBSTER_HISTORY_DATABASE", "agentscope_service");
  const manager = new HistoryManager(DB_CONFIG);
  try {
    mockExecute.mockReset();
    mockExecute.mockResolvedValue([[], undefined]);
    await manager.getRecord(42);
    expect(mockExecute.mock.calls[0][0]).toContain("FROM `agentscope_service`.`history_messages`");
    await manager.updateResponse(42, "answer");
    expect(mockExecute.mock.calls[1][0]).toContain(
      "UPDATE `agentscope_service`.`history_messages`",
    );
    const debug = new HistoryManager(DB_CONFIG, undefined, "history_test");
    try {
      await debug.getRecord(42);
      expect(mockExecute.mock.calls[2][0]).toContain("FROM `history_test`");
      expect(mockExecute.mock.calls[2][0]).not.toContain("agentscope_service");
    } finally {
      await debug.close();
    }
  } finally {
    await manager.close();
    vi.unstubAllEnvs();
  }
});

it("rejects malformed production history identifiers before creating pools", () => {
  vi.stubEnv("LOBSTER_HISTORY_DATABASE", "invalid.database");
  try {
    expect(() => new HistoryManager(DB_CONFIG)).toThrow("Invalid MySQL table identifier");
  } finally {
    vi.unstubAllEnvs();
  }
});
