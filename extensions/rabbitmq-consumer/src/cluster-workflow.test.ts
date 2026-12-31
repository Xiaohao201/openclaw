import { expect, it, vi } from "vitest";
import { createWorkflow, parsePlan } from "./cluster-workflow.js";
import type { HistoryRecord } from "./types.js";
const plan = [
  { id: 2, service: "news", after: [] },
  { id: 3, service: "video", after: [] },
  { id: 4, service: "review", after: [2, 3] },
];
const parent = { historyId: 1, userId: "42", sessionId: "chat" };
const row = (id: number, metadata: Record<string, unknown> = {}): HistoryRecord => ({
  id,
  userId: "42",
  sessionId: id === 1 ? "chat" : "wf-1-" + id,
  message: "task-" + id,
  metadata: JSON.stringify(metadata),
  response: null,
  createdAt: new Date(),
  toolsUsed: null,
});
function fixture() {
  const rows = new Map(
    [row(1, { clusterPlan: plan }), row(2), row(3), row(4)].map((r) => [r.id, r]),
  );
  const read = vi.fn(async (id: number) => rows.get(id) ?? null);
  const publish = vi.fn(async (_service: string, id: number) => {
    rows.set(id, { ...row(id, { completionStatus: "completed" }), response: "answer-" + id });
  });
  const cancel = vi.fn(async () => {});
  const workflow = createWorkflow({ read, publish, cancel, intervalMs: 1 });
  return { rows, workflow, publish, cancel };
}
it("cancels unfinished steps on deadline and keeps them running when only the coordinator disconnects", async () => {
  const { rows, cancel } = fixture();
  const workflow = createWorkflow({
    read: async (id) => rows.get(id) ?? null,
    publish: async () => {},
    cancel,
    intervalMs: 1,
    timeoutMs: 5,
  });
  await expect(workflow.coordinate(parent, new AbortController().signal)).rejects.toThrow(
    /deadline/,
  );
  expect(cancel).toHaveBeenCalledTimes(3);
  cancel.mockClear();
  await expect(
    workflow.coordinate(parent, AbortSignal.abort(), AbortSignal.abort()),
  ).rejects.toThrow();
  expect(cancel).not.toHaveBeenCalled();
});
it("rejects cycles, duplicate ids, arbitrary queues and self-dependencies", () => {
  for (const bad of [
    [...plan, plan[0]],
    [{ ...plan[0], after: [2] }],
    [{ ...plan[0], service: "../admin" }],
    [{ ...plan[0], after: [4] }, ...plan.slice(1)],
  ]) {
    expect(() => parsePlan(bad, 1)).toThrow();
  }
});
it("runs parallel roots once, waits for both, and resumes a durable join without re-dispatch", async () => {
  const { workflow, publish } = fixture();
  const signal = new AbortController().signal;
  const result = await workflow.coordinate(parent, signal);
  expect(publish.mock.calls.map(([service, id]) => [service, id])).toEqual([
    ["news", 2],
    ["video", 3],
    ["review", 4],
  ]);
  expect(result?.map((x) => x.response)).toEqual(["answer-2", "answer-3", "answer-4"]);
  expect(await workflow.coordinate(parent, signal)).toEqual(result);
  expect(publish).toHaveBeenCalledTimes(3);
});
it("rejects mismatched users, inactive parents, premature joins and wrong service routes", async () => {
  const { rows, workflow, publish } = fixture();
  const child = { ...parent, historyId: 4, sessionId: "wf-1-4" };
  await expect(workflow.child(child, "review")).rejects.toThrow();
  await expect(
    workflow.child({ ...child, historyId: 2, sessionId: "wf-1-2" }, "video"),
  ).rejects.toThrow();
  rows.set(3, { ...row(3), userId: "43" });
  await expect(workflow.coordinate(parent, new AbortController().signal)).rejects.toThrow();
  expect(publish).not.toHaveBeenCalled();
  rows.set(1, row(1, { clusterPlan: plan, cancelRequested: true }));
  await expect(workflow.child(child, "review")).rejects.toThrow();
});
it("propagates cancellation to unfinished children without starting a new task", async () => {
  const { workflow, cancel, publish } = fixture();
  await expect(workflow.coordinate(parent, AbortSignal.abort())).rejects.toThrow();
  expect(cancel).toHaveBeenCalledTimes(3);
  expect(publish).not.toHaveBeenCalled();
});
it("uses only approved predecessors and fails closed on failed child output", async () => {
  const { workflow, rows, cancel } = fixture();
  for (const id of [2, 3]) {
    rows.set(id, { ...row(id, { completionStatus: "completed" }), response: "ok" });
  }
  const child = { ...parent, historyId: 4, sessionId: "wf-1-4" };
  expect((await workflow.child(child, "review")).inputs).toHaveLength(2);
  rows.set(3, row(3, { completionStatus: "failed" }));
  await expect(workflow.coordinate(parent, new AbortController().signal)).rejects.toThrow();
  expect(cancel).toHaveBeenCalledTimes(1);
});
