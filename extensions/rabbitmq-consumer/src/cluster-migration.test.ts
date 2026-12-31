import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import mysql from "mysql2/promise";
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { scanSources, writeArchive, readArchive } from "../migrations/minio-archive.js";
import { runMigration } from "../migrations/minio-cli.js";
import { planMigration, activate } from "../migrations/minio-plan.js";
import { scopeForTurn } from "../routing.js";
import { createPrivateStore } from "./cluster-oss.runtime.js";
import { createDirectoryStore, createWorkspace, type BlobStore } from "./cluster-workspace.js";
import { openClusterStore, clusterSettings } from "./cluster.js";

let root: string;
let source: { stateDir: string; workspaceDir: string };
let sessions: string;
let workspace: string;
let archive: BlobStore;
const namespace = "test" + randomUUID().replaceAll("-", "");
const transcript =
  [
    { type: "session", version: 3, id: "old" },
    { type: "message", id: "1", parentId: null, message: { role: "user", content: "hello" } },
    {
      type: "message",
      id: "2",
      parentId: "1",
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "answer" }],
      },
    },
  ]
    .map((x) => JSON.stringify(x))
    .join("\n") + "\n";
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "oc-minio-"));
  source = { stateDir: path.join(root, "state"), workspaceDir: path.join(root, "workspace") };
  sessions = path.join(source.stateDir, "agents", "rabbitmq-42", "sessions");
  workspace = path.join(source.workspaceDir, "rabbitmq-42");
  await fs.mkdir(path.join(sessions, "other"), { recursive: true });
  await fs.mkdir(path.join(workspace, "runs", "9"), { recursive: true });
  await fs.mkdir(path.join(workspace, "uploads"));
  await fs.mkdir(path.join(root, "archive"));
  archive = await createDirectoryStore(path.join(root, "archive"));
  await fs.writeFile(path.join(sessions, "old.jsonl"), transcript);
  await fs.writeFile(path.join(sessions, "other", "10.completed.jsonl"), transcript);
  await fs.writeFile(
    path.join(sessions, "sessions.json"),
    JSON.stringify({
      "agent:rabbitmq-42:rabbitmq:42:dialog": {
        sessionId: "old",
        sessionFile: path.join(sessions, "old.jsonl"),
      },
      "agent:rabbitmq-42:rabbitmq:42:other": {
        sessionId: "new",
        sessionFile: path.join(sessions, "other", "10.completed.jsonl"),
      },
    }),
  );
  await fs.writeFile(path.join(workspace, "runs", "9", "成果.csv"), "output");
  await fs.writeFile(path.join(workspace, "uploads", "old.csv"), "input");
  await fs.writeFile(path.join(workspace, "USER.md"), "private");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});
it("archives every regular file and empty folder, including large and unindexed files, and restores without overwriting", async () => {
  await fs.writeFile(path.join(sessions, "lost.jsonl"), "");
  await fs.mkdir(path.join(workspace, "empty"));
  await fs.writeFile(path.join(workspace, "large.bin"), Buffer.alloc(8 * 1024 * 1024 + 1, 42));
  const catalog = await scanSources(source);
  expect(catalog.files).toHaveLength(8);
  expect(catalog.files.find((x) => x.path.endsWith("large.bin"))?.chunks).toHaveLength(2);
  const receipt = await writeArchive(source, catalog, archive, namespace);
  expect(await writeArchive(source, catalog, archive, namespace)).toEqual(receipt);
  const dest = path.join(root, "restored");
  expect(await readArchive(archive, namespace, receipt, dest)).toEqual(catalog);
  expect(await fs.readFile(path.join(dest, "agents/rabbitmq-42/sessions/old.jsonl"), "utf8")).toBe(
    transcript,
  );
  expect(await fs.readdir(path.join(dest, "workspace/rabbitmq-42/empty"))).toEqual([]);
  await expect(readArchive(archive, namespace, receipt, dest)).rejects.toThrow();
  await expect(
    readArchive({ ...archive, get: async () => Buffer.from("bad") }, namespace, receipt),
  ).rejects.toThrow();
  await fs.writeFile(path.join(workspace, "USER.md"), "changed");
  await expect(writeArchive(source, catalog, archive, namespace)).rejects.toThrow();
});
it("blocks local archive on session locks even without a workspace", async () => {
  vi.stubEnv("OC_STATE", source.stateDir);
  vi.stubEnv("OC_WORKSPACES", path.join(source.stateDir, "workspace"));
  await fs.writeFile(path.join(sessions, "old.jsonl.lock"), "active");
  await expect(runMigration(["archive"], () => {}, "all-local")).rejects.toThrow(
    "Session lock detected",
  );
});
it("round trips all local sessions and workspace roots without exporting host credentials", async () => {
  const full = {
    stateDir: source.stateDir,
    workspaceDir: path.join(source.stateDir, "workspace"),
    coverage: "all-local" as const,
  };
  await fs.cp(source.workspaceDir, full.workspaceDir, { recursive: true });
  await fs.mkdir(path.join(full.stateDir, "workspace-dev", "empty"), { recursive: true });
  await fs.mkdir(path.join(full.stateDir, "agents", "main", "sessions"), { recursive: true });
  await fs.mkdir(path.join(full.stateDir, "sessions"));
  for (const name of [
    "workspace/notes.md",
    "workspace-dev/source.txt",
    "agents/main/sessions/old.jsonl",
    "sessions/legacy.jsonl",
    ".env",
    "openclaw.json",
  ]) {
    await fs.writeFile(path.join(full.stateDir, name), name);
  }
  const legacy = await scanSources(source);
  expect(legacy.files).toHaveLength(6);
  expect(legacy).not.toHaveProperty("coverage");
  const catalog = await scanSources(full);
  expect(catalog.files).toHaveLength(10);
  expect(catalog.files.map((x) => x.path)).not.toContain(".env");
  const receipt = await writeArchive(full, catalog, archive, namespace);
  const dest = path.join(root, "full-restore");
  expect(await readArchive(archive, namespace, receipt, dest)).toEqual(catalog);
  expect(await fs.readFile(path.join(dest, "agents/main/sessions/old.jsonl"), "utf8")).toEqual(
    "agents/main/sessions/old.jsonl",
  );
  expect(await fs.readdir(path.join(dest, "workspace-dev/empty"))).toEqual([]);
  await expect(fs.access(path.join(dest, "openclaw.json"))).rejects.toThrow();
  await expect(readArchive(archive, namespace, receipt, dest)).rejects.toThrow();
  await fs.symlink(source.workspaceDir, path.join(full.stateDir, "workspace-link"), "junction");
  await expect(scanSources(full)).rejects.toThrow();
});

it("refuses junctions and hardlinks instead of silently skipping data", async () => {
  await fs.symlink(sessions, path.join(workspace, "linked"), "junction");
  await expect(scanSources(source)).rejects.toThrow();
  await fs.unlink(path.join(workspace, "linked"));
  await fs.link(path.join(workspace, "USER.md"), path.join(workspace, "copy"));
  await expect(scanSources(source)).rejects.toThrow();
});
it("keeps inventory offline and refuses a plan in either source tree", async () => {
  vi.stubEnv("OC_STATE", source.stateDir);
  vi.stubEnv("OC_WORKSPACES", source.workspaceDir);
  const log = vi.fn();
  await runMigration(["inventory"], log);
  expect(log).toHaveBeenCalledWith(
    expect.objectContaining({ files: 6, workspaces: 1, sessionTrees: 1 }),
  );
  await expect(runMigration(["plan", path.join(workspace, "plan.json")], log)).rejects.toThrow(
    /outside/,
  );
  await expect(runMigration(["unknown"], log)).rejects.toThrow();
});

it.runIf(process.env.OC_TEST_MYSQL_PORT && process.env.OC_TEST_MINIO_PORT)(
  "runs every operator command with a pinned plan and no dependency on a running Gateway",
  async () => {
    const env = {
      OC_STATE: source.stateDir,
      OC_WORKSPACES: source.workspaceDir,
      OC_NAMESPACE: "cli" + namespace,
      OC_MINIO_ENDPOINT: "http://127.0.0.1:" + Number(process.env.OC_TEST_MINIO_PORT),
      OC_MINIO_BUCKET: "cluster-private",
      OC_ARCHIVE_BUCKET: "cluster-private",
      OC_MINIO_PREFIX: "oc-prod",
      OC_ARCHIVE_PREFIX: "oc-archive",
      OC_ALLOW_INSECURE_HTTP: "1",
      MYSQL_HOST: "127.0.0.1",
      MYSQL_PORT: process.env.OC_TEST_MYSQL_PORT,
      MYSQL_DATABASE: "cluster_test",
      MYSQL_USER: "cluster_test",
      MYSQL_PASSWORD: "local-fixture-only",
      OPENCLAW_CLUSTER_ACCESS_KEY_ID: "cluster_test",
      OPENCLAW_CLUSTER_ACCESS_KEY_SECRET: "local-fixture-only",
      OPENCLAW_ARCHIVE_ACCESS_KEY_ID: "cluster_test",
      OPENCLAW_ARCHIVE_ACCESS_KEY_SECRET: "local-fixture-only",
    };
    for (const [key, value] of Object.entries(env)) {
      vi.stubEnv(key, value);
    }
    const conn = await mysql.createConnection({
      host: env.MYSQL_HOST,
      port: Number(env.MYSQL_PORT),
      database: env.MYSQL_DATABASE,
      user: env.MYSQL_USER,
      password: env.MYSQL_PASSWORD,
    });
    const scope = scopeForTurn(env.OC_NAMESPACE, {
      userId: "42",
      sessionId: "dialog",
      historyId: 9,
    });
    const log = vi.fn();
    const file = path.join(root, "plan.json");
    const onlineSpace = "live" + namespace;
    const onlineScope = scopeForTurn(onlineSpace, {
      userId: "42",
      sessionId: "dialog",
      historyId: 9,
    });
    let created = false;
    try {
      await conn.query(
        await fs.readFile(new URL("../migrations/cluster.sql", import.meta.url), "utf8"),
      );
      // A pre-existing table is never reused or dropped, even in the isolated test schema.
      await conn.query(
        "CREATE TABLE history_messages(id BIGINT PRIMARY KEY,user_id VARCHAR(64),session_id VARCHAR(128),metadata JSON,response TEXT) ENGINE=InnoDB",
      );
      created = true;
      await conn.query("INSERT INTO history_messages VALUES (9,'42','dialog',NULL,'answer')");
      const livePlan = path.join(root, "online.json");
      const local = path.join(source.stateDir, "workspace");
      await fs.cp(source.workspaceDir, local, { recursive: true });
      vi.stubEnv("OC_WORKSPACES", local);
      vi.stubEnv("OC_NAMESPACE", onlineSpace);
      vi.stubEnv("MYSQL_HOST", undefined);
      vi.stubEnv("OPENCLAW_CLUSTER_ACCESS_KEY_SECRET", undefined);
      const lock = path.join(sessions, "old.jsonl.lock");
      await fs.writeFile(lock, "active");
      await runMigration(["prestage"], log, "all-local");
      vi.stubEnv("MYSQL_HOST", env.MYSQL_HOST);
      await expect(runMigration(["sync", livePlan], log, "all-local")).rejects.toThrow(
        "Session lock",
      );
      await fs.unlink(lock);
      await runMigration(["sync", livePlan], log, "all-local");
      const noHead = async () => {
        const [rows] = await conn.execute("SELECT scope FROM openclaw_sessions WHERE scope=?", [
          onlineScope,
        ]);
        expect(rows).toEqual([]);
      };
      await noHead();
      vi.stubEnv("OPENCLAW_CLUSTER_ACCESS_KEY_SECRET", env.OPENCLAW_CLUSTER_ACCESS_KEY_SECRET);
      await conn.query("UPDATE history_messages SET response='changed' WHERE id=9");
      await expect(runMigration(["finish", livePlan], log, "all-local")).rejects.toThrow(/changed/);
      await conn.query("UPDATE history_messages SET response='answer' WHERE id=9");
      await fs.writeFile(lock, "restarted");
      await expect(runMigration(["finish", livePlan], log, "all-local")).rejects.toThrow(
        "Session lock",
      );
      await noHead();
      await fs.unlink(lock);
      const notes = path.join(local, "rabbitmq-42", "USER.md");
      const rewriteDuringReadback = (event: Record<string, unknown>) => {
        if (event.expectedReceipt) {
          writeFileSync(notes, "new during verification");
        }
      };
      await expect(
        runMigration(["finish", livePlan], rewriteDuringReadback, "all-local"),
      ).rejects.toThrow("changed during verification");
      await noHead();
      await fs.writeFile(notes, "private");
      await runMigration(["finish", livePlan], log, "all-local");
      await runMigration(["finish", livePlan], log, "all-local");
      await runMigration(["verify", livePlan], log, "all-local");
      vi.stubEnv("OC_WORKSPACES", env.OC_WORKSPACES);
      vi.stubEnv("OC_NAMESPACE", env.OC_NAMESPACE);
      await runMigration(["plan", file], log);
      const { receipt } = JSON.parse(await fs.readFile(file, "utf8"));
      await expect(runMigration(["plan", file], log)).rejects.toThrow();
      await fs.writeFile(path.join(workspace, "USER.md"), "changed");
      await expect(runMigration(["apply", file], log)).rejects.toThrow(/changed/);
      await fs.writeFile(path.join(workspace, "USER.md"), "private");
      await runMigration(["archive"], log);
      await runMigration(["verify-archive", receipt], log);
      await runMigration(["apply", file], log);
      await runMigration(["apply", file], log);
      await runMigration(["verify", file], log);
      expect(log).toHaveBeenCalledWith({
        archiveVerified: true,
        verifiedWindows: 1,
        requiresReview: 0,
      });
      vi.stubEnv("OC_STATE", undefined);
      vi.stubEnv("MYSQL_HOST", undefined);
      await runMigration(["restore", receipt, path.join(root, "clean")], log);
      expect(
        await fs.readFile(path.join(root, "clean/workspace/rabbitmq-42/USER.md"), "utf8"),
      ).toBe("private");
      vi.stubEnv("OC_ARCHIVE_PREFIX", "oc-prod");
      await expect(runMigration(["verify-archive", receipt], log)).rejects.toThrow(/separate/);
      vi.stubEnv("OC_ARCHIVE_PREFIX", undefined);
      await expect(runMigration(["verify-archive", receipt], log)).rejects.toThrow(/separate/);
      vi.stubEnv("OC_MINIO_PREFIX", undefined);
      await expect(runMigration(["verify-archive", receipt], log)).rejects.toThrow(/separate/);
    } finally {
      if (created) {
        await conn.query("DROP TABLE history_messages");
        await conn.execute("DELETE FROM openclaw_sessions WHERE scope IN (?,?)", [
          scope,
          onlineScope,
        ]);
      }
      await conn.end();
    }
  },
  30000,
);

it.runIf(process.env.OC_TEST_MYSQL_PORT && process.env.OC_TEST_MINIO_PORT)(
  "rehearses a complete legacy and frozen migration, retries safely and restores a cold MinIO worker",
  async () => {
    const table = "fixture_" + randomUUID().replaceAll("-", "");
    const pool = mysql.createPool({
      host: "127.0.0.1",
      port: Number(process.env.OC_TEST_MYSQL_PORT),
      user: "cluster_test",
      password: "local-fixture-only",
      database: "cluster_test",
    });
    const db = { pool, table };
    for (const name of ["ARCHIVE", "CLUSTER"]) {
      vi.stubEnv("OPENCLAW_" + name + "_ACCESS_KEY_ID", "cluster_test");
      vi.stubEnv("OPENCLAW_" + name + "_ACCESS_KEY_SECRET", "local-fixture-only");
    }
    const options = {
      kind: "minio" as const,
      endpoint: "http://127.0.0.1:" + Number(process.env.OC_TEST_MINIO_PORT),
      region: "us-east-1",
      bucket: "cluster-private",
    };
    const target = createPrivateStore(options);
    const backup = createPrivateStore({ ...options, bucket: "cluster-archive" }, "archive");
    const scopes: string[] = [];
    try {
      await pool.query(
        await fs.readFile(new URL("../migrations/cluster.sql", import.meta.url), "utf8"),
      );
      await pool.query(
        "CREATE TABLE " +
          table +
          " (id BIGINT PRIMARY KEY,user_id VARCHAR(64),session_id VARCHAR(128),metadata JSON,response TEXT) ENGINE=InnoDB",
      );
      await pool.query(
        "INSERT INTO " +
          table +
          " VALUES (9,'42','dialog',NULL,'answer'),(10,'42','other',JSON_OBJECT('completionStatus','completed'),'done'),(11,'42','pending',NULL,NULL),(12,'55','missing',NULL,'text')",
      );
      const catalog = await scanSources(source);
      const plan = await planMigration(db, source, namespace, catalog);
      const settings = clusterSettings({
        enabled: true,
        namespace,
        shardCount: 1,
        shards: [0],
        workerId: "test",
        storage: { ...options, allowInsecureHttp: true, bucket: "missing-" + namespace },
      })!;
      await expect(openClusterStore(settings)).rejects.toThrow();
      expect(plan.candidates).toHaveLength(2);
      expect(plan.review).toHaveLength(2);
      const [first, other] = plan.candidates;
      scopes.push(first.scope, other.scope);
      expect(first.manifest.files.map((x) => x.path)).toEqual(["runs/9/成果.csv"]);
      expect(other.manifest.files).toHaveLength(0);
      const attachment = { userId: "42", sessionId: "dialog", files: ["uploads/old.csv"] };
      const bound = await planMigration(db, source, namespace, catalog, [attachment]);
      expect(bound.candidates[0].manifest.files.map((f) => f.path)).toEqual([
        "runs/9/成果.csv",
        "uploads/old.csv",
      ]);
      await expect(
        planMigration(db, source, namespace, catalog, [{ ...attachment, userId: "55" }]),
      ).rejects.toThrow();
      await expect(
        planMigration(db, source, namespace, catalog, [{ ...attachment, files: ["../secrets"] }]),
      ).rejects.toThrow();
      const old = path.join(sessions, "old.jsonl");
      const ix = path.join(sessions, "sessions.json");
      const original = await fs.readFile(ix, "utf8");
      await fs.writeFile(
        ix,
        JSON.stringify({
          ...JSON.parse(original),
          "agent:rabbitmq-42:rabbitmq:42:duplicate": { sessionId: "old", sessionFile: old },
        }),
      );
      expect(
        (await planMigration(db, source, namespace, await scanSources(source))).review.some(
          (r) => r.reason === "ambiguous-legacy-index",
        ),
      ).toBe(true);
      await fs.writeFile(ix, original);
      await fs.writeFile(old, transcript.replace('"stop"', '"error"'));
      const bad = await planMigration(db, source, namespace, await scanSources(source));
      expect(bad.review.some((r) => r.reason === "index-or-transcript-review")).toBe(true);
      await fs.writeFile(old, transcript);
      const receipt = await writeArchive(source, catalog, backup, namespace);
      expect(await readArchive(backup, namespace, receipt)).toEqual(catalog);
      expect(await writeArchive(source, catalog, backup, namespace)).toEqual(receipt);
      await expect(activate(db, target, backup, namespace, plan, true)).rejects.toThrow();
      await expect(
        activate(
          db,
          { ...target, get: async () => Buffer.from("bad") },
          backup,
          namespace,
          plan,
          false,
        ),
      ).rejects.toThrow();
      await activate(db, target, backup, namespace, plan, false);
      await activate(db, target, backup, namespace, plan, false);
      await activate(db, target, backup, namespace, plan, true);
      expect(await planMigration(db, source, namespace, catalog)).toEqual(plan);
      const cold = createWorkspace(target, first.scope, 13, first.manifest);
      expect((await cold.restore(path.join(root, "cold")))?.toString()).toBe(transcript);
      expect(
        await fs.readFile(path.join(cold.businessRoot!, "runs", "9", "成果.csv"), "utf8"),
      ).toBe("output");
      expect(await fs.readdir(cold.businessRoot!)).not.toContain("USER.md");
      await expect(
        target.put(
          first.scope + "/" + first.manifest.checkpoint.sha256,
          Buffer.alloc(Buffer.byteLength(transcript)),
        ),
      ).rejects.toThrow(/Conflicting/);
      await pool.query("UPDATE openclaw_sessions SET version=2 WHERE scope=?", [first.scope]);
      await expect(activate(db, target, backup, namespace, plan, false)).rejects.toThrow();
      await pool.query("DELETE FROM openclaw_sessions WHERE scope=?", [first.scope]);
      await pool.query("UPDATE " + table + " SET response='different' WHERE id=9");
      await expect(activate(db, target, backup, namespace, plan, false)).rejects.toThrow();
      const changed = await planMigration(db, source, namespace, catalog);
      expect(changed.review.some((r) => r.reason === "legacy-answer-mismatch")).toBe(true);
      await pool.query("INSERT INTO " + table + " VALUES(14,'42','DIALOG',NULL,'answer')");
      expect(
        (await planMigration(db, source, namespace, catalog)).review.filter(
          (r) => r.reason === "case-collision",
        ),
      ).toHaveLength(2);
    } finally {
      target.close?.();
      backup.close?.();
      for (const scope of scopes) {
        await pool.execute("DELETE FROM openclaw_sessions WHERE scope=?", [scope]);
      }
      await pool.query("DROP TABLE IF EXISTS " + table);
      await pool.end();
    }
  },
  30000,
);
