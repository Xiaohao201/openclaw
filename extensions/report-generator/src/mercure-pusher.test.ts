import { afterEach, describe, expect, it, vi } from "vitest";
import { MercurePusher, StreamingMercurePusher } from "./mercure-pusher.js";

afterEach(() => vi.unstubAllGlobals());

it("keeps a failed terminal delivery scoped and discards buffered report text", async () => {
  vi.useFakeTimers();
  try {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetch);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const pusher = new MercurePusher(
      { hubUrl: "https://hub.test", jwtSecret: "test-only" },
      logger,
    );
    const delivery = { sessionId: "session_stopped", historyId: 103 };
    const stream = new StreamingMercurePusher(pusher, "lobster/user/42", 503, 80, delivery);
    stream.appendDelta("");
    stream.appendDelta("Unconfirmed report text");
    await stream.pushError("Report stopped");
    await vi.advanceTimersByTimeAsync(100);
    expect(fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(new URLSearchParams(fetch.mock.calls[0][1].body).get("data")!)).toEqual({
      type: "report_error",
      taskId: 503,
      error: "Report stopped",
      ...delivery,
    });
    expect(logger.error).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("keeps every report event scoped while two tasks share a user topic", async () => {
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
  vi.stubGlobal("fetch", fetch);
  const pusher = new MercurePusher({ hubUrl: "https://hub.test", jwtSecret: "test-only" });
  const topic = "lobster/user/42";
  const a = { sessionId: "session_a", historyId: 101 };
  const b = { sessionId: "session_b", historyId: 102 };
  const first = new StreamingMercurePusher(pusher, topic, 501, 80, a);
  const second = new StreamingMercurePusher(pusher, topic, 502, 80, b);
  first.appendDelta("A report");
  second.appendDelta("B report");
  await Promise.all([first.finish(), second.finish()]);
  await pusher.pushReportProgress(topic, "Working", 501, a);
  await pusher.pushReportStep(
    topic,
    {
      phase: "start",
      stepId: "step",
      index: 1,
      label: "Query",
      category: "query",
      status: "running",
    },
    501,
    a,
  );
  await pusher.pushReportError(topic, "Failed", 502, b);
  await pusher.push({
    topic: "42",
    targetTopic: topic,
    title: "A",
    content: "A report",
    taskId: 501,
    delivery: a,
  });
  const events = fetch.mock.calls.map(([, options]) =>
    JSON.parse(new URLSearchParams(options.body).get("data")!),
  );
  expect(events).toHaveLength(8);
  for (const event of events) {
    expect(event).toMatchObject(event.taskId === 501 ? a : b);
  }
  expect(new Set(events.map((event) => event.type))).toEqual(
    new Set([
      "report_text",
      "report_done",
      "report_progress",
      "report_step",
      "report_error",
      "report",
    ]),
  );
});

describe("StreamingMercurePusher quote normalization", () => {
  it("streams paired Chinese quotes correctly when a pair spans flush windows", async () => {
    const chunks: string[] = [];
    const fakePusher = {
      pushReportText: vi.fn(async (_topic: string, content: string) => {
        chunks.push(content);
        return true;
      }),
      pushReportDone: vi.fn(async () => true),
    } as unknown as MercurePusher;
    const pusher = new StreamingMercurePusher(fakePusher, "user-1", 7, 80);

    pusher.appendDelta('前文，"残疾夫');
    await pusher.flush();
    pusher.appendDelta('妻""脑瘫女孩"。');
    await pusher.finish();

    expect(chunks.join("")).toBe("前文，“残疾夫妻”“脑瘫女孩”。");
  });
});
