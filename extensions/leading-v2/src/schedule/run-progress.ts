import { randomUUID } from "node:crypto";
import type { PluginLogger } from "../../api.js";
import type { ScheduledTask } from "./types.js";

export type ProgressStage =
  | "queued"
  | "started"
  | "collecting"
  | "analyzing"
  | "writing"
  | "exporting"
  | "tool"
  | "tool_done"
  | "generated"
  | "failed"
  | "cancelled";

export type RunIdentity = { taskId: string; runId: string; firedAt: number };
export type ProgressSnapshot = {
  uid: string;
  task_id: string;
  run_id: string;
  scheduled_ms: number;
  fired_ms: number;
  updated_ms: number;
  steps: { stage: ProgressStage; at: number }[];
  revision: number;
  writer_id: string;
  closed: boolean;
};

export interface RunProgress {
  readonly identity: RunIdentity;
  stage(stage: ProgressStage, eventId?: string): void;
  heartbeat(): void;
  finish(): void;
}

export type ProgressSink = {
  write: (snapshot: ProgressSnapshot) => Promise<void>;
  refresh: (uid: string) => Promise<unknown>;
};

/** A single scheduler owns these handles. Reporting retries never dispatch work. */
export class ScheduleProgress {
  private readonly runs = new Set<ProgressRun>();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly sink: ProgressSink,
    private readonly logger: PluginLogger,
  ) {}

  start(): void {
    if (this.timer) {
      return;
    }
    this.timer = setInterval(() => {
      for (const run of this.runs) {
        // An unobserved remote task is unknown, not failed. Bound local retention
        // even when completion polling is disabled; never fabricate a heartbeat.
        if (run.isStale()) {
          this.runs.delete(run);
        } else {
          void run.flush();
        }
      }
    }, 25_000);
    this.timer.unref?.();
  }

  create(task: ScheduledTask, firedAt: number): RunProgress {
    const run = new ProgressRun(task, firedAt, this.sink, this.logger, () => this.runs.delete(run));
    this.runs.add(run);
    void run.flush();
    return run;
  }

  find(uid: string, identity: RunIdentity): RunProgress | undefined {
    return [...this.runs].find((run) => run.matches(uid, identity));
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await Promise.all([...this.runs].map((run) => run.flush()));
    this.runs.clear();
  }
}

class ProgressRun implements RunProgress {
  readonly identity: RunIdentity;
  private snapshot: ProgressSnapshot;
  private readonly seen = new Set<string>();
  private pending = true;
  private writing: Promise<void> | undefined;
  private failures = 0;

  isStale(): boolean {
    return Date.now() - this.snapshot.updated_ms > 2 * 60 * 60_000;
  }

  matches(uid: string, identity: RunIdentity): boolean {
    return (
      this.snapshot.uid === uid &&
      this.identity.taskId === identity.taskId &&
      this.identity.runId === identity.runId &&
      this.identity.firedAt === identity.firedAt
    );
  }

  constructor(
    task: ScheduledTask,
    firedAt: number,
    private readonly sink: ProgressSink,
    private readonly logger: PluginLogger,
    private readonly remove: () => void,
  ) {
    this.identity = { taskId: task.id, runId: randomUUID(), firedAt };
    this.snapshot = {
      uid: task.uid,
      task_id: task.id,
      run_id: this.identity.runId,
      scheduled_ms: Number.isSafeInteger(task.nextRunAt) ? task.nextRunAt : 0,
      fired_ms: firedAt,
      updated_ms: firedAt,
      steps: [],
      revision: 1,
      writer_id: randomUUID(),
      closed: false,
    };
  }

  stage(stage: ProgressStage, eventId?: string): void {
    if (this.snapshot.closed || (eventId && this.seen.has(eventId))) {
      return;
    }
    if (eventId) {
      this.seen.add(eventId);
    }
    const at = Math.max(Date.now(), this.snapshot.updated_ms + 1);
    this.snapshot = {
      ...this.snapshot,
      updated_ms: at,
      revision: this.snapshot.revision + 1,
      steps: [...this.snapshot.steps, { stage, at }],
      closed: stage === "failed" || stage === "cancelled",
    };
    this.pending = true;
    void this.flush();
  }

  heartbeat(): void {
    if (this.snapshot.closed) {
      return;
    }
    this.update(false);
  }

  finish(): void {
    if (!this.snapshot.closed) {
      this.update(true);
    }
  }

  private update(closed: boolean): void {
    this.snapshot = {
      ...this.snapshot,
      updated_ms: Math.max(Date.now(), this.snapshot.updated_ms + 1),
      revision: this.snapshot.revision + 1,
      closed,
    };
    this.pending = true;
    void this.flush();
  }

  flush(): Promise<void> {
    if (this.writing) {
      return this.writing;
    }
    this.writing = this.persist().finally(() => {
      this.writing = undefined;
    });
    return this.writing;
  }

  private async persist(): Promise<void> {
    while (this.pending) {
      const snapshot = this.snapshot;
      try {
        await this.sink.write(snapshot);
        // The row is committed before the private refresh notification is published.
        await this.sink.refresh(snapshot.uid);
        this.failures = 0;
        this.pending = snapshot !== this.snapshot;
      } catch {
        this.failures++;
        this.logger.warn(
          `[LEADING_V2_SCHED] Progress reporting pending for run ${snapshot.run_id}`,
        );
        // Bound retention after execution has ended, including missing-table deployments.
        if (snapshot.closed && this.failures >= 4) {
          this.remove();
        }
        return;
      }
    }
    if (this.snapshot.closed) {
      this.remove();
    }
  }
}
