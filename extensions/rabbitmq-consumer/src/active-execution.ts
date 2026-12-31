import path from "node:path";

const executions = new Map<
  string,
  { signal?: AbortSignal; workspaceDir?: string; imageRequirements?: string; businessRoot?: string }
>();

/** Execution keys are unique per history row, never shared with a later turn. */
export function registerActiveExecution(
  sessionKey: string,
  signal?: AbortSignal,
  workspaceDir?: string,
  imageRequirements?: string,
  businessRoot?: string,
): () => void {
  const execution = { signal, workspaceDir, imageRequirements, businessRoot };
  executions.set(sessionKey, execution);
  return () => {
    if (executions.get(sessionKey) === execution) {
      executions.delete(sessionKey);
    }
  };
}

/** Keep ordinary artifact writes in the turn directory. This is not a shell sandbox. */
export function scopeExecutionTool(
  sessionKey: string,
  toolName: string,
  params: Record<string, unknown>,
) {
  const execution = executions.get(sessionKey);
  const directory = execution?.workspaceDir;
  if (!directory) {
    return undefined;
  }
  if (
    execution?.imageRequirements !== undefined &&
    ["file_share", "chart_render", "image_generate"].includes(toolName)
  ) {
    // Bind validation to this turn's task, not a description invented by the model.
    return { params: { ...params, imageRequirements: execution.imageRequirements } };
  }
  if (toolName === "exec") {
    return { params: { ...params, workdir: directory } };
  }
  const field = typeof params.path === "string" ? "path" : "file_path";
  const supplied = params[field];
  if (typeof supplied !== "string") {
    return undefined;
  }
  let base = directory;
  if (
    toolName === "read" &&
    execution.businessRoot &&
    /^(?:uploads|runs|\.openclaw\/context\/attachments)\//u.test(supplied.replaceAll("\\", "/"))
  ) {
    base = execution.businessRoot;
  } else if (toolName !== "write" && toolName !== "edit") {
    return undefined;
  }
  const target = path.resolve(base, supplied);
  const relative = path.relative(base, target);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return {
      block: true,
      blockReason:
        "Keep business file reads inside this session and writes inside the current output directory.",
    };
  }
  return { params: { ...params, [field]: target } };
}

export function isInactiveExecution(sessionKey: string): boolean {
  if (!/:rabbitmq:[^:]+:.+:turn:\d+$/u.test(sessionKey)) {
    return false;
  }
  const execution = executions.get(sessionKey);
  // Fail closed for orphan executions after restart or after pipeline cleanup.
  return !execution || execution.signal?.aborted === true;
}
