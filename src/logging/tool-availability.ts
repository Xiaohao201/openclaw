/** The catalog can be large. Even sorting and redacting names is debug-only. */
export function debugToolAvailability(
  logger: { isEnabled: (level: "debug") => boolean; debug: (message: string) => void },
  build: () => string | Record<string, unknown>,
) {
  if (!logger.isEnabled("debug")) {
    return;
  }
  const event = build();
  logger.debug(typeof event === "string" ? event : `tool-availability ${JSON.stringify(event)}`);
}

/** Names and policy stages only: never log tool arguments, schemas, or credentials. */
export function formatToolAvailability(params: {
  stage: string;
  available: Iterable<string>;
  before?: Iterable<string>;
  runId?: string;
  sessionKey?: string;
}): string {
  const available = [...new Set(params.available)].toSorted();
  const allowed = new Set(available);
  const removed = params.before
    ? [...new Set(params.before)].filter((name) => !allowed.has(name)).toSorted()
    : [];
  return `tool-availability ${JSON.stringify({
    stage: params.stage,
    runId: params.runId,
    sessionKey: params.sessionKey,
    available,
    removed,
  })}`;
}
