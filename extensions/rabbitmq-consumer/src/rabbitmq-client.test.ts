import { EventEmitter } from "node:events";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { routeTurn } from "../routing.js";
import { createMessageConsumer } from "./message-consumer.js";
import { primaryShards } from "./shard-preference.js";

const { mockConnect } = vi.hoisted(() => ({ mockConnect: vi.fn() }));
vi.mock("amqplib", () => ({ default: { connect: mockConnect } }));

const { RabbitMqClient } = await import("./rabbitmq-client.js");
import type { RabbitMqConfig } from "./types.js";

class FakeChannel extends EventEmitter {
  assertQueue = vi.fn().mockResolvedValue(undefined);
  checkQueue = vi.fn().mockResolvedValue({ consumerCount: 2, messageCount: 0 });
  cancel = vi.fn().mockResolvedValue(undefined);
  prefetch = vi.fn().mockResolvedValue(undefined);
  consume = vi.fn().mockResolvedValue(undefined);
  ack = vi.fn();
  nack = vi.fn();
  close = vi.fn().mockImplementation(async () => {
    this.emit("close");
  });
}

class FakeConnection extends EventEmitter {
  channel = new FakeChannel();
  createChannel = vi.fn().mockImplementation(async () => this.channel);
  close = vi.fn().mockImplementation(async () => {
    this.emit("close");
  });
}

const config: RabbitMqConfig = {
  host: "localhost",
  port: 5672,
  user: "guest",
  password: "guest",
  queue: "chat",
  reportTaskQueue: "report_tasks",
  prefetch: 6,
};

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const flush = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => vi.clearAllMocks());

it("keeps subscriptions when the plan changes during a probe or the broker disagrees", async () => {
  vi.useFakeTimers();
  const conn = new FakeConnection();
  const ch = conn.channel;
  const detach = vi.fn();
  const membership = {
    connected: () => detach,
    standby: vi.fn().mockReturnValue({ owner: "a", count: 3 }),
  };
  const probe = createDeferred<{ consumerCount: number; messageCount: number }>();
  ch.consume.mockResolvedValue({ consumerTag: "auto" });
  ch.checkQueue.mockReturnValueOnce(probe.promise);
  mockConnect.mockResolvedValue(conn);
  const client = new RabbitMqClient({ ...config, membership, singleActive: true }, logger, vi.fn());
  const run = client.start();
  try {
    await vi.advanceTimersByTimeAsync(5_000);
    membership.standby.mockReturnValue({ owner: "c", count: 3 });
    probe.resolve({ consumerCount: 3, messageCount: 0 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ch.cancel).not.toHaveBeenCalled();
    ch.checkQueue.mockResolvedValue({ consumerCount: 3, messageCount: 0 });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(ch.cancel).toHaveBeenCalledExactlyOnceWith("auto");
  } finally {
    await client.stop();
    await run;
    expect(detach).toHaveBeenCalledOnce();
    vi.useRealTimers();
  }
});

describe("two-worker shard preference", () => {
  it("keeps existing deployments unchanged and validates the preferred subset", () => {
    expect(primaryShards(undefined, [0, 1, 2, 3])).toBeUndefined();
    expect(primaryShards("0, 1", [0, 1, 2, 3])).toEqual(new Set([0, 1]));
    for (const invalid of ["0,0", "0,", "-1", "2", "0,1x", "1.0"]) {
      expect(() => primaryShards(invalid, [0, 1])).toThrow("OPENCLAW_PRIMARY_SHARDS");
    }
  });

  it("yields only an idle backup to its peer and remains subscribed for the next failure", async () => {
    vi.useFakeTimers();
    const conn = new FakeConnection();
    const ch = conn.channel;
    const controls = new FakeChannel();
    conn.createChannel.mockResolvedValueOnce(ch).mockResolvedValueOnce(controls);
    ch.consume
      .mockResolvedValueOnce({ consumerTag: "first" })
      .mockResolvedValue({ consumerTag: "next" });
    ch.checkQueue.mockResolvedValueOnce({ consumerCount: 1, messageCount: 0 });
    mockConnect.mockResolvedValue(conn);
    const turn = createDeferred<void>();
    const client = new RabbitMqClient(
      { ...config, singleActive: true, standby: true },
      logger,
      () => turn.promise,
      vi.fn(),
    );
    const run = client.start();
    try {
      await vi.advanceTimersByTimeAsync(5_000);
      expect(ch.cancel).not.toHaveBeenCalled();
      const delivery = ch.consume.mock.calls[0][1]({ content: Buffer.from("working") });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(ch.cancel).not.toHaveBeenCalled();
      turn.resolve();
      await delivery;
      ch.checkQueue.mockResolvedValueOnce({ consumerCount: 2, messageCount: 1 });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(ch.cancel).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(ch.cancel).toHaveBeenCalledExactlyOnceWith("first");
      expect(ch.consume).toHaveBeenCalledTimes(2);
      expect(controls.cancel).not.toHaveBeenCalled();
      expect(controls.consume).toHaveBeenCalledTimes(1);
      await ch.consume.mock.calls[1][1]({ content: Buffer.from("second failure") });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(ch.cancel).toHaveBeenLastCalledWith("next");
      expect(ch.consume).toHaveBeenCalledTimes(3);
      expect(ch.ack).toHaveBeenCalledTimes(2);
    } finally {
      turn.resolve();
      await client.stop();
      await run;
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  });
});

describe("RabbitMqClient connection resilience", () => {
  it("rejects a wrong shard or missing identity without disrupting the next delivery", async () => {
    const conn = new FakeConnection();
    mockConnect.mockResolvedValue(conn);
    const routing = { base: "chat", namespace: "ns", shardCount: 2 };
    const correct = { userId: "42", sessionId: "a", historyId: 1 };
    const queue = routeTurn(routing.base, routing, correct);
    const runChat = vi.fn(async () => {});
    const consume = createMessageConsumer({ logger, routing, runChat, runWarmup: vi.fn() });
    const client = new RabbitMqClient({ ...config, queue, singleActive: true }, logger, consume);
    void client.start();
    try {
      await flush();
      const receive = conn.channel.consume.mock.calls[0][1];
      expect(queue).toBe("chat.ns.1");
      for (const session of ["d", "", "a"]) {
        await receive({
          content: Buffer.from(
            JSON.stringify({ id: 1, message: "hello", user_id: "42", session_id: session }),
          ),
        });
      }
      expect(runChat).toHaveBeenCalledOnce();
      expect(conn.channel.ack).toHaveBeenCalledOnce();
      expect(conn.channel.nack).toHaveBeenCalledTimes(2);
      expect(conn.channel.close).not.toHaveBeenCalled();
    } finally {
      await client.stop();
    }
  });
  it("attaches a connection 'error' handler so a drop never crashes the process", async () => {
    const conn = new FakeConnection();
    mockConnect.mockResolvedValue(conn);

    const client = new RabbitMqClient(config, logger as never, vi.fn());
    void client.start();
    await flush();

    expect(conn.listenerCount("error")).toBeGreaterThan(0);
    expect(() => conn.emit("error", new Error("Unexpected close"))).not.toThrow();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("Connection error: Unexpected close"),
    );

    await client.stop();
  });
});

describe("RabbitMqClient concurrency", () => {
  it("consumes cancellation controls on an independent channel", async () => {
    const conn = new FakeConnection();
    const chatChannel = new FakeChannel();
    const controlChannel = new FakeChannel();
    conn.createChannel
      .mockImplementationOnce(async () => chatChannel)
      .mockImplementationOnce(async () => controlChannel);
    mockConnect.mockResolvedValue(conn);
    const controlHandler = vi.fn().mockResolvedValue(undefined);

    const client = new RabbitMqClient(config, logger as never, vi.fn(), controlHandler);
    void client.start();
    await flush();

    expect(controlChannel.assertQueue).toHaveBeenCalledWith("chat.control", { durable: true });
    const consumeControl = controlChannel.consume.mock.calls[0]?.[1] as (
      msg: unknown,
    ) => Promise<void>;
    const cancelMsg = { content: Buffer.from('{"type":"cancel"}') };
    await consumeControl(cancelMsg);
    expect(controlHandler).toHaveBeenCalledWith(cancelMsg);
    expect(controlChannel.ack).toHaveBeenCalledWith(cancelMsg);

    await client.stop();
    expect(chatChannel.close).toHaveBeenCalledOnce();
    expect(controlChannel.close).toHaveBeenCalledOnce();
    expect(conn.close).toHaveBeenCalledOnce();
  });

  it("interrupts backoff when stopping a disconnected consumer", async () => {
    mockConnect.mockRejectedValueOnce(new Error("offline"));
    const client = new RabbitMqClient(config, logger, vi.fn());
    const done = vi.fn();
    const run = client.start().then(done);
    await flush();
    await client.stop();
    await flush();
    expect(done).toHaveBeenCalledOnce();
    await run;
  });

  it("applies the configured prefetch to the channel", async () => {
    const conn = new FakeConnection();
    mockConnect.mockResolvedValue(conn);

    const client = new RabbitMqClient(config, logger as never, vi.fn());
    void client.start();
    await flush();

    expect(conn.channel.prefetch).toHaveBeenCalledWith(6);

    await client.stop();
  });

  it("acks each message independently — a slow handler never blocks a fast one's ack", async () => {
    const conn = new FakeConnection();
    mockConnect.mockResolvedValue(conn);

    let releaseSlow!: () => void;
    const slowDone = new Promise<void>((r) => {
      releaseSlow = r;
    });
    const handler = vi.fn((msg: { content: Buffer }) =>
      msg.content.toString() === "slow" ? slowDone : Promise.resolve(),
    );

    const client = new RabbitMqClient(config, logger as never, handler as never);
    void client.start();
    await flush();

    const consumeCb = conn.channel.consume.mock.calls[0]?.[1] as (msg: unknown) => Promise<void>;
    const slowMsg = { content: Buffer.from("slow") };
    const fastMsg = { content: Buffer.from("fast") };

    void consumeCb(slowMsg);
    void consumeCb(fastMsg);
    await flush();

    // The fast message is acked while the slow one is still in flight.
    expect(conn.channel.ack).toHaveBeenCalledTimes(1);
    expect(conn.channel.ack).toHaveBeenCalledWith(fastMsg);

    releaseSlow();
    await flush();
    expect(conn.channel.ack).toHaveBeenCalledTimes(2);
    expect(conn.channel.ack).toHaveBeenLastCalledWith(slowMsg);

    await client.stop();
  });

  it("does not nack or reject when the channel closes before a successful ack", async () => {
    const conn = new FakeConnection();
    const channelClosed = new Error("Channel closed");
    conn.channel.ack.mockImplementation(() => {
      throw channelClosed;
    });
    conn.channel.nack.mockImplementation(() => {
      throw channelClosed;
    });
    mockConnect.mockResolvedValue(conn);

    const client = new RabbitMqClient(
      config,
      logger as never,
      vi.fn().mockResolvedValue(undefined),
    );
    void client.start();
    await flush();

    const consumeCb = conn.channel.consume.mock.calls[0]?.[1] as (msg: unknown) => Promise<void>;
    const msg = { content: Buffer.from("completed") };

    await expect(consumeCb(msg)).resolves.toBeUndefined();
    expect(conn.channel.ack).toHaveBeenCalledWith(msg);
    expect(conn.channel.nack).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to ack message: Error: Channel closed"),
    );

    await client.stop();
  });

  it("does not reject when nack races with a closed channel", async () => {
    const conn = new FakeConnection();
    conn.channel.nack.mockImplementation(() => {
      throw new Error("Channel closed");
    });
    mockConnect.mockResolvedValue(conn);
    const handlerError = new Error("handler failed");

    const client = new RabbitMqClient(
      config,
      logger as never,
      vi.fn().mockRejectedValue(handlerError),
    );
    void client.start();
    await flush();

    const consumeCb = conn.channel.consume.mock.calls[0]?.[1] as (msg: unknown) => Promise<void>;

    await expect(consumeCb({ content: Buffer.from("failed") })).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("Message handler error: Error: handler failed"),
    );
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to nack message: Error: Channel closed"),
    );

    await client.stop();
  });
});
