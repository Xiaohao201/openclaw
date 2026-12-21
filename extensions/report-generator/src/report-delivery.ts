/** Chat identity captured when the report task was created, never the active UI window. */
export type ReportDelivery = { sessionId: string; historyId: number };

export function resolveReportDelivery(params: Record<string, unknown>): ReportDelivery | undefined {
  const { sessionId, historyId } = params;
  if (
    typeof sessionId !== "string" ||
    !sessionId.trim() ||
    typeof historyId !== "number" ||
    !Number.isSafeInteger(historyId) ||
    historyId <= 0
  ) {
    // Legacy tasks remain durable in history but cannot claim a live chat window.
    return undefined;
  }
  return { sessionId, historyId };
}
