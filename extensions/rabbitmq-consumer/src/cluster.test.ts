import { afterEach, expect, it, vi } from "vitest";
import { routeTurn } from "../routing.js";
import { clusterSettings, withHeartbeat } from "./cluster.js";
const config = {
  enabled: true,
  namespace: "tenant",
  workerId: "a",
  shardCount: 4,
  shards: [0, 1],
  storage: { kind: "directory", root: "shared" },
};
const turn = { userId: "41", sessionId: "S", historyId: 1 };
afterEach(() => vi.useRealTimers());

it("does not change single-node defaults and rejects ambiguous shard assignments", () => {
  expect(clusterSettings(undefined)).toBeUndefined();
  expect(clusterSettings({ enabled: false })).toBeUndefined();
  expect(clusterSettings(config)).toEqual(config);
  expect(clusterSettings({ ...config, useHistoryDatabase: true })?.useHistoryDatabase).toBe(true);
  expect(
    clusterSettings({ ...config, storage: { kind: "nas", root: "/private/share" } })?.storage.kind,
  ).toBe("nas");
  for (const bad of [
    { relay: true },
    { useHistoryDatabase: "false" },
    { shards: [4] },
    { shards: [0, 0] },
    { shards: [] },
    { namespace: "../a" },
    { storage: { kind: "oss", bucket: "public" } },
    { enabled: "true" },
  ]) {
    expect(() => clusterSettings({ ...config, ...bad })).toThrow();
  }
});
it("routes by conversation independent of the individual request", () => {
  const queue = routeTurn("MessageProxy", config, turn);
  expect(routeTurn("MessageProxy", config, turn, "cancel")).toBe(queue + ".control");
  expect(() => routeTurn("MessageProxy", { ...config, shardCount: 0 }, turn)).toThrow();
  expect(queue).toMatch(/^MessageProxy\.tenant\.[0-3]$/);
  expect(routeTurn("MessageProxy", config, { ...turn, historyId: 6, sessionId: "s" })).toBe(queue);
  expect(() => routeTurn("MessageProxy", config, { ...turn, userId: "../x" })).toThrow();
});
it("keeps the same four shard assignments when switching to the test queue base", () => {
  const routing = { namespace: "prod", shardCount: 4 };
  const queues = new Set<string>();
  for (let index = 0; index < 64; index++) {
    const message = { ...turn, sessionId: `test-${index}` };
    const original = routeTurn("MessageProxy", routing, message);
    const queue = routeTurn("MessageProxy_test", routing, message);
    expect(queue).toBe(original.replace(/^MessageProxy\./u, "MessageProxy_test."));
    expect(routeTurn("MessageProxy_test", routing, message, "cancel")).toBe(queue + ".control");
    queues.add(queue);
  }
  expect(queues).toEqual(
    new Set([
      "MessageProxy_test.prod.0",
      "MessageProxy_test.prod.1",
      "MessageProxy_test.prod.2",
      "MessageProxy_test.prod.3",
    ]),
  );
});
it("allows only one unambiguous MinIO prefix segment", () => {
  const parse = (prefix: string) =>
    clusterSettings({
      ...config,
      storage: {
        kind: "minio",
        bucket: "shared-test",
        endpoint: "https://minio.test",
        region: "us-east-1",
        prefix,
      },
    });
  expect(parse("oc-prod")?.storage).toMatchObject({ prefix: "oc-prod" });
  for (const prefix of ["", "a/b", "../b", "a/", "a\\b", "/a", "a%2fb", "a*", "a "]) {
    expect(() => parse(prefix)).toThrow();
  }
});
it("accepts MinIO API origins, requiring explicit opt-in for private HTTP", () => {
  const parse = (endpoint: string, allowInsecureHttp = false) =>
    clusterSettings({
      ...config,
      storage: {
        kind: "minio",
        bucket: "oc-private",
        region: "us-east-1",
        endpoint,
        allowInsecureHttp,
      },
    });
  expect(parse("https://minio.test:9000")?.storage.kind).toBe("minio");
  expect(parse("http://192.168.1.7:9000", true)?.storage.kind).toBe("minio");
  expect(() => parse("http://192.168.1.7:9000")).toThrow();
  for (const value of [
    "http://public.test",
    "http://169.254.169.254",
    "https://bad@host",
    "https://host?x",
    "https://host:70000",
    "https://host:9001/browser/private",
    "https://host/../",
    "http://10.0.0.999",
  ]) {
    expect(() => parse(value, true)).toThrow();
  }
});
it("aborts a worker that loses a lease and always releases it", async () => {
  vi.useFakeTimers();
  const release = vi.fn().mockResolvedValue(undefined);
  const renew = vi.fn().mockResolvedValue(false);
  const shutdown = new AbortController();
  const task = withHeartbeat({ renew, release }, shutdown.signal, async (signal) => {
    await new Promise<void>((res) => signal.addEventListener("abort", () => res()));
    signal.throwIfAborted();
  });
  const result = expect(task).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(20000);
  await result;
  expect(renew).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
it("releases on error and stops a hung renewal before the lease expires", async () => {
  vi.useFakeTimers();
  const lease = {
    renew: vi.fn(() => new Promise<boolean>(() => {})),
    release: vi.fn(async () => {}),
  };
  const shutdown = new AbortController();
  await expect(
    withHeartbeat(lease, shutdown.signal, async () => {
      throw new Error("offline");
    }),
  ).rejects.toThrow("offline");
  const task = withHeartbeat(lease, shutdown.signal, async (signal) => {
    await new Promise<void>((res) => signal.addEventListener("abort", () => res()));
    signal.throwIfAborted();
  });
  const result = expect(task).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(50000);
  await result;
  expect(lease.release).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});
