import { expect, it, vi } from "vitest";
import { DownloadManager } from "./download-manager.js";

const execute = vi.hoisted(() =>
  vi.fn(async (_sql: string, _values: unknown[]) => [{ insertId: 501 }]),
);
vi.mock("openclaw/plugin-sdk/mysql-pool", () => ({
  acquireMysqlPool: () => ({ execute }),
}));

it("persists the original chat identity for report workers after restart", async () => {
  const manager = new DownloadManager({
    host: "db.test",
    port: 3306,
    user: "test",
    password: "test",
    database: "test",
  });
  await manager.createReportTask({
    uid: 42,
    topicId: 1,
    requirement: "Report",
    period: "日报",
    dateScope: { start: "2026-12-20", end: "2026-12-21" },
    sessionId: "session_a",
    historyId: 101,
    mercureTopic: "lobster/user/42",
  });
  const params = JSON.parse(String(execute.mock.calls[0][1][7]));
  expect(params).toMatchObject({
    sessionId: "session_a",
    historyId: 101,
    mercureTopic: "lobster/user/42",
  });
});
