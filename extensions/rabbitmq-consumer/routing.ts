import { createHash } from "node:crypto";

// Shared by publishers and consumers. This entrypoint does not load OpenClaw or connect to a broker.
type Identity = { userId: string; sessionId: string; historyId: number };
export class InvalidDelivery extends Error {
  constructor() {
    super("Invalid cluster identity or unexpected destination queue");
  }
}
export function scopeForTurn(namespace: string, turn: Identity) {
  if (
    !/^[a-z0-9_-]{1,48}$/u.test(namespace) ||
    !/^[a-z0-9_-]{1,48}$/u.test(turn.userId) ||
    !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,127}$/u.test(turn.sessionId) ||
    turn.sessionId.endsWith(".") ||
    !Number.isSafeInteger(turn.historyId) ||
    turn.historyId <= 0
  ) {
    throw new InvalidDelivery();
  }
  return createHash("sha256")
    .update(JSON.stringify([namespace, turn.userId, turn.sessionId.toLowerCase()]))
    .digest("hex");
}

export function shardQueue(base: string, namespace: string, index: number) {
  return [base, namespace, index].join(".");
}

export function routeTurn(
  base: string,
  config: { namespace: string; shardCount: number },
  turn: Identity,
  kind: "chat" | "cancel" = "chat",
) {
  if (!Number.isInteger(config.shardCount) || config.shardCount < 1 || config.shardCount > 256) {
    throw new Error("Invalid shard count");
  }
  const hash = scopeForTurn(config.namespace, turn);
  const index = Number.parseInt(hash.slice(0, 8), 16) % config.shardCount;
  return shardQueue(base, config.namespace, index) + (kind === "cancel" ? ".control" : "");
}
