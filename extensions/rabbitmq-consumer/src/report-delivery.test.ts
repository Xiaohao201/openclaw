import { afterEach, expect, it, vi } from "vitest";
import { MercurePusher } from "./mercure-pusher.js";

afterEach(() => vi.unstubAllGlobals());

it("tags report creation with the original conversation and history row", async () => {
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
  vi.stubGlobal("fetch", fetch);
  const pusher = new MercurePusher({ hubUrl: "https://hub.test", jwtSecret: "test-only" });
  const delivery = { sessionId: "session_window_a", historyId: 101 };
  await pusher.pushReportCreated("lobster/user/42", 501, delivery);
  const body = new URLSearchParams(fetch.mock.calls[0][1].body);
  expect(JSON.parse(body.get("data")!)).toEqual({
    type: "report_created",
    taskId: 501,
    ...delivery,
  });
});
