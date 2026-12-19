import { afterEach, expect, it, vi } from "vitest";
import { MercurePusher } from "./mercure.js";

afterEach(() => vi.unstubAllGlobals());
it("sends only a private refresh hint on the schedule owner's topic", async () => {
  const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  const pusher = new MercurePusher({
    hubUrl: "https://hub.example.test/mercure",
    jwtSecret: "test-only-secret",
  });
  await pusher.sendScheduleProgress("test-user");
  const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
  if (typeof init.body !== "string") {
    throw new Error("Expected a form-encoded request body");
  }
  const body = new URLSearchParams(init.body);
  expect(body.get("topic")).toBe("lobster/user/test-user");
  expect(body.get("private")).toBe("on");
  expect(JSON.parse(body.get("data")!)).toEqual({ type: "schedule_progress" });
});
