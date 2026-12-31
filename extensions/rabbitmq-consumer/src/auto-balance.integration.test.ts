import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import amqp from "amqplib";
import mysql from "mysql2/promise";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { expect, it, vi } from "vitest";
import { startBalancer, workerRegistry } from "./auto-balance.js";
import { RabbitMqClient } from "./rabbitmq-client.js";

const mysqlPort = Number(process.env.OC_TEST_MYSQL_PORT);
const rabbitPort = Number(process.env.OC_TEST_RABBIT_PORT);
const credentials = { host: "127.0.0.1", user: "cluster_test", password: "local-fixture-only" };
const openPool = () =>
  mysql.createPool({ ...credentials, port: mysqlPort, database: "cluster_test" });

it.runIf(mysqlPort)(
  "isolates registries, rejects conflicting sizes and reuses expired slots",
  async () => {
    const pool = openPool();
    const base = randomUUID();
    const config = { namespace: "demo", shardCount: 4, workerId: "worker-" + randomUUID() };
    const next = { ...config, workerId: "new-" + randomUUID() };
    try {
      const first = await workerRegistry(pool, base, config);
      expect(await first.join()).toHaveLength(1);
      await expect(workerRegistry(pool, base, { ...config, shardCount: 8 })).rejects.toThrow(
        "shardCount",
      );
      for (const other of [
        await workerRegistry(pool, base + "-other", config),
        await workerRegistry(pool, base, { ...config, namespace: "other" }),
      ]) {
        expect(await other.join()).toHaveLength(1);
        await other.leave();
      }
      const replacement = await workerRegistry(pool, base, next);
      await first.leave();
      expect(await replacement.join()).toMatchObject([{ worker_id: next.workerId }]);
      await first.leave(); // A delayed cleanup from the first instance must not evict its successor.
      expect(await replacement.join()).toHaveLength(1);
      const [rows] = await pool.execute<mysql.RowDataPacket[]>(
        "SELECT COUNT(*) AS total FROM openclaw_workers WHERE worker_id IN (?,?)",
        [config.workerId, next.workerId],
      );
      expect(rows[0].total).toBe(3);
    } finally {
      await pool.execute("DELETE FROM openclaw_workers WHERE worker_id IN (?,?)", [
        config.workerId,
        next.workerId,
      ]);
      await pool.end();
    }
  },
);

it.runIf(mysqlPort && rabbitPort)(
  "balances actual deliveries across 1, 2 and 3 workers without cutting off a long turn",
  async () => {
    const pool = openPool();
    const base = randomUUID();
    const queues = Array.from({ length: 4 }, (_, i) => base + ".prod." + i);
    const conn = await amqp.connect({
      hostname: credentials.host,
      username: credentials.user,
      password: credentials.password,
      port: rabbitPort,
    });
    const ch = await conn.createConfirmChannel();
    const log = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const hold = createDeferred<void>();
    const deliveries = new Map<string, string[]>();
    const nodes = new Map<string, () => Promise<void>>();
    const ids = ["a", "b", "c"].map((id) => id + "-" + base);
    async function launch(name: string, skipGoodbye = false) {
      const workerId = name + "-" + base;
      const registry = await workerRegistry(pool, base, {
        namespace: "prod",
        shardCount: 4,
        workerId,
      });
      // Dropping the connection without withdrawing simulates an unclean exit.
      const balance = startBalancer(
        skipGoodbye ? { ...registry, leave: async () => {} } : registry,
        workerId,
        4,
        log,
      );
      const clients = queues.map((queue, id) => {
        const client = new RabbitMqClient(
          {
            ...credentials,
            port: rabbitPort,
            queue,
            reportTaskQueue: "unused",
            prefetch: 3,
            singleActive: true,
            membership: balance.shard(id),
          },
          log,
          async (msg) => {
            const key = msg.content.toString();
            const runs = deliveries.get(key) ?? [];
            runs.push(name);
            deliveries.set(key, runs);
            if (key === "hold") {
              await hold.promise;
            }
          },
          async () => {},
        );
        return { client, run: client.start() };
      });
      nodes.set(name, async () => {
        await Promise.all(
          clients.map(async ({ client, run }) => {
            await client.stop();
            await run;
          }),
        );
        await balance.close();
        nodes.delete(name);
      });
    }
    let round = 0;
    const probe = async () => {
      const keys = queues.map((q, i) => {
        const key = round + "-" + i;
        ch.sendToQueue(q, Buffer.from(key));
        return key;
      });
      round++;
      await ch.waitForConfirms();
      await vi.waitFor(() => expect(keys.every((k) => deliveries.has(k))).toBe(true), {
        timeout: 3000,
        interval: 25,
      });
      return keys.map((k) => deliveries.get(k)?.[0]).join("");
    };
    async function verify(expected: string, timeout = 23_000) {
      await expect.poll(probe, { interval: 500, timeout }).toBe(expected);
      await delay(250);
      for (const q of queues) {
        for (const name of [q, q + ".control"]) {
          expect((await ch.checkQueue(name)).consumerCount).toBe(nodes.size);
        }
      }
    }
    try {
      for (const queue of queues) {
        await ch.assertQueue(queue, {
          durable: true,
          arguments: { "x-single-active-consumer": true },
        });
        await ch.assertQueue(queue + ".control", { durable: true });
      }
      await launch("b");
      await verify("bbbb");
      ch.sendToQueue(queues[0], Buffer.from("hold"));
      await vi.waitFor(() => expect(deliveries.get("hold")).toEqual(["b"]));
      await launch("a", true);
      await verify("bbab");
      hold.resolve();
      await verify("abab");
      await launch("c");
      await verify("abca");
      await nodes.get("a")?.();
      expect(await probe()).toMatch(/^[bc]{4}$/);
      await verify("bcbc", 40_000);
      await nodes.get("c")?.();
      await verify("bbbb");
      expect([...deliveries.values()].every((values) => values.length === 1)).toBe(true);
      expect(log.error).not.toHaveBeenCalled();
    } finally {
      hold.resolve();
      await Promise.all([...nodes.values()].map((stop) => stop()));
      for (const q of queues) {
        await ch.deleteQueue(q);
        await ch.deleteQueue(q + ".control");
      }
      await conn.close();
      await pool.execute("DELETE FROM openclaw_workers WHERE worker_id IN (?,?,?)", ids);
      await pool.end();
    }
  },
  125000,
);
