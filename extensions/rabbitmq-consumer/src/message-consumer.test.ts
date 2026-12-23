import type amqplib from "amqplib";
import { describe, expect, it, vi } from "vitest";
import { createMessageConsumer, type MessageConsumerDeps } from "./message-consumer.js";

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

function msgOf(payload: unknown): amqplib.ConsumeMessage {
  return { content: Buffer.from(JSON.stringify(payload)) } as amqplib.ConsumeMessage;
}

function chatPayload(historyId: number, userId: string, sessionId = "s1") {
  return { id: historyId, message: `msg-${historyId}`, user_id: userId, session_id: sessionId };
}

function makeGate() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

function makeDeps(overrides?: Partial<MessageConsumerDeps>): MessageConsumerDeps {
  return {
    logger: logger as never,
    runWarmup: vi.fn().mockResolvedValue(undefined),
    runChat: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe("createMessageConsumer", () => {
  it("uses the stored identity for legacy deliveries and their cancellation receipts", async () => {
    const ready = makeGate();
    const done = makeGate();
    const observed = vi.fn(async () => {});
    const identity = { historyId: 1, userId: "1749", sessionId: "s1" };
    const runChat = vi.fn(async () => {
      ready.resolve();
      await done.promise;
    });
    const handler = createMessageConsumer(
      makeDeps({ runChat, resolveLegacy: async () => identity, onCancellationObserved: observed }),
    );
    const first = handler(msgOf({ id: 1, message: "hello", user_id: "1749" }));
    await ready.promise;
    try {
      expect(runChat).toHaveBeenCalledWith(
        expect.objectContaining(identity),
        expect.any(AbortSignal),
      );
      await handler(msgOf({ type: "cancel", id: 1, user_id: "1749", session_id: "s1" }));
      expect(observed).toHaveBeenCalledWith(expect.objectContaining(identity));
    } finally {
      done.resolve();
      await first;
    }
  });
  it("releases the conversation lane on cancellation while cleanup is still running", async () => {
    const cleanup = makeGate();
    const started: number[] = [];
    const runChat = vi.fn(async (message: { historyId: number }) => {
      started.push(message.historyId);
      if (message.historyId === 1) {
        await cleanup.promise;
      }
    });
    const handler = createMessageConsumer(makeDeps({ runChat }));
    const first = handler(msgOf(chatPayload(1, "1749")));
    await tick();
    await handler(msgOf({ type: "cancel", id: 1, user_id: "1749", session_id: "s1" }));
    const second = handler(msgOf(chatPayload(2, "1749")));
    try {
      await tick();
      expect(started).toEqual([1, 2]);
      await first;
      await handler(msgOf(chatPayload(1, "1749")));
      expect(started).toEqual([1, 2]);
    } finally {
      cleanup.resolve();
      await Promise.all([first, second]);
    }
  });
  it("releases the lane but keeps production ACK pending through durable cancellation and cleanup", async () => {
    const receipt = makeGate();
    const cleanup = makeGate();
    const ack = vi.fn();
    const runChat = vi.fn(async (msg: { historyId: number }) => {
      if (msg.historyId === 1) {
        await cleanup.promise;
      }
    });
    const handler = createMessageConsumer(
      makeDeps({ runChat, onCancellationObserved: () => receipt.promise }),
    );
    const first = handler(msgOf(chatPayload(1, "1749"))).then(ack);
    await tick();
    const cancel = handler(msgOf({ type: "cancel", id: 1, user_id: "1749", session_id: "s1" }));
    const next = handler(msgOf(chatPayload(2, "1749")));
    await tick();
    expect(runChat).toHaveBeenCalledTimes(2);
    expect(ack).not.toHaveBeenCalled();
    cleanup.resolve();
    await tick();
    expect(ack).not.toHaveBeenCalled();
    receipt.resolve();
    await Promise.all([first, cancel, next]);
    expect(ack).toHaveBeenCalledOnce();
  });
  it("serializes messages from the same user and session in delivery order", async () => {
    const gate1 = makeGate();
    const started: number[] = [];
    const runChat = vi.fn(async (chatMsg: { historyId: number }) => {
      started.push(chatMsg.historyId);
      if (chatMsg.historyId === 1) {
        await gate1.promise;
      }
    });
    const handler = createMessageConsumer(makeDeps({ runChat: runChat as never }));

    const p1 = handler(msgOf(chatPayload(1, "1749")));
    const p2 = handler(msgOf(chatPayload(2, "1749")));

    await tick();
    // Message 2 must wait for message 1's full turn.
    expect(started).toEqual([1]);

    gate1.resolve();
    await Promise.all([p1, p2]);
    expect(started).toEqual([1, 2]);
  });

  it("runs the same user's different window sessions concurrently", async () => {
    const gate1 = makeGate();
    const started: number[] = [];
    const runChat = vi.fn(async (chatMsg: { historyId: number }) => {
      started.push(chatMsg.historyId);
      if (chatMsg.historyId === 1) {
        await gate1.promise;
      }
    });
    const handler = createMessageConsumer(makeDeps({ runChat: runChat as never }));

    const p1 = handler(msgOf(chatPayload(1, "1749", "window-a")));
    const p2 = handler(msgOf(chatPayload(2, "1749", "window-b")));

    await tick();
    expect(started).toEqual([1, 2]);
    await p2;

    gate1.resolve();
    await p1;
  });

  it("does not merge legacy messages that have no session id", async () => {
    const gate1 = makeGate();
    const started: number[] = [];
    const runChat = vi.fn(async (chatMsg: { historyId: number }) => {
      started.push(chatMsg.historyId);
      if (chatMsg.historyId === 1) {
        await gate1.promise;
      }
    });
    const handler = createMessageConsumer(makeDeps({ runChat: runChat as never }));

    const p1 = handler(msgOf(chatPayload(1, "1749", "")));
    const p2 = handler(msgOf(chatPayload(2, "1749", "")));

    await tick();
    expect(started).toEqual([1, 2]);
    await p2;

    gate1.resolve();
    await p1;
  });

  it("runs different users' messages concurrently", async () => {
    const gate1 = makeGate();
    const started: number[] = [];
    const runChat = vi.fn(async (chatMsg: { historyId: number }) => {
      started.push(chatMsg.historyId);
      if (chatMsg.historyId === 1) {
        await gate1.promise;
      }
    });
    const handler = createMessageConsumer(makeDeps({ runChat: runChat as never }));

    const p1 = handler(msgOf(chatPayload(1, "1749")));
    const p2 = handler(msgOf(chatPayload(2, "2005")));

    await tick();
    // User 2005 starts (and finishes) while user 1749 is still mid-turn.
    expect(started).toEqual([1, 2]);
    await p2;

    gate1.resolve();
    await p1;
  });

  it("serializes a warmup with the same user's next chat message", async () => {
    const warmupGate = makeGate();
    const order: string[] = [];
    const runWarmup = vi.fn(async (userId: string) => {
      order.push(`warmup:${userId}`);
      await warmupGate.promise;
    });
    const runChat = vi.fn(async (chatMsg: { historyId: number }) => {
      order.push(`chat:${chatMsg.historyId}`);
    });
    const handler = createMessageConsumer(
      makeDeps({ runWarmup: runWarmup as never, runChat: runChat as never }),
    );

    const p1 = handler(msgOf({ type: "warmup", user_id: "1749", session_id: "s1" }));
    const p2 = handler(msgOf(chatPayload(1, "1749")));

    await tick();
    expect(order).toEqual(["warmup:1749"]);

    warmupGate.resolve();
    await Promise.all([p1, p2]);
    expect(order).toEqual(["warmup:1749", "chat:1"]);
  });

  it("resolves unparseable messages without entering any chain", async () => {
    const deps = makeDeps();
    const handler = createMessageConsumer(deps);

    await expect(
      handler({ content: Buffer.from("not json") } as amqplib.ConsumeMessage),
    ).resolves.toBeUndefined();
    expect(deps.runChat).not.toHaveBeenCalled();
    expect(deps.runWarmup).not.toHaveBeenCalled();
  });

  it("propagates a chat failure so the caller can nack", async () => {
    const runChat = vi.fn().mockRejectedValue(new Error("pipeline down"));
    const handler = createMessageConsumer(makeDeps({ runChat }));

    await expect(handler(msgOf(chatPayload(1, "1749")))).rejects.toThrow("pipeline down");

    // A failed turn does not wedge the user's chain: the next message runs.
    runChat.mockResolvedValue(undefined);
    await expect(handler(msgOf(chatPayload(2, "1749")))).resolves.toBeUndefined();
    expect(runChat).toHaveBeenCalledTimes(2);
  });

  it("delivers cancellation immediately while the matching chat is still running", async () => {
    const started = makeGate();
    const release = makeGate();
    let observedSignal: AbortSignal | undefined;
    const runChat = vi.fn(async (_chatMsg: unknown, signal: AbortSignal) => {
      observedSignal = signal;
      started.resolve();
      await release.promise;
    });
    const handler = createMessageConsumer(makeDeps({ runChat: runChat as never }));

    const chat = handler(msgOf(chatPayload(17, "42", "window-1")));
    await started.promise;
    await handler(msgOf({ type: "cancel", id: 17, user_id: "42", session_id: "window-1" }));

    expect(observedSignal?.aborted).toBe(true);
    release.resolve();
    await chat;
  });

  it("does not cancel a turn when the user or session does not match", async () => {
    const started = makeGate();
    const release = makeGate();
    let observedSignal: AbortSignal | undefined;
    const runChat = vi.fn(async (_chatMsg: unknown, signal: AbortSignal) => {
      observedSignal = signal;
      started.resolve();
      await release.promise;
    });
    const handler = createMessageConsumer(makeDeps({ runChat: runChat as never }));

    const chat = handler(msgOf(chatPayload(17, "42", "window-1")));
    await started.promise;
    await handler(msgOf({ type: "cancel", id: 17, user_id: "other", session_id: "window-1" }));

    expect(observedSignal?.aborted).toBe(false);
    release.resolve();
    await chat;
  });

  it("remembers a cancellation that reaches the control queue before the chat delivery", async () => {
    let observedSignal: AbortSignal | undefined;
    const runChat = vi.fn(async (_chatMsg: unknown, signal: AbortSignal) => {
      observedSignal = signal;
    });
    const handler = createMessageConsumer(makeDeps({ runChat: runChat as never }));

    await handler(msgOf({ type: "cancel", id: 17, user_id: "42", session_id: "window-1" }));
    await handler(msgOf(chatPayload(17, "42", "window-1")));

    expect(observedSignal?.aborted).toBe(true);
  });
});
