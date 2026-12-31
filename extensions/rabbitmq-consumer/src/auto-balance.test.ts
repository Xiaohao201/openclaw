import { readFileSync } from "node:fs";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { describe, expect, it, vi } from "vitest";
import {
  allocateShards,
  createWorkerId,
  createWorkersTable,
  startBalancer,
} from "./auto-balance.js";
import { clusterSettings } from "./cluster.js";

const shared = {
  enabled: true,
  autoBalance: true,
  namespace: "prod",
  shardCount: 4,
  useHistoryDatabase: true,
  storage: { kind: "directory", root: "shared" },
};

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const member = (id: string) => ({ worker_id: id, shard_count: 4 });

it("uses the same registry definition for preprovisioned and first-run deployments", () => {
  const sql = readFileSync(new URL("../migrations/workers.sql", import.meta.url), "utf8");
  expect(sql.trim().replaceAll("\r\n", "\n")).toBe(createWorkersTable + ";");
});

it("discards a stale plan and ignores a late heartbeat after reconnect", async () => {
  vi.useFakeTimers();
  const rows = [member("a"), member("b")];
  const slow = createDeferred<typeof rows>();
  const registry = {
    join: vi
      .fn()
      .mockResolvedValueOnce(rows)
      .mockReturnValueOnce(slow.promise)
      .mockResolvedValue(rows),
    leave: vi.fn().mockResolvedValue(undefined),
  };
  const balance = startBalancer(registry, "b", 4, log);
  try {
    const bindings = [0, 1, 2, 3].map((i) => balance.shard(i));
    const detach = bindings.map((s) => s.connected());
    await vi.advanceTimersByTimeAsync(5_000);
    expect(bindings[0].standby()?.owner).toBe("a");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(bindings[0].standby()).toBeUndefined();
    expect(registry.join).toHaveBeenCalledTimes(2);
    detach[2]();
    bindings[2].connected();
    slow.resolve(rows);
    await vi.advanceTimersByTimeAsync(0);
    expect(bindings[0].standby()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(bindings[0].standby()?.owner).toBe("a");
  } finally {
    slow.resolve(rows);
    await balance.close();
    vi.useRealTimers();
  }
});

describe("shared worker configuration", () => {
  it("derives all subscriptions and a unique process identity from the same config", () => {
    const a = clusterSettings(shared)!;
    const b = clusterSettings(shared)!;
    expect(a.shards).toEqual([0, 1, 2, 3]);
    expect(a.workerId).not.toBe(b.workerId);
    expect(createWorkerId("中文电脑")).toMatch(/^[a-zA-Z0-9_.-]{1,96}$/);
    expect(createWorkerId("a".repeat(200)).length).toBeLessThanOrEqual(96);
    expect(createWorkerId("PC-7")).toMatch(/^PC-7-/);
    expect(shared).not.toHaveProperty("workerId");
  });

  it("rejects ambiguous or oversized automatic subscriptions and incomplete manual settings", () => {
    for (const overrides of [
      { shards: [0, 1] },
      { workerId: "shared" },
      { shardCount: 33 },
      { shardCount: 0 },
      { autoBalance: false },
      { autoBalance: "true" },
    ]) {
      expect(() => clusterSettings({ ...shared, ...overrides })).toThrow();
    }
  });
});

it("assigns each shard once, balances uneven groups and agrees independently of row order", () => {
  expect(allocateShards(4, ["b", "a"])).toEqual(["a", "b", "a", "b"]);
  for (const count of [1, 2, 3, 4, 5, 10]) {
    const ids = Array.from({ length: count }, (_, i) => "node-" + i);
    for (let n = 1; n <= 32; n++) {
      const owners = allocateShards(n, ids);
      expect(owners).toHaveLength(n);
      expect(allocateShards(n, ids.toReversed())).toEqual(owners);
      const loads = ids.map((id) => owners.filter((o) => o === id).length);
      expect(Math.max(...loads) - Math.min(...loads)).toBeLessThanOrEqual(1);
    }
  }
});

it("announces only fully subscribed workers, freezes on MySQL failure and withdraws on stop", async () => {
  vi.useFakeTimers();
  const registry = {
    join: vi.fn().mockResolvedValue([member("a"), member("b")]),
    leave: vi.fn().mockResolvedValue(undefined),
  };
  const balance = startBalancer(registry, "b", 4, log);
  try {
    const bindings = [0, 1, 2, 3].map((i) => balance.shard(i));
    const detach = bindings.slice(0, 3).map((s) => s.connected());
    await vi.advanceTimersByTimeAsync(5_000);
    expect(registry.join).not.toHaveBeenCalled();
    const disconnect = bindings[3].connected();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(bindings[0].standby()).toEqual({ owner: "a", count: 2 });
    expect(bindings[1].standby()).toBeUndefined();
    registry.join.mockRejectedValueOnce(new Error("offline"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(bindings[0].standby()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(bindings[0].standby()?.owner).toBe("a");
    disconnect();
    expect(bindings[0].standby()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(registry.leave).toHaveBeenCalledOnce();
    registry.join.mockResolvedValue([{ worker_id: "a", shard_count: 8 }, member("b")]);
    bindings[3].connected();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(bindings[0].standby()).toBeUndefined();
    for (const stop of detach) {
      stop();
    }
  } finally {
    await balance.close();
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  }
});
