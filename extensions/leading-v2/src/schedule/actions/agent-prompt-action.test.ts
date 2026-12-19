const creditMocks = vi.hoisted(() => ({
  open: vi.fn<typeof import("../../credit-reservation.js").openCreditRun>().mockResolvedValue(null),
}));
vi.mock("../../credit-reservation.js", () => ({ openCreditRun: creditMocks.open }));
import { afterEach, describe, expect, it, vi } from "vitest";

const { mockCollectTurnUsage, mockInsertHistoryRow } = vi.hoisted(() => ({
  mockCollectTurnUsage: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  mockInsertHistoryRow: vi.fn<(...args: unknown[]) => Promise<void>>(),
}));

vi.mock("../../notify/usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../notify/usage.js")>()),
  collectTurnUsage: mockCollectTurnUsage,
}));

vi.mock("../../notify/history-row.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../notify/history-row.js")>()),
  insertHistoryRow: mockInsertHistoryRow,
}));

import type { PluginLogger } from "../../../api.js";
import { DbHistoryTransport } from "../../notify/transports/db-history.js";
import type { TurnUsageRecord } from "../../notify/usage.js";
import type { ScheduledTask } from "../types.js";
import { agentPromptAction } from "./agent-prompt-action.js";
import type { ActionRunnerDeps } from "./types.js";

const usagePolicy = { currency: "CNY", rate: 7, foreignProviders: ["minimax"] };

const usage: TurnUsageRecord = {
  inputTokens: 1200,
  outputTokens: 340,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  totalTokens: 1540,
  inputCost: 0.0036,
  outputCost: 0.00408,
  cacheReadCost: 0,
  cacheWriteCost: 0,
  totalCost: 0.00768,
  currency: "CNY",
  provider: "qwen",
  model: "qwen3.6-plus",
  calls: 4,
  detail: {},
};

afterEach(() => vi.clearAllMocks());

const logger = { info() {}, warn() {}, error() {}, debug() {} } as unknown as PluginLogger;

function task(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "t1",
    uid: "1749",
    title: "每天道早安",
    schedule: { kind: "daily", time: "08:00" },
    tz: "Asia/Shanghai",
    action: { tool: "agent_prompt", params: { instruction: "跟用户道早安" } },
    sessionKey: "agent:rabbitmq-1749:rabbitmq:1749:session_1",
    mercureTopic: "lobster/user/1749",
    delivery: { channel: "webchat" },
    enabled: true,
    nextRunAt: 0,
    failCount: 0,
    createdAt: 0,
    ...overrides,
  };
}

function makeSubagent(assistantText: string, status: "ok" | "error" | "timeout" = "ok") {
  return {
    run: vi.fn(async () => ({ runId: "r1" })),
    waitForRun: vi.fn(async () => ({
      status,
      endedAt: Date.now(),
      error: status === "ok" ? undefined : "boom",
    })),
    getSessionMessages: vi.fn(async () => ({
      messages: [{ role: "assistant", content: assistantText }],
    })),
    getSession: vi.fn(),
    deleteSession: vi.fn(),
  } as unknown as NonNullable<ActionRunnerDeps["subagent"]>;
}

/** A backend config with a write-capable db, so failed-run billing can persist. */
const historyDb = { host: "h", port: 3306, user: "u", password: "p", database: "superworker" };
const configWithDb = {
  db: historyDb,
} as ActionRunnerDeps["config"];

function deps(over: Partial<ActionRunnerDeps> = {}): ActionRunnerDeps {
  return {
    config: {} as ActionRunnerDeps["config"],
    resolver: {} as ActionRunnerDeps["resolver"],
    registry: {} as ActionRunnerDeps["registry"],
    deliver: vi.fn(async () => true),
    logger,
    ...over,
  };
}

describe("agentPromptAction.validate", () => {
  it("accepts a non-empty instruction and trims it", () => {
    const r = agentPromptAction.validate({ instruction: "  早安  " });
    expect(r).toEqual({ ok: true, params: { instruction: "早安" } });
  });

  it("rejects a missing/blank instruction", () => {
    expect(agentPromptAction.validate({}).ok).toBe(false);
    expect(agentPromptAction.validate({ instruction: "   " }).ok).toBe(false);
  });
});

describe("agentPromptAction runner", () => {
  it("carries the admitted run identity through runtime dispatch, generated and delivery", async () => {
    const subagent = makeSubagent("test report");
    const identity = { taskId: "t1", runId: "admitted-run", firedAt: 100 };
    const stages: string[] = [];
    const deliver = vi.fn(async (notification) => {
      expect(stages).toEqual(["generated"]);
      expect(notification.schedule).toEqual(identity);
      return true;
    });
    const result = await agentPromptAction.makeRunner(deps({ subagent, deliver }))(task(), {
      lane: "test",
      identity,
      progress: {
        identity,
        stage: (stage) => {
          stages.push(stage);
        },
        heartbeat() {},
        finish() {},
      },
    });
    expect(result.ok).toBe(true);
    expect(subagent.run).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: "admitted-run" }),
    );
  });

  it("does not reuse an older report when the latest assistant response is empty", async () => {
    const subagent = makeSubagent("");
    vi.mocked(subagent.getSessionMessages).mockResolvedValue({
      messages: [
        { role: "assistant", content: "old report" },
        { role: "assistant", content: "" },
      ],
    });
    const deliver = vi.fn(async () => true);
    expect((await agentPromptAction.makeRunner(deps({ subagent, deliver }))(task())).ok).toBe(
      false,
    );
    expect(deliver).not.toHaveBeenCalled();
  });
  it("validates links against upload evidence beyond the last five messages before fanout", async () => {
    const url = "https://oss.ibtai.com/ibtai/assistant-agent/outputs/2026/10/27/123_abcd.xlsx";
    const wrong = url.replace("2026/10/27", "2026-10-27");
    const subagent = makeSubagent(wrong);
    const messages = [
      { role: "toolResult", toolName: "file_share", details: { ok: true, url } },
      ...Array.from({ length: 6 }, () => ({
        role: "toolResult",
        toolName: "send_email",
        content: "sent",
      })),
      { role: "assistant", content: wrong },
    ];
    vi.mocked(subagent.getSessionMessages).mockImplementation(async ({ limit }) => ({
      messages: limit ? messages.slice(-limit) : messages,
    }));
    const deliver = vi.fn(async () => true);
    expect(await agentPromptAction.makeRunner(deps({ subagent, deliver }))(task())).toMatchObject({
      ok: true,
    });
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ body: url }), expect.anything());
  });

  it("does not report success when every delivery transport rejects the result", async () => {
    const runner = agentPromptAction.makeRunner(
      deps({
        subagent: makeSubagent("answer"),
        deliver: vi.fn(async () => false),
      }),
    );
    expect(await runner(task())).toMatchObject({
      ok: false,
      note: expect.stringContaining("delivery"),
    });
  });
  it("requests cancellation at the deadline but holds the slot until termination is confirmed", async () => {
    vi.useFakeTimers();
    try {
      const subagent = makeSubagent("late response");
      vi.mocked(subagent.waitForRun)
        .mockResolvedValueOnce({ status: "timeout" })
        .mockResolvedValueOnce({ status: "timeout" })
        .mockResolvedValueOnce({ status: "error", endedAt: Date.now(), error: "aborted" });
      const abortRun = vi.fn(async () => true);
      const deliver = vi.fn(async () => true);
      let settled = false;
      const running = agentPromptAction
        .makeRunner(
          deps({
            subagent,
            abortRun,
            deliver,
            executionTimeoutMs: 1000,
          }),
        )(task())
        .then((result) => {
          settled = true;
          return result;
        });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(abortRun).toHaveBeenCalledOnce();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await running).toMatchObject({ ok: false, code: "execution_timeout" });
      expect(deliver).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("allows thirty minutes by default and retains capacity until cancellation settles", async () => {
    vi.useFakeTimers();
    let runtimeSettled = false;
    const subagent = makeSubagent("late response");
    vi.mocked(subagent.waitForRun).mockImplementation(async () =>
      runtimeSettled
        ? { status: "error", endedAt: Date.now(), error: "aborted" }
        : { status: "timeout" },
    );
    const abortRun = vi.fn(async () => true);
    const deliver = vi.fn(async () => true);
    let settled = false;
    const running = agentPromptAction
      .makeRunner(deps({ subagent, abortRun, deliver }))(task())
      .then((result) => {
        settled = true;
        return result;
      });
    try {
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(abortRun).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
      expect(abortRun).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(abortRun).toHaveBeenCalledExactlyOnceWith(`${task().sessionKey}:sched`);
      expect(settled).toBe(false);
      expect(deliver).not.toHaveBeenCalled();
      runtimeSettled = true;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await running).toMatchObject({ ok: false, code: "execution_timeout" });
      expect(deliver).not.toHaveBeenCalled();
    } finally {
      runtimeSettled = true;
      await vi.advanceTimersByTimeAsync(30_000);
      await running;
      vi.useRealTimers();
    }
  });

  it("keeps waiting through a non-terminal timeout and uses a dedicated execution lane", async () => {
    vi.useFakeTimers();
    try {
      const subagent = makeSubagent("done");
      vi.mocked(subagent.waitForRun).mockResolvedValueOnce({ status: "timeout" });
      const deliver = vi.fn(async () => true);
      const runner = agentPromptAction.makeRunner(deps({ subagent, deliver }));
      const running = runner(task(), { lane: "leading-v2-schedule-3" });
      await vi.advanceTimersByTimeAsync(1000);
      expect(deliver).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await running).toMatchObject({ ok: true });
      expect(subagent.waitForRun).toHaveBeenCalledTimes(2);
      expect(subagent.run).toHaveBeenCalledWith(
        expect.objectContaining({ lane: "leading-v2-schedule-3" }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains its execution until a failed wait RPC can confirm settlement", async () => {
    vi.useFakeTimers();
    try {
      const subagent = makeSubagent("done");
      vi.mocked(subagent.waitForRun).mockRejectedValueOnce(new Error("network down"));
      const deliver = vi.fn(async () => true);
      const running = agentPromptAction.makeRunner(deps({ subagent, deliver }))(task());
      await vi.advanceTimersByTimeAsync(1000);
      expect(deliver).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await running).toMatchObject({ ok: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs in a derived ':sched' session and delivers the assistant reply", async () => {
    const subagent = makeSubagent("早安！今天有 3 件待办。");
    const deliver = vi.fn(async () => true);
    const runner = agentPromptAction.makeRunner(deps({ subagent, deliver }));

    const res = await runner(task());

    expect(res.ok).toBe(true);
    expect(subagent.run).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:rabbitmq-1749:rabbitmq:1749:session_1:sched",
        deliver: false,
      }),
    );
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        category: "scheduled",
        schedule: { taskId: "t1", runId: "r1", firedAt: expect.any(Number) },
        body: "早安！今天有 3 件待办。",
        title: "每天道早安",
      }),
      expect.objectContaining({ mercureTopic: "lobster/user/1749", sessionKey: task().sessionKey }),
    );
  });

  it("fails (no delivery) when the subagent runtime is unavailable", async () => {
    const deliver = vi.fn(async () => true);
    const runner = agentPromptAction.makeRunner(deps({ subagent: undefined, deliver }));
    const res = await runner(task());
    expect(res.ok).toBe(false);
    expect(deliver).not.toHaveBeenCalled();
  });

  it("fails on subagent timeout without delivering", async () => {
    const subagent = makeSubagent("", "timeout");
    const deliver = vi.fn(async () => true);
    const runner = agentPromptAction.makeRunner(deps({ subagent, deliver }));
    const res = await runner(task());
    expect(res.ok).toBe(false);
    expect(deliver).not.toHaveBeenCalled();
  });

  it("fails when the assistant reply is empty", async () => {
    const subagent = makeSubagent("   ");
    const deliver = vi.fn(async () => true);
    const runner = agentPromptAction.makeRunner(deps({ subagent, deliver }));
    const res = await runner(task());
    expect(res.ok).toBe(false);
    expect(deliver).not.toHaveBeenCalled();
  });
});

describe("agentPromptAction billing", () => {
  it("persists an isolated scheduled reply and its usage in the original chat session", async () => {
    mockCollectTurnUsage.mockResolvedValue(usage);
    const subagent = makeSubagent("早安！");
    const transport = new DbHistoryTransport(historyDb, logger);
    const scheduledTask = task({ sessionKey: `${task().sessionKey}:turn:42` });
    const runner = agentPromptAction.makeRunner(
      deps({
        config: configWithDb,
        subagent,
        usagePolicy,
        deliver: async (notification, addressing) =>
          (await transport.deliver(notification, addressing)).ok,
      }),
    );

    expect(await runner(scheduledTask)).toMatchObject({ ok: true });
    expect(subagent.run).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: `${scheduledTask.sessionKey}:sched` }),
    );
    expect(mockCollectTurnUsage).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: `${scheduledTask.sessionKey}:sched` }),
    );
    expect(mockInsertHistoryRow).toHaveBeenCalledExactlyOnceWith(
      historyDb,
      expect.objectContaining({
        sessionId: "session_1",
        uid: scheduledTask.uid,
        title: scheduledTask.title,
        response: expect.stringContaining("早安！"),
        schedule: { taskId: scheduledTask.id, runId: "r1", firedAt: expect.any(Number) },
        usage,
      }),
      logger,
    );
  });

  it("bills the run onto the delivered notification", async () => {
    mockCollectTurnUsage.mockResolvedValue(usage);
    const subagent = makeSubagent("早安！");
    const deliver = vi.fn(async () => true);
    const runner = agentPromptAction.makeRunner(deps({ subagent, deliver, usagePolicy }));

    const before = Date.now();
    const res = await runner(task());

    expect(res.ok).toBe(true);
    // Accounting reads the DERIVED session, under the chat agent that owns it.
    expect(mockCollectTurnUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:rabbitmq-1749:rabbitmq:1749:session_1:sched",
        agentId: "rabbitmq-1749",
        policy: usagePolicy,
      }),
    );
    // The window must open at the run, so a previous fire's tokens (same
    // session) stay out of this one.
    const { sinceMs } = mockCollectTurnUsage.mock.calls[0][0] as { sinceMs: number };
    expect(sinceMs).toBeGreaterThanOrEqual(before);
    expect(sinceMs).toBeLessThanOrEqual(Date.now());
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ usage }), expect.anything());
  });

  it("skips accounting when no currency policy is configured", async () => {
    const subagent = makeSubagent("早安！");
    const deliver = vi.fn<ActionRunnerDeps["deliver"]>(async () => true);
    const runner = agentPromptAction.makeRunner(deps({ subagent, deliver }));

    await runner(task());

    expect(mockCollectTurnUsage).not.toHaveBeenCalled();
    expect(deliver.mock.calls[0][0]).not.toHaveProperty("usage");
  });

  it.each(["", ":turn:42"])(
    "bills a timed-out run with execution suffix %s onto the chat session",
    async (suffix) => {
      mockCollectTurnUsage.mockResolvedValue(usage);
      const warn = vi.fn();
      const deliver = vi.fn(async () => true);
      const runner = agentPromptAction.makeRunner(
        deps({
          config: configWithDb,
          subagent: makeSubagent("", "timeout"),
          deliver,
          usagePolicy,
          logger: { info() {}, warn, error() {}, debug() {} } as unknown as PluginLogger,
        }),
      );

      const res = await runner(task({ sessionKey: `${task().sessionKey}${suffix}` }));

      expect(res.ok).toBe(false);
      expect(deliver).not.toHaveBeenCalled();
      expect(warn.mock.calls[0][0]).toContain("spent tokens without delivering");
      expect(mockInsertHistoryRow).toHaveBeenCalledTimes(1);
      const [, row] = mockInsertHistoryRow.mock.calls[0] as [
        unknown,
        { uid: string; response: string; usage: TurnUsageRecord },
      ];
      // Empty response = the row bills but never renders in the user's chat.
      expect(row).toMatchObject({
        sessionId: "session_1",
        uid: "1749",
        response: "",
        title: task().title,
        schedule: { taskId: "t1", runId: "r1", firedAt: expect.any(Number) },
      });
      expect(row.usage.totalCost).toBe(usage.totalCost);
      expect(row.usage.detail).toMatchObject({ outcome: "timeout" });
    },
  );

  it("bills a run that answered with nothing", async () => {
    mockCollectTurnUsage.mockResolvedValue(usage);
    const deliver = vi.fn(async () => true);
    const runner = agentPromptAction.makeRunner(
      deps({ config: configWithDb, subagent: makeSubagent("   "), deliver, usagePolicy }),
    );

    const res = await runner(task());

    expect(res.ok).toBe(false);
    expect(deliver).not.toHaveBeenCalled();
    // Collected once for the reply path and reused for the billing write.
    expect(mockCollectTurnUsage).toHaveBeenCalledTimes(1);
    const [, row] = mockInsertHistoryRow.mock.calls[0] as [unknown, { usage: TurnUsageRecord }];
    expect(row.usage.detail).toMatchObject({ outcome: "empty-reply" });
  });

  it("bills a run that threw mid-flight", async () => {
    mockCollectTurnUsage.mockResolvedValue(usage);
    const subagent = makeSubagent("早安！");
    vi.mocked(subagent.run).mockRejectedValueOnce(new Error("gateway reset"));
    const runner = agentPromptAction.makeRunner(
      deps({ config: configWithDb, subagent, usagePolicy }),
    );

    const res = await runner(task());

    expect(res.ok).toBe(false);
    const [, row] = mockInsertHistoryRow.mock.calls[0] as [unknown, { usage: TurnUsageRecord }];
    expect(row.usage.detail).toMatchObject({ outcome: "error" });
    expect(row).toMatchObject({
      title: task().title,
      schedule: { taskId: "t1", runId: null, firedAt: expect.any(Number) },
    });
  });

  it("does not fail the run when the billing write itself fails", async () => {
    mockCollectTurnUsage.mockResolvedValue(usage);
    mockInsertHistoryRow.mockRejectedValueOnce(new Error("db down"));
    const runner = agentPromptAction.makeRunner(
      deps({ config: configWithDb, subagent: makeSubagent("", "timeout"), usagePolicy }),
    );

    await expect(runner(task())).resolves.toMatchObject({ ok: false });
  });

  it("logs but writes nothing when no db is configured", async () => {
    mockCollectTurnUsage.mockResolvedValue(usage);
    const runner = agentPromptAction.makeRunner(
      deps({ subagent: makeSubagent("", "timeout"), usagePolicy }),
    );

    await runner(task());

    expect(mockInsertHistoryRow).not.toHaveBeenCalled();
  });

  it("still delivers when the transcript yields no usage", async () => {
    mockCollectTurnUsage.mockResolvedValue(undefined);
    const subagent = makeSubagent("早安！");
    const deliver = vi.fn<ActionRunnerDeps["deliver"]>(async () => true);
    const runner = agentPromptAction.makeRunner(deps({ subagent, deliver, usagePolicy }));

    const res = await runner(task());

    expect(res.ok).toBe(true);
    expect(deliver.mock.calls[0][0]).not.toHaveProperty("usage");
  });
});

it("does not execute an automatic task when its credits have expired", async () => {
  const subagent = makeSubagent("answer");
  creditMocks.open.mockRejectedValueOnce(new Error("credits expired"));
  await expect(
    agentPromptAction.makeRunner(deps({ subagent, usagePolicy }))(task()),
  ).rejects.toThrow("credits expired");
  expect(subagent.run).not.toHaveBeenCalled();
});

it("settles scheduled usage even if delivery fails", async () => {
  const lease = {
    budgetPoints: 1000,
    monitor: vi.fn(),
    settle: vi.fn(async () => {}),
    retain: vi.fn(),
  };
  creditMocks.open.mockResolvedValueOnce(lease);
  const subagent = makeSubagent("answer");
  const result = await agentPromptAction.makeRunner(
    deps({ subagent, usagePolicy, deliver: vi.fn(async () => false) }),
  )(task());
  expect(result.ok).toBe(false);
  expect(lease.settle).toHaveBeenCalledOnce();
  expect(lease.retain).not.toHaveBeenCalled();
});
