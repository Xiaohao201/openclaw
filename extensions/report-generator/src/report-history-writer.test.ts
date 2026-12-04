import { afterEach, expect, it, vi } from "vitest";
import { ReportHistoryWriter } from "./report-history-writer.js";
const mocks = vi.hoisted(() => ({ execute: vi.fn(), createPool: vi.fn() }));
vi.mock("./db-pool.js", () => ({
  createHistoryPool: (config: unknown) => {
    mocks.createPool(config);
    return { execute: mocks.execute, end: async () => {} };
  },
  execWithRetry: async (_pool: unknown, sql: string, values: unknown[]) =>
    mocks.execute(sql, values),
}));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});
const config = {
  host: "localhost",
  port: 3306,
  user: "fixture",
  password: "fixture-only",
  database: "superworker",
};
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

it("report completion, cancellation and metadata use the relocated history", async () => {
  vi.stubEnv("LOBSTER_HISTORY_DATABASE", "agentscope_service");
  mocks.execute.mockResolvedValue([[{ metadata: {}, requested: "false" }], []]);
  const writer = new ReportHistoryWriter(config);
  try {
    expect(await writer.isCancellationRequested(7, "42")).toBe(false);
    await writer.writeReport(7, { title: "Report", content: "Done" }, logger);
    await writer.settleChild(7, "completed");
    expect(mocks.createPool).toHaveBeenCalledWith(config);
    for (const call of mocks.execute.mock.calls) {
      const sql = typeof call[0] === "string" ? call[0] : call[0].sql;
      expect(sql).toContain("`agentscope_service`.`history_messages`");
    }
  } finally {
    await writer.close();
  }
});
it("unconfigured reports retain their old database and invalid overrides fail early", async () => {
  mocks.execute.mockResolvedValue([[{ requested: "false" }], []]);
  const writer = new ReportHistoryWriter(config);
  try {
    await writer.isCancellationRequested(7, "42");
    expect(mocks.execute.mock.calls[0][0].sql).toContain("FROM history_messages");
  } finally {
    await writer.close();
  }
  vi.stubEnv("LOBSTER_HISTORY_DATABASE", "invalid.table");
  expect(() => new ReportHistoryWriter(config)).toThrow("Invalid LOBSTER_HISTORY_DATABASE");
});
