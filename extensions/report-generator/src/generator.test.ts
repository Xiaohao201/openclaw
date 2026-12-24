const creditMocks = vi.hoisted(() => ({
  open: vi.fn<typeof import("./credit-reservation.js").openCreditRun>().mockResolvedValue(null),
}));
vi.mock("./credit-reservation.js", () => ({ openCreditRun: creditMocks.open }));
import { clearActiveEmbeddedRun, setActiveEmbeddedRun } from "openclaw/plugin-sdk/agent-harness";
import { describe, expect, it, vi } from "vitest";
import type { PluginLogger, PluginRuntime } from "../api.js";
import { ReportGenerator, salvageStreamedReport } from "./generator.js";
import type { CollectedStats } from "./query-plan.js";

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as unknown as PluginLogger;

const emptyStats: CollectedStats = {
  total: 0,
  aggregations: [],
  topN: { metric: "", records: [] },
  details: [],
};

// Default for the report-writing tests: a non-zero total so generation reaches
// the LLM writing run instead of the empty-data short-circuit.
const nonEmptyStats: CollectedStats = {
  total: 42,
  aggregations: [],
  topN: { metric: "", records: [] },
  details: [],
};

/**
 * Runtime whose report session returns `reportMessages`; the planning session
 * (sessionKey contains "report-plan") returns a non-plan so generation uses
 * the default query plan.
 */
function runtimeWith(reportMessages: unknown[]): PluginRuntime {
  return {
    events: { onAgentEvent: () => () => {} },
    subagent: {
      run: async () => ({ runId: "r1" }),
      waitForRun: async () => ({ status: "ok" as const }),
      getSessionMessages: async ({ sessionKey }: { sessionKey: string }) =>
        sessionKey.includes("report-plan")
          ? { messages: [{ role: "assistant", content: "{}" }] }
          : { messages: reportMessages },
    },
  } as unknown as PluginRuntime;
}

const baseOptions = {
  period: "Weekly" as const,
  requirement: "本周舆情",
  dateScope: "2026-06-01 00:00:00 ~ 2026-06-08 00:00:00",
  collectStats: async () => nonEmptyStats,
  template: "# 周报模板\n{summary}",
  userId: "42",
  topicId: 585,
  slaveTopicId: 0,
};

describe("ReportGenerator.generate report extraction", () => {
  it("routes report cancellation to the canonical executing session", async () => {
    const runtime = runtimeWith([]);
    const controller = new AbortController();
    const cancel = vi.fn();
    const handle = {
      cancel,
      abort: vi.fn(),
      queueMessage: async () => {},
      isStreaming: () => true,
      isCompacting: () => false,
    };
    const sessionId = "probe-report-stop";
    let sessionKey = "";
    vi.spyOn(runtime.subagent, "run").mockImplementation(async (params) => {
      sessionKey = params.sessionKey;
      expect(sessionKey).toMatch(/^agent:report-default:report-plan:/);
      setActiveEmbeddedRun(sessionId, handle, sessionKey);
      return { runId: "report-stop-run" };
    });
    vi.spyOn(runtime.subagent, "waitForRun").mockImplementation(async () => {
      controller.abort();
      return { status: "ok" };
    });
    try {
      const generator = new ReportGenerator(runtime, {
        agents: { list: [{ id: "report-default", default: true }] },
      });
      await expect(
        generator.generate({ ...baseOptions, abortSignal: controller.signal }, logger),
      ).rejects.toBeDefined();
      expect(cancel).toHaveBeenCalledWith("user_abort");
    } finally {
      clearActiveEmbeddedRun(sessionId, handle, sessionKey);
    }
  });

  it("keeps cancellation pending until the planning run confirms its exit", async () => {
    const runtime = runtimeWith([]);
    const controller = new AbortController();
    let settle!: () => void;
    const terminal = new Promise<{ status: "ok" }>((resolve) => {
      settle = () => resolve({ status: "ok" });
    });
    const wait = vi
      .spyOn(runtime.subagent, "waitForRun")
      .mockImplementationOnce(async () => {
        controller.abort();
        return { status: "timeout" };
      })
      .mockImplementationOnce(() => terminal);
    const collectStats = vi.fn(async () => nonEmptyStats);
    let settled = false;
    const generation = new ReportGenerator(runtime).generate(
      { ...baseOptions, collectStats, abortSignal: controller.signal },
      logger,
    );
    const observed = generation.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(2), { timeout: 3_000 });
    expect(settled).toBe(false);
    expect(collectStats).not.toHaveBeenCalled();
    settle();
    await observed;
    await expect(generation).rejects.toBeDefined();
  });

  it("does not start a report after cancellation", async () => {
    const runtime = runtimeWith([]);
    const run = vi.spyOn(runtime.subagent, "run");
    const generator = new ReportGenerator(runtime);
    await expect(
      generator.generate({ ...baseOptions, abortSignal: AbortSignal.abort() }, logger),
    ).rejects.toBeDefined();
    expect(run).not.toHaveBeenCalled();
  });

  it("does not launch writing when cancelled during statistics collection", async () => {
    const runtime = runtimeWith([]);
    const run = vi.spyOn(runtime.subagent, "run");
    const controller = new AbortController();
    const generator = new ReportGenerator(runtime);
    await expect(
      generator.generate(
        {
          ...baseOptions,
          abortSignal: controller.signal,
          collectStats: async () => {
            controller.abort();
            return nonEmptyStats;
          },
        },
        logger,
      ),
    ).rejects.toBeDefined();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("stores the report body even when a newer closing remark follows it", async () => {
    // Regression: download.content used to receive the agent's trailing
    // conversational remark instead of the report, because the report opened
    // with `## ` (not the `# ` the old selector required) and the newest
    // non-empty assistant message won.
    const report = "## 概述\n本周舆情整体平稳。\n\n## 风险提示\n暂无重大风险。";
    const runtime = runtimeWith([
      { role: "user", content: "生成周报" },
      { role: "assistant", content: report },
      { role: "assistant", content: "报告已生成，请查收。" },
    ]);

    const result = await new ReportGenerator(runtime).generate(baseOptions, logger);

    expect(result.content).toBe(report);
    expect(result.content).not.toContain("报告已生成");
  });

  it("extracts the title from an h1 report heading", async () => {
    const report = "# 2026年第23周舆情周报\n\n## 概述\n平稳。";
    const runtime = runtimeWith([{ role: "assistant", content: report }]);

    const result = await new ReportGenerator(runtime).generate(baseOptions, logger);

    expect(result.content).toBe(report);
    expect(result.title).toBe("2026年第23周舆情周报");
  });

  it("normalizes straight quotes in the persisted and downloadable report body", async () => {
    const report = '# 风险研判\n\n弱势群体叙事自带燃点，"残疾夫妻""脑瘫女孩住桥洞两年"。';
    const runtime = runtimeWith([{ role: "assistant", content: report }]);

    const result = await new ReportGenerator(runtime).generate(baseOptions, logger);

    expect(result.content).toBe(
      "# 风险研判\n\n弱势群体叙事自带燃点，“残疾夫妻”“脑瘫女孩住桥洞两年”。",
    );
  });

  it("prefers the longest heading-bearing message over a short one", async () => {
    const longReport = `## 概述\n${"舆情数据。".repeat(40)}\n\n## 建议\n持续监测。`;
    const runtime = runtimeWith([
      { role: "assistant", content: "## 提示\n正在生成…" },
      { role: "assistant", content: longReport },
    ]);

    const result = await new ReportGenerator(runtime).generate(baseOptions, logger);

    expect(result.content).toBe(longReport);
  });
});

describe("ReportGenerator.generate empty-data short-circuit", () => {
  it("returns a fixed no-data report without running the writing LLM", async () => {
    // Regression: a high-volume topic's pre-count was moved off the chat ack
    // path, so the empty case must be caught here against the real full-set
    // total. With total === 0 the generator must NOT call the report-writing
    // run — it returns a clear "暂无数据" report for the frontend's card.
    let reportRunStarted = false;
    const runtime = {
      events: { onAgentEvent: () => () => {} },
      subagent: {
        run: async ({ sessionKey }: { sessionKey: string }) => {
          if (!sessionKey.includes("report-plan")) {
            reportRunStarted = true;
          }
          return { runId: "r1" };
        },
        waitForRun: async () => ({ status: "ok" as const }),
        getSessionMessages: async () => ({ messages: [{ role: "assistant", content: "{}" }] }),
      },
    } as unknown as PluginRuntime;

    const result = await new ReportGenerator(runtime).generate(
      { ...baseOptions, period: "Monthly", collectStats: async () => emptyStats },
      logger,
    );

    expect(reportRunStarted).toBe(false);
    expect(result.title).toBe("月报舆情报告");
    expect(result.content).toContain("暂无舆情数据");
    expect(result.content).toContain(baseOptions.dateScope);
  });
});

type AgentEvent = { sessionKey: string; stream: string; data: Record<string, unknown> };

/**
 * Runtime whose report run streams `deltas` through the agent-event listener
 * and then resolves waitForRun with `reportWaitStatus`; the planning run
 * always resolves ok with a non-plan reply (default query plan is used).
 */
function runtimeStreaming(
  deltas: string[],
  reportWaitStatus: "ok" | "timeout",
  runSpy?: (params: Record<string, unknown>) => void,
): PluginRuntime {
  let listener: ((evt: AgentEvent) => void) | undefined;
  return {
    events: {
      onAgentEvent: (cb: (evt: AgentEvent) => void) => {
        listener = cb;
        return () => {};
      },
    },
    subagent: {
      run: async (params: { sessionKey: string }) => {
        runSpy?.(params as unknown as Record<string, unknown>);
        const isPlan = params.sessionKey.includes("report-plan");
        if (!isPlan) {
          for (const delta of deltas) {
            listener?.({ sessionKey: params.sessionKey, stream: "assistant", data: { delta } });
          }
        }
        return { runId: isPlan ? "plan-run" : "report-run" };
      },
      waitForRun: async ({ runId }: { runId: string }) => ({
        status: runId === "report-run" ? reportWaitStatus : ("ok" as const),
      }),
      getSessionMessages: async () => ({ messages: [{ role: "assistant", content: "{}" }] }),
    },
  } as unknown as PluginRuntime;
}

describe("ReportGenerator.generate timeout salvage", () => {
  const reportBody = `# 周报\n\n## 概述\n${"本周舆情整体平稳，无重大风险事件。".repeat(15)}`;

  it("salvages the streamed report body when the run times out", async () => {
    const runtime = runtimeStreaming(["好的，我开始撰写报告。\n\n", reportBody], "timeout");

    const result = await new ReportGenerator(runtime).generate(baseOptions, logger);

    expect(result.content).toBe(reportBody);
    expect(result.title).toBe("周报");
  });

  it("still fails on timeout when no report body was streamed", async () => {
    const runtime = runtimeStreaming(["稍等，正在处理…"], "timeout");

    await expect(new ReportGenerator(runtime).generate(baseOptions, logger)).rejects.toThrow(
      /timed out/,
    );
  });
});

describe("ReportGenerator no-tools system prompt", () => {
  it("keeps the Chinese writing policy stable across reports with English materials or explicit language requests", async () => {
    const runs: Record<string, unknown>[] = [];
    const runtime = runtimeStreaming(["# 周报\n内容"], "ok", (params) => runs.push(params));
    const generator = new ReportGenerator(runtime);
    for (const requirement of ["Summarize this week's public opinion.", "请用英文撰写报告。"]) {
      await generator.generate(
        { ...baseOptions, requirement, template: "# Weekly Report\n{summary}" },
        logger,
      );
    }
    const reportRuns = runs.filter(
      (params) =>
        typeof params.sessionKey === "string" && !params.sessionKey.includes("report-plan"),
    );
    expect(reportRuns).toHaveLength(2);
    for (const run of reportRuns) {
      expect(run.extraSystemPrompt).toContain("默认使用简体中文");
      expect(run.extraSystemPrompt).toContain("从第一句开始");
      expect(run.extraSystemPrompt).toContain("非专业读者");
      expect(run.extraSystemPrompt).toContain("生造");
      expect(run.extraSystemPrompt).toContain("引号");
      expect(run.extraSystemPrompt).toContain("只有用户明确要求其他语言或翻译时");
    }
    expect(reportRuns[1].extraSystemPrompt).toBe(reportRuns[0].extraSystemPrompt);
    expect(reportRuns[1].message).toContain("请用英文撰写报告。");
  });

  it("applies the current style only to report writing and keeps tool restrictions", async () => {
    const runs: Record<string, unknown>[] = [];
    const generator = new ReportGenerator(
      runtimeStreaming(["# 报告\n数据"], "ok", (params) => runs.push(params)),
    );
    for (const writingPrompt of ["先写影响", "先说结论"]) {
      await generator.generate(
        { ...baseOptions, systemPrompts: { writing: writingPrompt } },
        logger,
      );
    }
    const writing = runs.filter((p) => !String(p.sessionKey).includes("report-plan"));
    expect(writing[0].extraSystemPrompt).toContain("先写影响");
    expect(writing[1].extraSystemPrompt).toContain("先说结论");
    expect(writing[1].extraSystemPrompt).not.toContain("先写影响");
    expect(writing[1].extraSystemPrompt).toContain("禁止调用任何工具");
    expect(writing[1].extraSystemPrompt).toContain("内部自查");
    expect(writing[1].message).not.toContain("先说结论");
    for (const run of runs.filter((p) => String(p.sessionKey).includes("report-plan"))) {
      expect(run.extraSystemPrompt).not.toMatch(/先写影响|先说结论/);
    }
  });

  it("replaces the original report instructions without exposing them to the planning run", async () => {
    const runs: Record<string, unknown>[] = [];
    const generator = new ReportGenerator(
      runtimeStreaming(["# 报告\n数据"], "ok", (params) => runs.push(params)),
    );
    await generator.generate(
      { ...baseOptions, systemPrompts: { identity: "专属身份", report: "专属报告规则" } },
      logger,
    );
    const run = runs.find((p) => !String(p.sessionKey).includes("report-plan"))!;
    expect(run.systemPromptIdentity).toBe("专属身份");
    expect(run.extraSystemPrompt).toContain("专属报告规则");
    expect(run.extraSystemPrompt).not.toContain("本次运行是纯写作任务");
    expect(run.disableTools).toBe(true);
    expect(run.message).not.toContain("专属报告规则");
  });

  it("sends a tool-ban extraSystemPrompt with the report-writing run", async () => {
    const runs: Record<string, unknown>[] = [];
    const runtime = runtimeStreaming(["# 周报\n内容"], "ok", (params) => runs.push(params));
    // Report extraction comes from getSessionMessages ("{}" has no heading),
    // so the streamed-text fallback supplies the content; assertion targets
    // the run params, not the content.
    await new ReportGenerator(runtime).generate(baseOptions, logger);

    const reportRun = runs.find(
      (p) => typeof p.sessionKey === "string" && !p.sessionKey.includes("report-plan"),
    );
    expect(reportRun).toBeDefined();
    expect(String(reportRun?.extraSystemPrompt)).toContain("禁止调用任何工具");

    const planRun = runs.find(
      (p) => typeof p.sessionKey === "string" && p.sessionKey.includes("report-plan"),
    );
    expect(planRun).toBeDefined();
    expect(String(planRun?.extraSystemPrompt)).toContain("禁止调用任何工具");
  });
});

describe("salvageStreamedReport", () => {
  it("drops narration before the first heading", () => {
    const body = `# 标题\n${"正文内容。".repeat(50)}`;
    expect(salvageStreamedReport(`我先整理一下思路…\n${body}`)).toBe(body);
  });

  it("returns empty for headingless or too-short text", () => {
    expect(salvageStreamedReport("没有标题的长文本".repeat(50))).toBe("");
    expect(salvageStreamedReport("# 短\n太短了")).toBe("");
  });
});

it("checks report planning credits before executing a model", async () => {
  vi.stubEnv("LOBSTER_CREDIT_EXPIRY_ENABLED", "true");
  try {
    const runtime = runtimeWith([]);
    const run = vi.spyOn(runtime.subagent, "run");
    creditMocks.open.mockRejectedValueOnce(new Error("credits expired"));
    await expect(
      new ReportGenerator(runtime).generate(
        {
          ...baseOptions,
          creditRunKey: "report:1",
          creditPolicy: { currency: "CNY", rate: 7, foreignProviders: [] },
        },
        logger,
      ),
    ).rejects.toThrow("credits expired");
    expect(run).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

it("reserves and settles each report phase separately", async () => {
  vi.stubEnv("LOBSTER_CREDIT_EXPIRY_ENABLED", "true");
  try {
    const lease = {
      budgetPoints: 1000,
      monitor: vi.fn(),
      settle: vi.fn(async () => {}),
      retain: vi.fn(),
    };
    creditMocks.open.mockResolvedValueOnce(lease).mockResolvedValueOnce(lease);
    const runtime = runtimeWith([{ role: "assistant", content: "# Report\nResults" }]);
    await new ReportGenerator(runtime).generate(
      {
        ...baseOptions,
        creditRunKey: "report:2",
        creditPolicy: { currency: "CNY", rate: 7, foreignProviders: [] },
      },
      logger,
    );
    expect(lease.settle).toHaveBeenCalledTimes(2);
    expect(lease.retain).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

it("retains unknown report usage instead of settling it as zero", async () => {
  vi.stubEnv("LOBSTER_CREDIT_EXPIRY_ENABLED", "true");
  const finalCosts: Array<() => Promise<number>> = [];
  const lease = {
    budgetPoints: 1000,
    monitor: vi.fn(),
    retain: vi.fn(),
    settle: vi.fn(async (read: () => Promise<number>) => {
      finalCosts.push(read);
    }),
  };
  creditMocks.open.mockResolvedValueOnce(lease).mockResolvedValueOnce(lease);
  try {
    await new ReportGenerator(
      runtimeWith([{ role: "assistant", content: "# Report\nResults" }]),
    ).generate(
      {
        ...baseOptions,
        creditRunKey: "report:unknown",
        creditPolicy: { currency: "CNY", rate: 7, foreignProviders: [] },
      },
      logger,
    );
    expect(finalCosts).toHaveLength(2);
    for (const read of finalCosts) {
      await expect(read()).rejects.toThrow("Final usage unavailable");
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

it("keeps a report reservation until a timed-out run really ends", async () => {
  vi.stubEnv("LOBSTER_CREDIT_EXPIRY_ENABLED", "true");
  vi.useFakeTimers();
  const lease = {
    budgetPoints: 1000,
    monitor: vi.fn(),
    retain: vi.fn(),
    settle: vi.fn(async () => {}),
  };
  creditMocks.open.mockResolvedValueOnce(lease);
  const runtime = runtimeWith([]);
  let waits = 0;
  vi.spyOn(runtime.subagent, "waitForRun").mockImplementation(async () => {
    waits++;
    vi.setSystemTime(Date.now() + 120_000);
    return waits === 1 ? { status: "timeout" as const } : { status: "ok" as const };
  });
  try {
    await new ReportGenerator(runtime).generate(
      {
        ...baseOptions,
        collectStats: async () => emptyStats,
        creditRunKey: "report:timeout",
        creditPolicy: { currency: "CNY", rate: 7, foreignProviders: [] },
      },
      logger,
    );
    expect(waits).toBe(2);
    expect(lease.settle).toHaveBeenCalledOnce();
    expect(lease.retain).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
});
