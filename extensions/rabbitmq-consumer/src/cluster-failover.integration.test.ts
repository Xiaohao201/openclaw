import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import amqp from "amqplib";
import mysql from "mysql2/promise";
import { afterEach, it, expect, vi } from "vitest";
import { routeTurn, scopeForTurn } from "../routing.js";
import { createCluster, type ClusterSettings } from "./cluster.js";
import { createMessageConsumer } from "./message-consumer.js";
import { RabbitMqClient } from "./rabbitmq-client.js";

afterEach(() => vi.unstubAllEnvs());
it
  .runIf(process.env.OC_TEST_MYSQL_PORT && process.env.OC_TEST_RABBIT_PORT)
  .each(process.env.OC_TEST_MINIO_PORT ? ["nas", "minio"] : ["nas"])(
  "switches an active shard on %s while completion delivery is down, without replaying the model",
  async (backend) => {
    vi.stubEnv("OPENCLAW_CLUSTER_ACCESS_KEY_ID", "cluster_test");
    vi.stubEnv("OPENCLAW_CLUSTER_ACCESS_KEY_SECRET", "local-fixture-only");
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "oc-shared-"));
    const namespace = "test" + randomUUID().replaceAll("-", "");
    const settings: ClusterSettings = {
      namespace,
      workerId: "first",
      enabled: true,
      shards: [0],
      shardCount: 1,
      storage:
        backend === "nas"
          ? { kind: "nas", root }
          : {
              kind: "minio",
              bucket: "cluster-private",
              prefix: "oc-prod",
              region: "us-east-1",
              endpoint: "http://127.0.0.1:" + Number(process.env.OC_TEST_MINIO_PORT),
              allowInsecureHttp: true,
            },
    };
    const turns = { userId: "42", sessionId: "window", historyId: 1 };
    const base = "test";
    const queue = routeTurn(base, settings, turns);
    const credentials = { host: "127.0.0.1", user: "cluster_test", password: "local-fixture-only" };
    const pool = mysql.createPool({
      ...credentials,
      database: "cluster_test",
      port: Number(process.env.OC_TEST_MYSQL_PORT),
    });
    const config = {
      ...credentials,
      port: Number(process.env.OC_TEST_RABBIT_PORT),
      queue,
      prefetch: 2,
      reportTaskQueue: "unused",
      singleActive: true,
    };
    const conn = await amqp.connect({
      ...config,
      hostname: credentials.host,
      username: credentials.user,
    });
    const publisher = await conn.createConfirmChannel();
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const review = vi.fn(async () => {});
    const calls: string[] = [];
    const clients: RabbitMqClient[] = [];
    const nodes: Awaited<ReturnType<typeof createCluster>>[] = [];
    const stop = new AbortController();
    async function start(
      workerId: string,
      pushDone: (topic: string, id?: number) => Promise<boolean>,
    ) {
      const cluster = await createCluster(
        { ...settings, workerId },
        { pool, table: namespace },
        log,
        { pushDone },
      );
      nodes.push(cluster);
      const local = path.join(root, "local-" + workerId);
      await fs.mkdir(local);
      const handler = createMessageConsumer({
        routing: { base, namespace, shardCount: 1 },
        logger: log,
        shutdown: stop.signal,
        runWarmup: vi.fn(),
        runChat: async (turn) =>
          cluster.run(
            turn,
            stop.signal,
            async (lease) => {
              const prefix = await lease.workspace.restore(local);
              const business = lease.workspace.businessRoot!;
              if (backend === "minio") {
                expect(path.relative(local, business)).toBe(
                  path.join(".openclaw", "cluster", scopeForTurn(namespace, turn)),
                );
              }
              const file = path.join(local, turn.historyId + ".jsonl");
              if (turn.historyId === 1) {
                await lease.workspace.storeAttachment("uploads/source.csv", Buffer.from("sales"));
              } else {
                expect(prefix?.toString()).toBe("finished-1");
                expect(
                  await fs.readFile(path.join(business, "uploads", "source.csv"), "utf8"),
                ).toBe("sales");
                expect(
                  await fs.readFile(path.join(business, "runs", "1", "report.txt"), "utf8"),
                ).toBe("report");
              }
              await fs.writeFile(file, "request");
              expect(
                await lease.claim(
                  await lease.workspace.recovery(
                    file,
                    turn.historyId === 1 ? ["uploads/source.csv"] : [],
                  ),
                  "run-" + turn.historyId,
                  workerId,
                ),
              ).toBe(true);
              calls.push(workerId + "-" + turn.historyId);
              await fs.writeFile(
                path.join(business, "runs", String(turn.historyId), "report.txt"),
                "report",
              );
              await fs.writeFile(file, "finished-" + turn.historyId);
              await lease.complete(
                await lease.workspace.complete(file),
                "run-" + turn.historyId,
                "answer",
                "topic",
              );
              await lease.ready();
            },
            review,
          ),
      });
      const client = new RabbitMqClient(config, log, handler, handler);
      clients.push(client);
      void client.start();
      await vi.waitFor(
        async () => expect((await publisher.checkQueue(queue)).consumerCount).toBe(clients.length),
        { timeout: 5000 },
      );
    }
    async function send(id: number) {
      publisher.sendToQueue(
        queue,
        Buffer.from(
          JSON.stringify({ id, user_id: "42", session_id: "window", message: "analyze" }),
        ),
        { persistent: true, mandatory: true },
      );
      await publisher.waitForConfirms();
    }
    try {
      await fs.writeFile(path.join(root, ".openclaw-namespace"), namespace);
      for (const name of ["cluster", "completions"]) {
        await pool.query(
          await fs.readFile(new URL("../migrations/" + name + ".sql", import.meta.url), "utf8"),
        );
      }
      await pool.query(
        "CREATE TABLE " +
          namespace +
          " (id BIGINT PRIMARY KEY,user_id VARCHAR(64),session_id VARCHAR(128),metadata JSON,response TEXT) ENGINE=InnoDB",
      );
      await pool.query(
        "INSERT INTO " +
          namespace +
          " VALUES(1,'42','window',NULL,NULL),(2,'42','window',NULL,NULL)",
      );
      await publisher.assertQueue(queue, {
        durable: true,
        arguments: { "x-single-active-consumer": true },
      });
      const offline = vi.fn(async () => false);
      const online = vi.fn(async () => true);
      await start("first", offline);
      await send(1);
      await vi.waitFor(() => expect(offline).toHaveBeenCalledOnce(), { timeout: 5000 });
      await start("standby", online);
      await clients[0].stop();
      await nodes[0].close();
      await pool.execute("UPDATE openclaw_completions SET next_attempt=NOW(3) WHERE namespace=?", [
        namespace,
      ]);
      await send(1);
      await send(2);
      await vi.waitFor(
        () => {
          expect(online).toHaveBeenCalledWith("topic", 1);
          expect(online).toHaveBeenCalledWith("topic", 2);
        },
        { timeout: 8000 },
      );
      expect(calls).toEqual(["first-1", "standby-2"]);
      expect(review).not.toHaveBeenCalled();
      expect(log.error).not.toHaveBeenCalled();
    } finally {
      stop.abort();
      await Promise.all(clients.map((client) => client.stop()));
      await Promise.all(nodes.map((node) => node.close()));
      await publisher.deleteQueue(queue);
      await publisher.deleteQueue(queue + ".control");
      await conn.close();
      await pool.query("DROP TABLE IF EXISTS " + namespace);
      await pool.execute("DELETE FROM openclaw_sessions WHERE scope=?", [
        scopeForTurn(namespace, turns),
      ]);
      await pool.execute("DELETE FROM openclaw_completions WHERE namespace=?", [namespace]);
      await pool.end();
      await fs.rm(root, { recursive: true, force: true });
    }
  },
  30000,
);
