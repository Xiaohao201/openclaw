import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import amqp from "amqplib";
import mysql from "mysql2/promise";
import { expect, it, vi } from "vitest";
import { routeTurn } from "../routing.js";
import { deliverCompletions } from "./cluster-completions.js";
import { acquireLease } from "./cluster-lease.js";
import { seedConversation } from "./cluster-seed.js";
import { createDirectoryStore, scopeForTurn } from "./cluster-workspace.js";
import { RabbitMqClient } from "./rabbitmq-client.js";

const fixture = { host: "127.0.0.1", user: "cluster_test", password: "local-fixture-only" };
it.runIf(process.env.OC_TEST_MYSQL_PORT)(
  "fences two real MySQL writers and atomically publishes recovery and final files",
  async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "oc-mysql-test-"));
    const pool = mysql.createPool({
      ...fixture,
      port: Number(process.env.OC_TEST_MYSQL_PORT),
      database: "cluster_test",
    });
    const table = "fixture_" + randomUUID().replaceAll("-", "");
    const db = { pool, table };
    const namespace = "test" + randomUUID().replaceAll("-", "");
    const turn = { userId: "42", sessionId: "session-a", historyId: 1 };
    const scope = scopeForTurn(namespace, turn);
    try {
      await pool.query(
        await fs.readFile(new URL("../migrations/cluster.sql", import.meta.url), "utf8"),
      );
      await pool.query(
        await fs.readFile(new URL("../migrations/completions.sql", import.meta.url), "utf8"),
      );
      await pool.query(
        "CREATE TABLE " +
          table +
          " (id BIGINT PRIMARY KEY,user_id VARCHAR(64),session_id VARCHAR(128),metadata JSON,response TEXT)",
      );
      await pool.query(
        "INSERT INTO " +
          table +
          " VALUES(1,'42','session-a',NULL,NULL),(2,'42','session-a',NULL,NULL)",
      );
      const store = await createDirectoryStore(root);
      const source = path.join(root, "state", "agents", "rabbitmq-42", "sessions", "session-a");
      const workspace = path.join(root, "workspace");
      await fs.mkdir(source, { recursive: true });
      await fs.mkdir(path.join(workspace, "uploads"), { recursive: true });
      await fs.writeFile(path.join(workspace, "uploads", "old.csv"), "old-data");
      await fs.writeFile(
        path.join(source, "1.completed.jsonl"),
        '{"type":"session","id":"fixture"}\n',
      );
      const seed = {
        ...turn,
        workspace,
        stateDir: path.join(root, "state"),
        files: ["uploads/old.csv"],
      };
      await expect(seedConversation(db, store, namespace, seed)).rejects.toThrow();
      await pool.query("UPDATE " + table + " SET response='legacy' WHERE id=1");
      await expect(
        acquireLease(db, store, namespace, "early", { ...turn, historyId: 2 }),
      ).rejects.toThrow(/migration/i);
      await pool.query(
        "UPDATE " +
          table +
          " SET metadata=JSON_OBJECT('completionStatus','completed'),response='old' WHERE id=1",
      );
      await expect(
        acquireLease(db, store, namespace, "early", { ...turn, historyId: 2 }),
      ).rejects.toThrow(/migration/i);
      await seedConversation(db, store, namespace, seed);
      await expect(seedConversation(db, store, namespace, seed)).rejects.toThrow();
      const loaded = await acquireLease(db, store, namespace, "new", { ...turn, historyId: 2 });
      await loaded!.workspace.restore(path.join(root, "migrated"));
      expect(await fs.readFile(path.join(root, "migrated", "uploads", "old.csv"), "utf8")).toBe(
        "old-data",
      );
      await loaded!.release();
      await pool.execute("DELETE FROM openclaw_sessions WHERE scope=?", [scope]);
      await pool.query("UPDATE " + table + " SET metadata=NULL,response=NULL WHERE id=1");
      const grab = (worker: string, id = 1) =>
        acquireLease(db, store, namespace, worker, { ...turn, historyId: id });
      const both = await Promise.all([grab("a"), grab("b")]);
      const lease = both.find((x) => x !== null)!;
      expect(both.filter(Boolean)).toHaveLength(1);
      expect(await lease.renew()).toBe(true);
      await pool.query("UPDATE openclaw_sessions SET lease_until=NOW(3) WHERE scope=?", [scope]);
      const b = (await grab("b"))!;
      expect(await lease.renew()).toBe(false);
      await lease.release();
      expect(await grab("c")).toBeNull();
      const snapshot = path.join(root, "transcript");
      await fs.writeFile(snapshot, "prefix");
      await b.workspace.restore(path.join(root, "a"));
      const recovery = await b.workspace.recovery(snapshot, []);
      await expect(lease.claim(recovery, "run1", "owner")).rejects.toThrow();
      expect(await b.claim(recovery, "run2", "owner")).toBe(true);
      await fs.writeFile(snapshot, "completed");
      await fs.writeFile(path.join(root, "a", "runs", "1", "report.pdf"), "file");
      const completed = await b.workspace.complete(snapshot);
      await expect(b.complete(completed, "wrong", "bad")).rejects.toThrow();
      const push = vi.fn(async () => false);
      const drain = () => deliverCompletions(pool, namespace, push);
      const expedite = () =>
        pool.execute("UPDATE openclaw_completions SET next_attempt=NOW(3) WHERE namespace=?", [
          namespace,
        ]);
      // An outbox insertion failure must roll back BOTH the answer and the head.
      await pool.execute(
        "INSERT INTO openclaw_completions(namespace,history_id,topic) VALUES(?,1,'conflict')",
        [namespace],
      );
      await expect(b.complete(completed, "run2", "answer", "topic")).rejects.toThrow();
      const [unchanged] = await pool.query<mysql.RowDataPacket[]>(
        "SELECT response FROM " + table + " WHERE id=1",
      );
      expect(unchanged[0].response).toBeNull();
      await pool.execute("DELETE FROM openclaw_completions WHERE namespace=?", [namespace]);
      await b.complete(completed, "run2", "answer", "topic");
      await drain();
      expect(push).not.toHaveBeenCalled();
      await b.ready();
      await Promise.all([drain(), drain()]);
      expect(push).toHaveBeenCalledExactlyOnceWith("topic", 1);
      await drain();
      expect(push).toHaveBeenCalledOnce();
      await expedite();
      push.mockResolvedValue(true);
      await drain();
      expect(push).toHaveBeenCalledTimes(2);
      await expedite();
      await drain();
      expect(push).toHaveBeenCalledTimes(2);
      const [rows] = await pool.query<mysql.RowDataPacket[]>(
        "SELECT * FROM " + table + " WHERE id=1",
      );
      expect(rows[0]).toMatchObject({
        response: "answer",
        metadata: { rabbitRunId: "run2", completionStatus: "completed" },
      });
      await b.release();
      await expect(grab("b")).rejects.toThrow(/stale/i);
      const next = (await grab("c", 2))!;
      expect((await next.workspace.restore(path.join(root, "b")))?.toString()).toBe("completed");
      expect(await fs.readFile(path.join(root, "b", "runs", "1", "report.pdf"), "utf8")).toBe(
        "file",
      );
      const rec = await next.workspace.recovery(snapshot, []);
      expect(await next.claim(rec, "run3", "owner")).toBe(true);
      await pool.query(
        "UPDATE " + table + " SET metadata=JSON_SET(metadata,'$.cancelRequested',true) WHERE id=2",
      );
      await expect(
        next.complete(await next.workspace.complete(snapshot), "run3", "bad"),
      ).rejects.toThrow();
      await next.release();
      const recovered = (await grab("a", 3))!;
      expect(recovered.previousKind).toBe("recovery");
      await recovered.release();
    } finally {
      await pool.query("DROP TABLE IF EXISTS " + table);
      await pool.query("DELETE FROM openclaw_sessions WHERE scope=?", [scope]);
      await pool.execute("DELETE FROM openclaw_completions WHERE namespace=?", [namespace]);
      await pool.end();
      await fs.rm(root, { recursive: true, force: true });
    }
  },
  30000,
);

it.runIf(process.env.OC_TEST_RABBIT_PORT)(
  "delivers flat, nested and Stop messages directly to the same shard without a relay",
  async () => {
    const base = "direct-" + randomUUID();
    const opts = { namespace: "tenant", shardCount: 2 };
    const turn = { userId: "42", sessionId: "window", historyId: 1 };
    const queue = routeTurn(base, opts, turn);
    const config = {
      ...fixture,
      port: Number(process.env.OC_TEST_RABBIT_PORT),
      queue,
      prefetch: 2,
      reportTaskQueue: "unused",
      singleActive: true,
    };
    const conn = await amqp.connect({ ...config, hostname: config.host, username: config.user });
    const channel = await conn.createConfirmChannel();
    const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const messages: number[] = [];
    const controls: number[] = [];
    const client = new RabbitMqClient(
      config,
      logger,
      async (msg) => {
        messages.push(JSON.parse(msg.content.toString()).id);
      },
      async (msg) => {
        controls.push(JSON.parse(msg.content.toString()).id);
      },
    );
    const body = { message: "hello", session_id: turn.sessionId, user_id: turn.userId };
    try {
      await channel.assertQueue(queue, {
        durable: true,
        arguments: { "x-single-active-consumer": true },
      });
      await channel.assertQueue(queue + ".control", { durable: true });
      void client.start();
      for (const payload of [
        { id: 1, ...body },
        { id: 2, body },
        { id: 2, ...body, type: "cancel" },
      ]) {
        channel.sendToQueue(
          routeTurn(
            base,
            opts,
            { ...turn, historyId: payload.id },
            "type" in payload ? "cancel" : "chat",
          ),
          Buffer.from(JSON.stringify(payload)),
          { persistent: true, mandatory: true },
        );
      }
      await channel.waitForConfirms();
      await vi.waitFor(
        () => {
          expect(messages).toEqual([1, 2]);
          expect(controls).toEqual([2]);
        },
        { timeout: 5000 },
      );
      expect(logger.error).not.toHaveBeenCalled();
    } finally {
      await client.stop();
      await channel.deleteQueue(queue);
      await channel.deleteQueue(queue + ".control");
      await conn.close();
    }
  },
  20000,
);

it.runIf(process.env.OC_TEST_RABBIT_PORT)(
  "hands an unacknowledged shard delivery to the standby only after disconnect",
  async () => {
    const config = {
      ...fixture,
      port: Number(process.env.OC_TEST_RABBIT_PORT),
      queue: "test-" + randomUUID(),
      prefetch: 2,
      reportTaskQueue: "unused",
      singleActive: true,
    };
    const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const conn = await amqp.connect({ ...config, hostname: config.host, username: config.user });
    const channel = await conn.createChannel();
    let finish!: () => void;
    const active = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const first = vi.fn(() => active);
    const second = vi.fn(async (_msg: amqp.ConsumeMessage) => {});
    const a = new RabbitMqClient(config, logger, first);
    const b = new RabbitMqClient(config, logger, second);
    try {
      await channel.assertQueue(config.queue, {
        durable: true,
        arguments: { "x-single-active-consumer": true },
      });
      void a.start();
      await vi.waitFor(
        async () => expect((await channel.checkQueue(config.queue)).consumerCount).toBe(1),
        { timeout: 5000 },
      );
      void b.start();
      await vi.waitFor(
        async () => expect((await channel.checkQueue(config.queue)).consumerCount).toBe(2),
        { timeout: 5000 },
      );
      channel.sendToQueue(config.queue, Buffer.from("one"));
      channel.sendToQueue(config.queue, Buffer.from("two"));
      await vi.waitFor(() => expect(first).toHaveBeenCalledTimes(2));
      expect(second).not.toHaveBeenCalled();
      await a.stop();
      await vi.waitFor(() => expect(second).toHaveBeenCalledTimes(2), { timeout: 5000 });
      expect(second.mock.calls.every(([m]) => m.fields.redelivered)).toBe(true);
    } finally {
      finish();
      await a.stop();
      await b.stop();
      await channel.deleteQueue(config.queue);
      await conn.close();
    }
  },
  20000,
);
