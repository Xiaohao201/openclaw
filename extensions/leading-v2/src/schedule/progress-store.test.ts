import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ execute: vi.fn(), query: vi.fn() }));
vi.mock("../client/db-client.js", () => mocks);
import type { MySqlConfig } from "../client/types.js";
import { writeProgress } from "./progress-store.js";
import type { ProgressSnapshot } from "./run-progress.js";

const db = {} as MySqlConfig;
const row: ProgressSnapshot = {
  uid: "test-user",
  task_id: "test-task",
  run_id: "test-run",
  scheduled_ms: 100,
  fired_ms: 200,
  updated_ms: 201,
  steps: [{ stage: "queued", at: 201 }],
  revision: 2,
  writer_id: "test-writer",
  closed: false,
};
beforeEach(() => {
  vi.resetAllMocks();
  mocks.execute.mockResolvedValue({ affectedRows: 0 });
});

it("binds inserts to the task owner and fences updates by run, writer, revision and terminal state", async () => {
  mocks.execute.mockResolvedValueOnce({ affectedRows: 1 });
  await writeProgress(db, row);
  const [, insertSql, insertParams, options] = mocks.execute.mock.calls[0];
  expect(insertSql).toContain("WHERE id = ? AND uid = ? AND deleted = 0");
  expect(insertParams.slice(-2)).toEqual(["test-task", "test-user"]);
  expect(options).toEqual({ idempotent: true });
  const [, updateSql, updateParams] = mocks.execute.mock.calls[1];
  expect(updateSql).toContain("uid = ? AND task_id = ? AND run_id = ? AND writer_id = ?");
  expect(updateSql).toContain("revision < ? AND updated_ms < ? AND closed = 0");
  expect(updateParams.slice(4, 8)).toEqual(["test-user", "test-task", "test-run", "test-writer"]);
});

it("accepts a retry of an already committed revision without replacing it", async () => {
  mocks.query.mockResolvedValue([{ writer_id: "test-writer", revision: "2" }]);
  await expect(writeProgress(db, row)).resolves.toBeUndefined();
});

it.each([
  [],
  [{ writer_id: "other-writer", revision: 2 }],
  [{ writer_id: "test-writer", revision: 1 }],
])("rejects absent, foreign and terminal older snapshots", async (...saved) => {
  mocks.query.mockResolvedValue(saved);
  await expect(writeProgress(db, row)).rejects.toThrow("Progress ownership or revision mismatch");
});
