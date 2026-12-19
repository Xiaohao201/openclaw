import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginLogger } from "../../api.js";
import { ScheduleProgress, type ProgressSnapshot } from "./run-progress.js";
import type { ScheduledTask } from "./types.js";

const logger = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } as PluginLogger;
const task = { id: "test-task", uid: "test-user", nextRunAt: 100 } as ScheduledTask;
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("schedule progress", () => {
  it("keeps run identity, ordered steps, heartbeat-only updates and terminal fencing", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(200);
    const rows: ProgressSnapshot[] = [];
    const refresh = vi.fn(async () => {
      expect(rows.length).toBeGreaterThan(0);
    });
    const reporter = new ScheduleProgress(
      {
        write: async (row) => {
          rows.push(row);
        },
        refresh,
      },
      logger,
    );
    reporter.start();
    const run = reporter.create(task, 200);
    run.stage("queued");
    run.stage("started", "start-event");
    run.stage("started", "start-event");
    await vi.advanceTimersByTimeAsync(0);
    run.heartbeat();
    await vi.advanceTimersByTimeAsync(0);
    const heartbeat = rows.at(-1)!;
    expect(heartbeat.steps.map((s) => s.stage)).toEqual(["queued", "started"]);
    run.stage("failed");
    run.stage("generated");
    run.heartbeat();
    await reporter.stop();
    const final = rows.at(-1)!;
    expect(final).toMatchObject({
      scheduled_ms: 100,
      fired_ms: 200,
      closed: true,
      run_id: run.identity.runId,
      uid: "test-user",
      task_id: "test-task",
    });
    expect(final.steps.map((s) => s.stage)).toEqual(["queued", "started", "failed"]);
    expect(final.updated_ms).toBeGreaterThan(heartbeat.updated_ms);
    expect(final.revision).toBeGreaterThan(heartbeat.revision);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries only reporting after a disconnected write and publishes only after commit", async () => {
    vi.useFakeTimers();
    const rows: ProgressSnapshot[] = [];
    const write = vi.fn(async (row: ProgressSnapshot) => {
      rows.push(row);
    });
    write.mockRejectedValueOnce(new Error("offline"));
    const refresh = vi.fn(async () => {});
    const reporter = new ScheduleProgress({ write, refresh }, logger);
    reporter.start();
    const run = reporter.create(task, 200);
    run.stage("queued");
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(refresh).toHaveBeenCalledOnce();
    expect(rows.at(-1)?.run_id).toBe(run.identity.runId);
    run.stage("generated");
    run.finish();
    await reporter.stop();
    expect(rows.at(-1)?.steps.map((s) => s.stage)).toEqual(["queued", "generated"]);
    expect(rows.at(-1)?.closed).toBe(true);
  });

  it("gives simultaneous occurrences separate identities and isolates accounts", async () => {
    const rows: ProgressSnapshot[] = [];
    const reporter = new ScheduleProgress(
      {
        write: async (row) => {
          rows.push(row);
        },
        refresh: async () => {},
      },
      logger,
    );
    const a = reporter.create(task, 200);
    const b = reporter.create(task, 200);
    const c = reporter.create({ ...task, uid: "other-user" }, 200);
    a.stage("cancelled");
    b.stage("generated");
    b.finish();
    c.finish();
    await reporter.stop();
    expect(new Set([a.identity.runId, b.identity.runId, c.identity.runId]).size).toBe(3);
    expect(
      rows.filter((r) => r.run_id === c.identity.runId).every((r) => r.uid === "other-user"),
    ).toBe(true);
  });
});
