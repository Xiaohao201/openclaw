import { expect, it } from "vitest";
import { resolveReportDelivery } from "./report-delivery.js";

it("restores the captured chat identity from persisted task parameters", () => {
  expect(
    resolveReportDelivery({ sessionId: "session_a", historyId: 101, mercureTopic: "shared" }),
  ).toEqual({ sessionId: "session_a", historyId: 101 });
});

it.each([
  {},
  { sessionId: "session_a" },
  { historyId: 101 },
  { sessionId: "", historyId: 101 },
  { sessionId: "  ", historyId: 101 },
  { sessionId: "session_a", historyId: 0 },
  { sessionId: "session_a", historyId: -1 },
  { sessionId: "session_a", historyId: "101" },
  { sessionId: "session_a", historyId: Number.MAX_SAFE_INTEGER + 1 },
])("does not invent a live chat target for legacy or invalid params: %j", (params) => {
  expect(resolveReportDelivery(params)).toBeUndefined();
});
