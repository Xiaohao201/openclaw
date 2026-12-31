import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { ChatCancelMessage, HistoryRecord } from "./types.js";

export const serviceName = z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/u);
const id = z.number().int().positive();
const schema = z
  .array(z.strictObject({ id, service: serviceName, after: z.array(id).max(12) }))
  .min(1)
  .max(12);
export function parsePlan(value: unknown, parentId: number) {
  const steps = schema.parse(value);
  const known = new Set<number>();
  for (const step of steps) {
    if (
      step.id === parentId ||
      known.has(step.id) ||
      step.after.some((dep) => !known.has(dep)) ||
      new Set(step.after).size !== step.after.length
    ) {
      throw new Error("Expected a topologically ordered workflow");
    }
    known.add(step.id);
  }
  return steps;
}
type Plan = ReturnType<typeof parsePlan>;
function meta(record: HistoryRecord) {
  const raw: unknown =
    typeof record.metadata === "string" ? JSON.parse(record.metadata) : record.metadata;
  return z
    .object({
      clusterPlan: z.unknown().optional(),
      completionStatus: z.string().optional(),
      cancelRequested: z.boolean().optional(),
      cancellationStatus: z.string().optional(),
    })
    .parse(raw ?? {});
}
function stopped(record: HistoryRecord) {
  const data = meta(record);
  return (
    data.cancelRequested ||
    data.cancellationStatus === "cancelled" ||
    data.completionStatus === "failed"
  );
}
function done(record: HistoryRecord) {
  return (
    !stopped(record) && meta(record).completionStatus === "completed" && Boolean(record.response)
  );
}
export type StepResult = { historyId: number; sessionId: string; response: string };
function result(record: HistoryRecord): StepResult {
  if (!done(record) || !record.response) {
    throw new Error("Missing workflow result");
  }
  return {
    historyId: record.id,
    sessionId: record.sessionId,
    response: record.response.slice(0, 3000),
  };
}
type Dependencies = {
  read: (id: number) => Promise<HistoryRecord | null>;
  publish: (service: string, id: number, turn: ChatCancelMessage) => Promise<void>;
  cancel: (turn: ChatCancelMessage) => Promise<void>;
  intervalMs?: number;
  timeoutMs?: number;
  services?: string[];
};
export function createWorkflow(deps: Dependencies) {
  async function load(historyId: number, userId: string, sessionId?: string) {
    const row = await deps.read(historyId);
    if (
      !row ||
      row.id !== historyId ||
      row.userId !== userId ||
      (sessionId !== undefined && row.sessionId !== sessionId)
    ) {
      throw new Error("Invalid workflow identity");
    }
    return row;
  }
  function approvedPlan(parent: HistoryRecord) {
    const plan = parsePlan(meta(parent).clusterPlan, parent.id);
    if (deps.services && plan.some((step) => !deps.services?.includes(step.service))) {
      throw new Error("Service not allowed");
    }
    return plan;
  }
  function identity(parent: HistoryRecord, historyId: number) {
    return { historyId, userId: parent.userId, sessionId: "wf-" + parent.id + "-" + historyId };
  }
  async function children(parent: HistoryRecord, plan: Plan) {
    return Promise.all(
      plan.map((step) => load(step.id, parent.userId, identity(parent, step.id).sessionId)),
    );
  }
  return {
    async child(turn: ChatCancelMessage, service: string) {
      const match = /^wf-([1-9]\d*)-([1-9]\d*)$/u.exec(turn.sessionId);
      if (!match || Number(match[2]) !== turn.historyId) {
        throw new Error("Invalid workflow step");
      }
      const parent = await load(id.parse(Number(match[1])), turn.userId);
      if (stopped(parent) || done(parent)) {
        throw new Error("Inactive workflow");
      }
      const plan = approvedPlan(parent);
      const step = plan.find((s) => s.id === turn.historyId && s.service === service);
      if (!step) {
        throw new Error("Wrong service");
      }
      const rows = await children(parent, plan);
      const row = rows.find((r) => r.id === step.id);
      if (!row || row.sessionId !== turn.sessionId || stopped(row) || done(row)) {
        throw new Error("Inactive step");
      }
      return {
        message: row.message,
        inputs: rows.filter((r) => step.after.includes(r.id)).map(result),
      };
    },
    async coordinate(turn: ChatCancelMessage, signal: AbortSignal, loss?: AbortSignal) {
      const parent = await load(turn.historyId, turn.userId, turn.sessionId);
      if (!meta(parent).clusterPlan || done(parent)) {
        return undefined;
      }
      const plan = approvedPlan(parent);
      const dispatched = new Set<number>();
      const deadline = Date.now() + (deps.timeoutMs ?? 1800000);
      let rows = await children(parent, plan);
      try {
        for (;;) {
          signal.throwIfAborted();
          if (Date.now() >= deadline) {
            throw new Error("Workflow deadline exceeded");
          }
          if (stopped(parent) || rows.some(stopped)) {
            throw new Error("Workflow interrupted");
          }
          if (rows.every(done)) {
            return rows.map(result);
          }
          const finished = new Set(rows.filter(done).map((r) => r.id));
          // The broker owns confirmed jobs. On parent restart duplicate notifications are
          // safe because every child uses its own history claim and isolated session.
          for (const step of plan) {
            if (
              finished.has(step.id) ||
              dispatched.has(step.id) ||
              !step.after.every((dep) => finished.has(dep))
            ) {
              continue;
            }
            signal.throwIfAborted();
            await deps.publish(step.service, step.id, identity(parent, step.id));
            dispatched.add(step.id);
          }
          await delay(deps.intervalMs ?? 2500, undefined, { signal });
          rows = await children(parent, plan);
        }
      } catch (error) {
        if (!loss?.aborted) {
          await Promise.all(
            rows
              .filter((r) => !done(r) && !stopped(r))
              .map((r) => deps.cancel(identity(parent, r.id))),
          );
        }
        throw error;
      }
    },
  };
}
