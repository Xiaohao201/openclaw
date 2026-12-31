const creditMocks = vi.hoisted(() => ({
  open: vi.fn<typeof import("./credit-reservation.js").openCreditRun>().mockResolvedValue(null),
}));
vi.mock("./credit-reservation.js", () => ({ openCreditRun: creditMocks.open }));
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig, PluginLogger, PluginRuntime } from "../api.js";
import {
  DEFAULT_TURN_TIMEOUT_MS,
  processChatMessage,
  resolveTurnTimeoutMs,
} from "./chat-pipeline.js";
import { buildCitationDirective } from "./citations.js";
import type { DownloadManager } from "./download-manager.js";
import { retryHistoryDbOperation, retryHistoryMetadataWrite } from "./history-db-retry.js";
import type { HistoryManager } from "./history-manager.js";
import type { ReportTemplateLookup } from "./report-template-lookup.js";
import type { SkillLookup } from "./skill-lookup.js";
import { SUHENG_RUNTIME_SYSTEM_PROMPT } from "./suheng-runtime-context.js";
import type { TopicResolver } from "./topic-resolver.js";
import type { ChatMessage, MercureConfig } from "./types.js";

type AgentEventListener = (evt: {
  runId: string;
  seq: number;
  stream: string;
  ts: number;
  data: Record<string, unknown>;
  sessionKey?: string;
}) => void;
type SubagentRunParams = Parameters<PluginRuntime["subagent"]["run"]>[0];

const USER_ID = "42";
const SESSION_ID = "s1";

// The citation directive is prepended to every turn's message; strip it so the
// message-composition assertions can keep their strong exact-match on the rest.
const CITATION_DIRECTIVE = buildCitationDirective();
const withoutCitation = (message: string): string =>
  message.startsWith(CITATION_DIRECTIVE) ? message.slice(CITATION_DIRECTIVE.length) : message;
const SESSION_KEY = `agent:rabbitmq-${USER_ID}:rabbitmq:${USER_ID}:${SESSION_ID}:turn:1`;
const snapshotMocks = vi.hoisted(() => ({
  prepare: vi.fn(async (_params: { request: string }) => ({ sessionFile: "snapshot.jsonl" })),
  commit: vi.fn(async () => true),
}));
vi.mock("./isolated-session.js", () => ({
  prepareIsolatedSession: snapshotMocks.prepare,
  commitIsolatedSession: snapshotMocks.commit,
}));

function createChatMessage(): ChatMessage {
  return {
    historyId: 1,
    message: "hi there",
    sessionId: SESSION_ID,
    userId: USER_ID,
    useMemory: true,
    useWebsearch: false,
  };
}

function createHistoryManagerMock() {
  const updateResponse = vi.fn<HistoryManager["updateResponse"]>().mockResolvedValue(undefined);
  const updateMetadata = vi.fn<HistoryManager["updateMetadata"]>().mockResolvedValue(undefined);
  const getRecord = vi.fn<HistoryManager["getRecord"]>().mockResolvedValue({
    id: 1,
    sessionId: SESSION_ID,
    userId: USER_ID,
    message: "hi there",
    response: null,
    toolsUsed: null,
    metadata: null,
    createdAt: new Date(),
  });
  const historyManager = {
    getSystemPrompts: vi.fn().mockResolvedValue(undefined),
    getRecord,
    updateResponse,
    updateMetadata,
  } as unknown as HistoryManager;
  return { historyManager, getRecord, updateResponse, updateMetadata };
}

function createRuntimeMock(options: {
  workspaceDir: string;
  onRun: (listener: AgentEventListener | undefined) => void;
  /**
   * Emit events here to simulate the real timing: tool/assistant events fire
   * DURING waitForRun, i.e. after run() returned and the pipeline captured its
   * runId. Use this (not onRun) to exercise runId-based scoping.
   */
  onWait?: (listener: AgentEventListener | undefined) => void | Promise<void>;
  sessionMessages?: unknown[];
  onRunArgs?: (args: SubagentRunParams) => void;
  onWaitArgs?: (args: { runId: string; timeoutMs: number }) => void;
  /** Override the run outcome to exercise the timeout/error exit paths. */
  waitStatus?: "ok" | "timeout" | "error";
  waitEndedAt?: number;
  /** Sequence multiple wait windows without treating an elapsed window as a run failure. */
  waitStatuses?: Array<"ok" | "timeout" | "error">;
}): PluginRuntime {
  let listener: AgentEventListener | undefined;
  let waitIndex = 0;
  return {
    events: {
      onAgentEvent: (fn: AgentEventListener) => {
        listener = fn;
        return () => {
          listener = undefined;
        };
      },
    },
    subagent: {
      run: async (args: SubagentRunParams) => {
        options.onRunArgs?.(args);
        options.onRun(listener);
        return { runId: "r1" };
      },
      waitForRun: async (args: { runId: string; timeoutMs: number }) => {
        options.onWaitArgs?.(args);
        await options.onWait?.(listener);
        return {
          status: options.waitStatuses?.[waitIndex++] ?? options.waitStatus ?? ("ok" as const),
          ...(options.waitEndedAt !== undefined ? { endedAt: options.waitEndedAt } : {}),
        };
      },
      getSessionMessages: async () => ({ messages: options.sessionMessages ?? [] }),
    },
    agent: {
      resolveAgentWorkspaceDir: () => options.workspaceDir,
    },
  } as unknown as PluginRuntime;
}

describe("processChatMessage", () => {
  let workspaceDir: string;
  const mercureConfig: MercureConfig = {
    hubUrl: "http://127.0.0.1:9/.well-known/mercure",
    jwtSecret: "test-secret",
  };
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as unknown as PluginLogger;

  beforeEach(async () => {
    workspaceDir = await mkdtemp(path.join(os.tmpdir(), "chat-pipeline-test-"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 200 })),
    );
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    await rm(workspaceDir, { recursive: true, force: true });
  });

  const terminalEvents = () =>
    vi.mocked(fetch).mock.calls.flatMap(([, init]) => {
      const body = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
      const event = JSON.parse(body.get("data") ?? "{}") as {
        type: string;
        historyId?: number;
        error?: string;
      };
      return event.type === "error" || event.type === "done"
        ? [{ ...event, topic: body.get("topic") }]
        : [];
    });

  it("requires durable recovery before dispatch and a fenced checkpoint before done", async () => {
    const { historyManager, updateResponse, updateMetadata } = createHistoryManagerMock();
    const events: string[] = [];
    const cluster = {
      workspace: {
        restore: async () => Buffer.from("previous"),
        recovery: async () => {
          events.push("recovery");
          return {};
        },
        complete: async () => {
          events.push("upload");
          return {};
        },
      },
      claim: async () => {
        events.push("claim");
        return true;
      },
      complete: async () => {
        events.push("commit");
      },
      ready: async () => {
        events.push("ready");
      },
    } as unknown as import("./cluster-lease.js").ClusterLease;
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {
        events.push("run");
      },
      sessionMessages: [{ role: "assistant", content: "answer" }],
    });
    const cancellation = {
      owner: "test",
      policy: { timeoutMs: 5000, maxRetries: 0 },
      claim: vi.fn(),
      save: vi.fn(),
      track: vi.fn(),
    };
    const chat = () =>
      processChatMessage(
        createChatMessage(),
        historyManager,
        mercureConfig,
        runtime,
        logger,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {},
        undefined,
        { cluster, cancellation },
      );
    snapshotMocks.prepare.mockResolvedValue({ sessionFile: "snapshot.jsonl" });
    expect(await chat()).toBe("answer");
    expect(events).toEqual(["recovery", "claim", "run", "upload", "commit", "ready"]);
    expect(snapshotMocks.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ clusterPrefix: Buffer.from("previous") }),
    );
    expect(cancellation.claim).not.toHaveBeenCalled();
    expect(updateResponse).not.toHaveBeenCalled();
    expect(
      updateMetadata.mock.calls.some(([, patch]) => patch.completionStatus === "completed"),
    ).toBe(false);
    expect(terminalEvents().some((e) => e.type === "done")).toBe(false);
    events.length = 0;
    snapshotMocks.commit.mockResolvedValueOnce(false);
    expect(await chat()).toMatch(/^Error:/);
    expect(events).toEqual(["recovery", "claim", "run"]);
    expect(terminalEvents().some((e) => e.type === "error")).toBe(true);
    vi.mocked(fetch).mockImplementation(async () => new Response(null, { status: 503 }));
    await expect(chat()).resolves.toBe("answer");
    expect(events.at(-1)).toBe("ready");
  });

  it("checks execution-time credits before starting any model work", async () => {
    const { historyManager } = createHistoryManagerMock();
    const run = vi.fn();
    const runtime = createRuntimeMock({ workspaceDir, onRun: run });
    creditMocks.open.mockRejectedValueOnce(new Error("credits expired"));
    const result = await processChatMessage(
      createChatMessage(),
      historyManager,
      mercureConfig,
      runtime,
      logger,
    );
    expect(result).toMatch(/^Error:/);
    expect(run).not.toHaveBeenCalled();
    expect(creditMocks.open).toHaveBeenCalledWith(USER_ID, "chat:1", logger, undefined);
  });

  it("keeps full attachment input while bounding both execution and recovery prompts", async () => {
    const message =
      "分析附件\n\n以下是用户提供的附件内容，请结合附件作答：\n\n【附件 1：data.xlsx】\n" +
      "| record | detail |\n".repeat(10000);
    const chat = { ...createChatMessage(), message, hasAttachment: true };
    const { historyManager } = createHistoryManagerMock();
    let sent = "";
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onRunArgs: (args) => {
        sent = args.message;
      },
      sessionMessages: [{ role: "assistant", content: "完成" }],
    });
    await processChatMessage(chat, historyManager, mercureConfig, runtime, logger);
    expect(chat.message).toBe(message);
    expect(sent.length).toBeLessThan(12000);
    expect(sent).toContain("[附件索引]");
    const recovery = snapshotMocks.prepare.mock.calls.at(-1)?.[0] as unknown as { request: string };
    expect(recovery.request).toContain("[附件索引]");
    expect(recovery.request.length).toBeLessThan(6000);
  });

  it("settles reserved credits only after the model reaches a terminal state", async () => {
    const { historyManager } = createHistoryManagerMock();
    const run = vi.fn();
    const runtime = createRuntimeMock({ workspaceDir, onRun: run, waitStatus: "error" });
    const lease = {
      budgetPoints: 1000,
      monitor: vi.fn(),
      settle: vi.fn(async () => {}),
      retain: vi.fn(),
    };
    creditMocks.open.mockResolvedValueOnce(lease);
    await processChatMessage(
      createChatMessage(),
      historyManager,
      mercureConfig,
      runtime,
      logger,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { currency: "CNY", rate: 7, foreignProviders: [] },
    );
    expect(run).toHaveBeenCalledOnce();
    expect(lease.monitor).toHaveBeenCalledOnce();
    expect(lease.settle).toHaveBeenCalledOnce();
    expect(lease.retain).not.toHaveBeenCalled();
  });

  it("reports an empty settled run as failed instead of saving a successful placeholder", async () => {
    const { historyManager, updateResponse, updateMetadata } = createHistoryManagerMock();
    const runtime = createRuntimeMock({ workspaceDir, onRun: () => {} });
    const result = await processChatMessage(
      createChatMessage(),
      historyManager,
      mercureConfig,
      runtime,
      logger,
    );
    expect(result).toMatch(/^Error:/);
    expect(updateResponse).not.toHaveBeenCalledWith(
      1,
      "(No response generated)",
      expect.anything(),
    );
    expect(updateMetadata).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ completionStatus: "failed" }),
      expect.anything(),
    );
    expect(
      updateMetadata.mock.calls.some(([, patch]) => patch.completionStatus === "completed"),
    ).toBe(false);
    expect(terminalEvents().map(({ type, historyId }) => ({ type, historyId }))).toEqual([
      { type: "error", historyId: 1 },
      { type: "done", historyId: 1 },
    ]);
  });

  it("does not reuse an older turn's answer when the current turn has only tool calls", async () => {
    const { historyManager, updateResponse } = createHistoryManagerMock();
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      sessionMessages: [
        { role: "assistant", content: "previous task completed" },
        { role: "user", content: "a new task" },
        {
          role: "assistant",
          content: [{ type: "toolCall", name: "full_text_search", arguments: {} }],
        },
        { role: "toolResult", content: "search results" },
      ],
    });
    const result = await processChatMessage(
      createChatMessage(),
      historyManager,
      mercureConfig,
      runtime,
      logger,
    );
    expect(result).toMatch(/^Error:/);
    expect(
      updateResponse.mock.calls.some(([, text]) => text.includes("previous task completed")),
    ).toBe(false);
    expect(terminalEvents().map((event) => event.type)).toEqual(["error", "done"]);
  });

  it.each(["reset", "missing"])(
    "ends the frontend turn when the initial history read is %s",
    async (kind) => {
      const { historyManager, getRecord } = createHistoryManagerMock();
      if (kind === "reset") {
        getRecord.mockRejectedValue(
          Object.assign(new Error("private database SQL"), { code: "ECONNRESET" }),
        );
      } else {
        getRecord.mockResolvedValue(null);
      }
      const run = vi.fn();
      const runtime = createRuntimeMock({ workspaceDir, onRun: run });
      const result = await processChatMessage(
        { ...createChatMessage(), topic: "lobster/user/42" },
        historyManager,
        mercureConfig,
        runtime,
        logger,
      );
      expect(result).toMatch(/^Error:/);
      expect(result).not.toContain("private database");
      expect(run).not.toHaveBeenCalled();
      expect(
        terminalEvents().map(({ type, historyId, topic }) => ({ type, historyId, topic })),
      ).toEqual([
        { type: "error", historyId: 1, topic: "lobster/user/42" },
        { type: "done", historyId: 1, topic: "lobster/user/42" },
      ]);
      if (kind === "reset") {
        expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("stage=getRecord"));
      }
      expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(
        "Connection reset by frontend",
      );
    },
  );

  it("persists normal completion before publishing done for a late stop request", async () => {
    const { historyManager, updateResponse, updateMetadata } = createHistoryManagerMock();
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      sessionMessages: [{ role: "assistant", content: "final answer" }],
    });
    let sawCompletion = false;
    updateMetadata.mockImplementation(async (_id, patch) => {
      if (patch.completionStatus === "completed") {
        expect(updateResponse).toHaveBeenCalledWith(1, "final answer", expect.anything());
        expect(terminalEvents().some((event) => event.type === "done")).toBe(false);
        sawCompletion = true;
      }
    });
    await processChatMessage(createChatMessage(), historyManager, mercureConfig, runtime, logger);
    expect(sawCompletion).toBe(true);
    expect(terminalEvents().some((event) => event.type === "done")).toBe(true);
  });
  it("ends the frontend turn before failed timeline persistence settles and never downgrades a full response", async () => {
    const { historyManager, updateResponse, updateMetadata } = createHistoryManagerMock();
    updateResponse.mockRejectedValue(
      Object.assign(new Error("private SQL"), { code: "ECONNRESET" }),
    );
    let releaseTimeline: () => void = () => {};
    updateMetadata.mockReturnValue(
      new Promise<void>((resolve) => {
        releaseTimeline = resolve;
      }),
    );
    const run = vi.fn();
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: run,
      onWait: (listener) =>
        listener?.({ runId: "r1", seq: 1, stream: "assistant", ts: 1, data: { delta: "partial" } }),
      sessionMessages: [{ role: "assistant", content: "full canonical answer" }],
    });
    const result = processChatMessage(
      createChatMessage(),
      historyManager,
      mercureConfig,
      runtime,
      logger,
    );
    try {
      await vi.waitFor(() =>
        expect(terminalEvents().map((event) => event.type)).toEqual(["error", "done"]),
      );
    } finally {
      releaseTimeline();
    }
    expect(await result).toMatch(/^Error:/);
    expect(run).toHaveBeenCalledTimes(1);
    expect(updateResponse).toHaveBeenCalledTimes(1);
    expect(updateResponse.mock.calls[0][1]).toBe("full canonical answer");
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("stage=updateResponse"));
    expect(JSON.stringify(terminalEvents())).not.toContain("private SQL");
  });

  it("reports an agent wait reset without blaming the frontend and preserves partial output", async () => {
    const { historyManager, updateResponse } = createHistoryManagerMock();
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onWait: (listener) => {
        listener?.({
          runId: "r1",
          seq: 1,
          stream: "assistant",
          ts: 1,
          data: { delta: "partial answer" },
        });
        throw Object.assign(new Error("private upstream URL"), { code: "ECONNRESET" });
      },
    });
    const result = await processChatMessage(
      createChatMessage(),
      historyManager,
      mercureConfig,
      runtime,
      logger,
    );
    expect(result).toMatch(/^Error:/);
    expect(updateResponse.mock.calls[0][1]).toBe("partial answer");
    expect(terminalEvents().map((event) => event.type)).toEqual(["error", "done"]);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("stage=agent.wait"));
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain("private upstream");
  });

  it("recovers reads and final response writes while running the agent and its tool only once", async () => {
    const { historyManager, getRecord, updateResponse } = createHistoryManagerMock();
    const record = await getRecord(1);
    getRecord.mockClear();
    const reset = Object.assign(new Error("reset"), { code: "ECONNRESET" });
    const read = vi.fn().mockRejectedValueOnce(reset).mockResolvedValue(record);
    const write = vi.fn().mockRejectedValueOnce(reset).mockResolvedValue(undefined);
    const signal = new AbortController().signal;
    getRecord.mockImplementation((historyId, context) =>
      retryHistoryDbOperation(read, { ...context, historyId, operation: "getRecord", signal }),
    );
    updateResponse.mockImplementation((historyId, _response, context) =>
      retryHistoryDbOperation(write, {
        ...context,
        historyId,
        operation: "updateResponse",
        signal,
      }),
    );
    const run = vi.fn();
    const tool = vi.fn();
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: run,
      onWait: () => {
        tool();
      },
      sessionMessages: [{ role: "assistant", content: "saved answer" }],
    });
    expect(
      await processChatMessage(createChatMessage(), historyManager, mercureConfig, runtime, logger),
    ).toBe("saved answer");
    expect(read).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledTimes(1);
    expect(tool).toHaveBeenCalledTimes(1);
    expect(terminalEvents().map((event) => event.type)).toEqual(["done"]);
  });

  it.each(["false", "throw"])(
    "retries a %s abort and confirms cancellation only after the run settles",
    async (failure) => {
      const controller = new AbortController();
      const abortRun = vi
        .fn()
        .mockImplementationOnce(() => {
          if (failure === "throw") {
            throw new Error("abort unavailable");
          }
          return false;
        })
        .mockReturnValue(true);
      let waits = 0;
      const waitTimes: number[] = [];
      let release: () => void = () => {};
      const terminal = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { historyManager, updateResponse, updateMetadata } = createHistoryManagerMock();
      const runtime = createRuntimeMock({
        workspaceDir,
        onRun: () => {},
        waitStatuses: ["timeout", "ok"],
        onWaitArgs: ({ timeoutMs }) => expect(timeoutMs).toBeLessThanOrEqual(2_000),
        onWait: async () => {
          waits++;
          waitTimes.push(Date.now());
          if (waits === 1) {
            controller.abort();
          } else {
            await terminal;
          }
        },
      });
      const result = processChatMessage(
        createChatMessage(),
        historyManager,
        mercureConfig,
        runtime,
        logger,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { abortSignal: controller.signal, abortRun },
      );
      try {
        await vi.waitFor(() => expect(waits).toBe(2), { timeout: 4_000 });
        expect(waitTimes[1] - waitTimes[0]).toBeGreaterThanOrEqual(1_900);
        expect(abortRun).toHaveBeenCalledTimes(2);
        expect(updateResponse).not.toHaveBeenCalled();
        expect(
          updateMetadata.mock.calls.some(([, patch]) => patch.cancellationStatus === "cancelled"),
        ).toBe(false);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("Cancellation attempt failed"),
        );
      } finally {
        release();
      }
      await result;
      expect(updateMetadata).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ cancellationStatus: "cancelled" }),
        expect.anything(),
      );
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("Cancellation confirmed"));
    },
  );

  it.each(["error", "timeout"] as const)(
    "persists terminal %s before cleanup, even when cancellation arrives during cleanup",
    async (waitStatus) => {
      const controller = new AbortController();
      const { historyManager, updateMetadata, updateResponse } = createHistoryManagerMock();
      const runtime = createRuntimeMock({
        workspaceDir,
        onRun: () => {},
        waitStatus,
        waitEndedAt: 1234,
        onWait: (listener) =>
          listener?.({
            runId: "r1",
            seq: 1,
            stream: "assistant",
            ts: Date.now(),
            data: { text: "Already generated report", delta: "Already generated report" },
          }),
      });
      updateMetadata.mockImplementation(async (_id, patch) => {
        if (patch.completionStatus === "failed") {
          controller.abort();
        }
      });
      await processChatMessage(
        createChatMessage(),
        historyManager,
        mercureConfig,
        runtime,
        logger,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { abortSignal: controller.signal, abortRun: vi.fn(() => false) },
      );
      expect(updateMetadata).toHaveBeenCalledWith(
        1,
        expect.objectContaining({
          completionStatus: "failed",
          completedAt: expect.any(String),
        }),
        expect.anything(),
      );
      expect(updateResponse).toHaveBeenCalledWith(
        1,
        "Already generated report",
        expect.anything(),
        "cancelled",
      );
      expect(
        updateMetadata.mock.calls.some(([, patch]) => patch.completionStatus === "completed"),
      ).toBe(false);
    },
  );

  it("confirms cancellation for a cached terminal timeout instead of retrying a finished run", async () => {
    const controller = new AbortController();
    const abortRun = vi.fn(() => false);
    let waits = 0;
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      waitStatus: "timeout",
      waitEndedAt: 1234,
      onWait: () => {
        waits++;
        if (waits > 1) {
          throw new Error("terminal timeout was polled again");
        }
        controller.abort();
      },
    });
    const { historyManager, updateMetadata } = createHistoryManagerMock();
    await processChatMessage(
      createChatMessage(),
      historyManager,
      mercureConfig,
      runtime,
      logger,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { abortSignal: controller.signal, abortRun },
    );
    expect(waits).toBe(1);
    expect(updateMetadata).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ cancellationStatus: "cancelled" }),
      expect.anything(),
    );
  });

  it("confirms a settled cancellation even when saving partial output fails", async () => {
    const controller = new AbortController();
    const { historyManager, updateMetadata, updateResponse } = createHistoryManagerMock();
    updateResponse.mockRejectedValue(new Error("response storage unavailable"));
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onWait: () => controller.abort(),
    });
    await processChatMessage(
      createChatMessage(),
      historyManager,
      mercureConfig,
      runtime,
      logger,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { abortSignal: controller.signal, abortRun: vi.fn(() => true) },
    );
    expect(updateResponse).toHaveBeenCalled();
    expect(updateMetadata).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ cancellationStatus: "cancelled" }),
      expect.anything(),
    );
  });

  it("hands an unconfirmed cancellation to the supervisor without settling credit or publishing a reply", async () => {
    const f = createHistoryManagerMock();
    const controller = new AbortController();
    const track = vi.fn();
    const retain = vi.fn();
    const settle = vi.fn();
    creditMocks.open.mockResolvedValueOnce({ budgetPoints: 100, retain, settle, monitor: vi.fn() });
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onWait: () => controller.abort(),
      waitStatus: "timeout",
    });
    const durable = vi.fn(async () => {});
    const outcome = await processChatMessage(
      createChatMessage(),
      f.historyManager,
      mercureConfig,
      runtime,
      logger,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { currency: "CNY", rate: 7, foreignProviders: [] },
      {
        abortSignal: controller.signal,
        abortRun: () => false,
        cancellation: {
          claim: async () => true,
          save: durable,
          track,
          policy: { timeoutMs: 50, maxRetries: 0 },
        },
      },
    );
    expect(outcome).toBe("输出已暂停。");
    expect(durable).toHaveBeenCalledWith(
      expect.objectContaining({ cancellationStatus: "cancel_timeout", cancelRunId: "r1" }),
      "r1",
    );
    expect(track).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "r1", historyId: 1 }),
      expect.any(Function),
    );
    expect(retain).toHaveBeenCalledOnce();
    expect(settle).not.toHaveBeenCalled();
    expect(
      f.updateMetadata.mock.calls.some(([, patch]) => patch.cancellationStatus === "cancelled"),
    ).toBe(false);
    expect(snapshotMocks.commit).not.toHaveBeenCalled();
    await track.mock.calls[0][1]();
    expect(settle).toHaveBeenCalledOnce();
  });
  it("does not turn redelivery of an unresolved run into a successful cancellation", async () => {
    const f = createHistoryManagerMock();
    const record = await f.getRecord(1);
    f.getRecord.mockResolvedValue({
      ...record!,
      metadata: JSON.stringify({
        rabbitRunId: "pending",
        cancelRequested: true,
        cancellationStatus: "cancel_timeout",
      }),
    });
    const onRun = vi.fn();
    await processChatMessage(
      createChatMessage(),
      f.historyManager,
      mercureConfig,
      createRuntimeMock({ workspaceDir, onRun }),
      logger,
    );
    expect(onRun).not.toHaveBeenCalled();
    expect(f.updateMetadata).not.toHaveBeenCalled();
    expect(f.updateResponse).not.toHaveBeenCalled();
  });

  it("keeps a previously saved legacy answer when cancellation wins the redelivery race", async () => {
    const f = createHistoryManagerMock();
    const record = await f.getRecord(1);
    f.getRecord.mockResolvedValue({
      ...record!,
      response: "saved",
      metadata: JSON.stringify({ cancelRequested: true }),
    });
    const runtime = createRuntimeMock({ workspaceDir, onRun: vi.fn() });
    expect(
      await processChatMessage(
        createChatMessage(),
        f.historyManager,
        mercureConfig,
        runtime,
        logger,
      ),
    ).toBe("saved");
    expect(f.updateResponse).not.toHaveBeenCalled();
  });
  it("prevents agent startup when cancellation is already persisted", async () => {
    const { historyManager, getRecord } = createHistoryManagerMock();
    const record = await getRecord(1);
    if (!record) {
      throw new Error("Missing audit history fixture");
    }
    getRecord.mockResolvedValue({ ...record, metadata: JSON.stringify({ cancelRequested: true }) });
    const onRun = vi.fn();
    const runtime = createRuntimeMock({ workspaceDir, onRun });
    await processChatMessage(createChatMessage(), historyManager, mercureConfig, runtime, logger);
    expect(onRun).not.toHaveBeenCalled();
  });

  it("cancels preparation without starting the model after a template lookup abort", async () => {
    const controller = new AbortController();
    const { historyManager, updateMetadata } = createHistoryManagerMock();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const resolveTemplate = vi.fn(
      async (_id: number, _user: string, _logger: PluginLogger, signal?: AbortSignal) => {
        await Promise.race([
          blocked,
          new Promise<void>((resolve) =>
            signal?.addEventListener("abort", () => resolve(), { once: true }),
          ),
        ]);
        return null;
      },
    );
    const templateLookup = { resolve: resolveTemplate } as unknown as ReportTemplateLookup;
    const onRun = vi.fn();
    const abortRun = vi.fn(() => true);
    const runtime = createRuntimeMock({ workspaceDir, onRun });
    const running = processChatMessage(
      { ...createChatMessage(), templateId: 1 },
      historyManager,
      mercureConfig,
      runtime,
      logger,
      undefined,
      undefined,
      undefined,
      undefined,
      templateLookup,
      undefined,
      undefined,
      undefined,
      { abortSignal: controller.signal, abortRun },
    );
    try {
      await vi.waitFor(() => expect(resolveTemplate).toHaveBeenCalledTimes(1));
      controller.abort();
      await running;
      expect(abortRun).not.toHaveBeenCalled();
      expect(
        updateMetadata.mock.calls.some(([, patch]) => patch.cancellationStatus === "cancelled"),
      ).toBe(true);
    } finally {
      release();
      await running;
    }
    expect(onRun).not.toHaveBeenCalled();
    expect(updateMetadata).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ cancellationStatus: "cancelled" }),
      expect.anything(),
    );
  });

  it("persists cancellation without starting an already cancelled turn", async () => {
    const controller = new AbortController();
    controller.abort();
    const onRun = vi.fn();
    const runtime = createRuntimeMock({ workspaceDir, onRun });
    const { historyManager, updateMetadata } = createHistoryManagerMock();
    await processChatMessage(
      createChatMessage(),
      historyManager,
      mercureConfig,
      runtime,
      logger,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { abortSignal: controller.signal, abortRun: vi.fn() },
    );
    expect(onRun).not.toHaveBeenCalled();
    expect(updateMetadata).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ cancellationStatus: "cancelled" }),
      expect.anything(),
    );
  });

  it.each([false, true])(
    "uses upload evidence for live and persisted links (cancelled=%s)",
    async (cancelled) => {
      const controller = new AbortController();
      const url = "https://oss.ibtai.com/ibtai/assistant-agent/outputs/2026/10/10/test.html";
      const wrong = url.replace("2026/10/10", "2026-10-10");
      const answer = `[下载报告](${wrong})`;
      const runtime = createRuntimeMock({
        workspaceDir,
        onRun: () => {},
        onWait: (listener) => {
          listener?.({
            runId: "r1",
            stream: "tool",
            seq: 1,
            ts: Date.now(),
            data: {
              phase: "result",
              name: "file_share",
              toolCallId: "upload-1",
              result: { details: { ok: true, url, filename: "报告.html" } },
            },
          });
          listener?.({
            runId: "r1",
            stream: "assistant",
            seq: 2,
            ts: Date.now(),
            data: { delta: answer },
          });
          if (cancelled) {
            controller.abort();
          }
        },
        sessionMessages: [{ role: "assistant", content: answer }],
      });
      const { historyManager, updateResponse } = createHistoryManagerMock();
      const response = await processChatMessage(
        createChatMessage(),
        historyManager,
        mercureConfig,
        runtime,
        logger,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { abortSignal: controller.signal, abortRun: () => true },
      );
      expect(response).toContain(`[下载报告](${url})`);
      expect(response).toContain(`[报告.html](${url})`);
      expect(response).not.toContain(wrong);
      expect(updateResponse).toHaveBeenCalledWith(
        1,
        response,
        { userId: USER_ID, logger },
        ...(cancelled ? ["cancelled"] : []),
      );
      const requests = vi
        .mocked(fetch)
        .mock.calls.map(([, init]) => (typeof init?.body === "string" ? init.body : ""));
      expect(decodeURIComponent(requests.join("\n"))).not.toContain(wrong);
      if (cancelled) {
        expect(decodeURIComponent(requests.join("\n"))).not.toContain(url);
      } else {
        expect(decodeURIComponent(requests.join("\n"))).toContain(url);
      }
    },
  );

  it("keeps runtime-authorized tools available across artifact creation, follow-ups and retries", async () => {
    const calls: SubagentRunParams[] = [];
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onRunArgs: (args) => {
        calls.push(args);
      },
      sessionMessages: [{ role: "assistant", content: "ok" }],
    });
    const { historyManager } = createHistoryManagerMock();
    for (const [index, message] of [
      "请生成8月交通舆情发布时间趋势和行政分布的html图片",
      "行政区划分布请生成饼图，两张图都像素高一点",
      "重试出图",
      "再清晰一点",
      "把它放到我的skill",
      "继续",
    ].entries()) {
      await processChatMessage(
        { ...createChatMessage(), historyId: index + 1, message },
        historyManager,
        mercureConfig,
        runtime,
        logger,
      );
    }
    expect(calls).toHaveLength(6);
    for (const call of calls) {
      expect(call.sessionKey).toMatch(/^agent:rabbitmq-42:rabbitmq:42:s1:turn:[1-6]$/);
      // No content-derived second filter may remove tools allowed by runtime policy.
      expect(call).not.toHaveProperty("toolsAllow");
      expect(call.extraSystemPrompt).toContain("工具可用性以本轮实际工具列表为准");
    }
    expect(new Set(calls.map((call) => call.systemPromptMode)).size).toBe(1);
  });

  it("refreshes the system and writing instructions between turns and keeps them out of user messages", async () => {
    const { historyManager } = createHistoryManagerMock();
    const readPrompt = vi
      .fn()
      .mockResolvedValueOnce({ writing: "先说影响范围" })
      .mockResolvedValueOnce({ writing: "先说影响范围" })
      .mockResolvedValueOnce({
        writing: "先交代事件进展",
        chat: "对话新规",
        identity: "自定义身份",
      });
    historyManager.getSystemPrompts = readPrompt;
    const calls: SubagentRunParams[] = [];
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onRunArgs: (args) => calls.push(args),
      sessionMessages: [{ role: "assistant", content: "完成" }],
    });
    for (let i = 0; i < 3; i++) {
      await processChatMessage(createChatMessage(), historyManager, mercureConfig, runtime, logger);
    }
    expect(calls).toHaveLength(3);
    expect(calls[0].extraSystemPrompt).toContain("先说影响范围");
    expect(calls[0].message).not.toContain("先说影响范围");
    expect(calls[1].extraSystemPrompt).toEqual(calls[0].extraSystemPrompt);
    expect(calls[2].extraSystemPrompt).toContain("先交代事件进展");
    expect(calls[2].extraSystemPrompt).not.toContain("先说影响范围");
    expect(calls[2].extraSystemPrompt).not.toContain("不得从样本推算全量");
    expect(calls[2].extraSystemPrompt).toContain("对话新规");
    expect(calls[2].systemPromptIdentity).toBe("自定义身份");
    expect(calls[2].message).not.toContain("对话新规");
    expect(calls[2].extraSystemPrompt).toContain("内部自查");
  });

  it("keeps the Chinese language policy stable across ordinary, skill, and explicit English turns", async () => {
    const calls: SubagentRunParams[] = [];
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onRunArgs: (args) => calls.push(args),
      sessionMessages: [{ role: "assistant", content: "已完成" }],
    });
    const { historyManager } = createHistoryManagerMock();
    const turns: Array<Partial<ChatMessage>> = [
      { message: "Please summarize this material: The weekly report is ready." },
      {
        message: "请生成正式政务舆情分析报告",
        builtinSkillName: "gov-public-opinion-analysis-agent",
      },
      { message: "请用英文撰写本次回复。" },
    ];
    for (const [index, turn] of turns.entries()) {
      await processChatMessage(
        { ...createChatMessage(), ...turn, historyId: index + 1 },
        historyManager,
        mercureConfig,
        runtime,
        logger,
      );
    }

    expect(calls).toHaveLength(3);
    expect(calls.map((call) => call.systemPromptMode)).toEqual(["minimal", "full", "minimal"]);
    for (const call of calls) {
      // The policy stays in the stable system prefix, before per-turn workspace context.
      expect(call.extraSystemPrompt?.startsWith(SUHENG_RUNTIME_SYSTEM_PROMPT)).toBe(true);
      expect(call.extraSystemPrompt).toContain("默认使用简体中文");
      expect(call.extraSystemPrompt).toContain("从第一句开始");
      expect(call.extraSystemPrompt).toContain("非专业读者");
      expect(call.extraSystemPrompt).toContain("生造");
      expect(call.extraSystemPrompt).toContain("引号");
      expect(call.extraSystemPrompt).toContain("只有用户明确要求其他语言或翻译时");
    }
    expect(calls[2].message).toContain("请用英文撰写本次回复。");
  });

  it("runs ordinary Suheng turns with compact context and runtime-managed tools", async () => {
    let captured: SubagentRunParams | undefined;
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onRunArgs: (args) => {
        captured = args;
      },
      sessionMessages: [{ role: "assistant", content: "ok" }],
    });
    const { historyManager } = createHistoryManagerMock();

    await processChatMessage(createChatMessage(), historyManager, mercureConfig, runtime, logger);

    expect(captured).toMatchObject({
      bootstrapContextMode: "lightweight",
      systemPromptMode: "minimal",
    });
    expect(captured).not.toHaveProperty("toolsAllow");
    expect(captured?.extraSystemPrompt).toContain("已知事实、分析推断、处置建议");
    expect(snapshotMocks.prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        history: expect.objectContaining({ id: 1, sessionId: SESSION_ID, userId: USER_ID }),
        request: expect.any(String),
        agentId: "rabbitmq-42",
      }),
    );
  });

  it("does not start a turn when preparing its history snapshot fails", async () => {
    snapshotMocks.prepare.mockRejectedValueOnce(new Error("snapshot unavailable"));
    const onRun = vi.fn();
    const runtime = createRuntimeMock({ workspaceDir, onRun });
    const { historyManager } = createHistoryManagerMock();

    await processChatMessage(createChatMessage(), historyManager, mercureConfig, runtime, logger);

    expect(onRun).not.toHaveBeenCalled();
  });

  it("waits for the complete snapshot before starting the next turn", async () => {
    const order: string[] = [];
    snapshotMocks.prepare.mockImplementationOnce(async () => {
      await Promise.resolve();
      order.push("snapshot");
      return { sessionFile: "snapshot.jsonl" };
    });
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {
        order.push("run");
      },
    });
    const { historyManager } = createHistoryManagerMock();

    await processChatMessage(createChatMessage(), historyManager, mercureConfig, runtime, logger);

    expect(order).toEqual(["snapshot", "run"]);
  });

  it("aborts the active OpenClaw run when the chat turn is cancelled", async () => {
    const controller = new AbortController();
    const aborted: string[] = [];
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onWait: () => controller.abort(),
      sessionMessages: [{ role: "assistant", content: "should not be returned" }],
    });
    const { historyManager, updateResponse } = createHistoryManagerMock();

    const result = await processChatMessage(
      createChatMessage(),
      historyManager,
      mercureConfig,
      runtime,
      logger,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        abortSignal: controller.signal,
        abortRun: (sessionKey) => {
          aborted.push(sessionKey);
          return true;
        },
      },
    );

    expect(aborted).toEqual([SESSION_KEY]);
    expect(updateResponse).toHaveBeenCalledWith(
      1,
      "输出已暂停。",
      { userId: USER_ID, logger },
      "cancelled",
    );
    expect(result).toBe("输出已暂停。");
  });

  it("freezes output immediately and never commits a cancelled execution's late completion", async () => {
    const controller = new AbortController();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let waiting!: () => void;
    const started = new Promise<void>((resolve) => {
      waiting = resolve;
    });
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onWait: async (listener) => {
        waiting();
        await blocked;
        listener?.({
          runId: "r1",
          seq: 1,
          stream: "assistant",
          ts: Date.now(),
          data: { delta: "late answer" },
        });
      },
      sessionMessages: [{ role: "assistant", content: "late answer" }],
    });
    const { historyManager, updateResponse } = createHistoryManagerMock();
    const result = processChatMessage(
      createChatMessage(),
      historyManager,
      mercureConfig,
      runtime,
      logger,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { abortSignal: controller.signal, abortRun: () => false },
    );
    await started;
    controller.abort();
    try {
      await vi.waitFor(() =>
        expect(terminalEvents()).toContainEqual(
          expect.objectContaining({ type: "done", historyId: 1 }),
        ),
      );
      expect(updateResponse).not.toHaveBeenCalled();
    } finally {
      release();
    }
    await result;
    expect(snapshotMocks.commit).not.toHaveBeenCalled();
    expect(JSON.stringify(updateResponse.mock.calls)).not.toContain("late answer");
  });

  it.each([false, true])(
    "isolates task routing while retaining skill and attachment context (attachments=%s)",
    async (hasAttachment) => {
      const task = "分析这段内容";
      const context = "请生成舆情速报，生成 Word 报告和网页，查询舆情数据";
      const message = `<enterprise-default-skill>${context}</enterprise-default-skill>\n<user-task>${task}${hasAttachment ? `\n\n以下是用户提供的附件内容，请结合附件作答：\n\n【附件 1：example.md】\n${context}` : ""}</user-task>`;
      let captured: SubagentRunParams | undefined;
      const runtime = createRuntimeMock({
        workspaceDir,
        onRun: () => {},
        onRunArgs: (args) => {
          captured = args;
        },
        sessionMessages: [{ role: "assistant", content: "ok" }],
      });
      const { historyManager } = createHistoryManagerMock();
      const getTopicIdsByUser = vi.fn();
      const topicResolver = { getTopicIdsByUser } as unknown as TopicResolver;
      await processChatMessage(
        { ...createChatMessage(), message, hasAttachment },
        historyManager,
        mercureConfig,
        runtime,
        logger,
        undefined,
        topicResolver,
      );
      expect(captured?.message).toContain(message);
      expect(captured?.message).not.toMatch(
        /\[suheng-(?:workspace|word|design)\]|\[auto-selected-skill\]|本轮是报告撰写请求/,
      );
      expect(captured?.skillFilter).toBeUndefined();
      expect(getTopicIdsByUser).not.toHaveBeenCalled();
      const audit = vi
        .mocked(logger.info)
        .mock.calls.map(([line]) => line)
        .filter((line) => line.startsWith("[CHAT_INTENT]"));
      expect(audit.length).toBeGreaterThanOrEqual(7);
      expect(audit.join("\n")).toContain('"source":"enterprise-envelope"');
      expect(audit.join("\n")).not.toContain(context);
    },
  );

  it.each([
    ["请生成 Word", "workspace", "word-format", "[suheng-word]"],
    ["请制作网页", "design", "visual-creation-target", "[suheng-design]"],
    ["请生成舆情速报", "builtin-skill", "ai-public-opinion-brief", "[auto-selected-skill]"],
    ["请写一份研判报告", "attachment-report", "report-noun", "本轮是报告撰写请求"],
  ])(
    "routes the original request %s and records its reason",
    async (task, rule, reason, directive) => {
      let captured: SubagentRunParams | undefined;
      const runtime = createRuntimeMock({
        workspaceDir,
        onRun: () => {},
        onRunArgs: (args) => {
          captured = args;
        },
        sessionMessages: [{ role: "assistant", content: "ok" }],
      });
      const { historyManager } = createHistoryManagerMock();
      const message = `<enterprise-default-skill>仅供执行的规则</enterprise-default-skill>\n<user-task>${task}\n\n以下是用户提供的附件内容，请结合附件作答：\n\n【附件 1：example.md】\n证据原文</user-task>`;
      await processChatMessage(
        { ...createChatMessage(), message, hasAttachment: true },
        historyManager,
        mercureConfig,
        runtime,
        logger,
      );
      expect(captured?.message).toContain(message);
      expect(captured?.message).toContain(directive);
      expect(
        vi
          .mocked(logger.info)
          .mock.calls.some(
            ([line]) =>
              line.startsWith("[CHAT_INTENT]") &&
              line.includes(`"rule":"${rule}","matched":true,"reason":"${reason}"`),
          ),
      ).toBe(true);
    },
  );

  it("exposes autonomous video evidence fallbacks for a link judgment turn", async () => {
    let captured: SubagentRunParams | undefined;
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onRunArgs: (args) => {
        captured = args;
      },
      sessionMessages: [{ role: "assistant", content: "ok" }],
    });
    const { historyManager } = createHistoryManagerMock();

    await processChatMessage(
      {
        ...createChatMessage(),
        message: "请夙衡研判这个链接：https://weibo.com/tv/show/1034:123456",
      },
      historyManager,
      mercureConfig,
      runtime,
      logger,
    );

    expect(captured).not.toHaveProperty("toolsAllow");
    expect(captured?.extraSystemPrompt).toContain("video_link_parse");
  });

  it("routes the dead-link skill-card prompt to the dedicated batch tools", async () => {
    let captured: SubagentRunParams | undefined;
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onRunArgs: (args) => {
        captured = args;
      },
      sessionMessages: [{ role: "assistant", content: "ok" }],
    });
    const { historyManager } = createHistoryManagerMock();

    await processChatMessage(
      {
        ...createChatMessage(),
        message:
          "请批量检测以下链接是否失效。\n任务名：晚间巡检\n链接（每行一个）：\nhttps://example.com/a\nhttps://example.com/b",
      },
      historyManager,
      mercureConfig,
      runtime,
      logger,
    );

    expect(captured).not.toHaveProperty("toolsAllow");
    expect(captured?.extraSystemPrompt).toContain("不要用 web_fetch 逐条代替");
  });

  it("keeps full skill instructions without narrowing the runtime tools for a bundled skill", async () => {
    let captured: SubagentRunParams | undefined;
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onRunArgs: (args) => {
        captured = args;
      },
      sessionMessages: [{ role: "assistant", content: "ok" }],
    });
    const { historyManager } = createHistoryManagerMock();

    await processChatMessage(
      {
        ...createChatMessage(),
        message: "请生成正式政务舆情分析报告",
        builtinSkillName: "gov-public-opinion-analysis-agent",
      },
      historyManager,
      mercureConfig,
      runtime,
      logger,
    );

    expect(captured).toMatchObject({
      bootstrapContextMode: "lightweight",
      systemPromptMode: "full",
      skillFilter: ["gov-public-opinion-analysis-agent"],
    });
    expect(captured).not.toHaveProperty("toolsAllow");
  });

  it("forwards only assistant deltas matching this run's sessionKey", async () => {
    // Regression: the listener used to forward EVERY assistant delta in the
    // gateway process; concurrent runs (report subagent, other sessions)
    // leaked into this user's stream as a second "typing" bubble.
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: (listener) => {
        listener?.({
          runId: "r1",
          seq: 1,
          stream: "assistant",
          ts: 1,
          sessionKey: SESSION_KEY,
          data: { delta: "hello" },
        });
        // Concurrent report subagent for another user — must be dropped.
        listener?.({
          runId: "r2",
          seq: 1,
          stream: "assistant",
          ts: 2,
          sessionKey: "agent:rabbitmq-99:report-gen:99:1700000000000",
          data: { delta: "LEAK" },
        });
        // Event without sessionKey — must be dropped.
        listener?.({
          runId: "r3",
          seq: 1,
          stream: "assistant",
          ts: 3,
          data: { delta: "NOKEY" },
        });
        // Non-assistant stream — must be dropped.
        listener?.({
          runId: "r1",
          seq: 2,
          stream: "tool",
          ts: 4,
          sessionKey: SESSION_KEY,
          data: { delta: "TOOL" },
        });
      },
    });
    const { historyManager, updateResponse } = createHistoryManagerMock();

    const result = await processChatMessage(
      createChatMessage(),
      historyManager,
      mercureConfig,
      runtime,
      logger,
    );

    expect(result).toBe("hello");
    expect(result).not.toContain("LEAK");
    expect(updateResponse).toHaveBeenCalledWith(1, "hello", { userId: USER_ID, logger });
  });

  it("tags every chat Mercure push with the originating historyId", async () => {
    // Regression: text/done events carried no turn identifier, so a stale SSE
    // subscription on the shared per-user topic rendered the next turn's
    // chunks into an old chat bubble ("output before the question").
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: (listener) => {
        listener?.({
          runId: "r1",
          seq: 1,
          stream: "assistant",
          ts: 1,
          sessionKey: SESSION_KEY,
          data: { delta: "hello" },
        });
      },
    });
    const { historyManager } = createHistoryManagerMock();

    await processChatMessage(createChatMessage(), historyManager, mercureConfig, runtime, logger);

    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
    const payloads = fetchMock.mock.calls.map((call) => {
      // The pusher always sends a URL-encoded string body.
      const init = call[1] as { body?: string };
      const params = new URLSearchParams(init.body ?? "");
      return JSON.parse(params.get("data") ?? "{}") as Record<string, unknown>;
    });

    const textEvents = payloads.filter((p) => p.type === "text");
    const doneEvents = payloads.filter((p) => p.type === "done");
    expect(textEvents.length).toBeGreaterThan(0);
    expect(doneEvents).toHaveLength(1);
    for (const evt of [...textEvents, ...doneEvents]) {
      expect(evt.historyId).toBe(1);
    }
  });

  it("pushes sanitized progress events for tool starts, never leaking args", async () => {
    // While the agent runs tools (DB queries) it emits no assistant deltas;
    // the frontend used to see nothing for the whole tool phase. Tool starts
    // must surface as `progress` events carrying only a generic label.
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: (listener) => {
        listener?.({
          runId: "r1",
          seq: 1,
          stream: "tool",
          ts: 1,
          sessionKey: SESSION_KEY,
          data: {
            phase: "start",
            name: "exec",
            toolCallId: "t1",
            args: { command: "mysql -uroot -pSECRET -e 'SELECT 1'" },
          },
        });
        // Tool event from a foreign session — must be dropped.
        listener?.({
          runId: "r2",
          seq: 1,
          stream: "tool",
          ts: 2,
          sessionKey: "agent:rabbitmq-99:rabbitmq:99:other",
          data: { phase: "start", name: "exec", toolCallId: "t2" },
        });
        listener?.({
          runId: "r1",
          seq: 2,
          stream: "assistant",
          ts: 3,
          sessionKey: SESSION_KEY,
          data: { delta: "answer" },
        });
      },
    });
    const { historyManager } = createHistoryManagerMock();

    await processChatMessage(createChatMessage(), historyManager, mercureConfig, runtime, logger);

    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
    const payloads = fetchMock.mock.calls.map((call) => {
      const init = call[1] as { body?: string };
      const params = new URLSearchParams(init.body ?? "");
      return JSON.parse(params.get("data") ?? "{}") as Record<string, unknown>;
    });

    // Progress now includes an immediate "理解问题" ack pushed at run start,
    // followed by the sanitized tool-activity line. Assert the tool line is
    // present and correctly tagged rather than pinning the exact count.
    const progressEvents = payloads.filter((p) => p.type === "progress");
    const toolProgress = progressEvents.find((p) => p.content === "正在查询分析数据（第 1 步）…");
    expect(toolProgress).toBeDefined();
    expect(toolProgress?.historyId).toBe(1);
    for (const evt of payloads) {
      expect(JSON.stringify(evt)).not.toContain("SECRET");
      expect(JSON.stringify(evt)).not.toContain("SELECT");
    }
  });

  it("persists running steps before completion so a reload can restore them", async () => {
    const { historyManager, updateMetadata } = createHistoryManagerMock();
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onWait: async (listener) => {
        listener?.({
          runId: "r1",
          seq: 1,
          stream: "tool",
          ts: 1,
          data: { phase: "start", name: "exec", toolCallId: "t1" },
        });
        await vi.waitFor(() => {
          expect(updateMetadata).toHaveBeenCalledWith(
            1,
            {
              steps: expect.arrayContaining([
                expect.objectContaining({ status: "running", label: "正在查询分析数据" }),
              ]),
            },
            { userId: USER_ID, logger },
          );
        });
      },
    });
    await processChatMessage(createChatMessage(), historyManager, mercureConfig, runtime, logger);
  });

  it("serializes snapshots and saves the terminal state after a failed live write", async () => {
    const { historyManager, updateMetadata } = createHistoryManagerMock();
    let releaseWrite: (() => void) | undefined;
    updateMetadata.mockRejectedValueOnce(new Error("temporary database failure"));
    updateMetadata.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseWrite = resolve;
        }),
    );
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onWait: async (listener) => {
        listener?.({
          runId: "r1",
          seq: 1,
          stream: "tool",
          ts: 1,
          data: { phase: "start", name: "exec", toolCallId: "t1" },
        });
        await vi.waitFor(() => expect(releaseWrite).toBeTypeOf("function"));
        listener?.({
          runId: "r1",
          seq: 2,
          stream: "tool",
          ts: 2,
          data: { phase: "end", name: "exec", toolCallId: "t1" },
        });
        await Promise.resolve();
        expect(updateMetadata).toHaveBeenCalledTimes(2);
        releaseWrite?.();
      },
    });
    await processChatMessage(createChatMessage(), historyManager, mercureConfig, runtime, logger);
    const [, metadata] = updateMetadata.mock.calls.findLast(([, patch]) =>
      Array.isArray(patch.steps),
    ) as unknown as [number, { steps: Array<{ status: string }> }];
    expect(metadata.steps.every((step) => step.status !== "running")).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Persisting running steps failed"),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('historyId=1 userId="42" code=UNKNOWN attempts=1'),
    );
  });

  it("recovers a metadata write without running the agent or its tool action again", async () => {
    const { historyManager, updateMetadata } = createHistoryManagerMock();
    const write = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error("private connection details"), { code: "ECONNRESET" }),
      )
      .mockResolvedValue(undefined);
    updateMetadata.mockImplementationOnce((historyId, _patch, context) =>
      retryHistoryMetadataWrite(write, {
        ...context,
        historyId,
        signal: new AbortController().signal,
      }),
    );
    const run = vi.fn();
    const toolAction = vi.fn();
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: run,
      onWait: (listener) => {
        toolAction();
        listener?.({
          runId: "r1",
          seq: 1,
          stream: "tool",
          ts: 1,
          data: { phase: "start", name: "exec", toolCallId: "once" },
        });
        listener?.({
          runId: "r1",
          seq: 2,
          stream: "tool",
          ts: 2,
          data: { phase: "end", name: "exec", toolCallId: "once" },
        });
      },
      sessionMessages: [{ role: "assistant", content: "done" }],
    });
    expect(
      await processChatMessage(createChatMessage(), historyManager, mercureConfig, runtime, logger),
    ).toBe("done");
    expect(run).toHaveBeenCalledTimes(1);
    expect(toolAction).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(2);
    expect(vi.mocked(logger.warn).mock.calls.flat().join(" ")).not.toContain(
      "private connection details",
    );
    const last = updateMetadata.mock.calls.findLast(([, patch]) => Array.isArray(patch.steps))?.[1]
      .steps as Array<{ status: string }>;
    expect(last.every((step) => step.status !== "running")).toBe(true);
  });

  it("finalizes a still-running tool step before persisting the history timeline", async () => {
    // A tool `start` whose matching `end` never arrives leaves the step
    // "running". The live panel finalizes such stragglers on the stream's
    // `done`, but history replay has no `done` — so the PERSISTED timeline must
    // coerce them to a terminal status, or the reopened "工作过程" panel shows a
    // step spinning forever.
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: (listener) => {
        listener?.({
          runId: "r1",
          seq: 1,
          stream: "tool",
          ts: 1,
          sessionKey: SESSION_KEY,
          data: { phase: "start", name: "exec", toolCallId: "t1" },
        });
        // No matching `end` for t1 (tool crashed / event lost / synthetic id).
        listener?.({
          runId: "r1",
          seq: 2,
          stream: "assistant",
          ts: 2,
          sessionKey: SESSION_KEY,
          data: { delta: "done" },
        });
      },
    });
    const { historyManager, updateMetadata } = createHistoryManagerMock();

    await processChatMessage(createChatMessage(), historyManager, mercureConfig, runtime, logger);

    expect(updateMetadata).toHaveBeenCalled();
    const [historyId, metadata] = updateMetadata.mock.calls.findLast(([, patch]) =>
      Array.isArray(patch.steps),
    ) as unknown as [number, { steps: Array<{ label: string; status: string }> }];
    expect(historyId).toBe(1);
    const steps = metadata.steps;
    // The unfinished tool step is present in the saved timeline…
    expect(steps.some((s) => s.label === "正在查询分析数据")).toBe(true);
    // …and NOTHING is left "running" — every step has a terminal status.
    expect(steps.every((s) => s.status !== "running")).toBe(true);
  });

  it("scopes events by runId when the runtime omits sessionKey (non-webchat run)", async () => {
    // Regression: a non-webchat subagent run never surfaces to the control UI,
    // so emitAgentEvent stamps sessionKey=undefined on every event. Scoping must
    // fall back to runId — otherwise ALL tool/assistant events drop and the
    // "工作过程" timeline shows only the directly-pushed init step while the reply
    // is recovered only from session messages. These events carry NO sessionKey
    // and fire during waitForRun (after run() returned and runId was captured).
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onWait: (listener) => {
        listener?.({
          runId: "r1",
          seq: 1,
          stream: "tool",
          ts: 1,
          data: { phase: "start", name: "exec", toolCallId: "t1" },
        });
        listener?.({
          runId: "r1",
          seq: 2,
          stream: "tool",
          ts: 2,
          data: {
            phase: "end",
            name: "exec",
            toolCallId: "t1",
            status: "completed",
            startedAt: 1,
            endedAt: 5,
          },
        });
        // Foreign run, also without sessionKey — must still drop (runId differs).
        listener?.({
          runId: "r2",
          seq: 1,
          stream: "tool",
          ts: 3,
          data: { phase: "start", name: "exec", toolCallId: "t2" },
        });
        listener?.({
          runId: "r1",
          seq: 3,
          stream: "assistant",
          ts: 4,
          data: { delta: "answer" },
        });
      },
    });
    const { historyManager } = createHistoryManagerMock();

    await processChatMessage(createChatMessage(), historyManager, mercureConfig, runtime, logger);

    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
    const payloads = fetchMock.mock.calls.map((call) => {
      const init = call[1] as { body?: string };
      const params = new URLSearchParams(init.body ?? "");
      return JSON.parse(params.get("data") ?? "{}") as Record<string, unknown>;
    });

    // Our run's tool surfaced as start+end `step` events for the timeline...
    const stepEvents = payloads.filter((p) => p.type === "step");
    expect(stepEvents.some((p) => p.stepId === "t1" && p.phase === "start")).toBe(true);
    expect(stepEvents.some((p) => p.stepId === "t1" && p.phase === "end")).toBe(true);
    // ...and the sanitized progress line was pushed too.
    const progressEvents = payloads.filter((p) => p.type === "progress");
    expect(progressEvents.some((p) => p.content === "正在查询分析数据（第 1 步）…")).toBe(true);
    // The foreign run's tool (t2) must not leak into this turn's timeline.
    expect(stepEvents.some((p) => p.stepId === "t2")).toBe(false);
  });

  it.each(["assistant", "tool"] as const)(
    "keeps reasoning private when %s output ends the think step",
    async (nextStream) => {
      const privateReasoning =
        "I need to inspect workspace/memory/notes.md before answering. 内部推理。";
      const runtime = createRuntimeMock({
        workspaceDir,
        onRun: () => {},
        onWait: (listener) => {
          listener?.({
            runId: "r1",
            seq: 1,
            stream: "thinking",
            ts: 1,
            data: { text: privateReasoning, delta: privateReasoning },
          });
          if (nextStream === "tool") {
            listener?.({
              runId: "r1",
              seq: 2,
              stream: "tool",
              ts: 2,
              data: { phase: "start", name: "feed_query", toolCallId: "language-tool" },
            });
          }
          listener?.({
            runId: "r1",
            seq: 3,
            stream: "assistant",
            ts: 3,
            data: { delta: "答复" },
          });
        },
      });
      const { historyManager, updateMetadata, updateResponse } = createHistoryManagerMock();

      await processChatMessage(createChatMessage(), historyManager, mercureConfig, runtime, logger);

      const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
      const payloads = fetchMock.mock.calls.map((call) => {
        const init = call[1] as { body?: string };
        const params = new URLSearchParams(init.body ?? "");
        return JSON.parse(params.get("data") ?? "{}") as Record<string, unknown>;
      });

      const thinkEnd = payloads.find(
        (p) => p.type === "step" && p.stepId === "think" && p.phase === "end",
      );
      expect(thinkEnd).toMatchObject({ label: "正在思考分析", status: "completed" });
      expect(thinkEnd).not.toHaveProperty("detail");
      expect(payloads).toContainEqual(expect.objectContaining({ type: "text", content: "答复" }));
      expect(JSON.stringify(payloads)).not.toContain("I need to inspect");
      expect(JSON.stringify(updateMetadata.mock.calls)).not.toContain("I need to inspect");
      expect(JSON.stringify(updateResponse.mock.calls)).not.toContain("I need to inspect");
      expect(updateMetadata).toHaveBeenCalledWith(
        1,
        expect.objectContaining({
          steps: expect.arrayContaining([
            expect.objectContaining({ label: "正在思考分析", status: "completed" }),
          ]),
        }),
        expect.anything(),
      );
    },
  );

  it("prefers the latest assistant session message as the canonical response", async () => {
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: (listener) => {
        listener?.({
          runId: "r1",
          seq: 1,
          stream: "assistant",
          ts: 1,
          sessionKey: SESSION_KEY,
          data: { delta: "partial stream" },
        });
      },
      sessionMessages: [
        { role: "user", content: "hi there" },
        { role: "assistant", content: "full canonical answer" },
      ],
    });
    const { historyManager, updateResponse } = createHistoryManagerMock();

    const result = await processChatMessage(
      createChatMessage(),
      historyManager,
      mercureConfig,
      runtime,
      logger,
    );

    expect(result).toBe("full canonical answer");
    expect(updateResponse).toHaveBeenCalledWith(1, "full canonical answer", {
      userId: USER_ID,
      logger,
    });
  });

  it("persists Chinese prose with paired full-width quotation marks", async () => {
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      sessionMessages: [
        {
          role: "assistant",
          content: '弱势群体叙事自带燃点，"残疾夫妻""脑瘫女孩住桥洞两年"。',
        },
      ],
    });
    const { historyManager, updateResponse } = createHistoryManagerMock();

    const result = await processChatMessage(
      createChatMessage(),
      historyManager,
      mercureConfig,
      runtime,
      logger,
    );

    const expected = "弱势群体叙事自带燃点，“残疾夫妻”“脑瘫女孩住桥洞两年”。";
    expect(result).toBe(expected);
    expect(updateResponse).toHaveBeenCalledWith(1, expected, { userId: USER_ID, logger });
  });

  it("extracts text from array-form (block) assistant content without throwing", async () => {
    // Regression: tool-using sessions return content as content blocks, not a
    // string. The pipeline used to assign the raw array to fullResponse, which
    // crashed once the output sanitizer called .replace ("text.replace is not a
    // function"). It must extract the text and persist the string.
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      sessionMessages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: [{ type: "text", text: "块状内容答案" }] },
      ],
    });
    const { historyManager, updateResponse } = createHistoryManagerMock();

    const result = await processChatMessage(
      createChatMessage(),
      historyManager,
      mercureConfig,
      runtime,
      logger,
    );

    expect(result).toBe("块状内容答案");
    expect(updateResponse).toHaveBeenCalledWith(1, "块状内容答案", { userId: USER_ID, logger });
  });

  it.each(["排查昨天的高风险舆情", "今天莱州一中的舆情情况如何？"])(
    "injects candidates without a selected project for %s",
    async (message) => {
      // Regression: the chat path used to pass only [userId:...], forcing the
      // agent to guess project ownership from the DB (it once reused a stale
      // hardcoded topic-id list). entity_auth is the source of truth.
      let capturedMessage = "";
      const runtime = createRuntimeMock({
        workspaceDir,
        onRun: () => {},
        onRunArgs: (args) => {
          capturedMessage = args.message;
        },
        sessionMessages: [{ role: "assistant", content: "ok" }],
      });
      const { historyManager } = createHistoryManagerMock();
      const topicResolver = {
        getTopicIdsByUser: async (uid: string) => {
          expect(uid).toBe(USER_ID);
          return {
            topicId: 585,
            useSlaveTopic: true,
            masterId: 270,
            topicName: "广本监测专项",
            topics: [
              { topicId: 585, useSlaveTopic: true, masterId: 270, topicName: "广本监测专项" },
            ],
          };
        },
      } as unknown as TopicResolver;

      await processChatMessage(
        { ...createChatMessage(), message },
        historyManager,
        mercureConfig,
        runtime,
        logger,
        undefined,
        topicResolver,
      );

      expect(capturedMessage).toContain(
        '[authorizedTopics:[{"topicId":585,"topicName":"广本监测专项"}]]',
      );
      expect(capturedMessage).toContain("授权项目是候选，不是当前查询项目");
      expect(capturedMessage).toContain("[defaultTopicId:585]");
      expect(capturedMessage).toContain("自动选用唯一授权项目并传topicId，无需询问用户");
      expect(capturedMessage).toContain("明确指定的项目未匹配时禁止回退到唯一项目");
      expect(capturedMessage).not.toContain("[topicId:");
      expect(capturedMessage).toContain(message);
    },
  );

  it.each([
    "hi there",
    "帮我写一封活动邀请邮件",
    "把这份 Excel 做成图表",
    "分析一下这份合同的风险",
    "把这句话改得别那么负面",
    "总结一下我这周的项目工作",
    "舆情是什么意思？",
    "帮我写一份舆情管理培训大纲",
  ])(
    "does not resolve or inject the default monitoring topic for unrelated work: %s",
    async (message) => {
      let capturedMessage = "";
      const runtime = createRuntimeMock({
        workspaceDir,
        onRun: () => {},
        onRunArgs: (args) => {
          capturedMessage = args.message;
        },
        sessionMessages: [{ role: "assistant", content: "ok" }],
      });
      const { historyManager } = createHistoryManagerMock();
      const getTopicIdsByUser = vi.fn(async () => ({
        topicId: 89,
        useSlaveTopic: false,
        masterId: 89,
        topicName: "华泰联合证券舆情监测",
        topics: [
          {
            topicId: 89,
            useSlaveTopic: false,
            masterId: 89,
            topicName: "华泰联合证券舆情监测",
          },
        ],
      }));
      const topicResolver = { getTopicIdsByUser } as unknown as TopicResolver;

      await processChatMessage(
        { ...createChatMessage(), message },
        historyManager,
        mercureConfig,
        runtime,
        logger,
        undefined,
        topicResolver,
      );

      expect(getTopicIdsByUser).not.toHaveBeenCalled();
      expect(withoutCitation(capturedMessage)).toBe(`[userId:${USER_ID}] ${message}`);
      expect(capturedMessage).not.toContain("华泰联合");
    },
  );

  it.each(["机构违规研判及举报", "通用违规研判和举报函"])(
    "omits enterprise topic context for %s",
    async (capabilityName) => {
      let capturedMessage = "";
      const runtime = createRuntimeMock({
        workspaceDir,
        onRun: () => {},
        onRunArgs: (args) => {
          capturedMessage = args.message;
        },
        sessionMessages: [{ role: "assistant", content: "ok" }],
      });
      const { historyManager } = createHistoryManagerMock();
      const topicResolver = {
        getTopicIdsByUser: async () => ({
          topicId: 89,
          useSlaveTopic: false,
          masterId: 89,
          topicName: "华泰联合证券舆情监测",
          topics: [
            {
              topicId: 89,
              useSlaveTopic: false,
              masterId: 89,
              topicName: "华泰联合证券舆情监测",
            },
          ],
        }),
      } as unknown as TopicResolver;
      const message = `请使用“${capabilityName}”能力，对以下网络内容逐项研判：https://example.com/a`;

      await processChatMessage(
        { ...createChatMessage(), message },
        historyManager,
        mercureConfig,
        runtime,
        logger,
        undefined,
        topicResolver,
      );

      expect(withoutCitation(capturedMessage)).toBe(`[userId:${USER_ID}] ${message}`);
      expect(capturedMessage).not.toContain("华泰联合证券");
    },
  );

  it("lists every owned topic when the user has more than one", async () => {
    let capturedMessage = "";
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onRunArgs: (args) => {
        capturedMessage = args.message;
      },
      sessionMessages: [{ role: "assistant", content: "ok" }],
    });
    const { historyManager } = createHistoryManagerMock();
    const topicResolver = {
      getTopicIdsByUser: async () => ({
        topicId: 585,
        useSlaveTopic: false,
        masterId: 585,
        topicName: "专题E",
        topics: [
          { topicId: 116, useSlaveTopic: false, masterId: 116, topicName: "专题A" },
          { topicId: 357, useSlaveTopic: false, masterId: 357, topicName: null },
          { topicId: 585, useSlaveTopic: false, masterId: 585, topicName: "专题E" },
        ],
      }),
    } as unknown as TopicResolver;

    const message = "查一下监测项目最近的舆情动态";
    await processChatMessage(
      { ...createChatMessage(), message },
      historyManager,
      mercureConfig,
      runtime,
      logger,
      undefined,
      topicResolver,
    );

    expect(capturedMessage).toContain(
      '[authorizedTopics:[{"topicId":116,"topicName":"专题A"},{"topicId":357,"topicName":null},{"topicId":585,"topicName":"专题E"}]]',
    );
    expect(capturedMessage).not.toContain("[topicId:");
    expect(capturedMessage).not.toContain("[defaultTopicId:");
  });

  it.each([3, 51])(
    "keeps assembled candidate context stable across turns with %i projects",
    async (count) => {
      const prompts: string[] = [];
      const runtime = createRuntimeMock({
        workspaceDir,
        onRun: () => {},
        onRunArgs: (args) => {
          prompts.push(args.message);
        },
        sessionMessages: [{ role: "assistant", content: "ok" }],
      });
      const { historyManager } = createHistoryManagerMock();
      const topics = Array.from({ length: count }, (_, index) => ({
        topicId: index + 1,
        topicName: `项目${index + 1}`,
        useSlaveTopic: false,
        masterId: index + 1,
      }));
      const topicResolver = {
        getTopicIdsByUser: async () => ({ ...topics[0], topics }),
      } as unknown as TopicResolver;
      const message = "查询舆情数据";
      for (let turn = 0; turn < 2; turn++) {
        await processChatMessage(
          { ...createChatMessage(), message },
          historyManager,
          mercureConfig,
          runtime,
          logger,
          undefined,
          topicResolver,
        );
        topics.reverse();
      }
      // Test the actual request assembly, not just a local sorting helper.
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toBe(prompts[0]);
      expect(prompts[0]).not.toContain("[topicId:");
      if (count > 50) {
        expect(prompts[0]).toContain("use feed_query mode=topics with topicName");
        expect(prompts[0]).not.toContain('"项目1"');
      } else {
        expect(prompts[0]).toContain('[authorizedTopics:[{"topicId":1,');
      }
    },
  );

  it("escapes quotes and brackets in topicName via JSON.stringify", async () => {
    let capturedMessage = "";
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onRunArgs: (args) => {
        capturedMessage = args.message;
      },
      sessionMessages: [{ role: "assistant", content: "ok" }],
    });
    const { historyManager } = createHistoryManagerMock();
    const topicResolver = {
      getTopicIdsByUser: async () => ({
        topicId: 585,
        useSlaveTopic: true,
        masterId: 270,
        topicName: '专项[A] "测试"',
        topics: [{ topicId: 585, useSlaveTopic: true, masterId: 270, topicName: '专项[A] "测试"' }],
      }),
    } as unknown as TopicResolver;

    const message = "查询舆情数据";
    await processChatMessage(
      { ...createChatMessage(), message },
      historyManager,
      mercureConfig,
      runtime,
      logger,
      undefined,
      topicResolver,
    );

    expect(capturedMessage).toContain(
      `[authorizedTopics:${JSON.stringify([{ topicId: 585, topicName: '专项[A] "测试"' }])}]`,
    );
  });

  it("preserves unknown project titles without inventing a name", async () => {
    let capturedMessage = "";
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onRunArgs: (args) => {
        capturedMessage = args.message;
      },
      sessionMessages: [{ role: "assistant", content: "ok" }],
    });
    const { historyManager } = createHistoryManagerMock();
    const topicResolver = {
      getTopicIdsByUser: async () => ({
        topicId: 585,
        useSlaveTopic: true,
        masterId: 270,
        topicName: null,
        topics: [{ topicId: 585, useSlaveTopic: true, masterId: 270, topicName: null }],
      }),
    } as unknown as TopicResolver;

    const message = "这周负面舆情有多少条";
    await processChatMessage(
      { ...createChatMessage(), message },
      historyManager,
      mercureConfig,
      runtime,
      logger,
      undefined,
      topicResolver,
    );

    expect(capturedMessage).toContain('[authorizedTopics:[{"topicId":585,"topicName":null}]]');
  });

  it("falls back to the plain userId prefix when topic resolution fails", async () => {
    let capturedMessage = "";
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onRunArgs: (args) => {
        capturedMessage = args.message;
      },
      sessionMessages: [{ role: "assistant", content: "ok" }],
    });
    const { historyManager } = createHistoryManagerMock();
    const topicResolver = {
      getTopicIdsByUser: async () => {
        throw new Error("db down");
      },
    } as unknown as TopicResolver;

    const result = await processChatMessage(
      createChatMessage(),
      historyManager,
      mercureConfig,
      runtime,
      logger,
      undefined,
      topicResolver,
    );

    expect(result).toBe("ok");
    expect(withoutCitation(capturedMessage)).toBe(`[userId:${USER_ID}] hi there`);
  });

  it("omits topic context when the user has no topic mapping", async () => {
    let capturedMessage = "";
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onRunArgs: (args) => {
        capturedMessage = args.message;
      },
      sessionMessages: [{ role: "assistant", content: "ok" }],
    });
    const { historyManager } = createHistoryManagerMock();
    const topicResolver = {
      getTopicIdsByUser: async () => ({
        topicId: null,
        useSlaveTopic: false,
        masterId: 0,
        topicName: null,
        topics: [],
      }),
    } as unknown as TopicResolver;

    await processChatMessage(
      createChatMessage(),
      historyManager,
      mercureConfig,
      runtime,
      logger,
      undefined,
      topicResolver,
    );

    expect(withoutCitation(capturedMessage)).toBe(`[userId:${USER_ID}] hi there`);
  });

  it("greets the user then enqueues the report when a template is selected", async () => {
    // Selecting a report_template ALWAYS produces a report, but the user is first
    // greeted by a streamed conversational reply (the chat subagent runs), and
    // the report is enqueued afterwards with the template's own period + id.
    const createReportTask = vi.fn(async (_args: Record<string, unknown>) => 123);
    const downloadManager = { createReportTask } as unknown as DownloadManager;
    const resolve = vi.fn(async () => ({
      id: 7,
      period: "周报" as const,
      name: "我的周报",
      content: "# 舆情专报模板\n## 概述\n{summary}",
      description: "客户定制模板",
    }));
    const templateLookup = { resolve } as unknown as ReportTemplateLookup;

    let ranSubagent = false;
    let capturedMessage = "";
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {
        ranSubagent = true;
      },
      onRunArgs: (args) => {
        capturedMessage = args.message;
      },
      sessionMessages: [
        { role: "assistant", content: "好的，我看过这份模板了，这就为您生成周报。" },
      ],
    });
    const { historyManager } = createHistoryManagerMock();
    const topicResolver = {
      getTopicIdsByUser: async () => ({
        topicId: 585,
        useSlaveTopic: false,
        masterId: 585,
        topicName: "专题E",
        topics: [{ topicId: 585, useSlaveTopic: false, masterId: 585, topicName: "专题E" }],
      }),
    } as unknown as TopicResolver;

    const chatMsg: ChatMessage = { ...createChatMessage(), message: "重点关注负面", templateId: 7 };
    const result = await processChatMessage(
      chatMsg,
      historyManager,
      mercureConfig,
      runtime,
      logger,
      downloadManager,
      topicResolver,
      undefined,
      undefined,
      templateLookup,
    );

    expect(resolve).toHaveBeenCalledWith(7, USER_ID, logger);
    // The report is still created, with the template's period/id and resolved topic.
    expect(createReportTask).toHaveBeenCalledTimes(1);
    expect(createReportTask).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: SESSION_ID,
        historyId: 1,
      }),
    );
    const reportCreated = vi
      .mocked(fetch)
      .mock.calls.map(([, init]) =>
        JSON.parse(
          new URLSearchParams(typeof init?.body === "string" ? init.body : "").get("data") ?? "{}",
        ),
      )
      .find((event) => event.type === "report_created");
    expect(reportCreated).toMatchObject({ sessionId: SESSION_ID, historyId: 1, taskId: 123 });
    const taskArg = createReportTask.mock.calls[0][0] as unknown as {
      period: string;
      templateId?: number;
      topicId: number;
      requirement: string;
    };
    expect(taskArg.period).toBe("周报");
    expect(taskArg.templateId).toBe(7);
    expect(taskArg.topicId).toBe(585);
    expect(taskArg.requirement).toBe("重点关注负面");
    // The user is greeted first: the chat subagent ran and its reply is returned.
    expect(ranSubagent).toBe(true);
    expect(result).toBe("好的，我看过这份模板了，这就为您生成周报。");
    // The acknowledgement turn is steered and sees the template body.
    expect(capturedMessage).toContain("acknowledge-and-report");
    expect(capturedMessage).toContain("我的周报");
    expect(capturedMessage).toContain("舆情专报模板");
    expect(capturedMessage).toContain("重点关注负面");
  });

  it("routes the report to the requirement-named topic, not just the primary", async () => {
    // Regression: the report path used only resolution.topicId (the most
    // recently granted topic), so a multi-project user asking for "南方基金"
    // got their default project's report. The requirement name must win within
    // the authorized topic set.
    const createReportTask = vi.fn(async (_args: Record<string, unknown>) => 1);
    const downloadManager = { createReportTask } as unknown as DownloadManager;
    const resolve = vi.fn(async () => ({ id: 4, period: "日报" as const, name: "火灾速报" }));
    const templateLookup = { resolve } as unknown as ReportTemplateLookup;
    const runtime = createRuntimeMock({ workspaceDir, onRun: () => {} });
    const { historyManager } = createHistoryManagerMock();
    const topicResolver = {
      getTopicIdsByUser: async () => ({
        topicId: 89, // primary = most recently granted
        useSlaveTopic: false,
        masterId: 89,
        topicName: "广汽本田",
        topics: [
          { topicId: 89, useSlaveTopic: false, masterId: 89, topicName: "广汽本田" },
          { topicId: 204, useSlaveTopic: false, masterId: 204, topicName: "南方基金" },
        ],
      }),
    } as unknown as TopicResolver;

    const chatMsg: ChatMessage = {
      ...createChatMessage(),
      message: "用这个模板做一个南方基金6月3号到6月8号的报告",
      templateId: 4,
    };
    await processChatMessage(
      chatMsg,
      historyManager,
      mercureConfig,
      runtime,
      logger,
      downloadManager,
      topicResolver,
      undefined,
      undefined,
      templateLookup,
    );

    const taskArg = createReportTask.mock.calls[0][0] as unknown as { topicId: number };
    expect(taskArg.topicId).toBe(204);
  });

  it("bounds cancellation during report classification without launching chat or queuing a report", async () => {
    const controller = new AbortController();
    const abortRun = vi.fn(() => false);
    const runtime = createRuntimeMock({ workspaceDir, onRun: vi.fn() });
    runtime.subagent.waitForRun = vi.fn(async () => {
      controller.abort();
      return new Promise<never>(() => {});
    });
    const cleanup = vi.fn(async () => {});
    runtime.subagent.deleteSession = cleanup;
    const createReportTask = vi.fn();
    const topics = [1, 2].map((topicId) => ({
      topicId,
      topicName: "name" + topicId,
      masterId: topicId,
      useSlaveTopic: false,
    }));
    const claim = vi.fn(async () => true);
    const save = vi.fn(async () => {});
    const track = vi.fn();
    const f = createHistoryManagerMock();
    const result = await processChatMessage(
      { ...createChatMessage(), templateId: 4 },
      f.historyManager,
      mercureConfig,
      runtime,
      logger,
      { createReportTask } as unknown as DownloadManager,
      { getTopicIdsByUser: async () => ({ ...topics[0], topics }) } as unknown as TopicResolver,
      undefined,
      undefined,
      {
        resolve: async () => ({ id: 4, period: "日报", name: "test" }),
      } as unknown as ReportTemplateLookup,
      undefined,
      undefined,
      undefined,
      {
        abortSignal: controller.signal,
        abortRun,
        cancellation: { policy: { timeoutMs: 40, maxRetries: 0 }, claim, save, track },
      },
    );
    expect(result).toBe("输出已暂停。");
    expect(abortRun).toHaveBeenCalledOnce();
    expect(claim).not.toHaveBeenCalled();
    expect(createReportTask).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ cancellationStatus: "cancel_timeout", cancelRunId: "r1" }),
      undefined,
    );
    expect(track).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "r1" }),
      expect.any(Function),
    );
    await track.mock.calls[0][1]();
    expect(cleanup).toHaveBeenCalledOnce();
  }, 3000);
  it("routes the report to the LLM-chosen topic over the substring match", async () => {
    // The requirement text substring-matches 南方基金 (#204), but the LLM
    // classifier resolves intent to 招商证券 (#305). The LLM pick is
    // authoritative when it returns a valid authorized topic; only on an
    // unavailable/unsure model do we fall back to substring matching.
    const createReportTask = vi.fn(async (_args: Record<string, unknown>) => 1);
    const downloadManager = { createReportTask } as unknown as DownloadManager;
    const resolve = vi.fn(async () => ({ id: 4, period: "日报" as const, name: "火灾速报" }));
    const templateLookup = { resolve } as unknown as ReportTemplateLookup;
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      sessionMessages: [{ role: "assistant", content: '好的 {"topicId": 305}' }],
    });
    const { historyManager } = createHistoryManagerMock();
    const topicResolver = {
      getTopicIdsByUser: async () => ({
        topicId: 89,
        useSlaveTopic: false,
        masterId: 89,
        topicName: "广汽本田",
        topics: [
          { topicId: 89, useSlaveTopic: false, masterId: 89, topicName: "广汽本田" },
          { topicId: 204, useSlaveTopic: false, masterId: 204, topicName: "南方基金" },
          { topicId: 305, useSlaveTopic: false, masterId: 305, topicName: "招商证券" },
        ],
      }),
    } as unknown as TopicResolver;

    const chatMsg: ChatMessage = {
      ...createChatMessage(),
      message: "用这个模板做一个南方基金6月的报告",
      templateId: 4,
    };
    await processChatMessage(
      chatMsg,
      historyManager,
      mercureConfig,
      runtime,
      logger,
      downloadManager,
      topicResolver,
      undefined,
      undefined,
      templateLookup,
    );

    const taskArg = createReportTask.mock.calls[0][0] as unknown as { topicId: number };
    expect(taskArg.topicId).toBe(305);
  });

  it("does not alter the subagent message when use_memory is true (default)", async () => {
    // Regression guard: the memory directive must be empty on the default path so
    // recall (and the existing message format) stays intact.
    let capturedMessage = "";
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onRunArgs: (args) => {
        capturedMessage = args.message;
      },
      sessionMessages: [{ role: "assistant", content: "ok" }],
    });
    const { historyManager } = createHistoryManagerMock();

    await processChatMessage(
      { ...createChatMessage(), useMemory: true },
      historyManager,
      mercureConfig,
      runtime,
      logger,
    );

    expect(withoutCitation(capturedMessage)).toBe(`[userId:${USER_ID}] hi there`);
    expect(capturedMessage).not.toContain("no-memory");
  });

  it("injects the Suheng design context for visual artifact requests", async () => {
    let capturedMessage = "";
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onRunArgs: (args) => {
        capturedMessage = args.message;
      },
      sessionMessages: [{ role: "assistant", content: "ok" }],
    });
    const { historyManager } = createHistoryManagerMock();

    await processChatMessage(
      { ...createChatMessage(), message: "请设计一个可交互的舆情看板" },
      historyManager,
      mercureConfig,
      runtime,
      logger,
    );

    expect(capturedMessage).toContain("[suheng-design]");
    expect(capturedMessage).toContain("适配 ai-assistant 的交付要求");
    expect(capturedMessage).toContain(`[userId:${USER_ID}] 请设计一个可交互的舆情看板`);
  });

  it("preserves Chinese workspace names without embedding them in Python source", async () => {
    let capturedMessage = "";
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onRunArgs: (args) => {
        capturedMessage = args.message;
      },
      sessionMessages: [{ role: "assistant", content: "ok" }],
    });
    const { historyManager } = createHistoryManagerMock();

    await processChatMessage(
      { ...createChatMessage(), message: "请创建工作文件夹：舆情报告（夙衡）" },
      historyManager,
      mercureConfig,
      runtime,
      logger,
    );

    expect(capturedMessage).toContain("[suheng-workspace]");
    expect(capturedMessage).toContain("保留用户要求的中文目录名和文件名");
    expect(capturedMessage).toContain("pathlib.Path(sys.argv[1])");
    expect(capturedMessage).toContain("python -m py_compile");
    expect(capturedMessage).toContain(`[userId:${USER_ID}] 请创建工作文件夹：舆情报告（夙衡）`);
  });

  it("prefixes a no-memory directive when use_memory is false", async () => {
    // use_memory:false must reach the agent: memory tools are agent-level and
    // cannot be removed per-run, so we suppress recall via a prompt directive.
    let capturedMessage = "";
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onRunArgs: (args) => {
        capturedMessage = args.message;
      },
      sessionMessages: [{ role: "assistant", content: "ok" }],
    });
    const { historyManager } = createHistoryManagerMock();

    await processChatMessage(
      { ...createChatMessage(), useMemory: false },
      historyManager,
      mercureConfig,
      runtime,
      logger,
    );

    expect(capturedMessage).toContain("[no-memory]");
    expect(capturedMessage).toContain("memory_search");
    // The directive prefixes — it never replaces — the user payload.
    expect(capturedMessage).toContain(`[userId:${USER_ID}] hi there`);
  });

  it.each(["日报", "周报", "月报", "今日舆情", "本周舆情", "本月舆情"])(
    "treats %s as ordinary chat instead of creating a report task",
    async (message) => {
      const createReportTask = vi.fn(async (_args: Record<string, unknown>) => 321);
      const downloadManager = { createReportTask } as unknown as DownloadManager;
      const countFeedData = vi.fn(async () => 0);
      const feedCounter = { countFeedData } as unknown as never;

      let ranSubagent = false;
      const runtime = createRuntimeMock({
        workspaceDir,
        onRun: () => {
          ranSubagent = true;
        },
        sessionMessages: [{ role: "assistant", content: "normal answer" }],
      });
      const { historyManager, updateResponse } = createHistoryManagerMock();
      const topicResolver = {
        getTopicIdsByUser: async () => ({
          topicId: 89,
          useSlaveTopic: false,
          masterId: 89,
          topicName: "广汽本田",
          topics: [{ topicId: 89, useSlaveTopic: false, masterId: 89, topicName: "广汽本田" }],
        }),
      } as unknown as TopicResolver;

      const chatMsg: ChatMessage = { ...createChatMessage(), message };
      const result = await processChatMessage(
        chatMsg,
        historyManager,
        mercureConfig,
        runtime,
        logger,
        downloadManager,
        topicResolver,
        feedCounter,
      );

      expect(createReportTask).not.toHaveBeenCalled();
      expect(countFeedData).not.toHaveBeenCalled();
      expect(ranSubagent).toBe(true);
      expect(result).toBe("normal answer");
      expect(updateResponse).toHaveBeenCalledWith(1, "normal answer", { userId: USER_ID, logger });
    },
  );

  it("falls through to normal chat when the templateId does not resolve", async () => {
    // A deleted / disabled / foreign templateId must not silently drop the
    // turn: it degrades to ordinary chat handling.
    const createReportTask = vi.fn(async () => 1);
    const downloadManager = { createReportTask } as unknown as DownloadManager;
    const templateLookup = {
      resolve: vi.fn(async () => null),
    } as unknown as ReportTemplateLookup;

    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      sessionMessages: [{ role: "assistant", content: "normal answer" }],
    });
    const { historyManager } = createHistoryManagerMock();

    const chatMsg: ChatMessage = { ...createChatMessage(), message: "hi there", templateId: 999 };
    const result = await processChatMessage(
      chatMsg,
      historyManager,
      mercureConfig,
      runtime,
      logger,
      downloadManager,
      undefined,
      undefined,
      undefined,
      templateLookup,
    );

    expect(createReportTask).not.toHaveBeenCalled();
    expect(result).toBe("normal answer");
  });

  it("greets first, then still generates the report, for a conversational template message", async () => {
    // The original complaint: "你先学习一下这份模版，接下来合作" arrived WITH a templateId
    // and spawned a report with no conversation. New behavior: the agent greets
    // (chat subagent runs, template body injected so it can learn it) AND the
    // report is still generated — selecting a template is the request for it.
    const createReportTask = vi.fn(async () => 1);
    const downloadManager = { createReportTask } as unknown as DownloadManager;
    const resolve = vi.fn(async () => ({
      id: 7,
      period: "周报" as const,
      name: "我的周报",
      content: "# 舆情专报模板\n## 概述\n{summary}",
      description: "客户定制模板",
    }));
    const templateLookup = { resolve } as unknown as ReportTemplateLookup;

    let capturedMessage = "";
    let ranSubagent = false;
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {
        ranSubagent = true;
      },
      onRunArgs: (args) => {
        capturedMessage = args.message;
      },
      sessionMessages: [
        { role: "assistant", content: "好的，我已经看过这份模板了，这就为您生成。" },
      ],
    });
    const { historyManager } = createHistoryManagerMock();

    const chatMsg: ChatMessage = {
      ...createChatMessage(),
      message: "你先学习一下这份舆情专报的模版，接下来我跟你一起合作",
      templateId: 7,
    };
    const result = await processChatMessage(
      chatMsg,
      historyManager,
      mercureConfig,
      runtime,
      logger,
      downloadManager,
      undefined,
      undefined,
      undefined,
      templateLookup,
    );

    // Greeted first: the chat subagent ran and its reply is returned.
    expect(ranSubagent).toBe(true);
    expect(result).toBe("好的，我已经看过这份模板了，这就为您生成。");
    // The report is still generated after the greeting.
    expect(createReportTask).toHaveBeenCalledTimes(1);
    // The template body is injected so the agent can actually "learn" it.
    expect(capturedMessage).toContain("用户当前选中了报告模板");
    expect(capturedMessage).toContain("舆情专报模板");
    // The user's words are still present, ahead of the injected template block.
    expect(capturedMessage).toContain("你先学习一下这份舆情专报的模版");
  });

  it("allows new data when the attachment supplies only a report format", async () => {
    let capturedMessage = "";
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onRunArgs: (args) => {
        capturedMessage = args.message;
      },
      sessionMessages: [{ role: "assistant", content: "已按指定范围检索" }],
    });
    const { historyManager } = createHistoryManagerMock();
    await processChatMessage(
      {
        ...createChatMessage(),
        hasAttachment: true,
        message:
          "请参考附件格式，打开观象台，帮我找出有关示例集团的数据，监测时间为2026年10月20日9时到27日9时。\n\n以下是用户提供的附件内容，请结合附件作答：\n\n【附件 1：模板】\n仅依据附件中的数据",
      },
      historyManager,
      mercureConfig,
      runtime,
      logger,
    );
    expect(capturedMessage).toContain("按用户指定的数据源检索新数据");
    expect(capturedMessage).not.toContain("请【仅依据附件中的数据】进行分析与撰写");
  });

  it("keeps a report-writing request with an attachment in normal chat", async () => {
    // With an attachment the agent analyzes the supplied content directly and
    // must not enqueue an internal-DB report task.
    const createReportTask = vi.fn(async () => 1);
    const downloadManager = { createReportTask } as unknown as DownloadManager;
    const countFeedData = vi.fn(async () => 0);
    const feedCounter = { countFeedData } as unknown as never;

    let ranSubagent = false;
    let capturedMessage = "";
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {
        ranSubagent = true;
      },
      onRunArgs: (args) => {
        capturedMessage = args.message;
      },
      sessionMessages: [{ role: "assistant", content: "已根据附件生成日报分析" }],
    });
    const { historyManager } = createHistoryManagerMock();

    const chatMsg: ChatMessage = {
      ...createChatMessage(),
      message: "请基于附件生成深圳卫健委3月舆情日报分析",
      hasAttachment: true,
    };
    const result = await processChatMessage(
      chatMsg,
      historyManager,
      mercureConfig,
      runtime,
      logger,
      downloadManager,
      undefined,
      feedCounter,
    );

    // No internal-DB report task, and the chat subagent ran on the upload.
    expect(createReportTask).not.toHaveBeenCalled();
    expect(ranSubagent).toBe(true);
    expect(result).toBe("已根据附件生成日报分析");
    // The agent is steered to use the attachment, not the internal 舆情库.
    expect(capturedMessage).toContain("analyze-attachment");
    expect(capturedMessage).toContain("仅依据附件中的数据");
  });

  it("materializes an original PDF and tells the agent its workspace path", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new TextEncoder().encode("%PDF-original"), { status: 200 })),
    );
    let capturedMessage = "";
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onRunArgs: (args) => {
        capturedMessage = args.message;
      },
      sessionMessages: [{ role: "assistant", content: "已读取盖章 PDF" }],
    });
    const { historyManager } = createHistoryManagerMock();
    const config = {
      agents: { list: [{ id: `rabbitmq-${USER_ID}`, workspace: workspaceDir }] },
    } as OpenClawConfig;

    await processChatMessage(
      {
        ...createChatMessage(),
        message: "请根据盖章 PDF 发起企业投诉",
        hasAttachment: true,
        attachments: [
          {
            fileId: "pdf-1",
            filename: "大恒哥.pdf",
            ext: "pdf",
            kind: "document",
            storage: "oss",
            ref: "https://oss.example.test/complaint.pdf",
            ossKey: "ibtai/lobster/attachments/2026/08/pdf-1.pdf",
          },
        ],
      },
      historyManager,
      mercureConfig,
      runtime,
      logger,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      config,
    );

    expect(capturedMessage).toContain("[原始附件]");
    expect(capturedMessage).toContain("大恒哥.pdf");
    expect(capturedMessage).toContain("uploads/pdf-1-大恒哥.pdf");
    expect(capturedMessage).toContain("ossKey=ibtai/lobster/attachments/2026/08/pdf-1.pdf");
    expect(capturedMessage).toContain("直接作为 infringe_complaint_submit.stampedComplaint");
    expect(capturedMessage).not.toContain("仍需网页端上传的盖章《投诉通知书》");
    await expect(
      readFile(path.join(workspaceDir, "uploads/pdf-1-大恒哥.pdf"), "utf8"),
    ).resolves.toBe("%PDF-original");
  });

  it("exposes the original OSS URL when an older PDF attachment has no ossKey", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new TextEncoder().encode("%PDF-legacy"), { status: 200 })),
    );
    let capturedMessage = "";
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onRunArgs: (args) => {
        capturedMessage = args.message;
      },
      sessionMessages: [{ role: "assistant", content: "已提交旧版附件" }],
    });
    const { historyManager } = createHistoryManagerMock();
    const config = {
      agents: { list: [{ id: `rabbitmq-${USER_ID}`, workspace: workspaceDir }] },
    } as OpenClawConfig;

    await processChatMessage(
      {
        ...createChatMessage(),
        message: "提交这份盖章投诉函",
        hasAttachment: true,
        attachments: [
          {
            fileId: "pdf-legacy",
            filename: "盖章投诉函.pdf",
            ext: "pdf",
            kind: "document",
            storage: "oss",
            ref: "https://oss.ibtai.com/ibtai/lobster/attachments/legacy.pdf",
          },
        ],
      },
      historyManager,
      mercureConfig,
      runtime,
      logger,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      config,
    );

    expect(capturedMessage).toContain(
      "ossUrl=https://oss.ibtai.com/ibtai/lobster/attachments/legacy.pdf",
    );
    expect(capturedMessage).toContain("旧消息则用 ossUrl");
  });

  it("keeps a selected template as a format guide (no internal-DB report) when a file is attached", async () => {
    // Selecting a report template normally forces an internal-DB report. With an
    // attachment, the template must instead serve only as a structure/format
    // guide while the agent writes the report from the uploaded data.
    const createReportTask = vi.fn(async () => 1);
    const downloadManager = { createReportTask } as unknown as DownloadManager;
    const resolve = vi.fn(async () => ({
      id: 7,
      period: "日报" as const,
      name: "卫健委舆情专报",
      content: "# 舆情专报模板\n## 重点事件\n{events}",
      description: "政务模板",
    }));
    const templateLookup = { resolve } as unknown as ReportTemplateLookup;

    let ranSubagent = false;
    let capturedMessage = "";
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {
        ranSubagent = true;
      },
      onRunArgs: (args) => {
        capturedMessage = args.message;
      },
      sessionMessages: [{ role: "assistant", content: "已按模板用附件数据产出报告" }],
    });
    const { historyManager } = createHistoryManagerMock();

    const chatMsg: ChatMessage = {
      ...createChatMessage(),
      message: "请基于附件按这份专报模板生成分析",
      templateId: 7,
      hasAttachment: true,
    };
    const result = await processChatMessage(
      chatMsg,
      historyManager,
      mercureConfig,
      runtime,
      logger,
      downloadManager,
      undefined,
      undefined,
      undefined,
      templateLookup,
    );

    // The template resolved (so it can guide format) but NO report was enqueued.
    expect(resolve).toHaveBeenCalledWith(7, USER_ID, logger);
    expect(createReportTask).not.toHaveBeenCalled();
    expect(ranSubagent).toBe(true);
    expect(result).toBe("已按模板用附件数据产出报告");
    // Template body is injected as a guide, and the attachment directive names it.
    expect(capturedMessage).toContain("analyze-attachment");
    expect(capturedMessage).toContain("卫健委舆情专报");
    expect(capturedMessage).toContain("舆情专报模板");
    expect(capturedMessage).toContain("默认在本次回复中直接交付完整正文");
    expect(capturedMessage).toContain("只有实际调用文件生成或导出工具并明确返回成功");
    expect(capturedMessage).not.toContain("没有 Word/PDF 导出能力");
    // It must NOT use the report-acknowledgement directive (that path is skipped).
    expect(capturedMessage).not.toContain("acknowledge-and-report");
  });

  it("sends skill bodies once across turns while preserving the serialized request prefix", async () => {
    const file = path.join(workspaceDir, "skill-session.jsonl");
    const enterprise = "<enterprise-default-skill>完整企业技能说明</enterprise-default-skill>";
    const custom = { id: 3, name: "测试技能", content: "完整自定义技能说明", description: null };
    const skillLookup = { resolveMany: vi.fn(async () => [custom]) } as unknown as SkillLookup;
    const calls: SubagentRunParams[] = [];
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onRunArgs: (args) => {
        calls.push(args);
      },
      sessionMessages: [{ role: "assistant", content: "ok" }],
    });
    const { historyManager } = createHistoryManagerMock();
    let transcript =
      JSON.stringify({
        type: "session",
        version: 3,
        id: "s1",
        timestamp: new Date().toISOString(),
        cwd: workspaceDir,
      }) + "\n";
    for (let turn = 0; turn < 3; turn++) {
      await writeFile(file, transcript);
      snapshotMocks.prepare.mockResolvedValueOnce({ sessionFile: file });
      await processChatMessage(
        {
          ...createChatMessage(),
          message: `${enterprise}\n<user-task>问题 ${turn}</user-task>`,
          skillIds: [3],
        },
        historyManager,
        mercureConfig,
        runtime,
        logger,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        skillLookup,
      );
      expect(await readFile(file, "utf8")).toBe(transcript);
      expect(calls[turn].message).toContain(`问题 ${turn}`);
      transcript +=
        JSON.stringify({
          type: "message",
          id: `m${turn}`,
          parentId: turn ? `m${turn - 1}` : null,
          timestamp: new Date().toISOString(),
          message: { role: "user", content: calls[turn].message, timestamp: Date.now() },
        }) + "\n";
    }
    expect(
      calls
        .map((call) => call.message)
        .join("\n")
        .match(/完整企业技能说明/g),
    ).toHaveLength(1);
    expect(
      calls
        .map((call) => call.message)
        .join("\n")
        .match(/完整自定义技能说明/g),
    ).toHaveLength(1);
    expect(calls[1].extraSystemPrompt).toBe(calls[0].extraSystemPrompt);
  });

  it("injects active custom skills into the subagent context, not the visible message", async () => {
    // A skill activated in "我的Skills" is resolved by id (ownership-checked) and
    // its instructions are APPENDED to the agent context — after the user's text —
    // so the chat bubble never shows the raw instructions.
    let capturedMessage = "";
    let capturedToolsAllow: string[] | undefined;
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onRunArgs: (args) => {
        capturedMessage = args.message;
        capturedToolsAllow = args.toolsAllow;
      },
      sessionMessages: [{ role: "assistant", content: "ok" }],
    });
    const { historyManager } = createHistoryManagerMock();
    const resolvedSkills = [
      { id: 3, name: "竞品负面过滤器", content: "只保留竞品相关的负面舆情", description: "过滤器" },
      { id: 5, name: "口径校准", content: "统一称谓为“本行”", description: null },
    ];
    const resolveMany = vi.fn(async () => resolvedSkills);
    const skillLookup = { resolveMany } as unknown as SkillLookup;
    const onSkillsResolved = vi.fn();

    const chatMsg: ChatMessage = { ...createChatMessage(), skillIds: [3, 5] };
    const result = await processChatMessage(
      chatMsg,
      historyManager,
      mercureConfig,
      runtime,
      logger,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      skillLookup,
      undefined,
      undefined,
      { onSkillsResolved },
    );

    expect(resolveMany).toHaveBeenCalledWith([3, 5], USER_ID, logger);
    expect(result).toBe("ok");
    // Both skills' names + bodies are present in the injected block.
    expect(capturedMessage).toContain("启用了以下自定义技能");
    expect(capturedMessage).toContain("竞品负面过滤器");
    expect(capturedMessage).toContain("只保留竞品相关的负面舆情");
    expect(capturedMessage).toContain("口径校准");
    // The user's original text stays ahead of the injected skill block.
    const userIdx = capturedMessage.indexOf("hi there");
    const skillIdx = capturedMessage.indexOf("启用了以下自定义技能");
    expect(userIdx).toBeGreaterThanOrEqual(0);
    expect(skillIdx).toBeGreaterThan(userIdx);
    expect(capturedToolsAllow).toBeUndefined();
    expect(onSkillsResolved).toHaveBeenCalledWith(resolvedSkills);
  });

  it("keeps complete pinned skill content and resources in the model context", async () => {
    vi.stubEnv("SKILLS_UNIFIED_ENABLED", "true");
    const ref = { id: 7, version: 2, sha256: "a".repeat(64) };
    const content = "PINNED_START" + "x".repeat(60_000) + "PINNED_RESOURCE_END";
    let capturedMessage = "";
    let capturedFilter: string[] | undefined;
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onRunArgs: (args) => {
        capturedMessage = args.message;
        capturedFilter = args.skillFilter;
      },
      sessionMessages: [{ role: "assistant", content: "ok" }],
    });
    const { historyManager } = createHistoryManagerMock();
    const resolveVersions = vi.fn(async () => [
      { id: 7, name: "Pinned", description: "", content },
    ]);
    const skillLookup = { resolveVersions } as unknown as SkillLookup;
    try {
      await processChatMessage(
        { ...createChatMessage(), skillRefs: [ref] },
        historyManager,
        mercureConfig,
        runtime,
        logger,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        skillLookup,
      );
      expect(resolveVersions).toHaveBeenCalledWith([ref], USER_ID, undefined);
      expect(capturedMessage).toContain("PINNED_START");
      expect(capturedMessage).toContain("PINNED_RESOURCE_END");
      expect(capturedFilter).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("does not run the model when a pinned skill is no longer authorized", async () => {
    vi.stubEnv("SKILLS_UNIFIED_ENABLED", "true");
    const onRun = vi.fn();
    const runtime = createRuntimeMock({ workspaceDir, onRun, sessionMessages: [] });
    const { historyManager } = createHistoryManagerMock();
    const skillLookup = {
      resolveVersions: vi.fn(async () => {
        throw new Error("SKILL_UNAVAILABLE");
      }),
    } as unknown as SkillLookup;
    try {
      await processChatMessage(
        { ...createChatMessage(), skillRefs: [{ id: 7, version: 1, sha256: "a".repeat(64) }] },
        historyManager,
        mercureConfig,
        runtime,
        logger,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        skillLookup,
      );
      expect(onRun).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("does not infer a hardcoded skill after enabling the unified catalog", async () => {
    vi.stubEnv("SKILLS_UNIFIED_ENABLED", "true");
    let capturedSkillFilter: string[] | undefined;
    let capturedMessage = "";
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onRunArgs: (args) => {
        capturedSkillFilter = args.skillFilter;
        capturedMessage = args.message;
      },
      sessionMessages: [{ role: "assistant", content: "ok" }],
    });
    const { historyManager } = createHistoryManagerMock();
    try {
      await processChatMessage(
        { ...createChatMessage(), message: "请撰写该事件舆情速报" },
        historyManager,
        mercureConfig,
        runtime,
        logger,
      );
      expect(capturedMessage).toContain("请撰写该事件舆情速报");
      expect(capturedSkillFilter).toBeUndefined();
      expect(capturedMessage).not.toContain("[auto-selected-skill]");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([{ skillIds: [7] }, { builtinSkillName: "new-report" }])(
    "refuses old skill selectors in direct unified-mode pipeline calls: %j",
    async (selection) => {
      vi.stubEnv("SKILLS_UNIFIED_ENABLED", "true");
      const onRun = vi.fn();
      const runtime = createRuntimeMock({ workspaceDir, onRun, sessionMessages: [] });
      const { historyManager } = createHistoryManagerMock();
      try {
        await processChatMessage(
          { ...createChatMessage(), ...selection },
          historyManager,
          mercureConfig,
          runtime,
          logger,
        );
        expect(onRun).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("runs with only the selected bundled skill and ignores custom skill ids", async () => {
    let capturedSkillFilter: string[] | undefined;
    let capturedToolsAllow: string[] | undefined;
    let capturedMessage = "";
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onRunArgs: (args) => {
        capturedSkillFilter = args.skillFilter;
        capturedToolsAllow = args.toolsAllow;
        capturedMessage = args.message;
      },
      sessionMessages: [{ role: "assistant", content: "ok" }],
    });
    const { historyManager } = createHistoryManagerMock();
    const resolveMany = vi.fn(async () => [
      { id: 3, name: "不应加载", content: "不应注入", description: null },
    ]);
    const skillLookup = { resolveMany } as unknown as SkillLookup;

    await processChatMessage(
      {
        ...createChatMessage(),
        skillIds: [3],
        builtinSkillName: "ai-collaboration-diagnostic",
      },
      historyManager,
      mercureConfig,
      runtime,
      logger,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      skillLookup,
    );

    expect(capturedSkillFilter).toEqual(["ai-collaboration-diagnostic"]);
    expect(capturedToolsAllow).toBeUndefined();
    expect(resolveMany).not.toHaveBeenCalled();
    expect(capturedMessage).not.toContain("启用了以下自定义技能");
    expect(capturedMessage).not.toContain("不应注入");
  });

  it("auto-selects the brief skill for an unmistakable public-opinion brief request", async () => {
    let capturedSkillFilter: string[] | undefined;
    let capturedMessage = "";
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onRunArgs: (args) => {
        capturedSkillFilter = args.skillFilter;
        capturedMessage = args.message;
      },
      sessionMessages: [{ role: "assistant", content: "ok" }],
    });
    const { historyManager } = createHistoryManagerMock();

    await processChatMessage(
      {
        ...createChatMessage(),
        message: "深圳赛百味维修人员穿鞋踩踏出餐区，写撰写该事件舆情速报",
      },
      historyManager,
      mercureConfig,
      runtime,
      logger,
    );

    expect(capturedSkillFilter).toEqual(["ai-public-opinion-brief"]);
    expect(capturedMessage).toContain("请使用 $ai-public-opinion-brief 完成任务");
  });

  it("does not inject a skill block when no skill id resolves", async () => {
    // Unresolvable ids (deleted / disabled / another user's) resolve to [] and the
    // turn degrades to an ordinary chat with no injected block.
    let capturedMessage = "";
    const runtime = createRuntimeMock({
      workspaceDir,
      onRun: () => {},
      onRunArgs: (args) => {
        capturedMessage = args.message;
      },
      sessionMessages: [{ role: "assistant", content: "ok" }],
    });
    const { historyManager } = createHistoryManagerMock();
    const skillLookup = { resolveMany: vi.fn(async () => []) } as unknown as SkillLookup;

    const chatMsg: ChatMessage = { ...createChatMessage(), skillIds: [999] };
    await processChatMessage(
      chatMsg,
      historyManager,
      mercureConfig,
      runtime,
      logger,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      skillLookup,
    );

    expect(withoutCitation(capturedMessage)).toBe(`[userId:${USER_ID}] hi there`);
    expect(capturedMessage).not.toContain("启用了以下自定义技能");
  });

  describe("turn wait window", () => {
    function runWithTimeout(turnTimeoutMs?: number) {
      const seen: Array<{ runId: string; timeoutMs: number }> = [];
      const runtime = createRuntimeMock({
        workspaceDir,
        onRun: () => {},
        onWaitArgs: (args) => seen.push(args),
      });
      const { historyManager } = createHistoryManagerMock();
      return processChatMessage(
        createChatMessage(),
        historyManager,
        mercureConfig,
        runtime,
        logger,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        turnTimeoutMs === undefined ? undefined : { turnTimeoutMs },
      ).then(() => seen);
    }

    it("uses a five-minute wait window when unconfigured", async () => {
      const seen = await runWithTimeout();
      expect(seen[0]?.timeoutMs).toBe(300_000);
    });

    it("applies a configured polling window", async () => {
      const seen = await runWithTimeout(900_000);
      expect(seen[0]?.timeoutMs).toBe(900_000);
    });

    it("clamps a too-small polling window up to the minimum", async () => {
      const seen = await runWithTimeout(5_000);
      expect(seen[0]?.timeoutMs).toBe(60_000);
    });

    it("clamps a too-large polling window down to the maximum", async () => {
      const seen = await runWithTimeout(7_200_000);
      expect(seen[0]?.timeoutMs).toBe(3_600_000);
    });

    it("falls back to the default for a non-positive or non-finite value", async () => {
      expect((await runWithTimeout(0))[0]?.timeoutMs).toBe(300_000);
      expect((await runWithTimeout(Number.NaN))[0]?.timeoutMs).toBe(300_000);
    });

    it("continues waiting after an elapsed window and returns the completed report", async () => {
      const waits: Array<{ runId: string; timeoutMs: number }> = [];
      const runtime = createRuntimeMock({
        workspaceDir,
        onRun: () => {},
        onWaitArgs: (args) => waits.push(args),
        waitStatuses: ["timeout", "ok"],
        sessionMessages: [{ role: "assistant", content: "最终报告正文" }],
      });
      const { historyManager, updateResponse, updateMetadata } = createHistoryManagerMock();

      const result = await processChatMessage(
        createChatMessage(),
        historyManager,
        mercureConfig,
        runtime,
        logger,
      );

      expect(result).toBe("最终报告正文");
      expect(waits).toHaveLength(2);
      expect(updateResponse).toHaveBeenCalledWith(1, "最终报告正文", { userId: USER_ID, logger });
      const metadataPatches = updateMetadata.mock.calls as unknown as Array<
        [number, { steps?: Array<{ status: string }> }]
      >;
      const steps = metadataPatches.findLast(([, patch]) => Array.isArray(patch?.steps))?.[1]
        ?.steps;
      expect(steps?.some((step) => step.status === "failed")).toBe(false);
    });
  });
});

describe("resolveTurnTimeoutMs", () => {
  it("passes through a value inside the supported window", () => {
    expect(resolveTurnTimeoutMs(600_000)).toBe(600_000);
  });

  it("defaults when unset", () => {
    expect(resolveTurnTimeoutMs(undefined)).toBe(DEFAULT_TURN_TIMEOUT_MS);
  });

  it("clamps both ends", () => {
    expect(resolveTurnTimeoutMs(1_000)).toBe(60_000);
    expect(resolveTurnTimeoutMs(99_999_999)).toBe(3_600_000);
  });
});
