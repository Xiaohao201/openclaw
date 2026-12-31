import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import amqp from "amqplib";
import { expect, it, vi } from "vitest";
import { createDispatch, serviceQueue } from "./cluster-dispatch.js";
import { scopeForTurn } from "./cluster-workspace.js";
import { createCluster, type ClusterSettings } from "./cluster.js";
import { HistoryManager } from "./history-manager.js";
import { parseMessage } from "./message-handler.js";
import { RabbitMqClient } from "./rabbitmq-client.js";
import type { ChatMessage } from "./types.js";

it.runIf(process.env.OC_TEST_MYSQL_PORT && process.env.OC_TEST_RABBIT_PORT)(
  "joins two RabbitMQ specialists, transfers outputs and recovers the next turn on a different node",
  async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cluster-handoff-"));
    const namespace = "test" + randomUUID().replaceAll("-", "");
    const base = { host: "127.0.0.1", user: "cluster_test", password: "local-fixture-only" };
    const config = {
      ...base,
      port: Number(process.env.OC_TEST_RABBIT_PORT),
      queue: namespace,
      prefetch: 1,
      reportTaskQueue: "unused",
    };
    const settings: ClusterSettings = {
      enabled: true,
      workerId: "parent",
      namespace,
      storage: { kind: "directory", root },
      shardCount: 1,
      shards: [0],
      workflow: { allowed: ["news", "market"], services: [] },
    };
    const manager = new HistoryManager(
      { ...base, database: "cluster_test", port: Number(process.env.OC_TEST_MYSQL_PORT) },
      undefined,
      namespace,
    );
    const db = manager.clusterDatabase();
    const { pool, table } = db;
    const connection = await amqp.connect({
      hostname: base.host,
      username: base.user,
      password: base.password,
      port: config.port,
    });
    const channel = await connection.createChannel();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const controller = new AbortController();
    const signal = controller.signal;
    const dispatch = createDispatch(config, settings, manager, vi.fn());
    const review = vi.fn(async () => {});
    const parent: ChatMessage = {
      userId: "42",
      historyId: 1,
      sessionId: "window",
      message: "summarize",
      useMemory: true,
      useWebsearch: false,
    };
    const steps = ["news", "market"].map((service, i) => ({ service, id: i + 2, after: [] }));
    const clients: RabbitMqClient[] = [];
    const tasks = [
      parent,
      ...steps.map(({ id }) => ({
        ...parent,
        historyId: id,
        sessionId: "wf-1-" + id,
        message: "source-" + id,
      })),
    ];
    const work = async (turn: ChatMessage, service?: string) => {
      const worker = service ?? "parent";
      const cluster = await createCluster({ ...settings, workerId: worker }, db, logger);
      await cluster.run(
        turn,
        signal,
        async (lease, loss) => {
          const prepared = await dispatch(turn, service, signal, loss);
          expect(prepared.message.message).toBe(service ? "source-" + turn.historyId : "summarize");
          const local = path.join(root, worker);
          await lease.workspace.restore(local);
          const inputs = await lease.inputs(prepared.inputs ?? []);
          if (!service) {
            expect(inputs.map((r) => r.summary)).toEqual(["answer-news", "answer-market"]);
            for (const input of inputs) {
              expect(await fs.readFile(path.join(local, input.files[0]), "utf8")).toBe(
                "output-" + input.id,
              );
            }
          }
          const file = path.join(local, "transcript");
          await fs.writeFile(file, "recovery");
          expect(await lease.claim(await lease.workspace.recovery(file, []), worker, "owner")).toBe(
            true,
          );
          await fs.writeFile(
            path.join(local, "runs", String(turn.historyId), "output.csv"),
            "output-" + turn.historyId,
          );
          await fs.writeFile(file, "completed-" + worker);
          await lease.complete(await lease.workspace.complete(file), worker, "answer-" + worker);
        },
        review,
      );
      await cluster.close();
    };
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
          " (id BIGINT PRIMARY KEY,user_id VARCHAR(64),session_id VARCHAR(128),message TEXT,tools_used TEXT,metadata JSON,response TEXT,created_at DATETIME)",
      );
      for (const task of tasks) {
        await manager.createRecord(task);
      }
      await manager.updateMetadata(parent.historyId, { clusterPlan: steps });
      for (const step of steps) {
        const queue = serviceQueue(config.queue, namespace, step.service);
        const client = new RabbitMqClient(
          { ...config, queue, singleActive: true },
          logger,
          async (msg) => {
            const chat = parseMessage(msg.content);
            if (!chat) {
              throw new Error("Missing notification");
            }
            await work({ ...chat, message: "ignored untrusted message" }, step.service);
          },
        );
        clients.push(client);
        void client.start();
      }
      const timer = setTimeout(() => controller.abort(), 12000);
      try {
        await work(parent);
      } finally {
        clearTimeout(timer);
      }
      expect(logger.error).not.toHaveBeenCalled();
      expect((await manager.getRecord(1, undefined, true))?.response).toBe("answer-parent");
      const next = await createCluster({ ...settings, workerId: "new-worker" }, db, logger);
      await next.run(
        parent,
        signal,
        async () => {
          throw new Error("Duplicate execution");
        },
        review,
      );
      expect(review).not.toHaveBeenCalled();
      await next.run(
        { ...parent, historyId: 9 },
        signal,
        async (lease) => {
          const local = path.join(root, "separate");
          expect((await lease.workspace.restore(local))?.toString()).toBe("completed-parent");
          expect(
            await fs.readFile(path.join(local, "runs", "1", "inputs", "2", "output.csv"), "utf8"),
          ).toBe("output-2");
        },
        review,
      );
      await next.close();
    } finally {
      controller.abort();
      await Promise.all(clients.map((client) => client.stop()));
      for (const step of steps) {
        await channel.deleteQueue(serviceQueue(config.queue, namespace, step.service));
      }
      await connection.close();
      await pool.query("DROP TABLE IF EXISTS " + table);
      for (const task of tasks) {
        await pool.execute("DELETE FROM openclaw_sessions WHERE scope=?", [
          scopeForTurn(namespace, task),
        ]);
      }
      await manager.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  },
  30000,
);
