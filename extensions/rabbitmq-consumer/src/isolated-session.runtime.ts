import { SessionManager } from "@mariozechner/pi-coding-agent";

/** Only a private copy is opened for writing; the published checkpoint is immutable. */
export function appendRecoveryContext(
  file: string,
  request: string,
  originalRequest?: string,
): void {
  const manager = SessionManager.open(file);
  if (originalRequest) {
    manager.appendCustomEntry("rabbitmq-original-input", { message: originalRequest });
  }
  manager.appendMessage({ role: "user", content: request, timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant",
    content: [
      {
        type: "text",
        text: "上一轮执行尚未确认完成。保留用户要求；不要假定工具操作成功，也不要自动重试发送、提交等外部操作，须先核对执行结果。",
      },
    ],
    api: "openai-responses",
    provider: "openclaw",
    model: "recovery-checkpoint",
    stopReason: "stop",
    timestamp: Date.now(),
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
}

/** Custom records remain in the full transcript but Pi does not send them to the model. */
export function appendOriginalInput(file: string, request: string): void {
  const manager = SessionManager.open(file);
  if (
    !manager
      .getEntries()
      .some(
        (entry) =>
          entry.type === "custom" &&
          entry.customType === "rabbitmq-original-input" &&
          (entry.data as { message?: unknown } | undefined)?.message === request,
      )
  ) {
    manager.appendCustomEntry("rabbitmq-original-input", { message: request });
  }
}
