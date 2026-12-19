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
