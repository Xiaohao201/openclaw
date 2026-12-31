import type amqplib from "amqplib";
import type { PluginLogger } from "../api.js";

/** Optional per-machine preference. Every configured shard stays subscribed. */
export function primaryShards(raw: string | undefined, subscribed: readonly number[]) {
  if (!raw?.trim()) {
    return undefined;
  }
  const ids = raw.split(",").map((value) => value.trim());
  const selected = new Set(ids.map(Number));
  if (
    ids.some((id) => !/^(0|[1-9]\d*)$/u.test(id) || !subscribed.includes(Number(id))) ||
    selected.size !== ids.length
  ) {
    throw new Error("OPENCLAW_PRIMARY_SHARDS must list unique subscribed shard numbers");
  }
  return selected;
}

/** Classic single-active queues do not preempt a running backup on primary recovery. */
export async function subscribeStandby(
  channel: amqplib.Channel,
  queue: string,
  receive: (msg: amqplib.ConsumeMessage | null) => Promise<void>,
  logger: PluginLogger,
) {
  let inFlight = 0;
  let shouldYield = true;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  channel.once("close", () => {
    closed = true;
    clearTimeout(timer);
  });
  const consume = () =>
    channel.consume(queue, async (msg) => {
      // Also catch a short outage that began and ended between two polls.
      shouldYield = true;
      inFlight++;
      try {
        await receive(msg);
      } finally {
        inFlight--;
      }
    });
  let subscription = await consume();

  const check = async () => {
    try {
      const { consumerCount, messageCount } = await channel.checkQueue(queue);
      if (consumerCount === 1) {
        shouldYield = true;
      }
      // Only the designated backup ever yields. Wait for its entire prefetch window
      // and the backlog to drain, and never cancel the last known subscription.
      if (!closed && shouldYield && consumerCount === 2 && !inFlight && !messageCount) {
        shouldYield = false;
        await channel.cancel(subscription.consumerTag);
        if (!closed) {
          subscription = await consume();
          logger.info(`[RABBITMQ] Rejoined as standby: ${queue}`);
        }
      }
    } catch {
      // Losing the subscription must enter the normal reconnect loop.
      if (!closed) {
        logger.warn(`[RABBITMQ] Standby check failed, reconnecting: ${queue}`);
        await channel.close().catch(() => {});
      }
      return;
    }
    schedule();
  };
  function schedule() {
    if (!closed) {
      timer = setTimeout(() => void check(), 5_000);
      timer.unref();
    }
  }
  schedule();
}
