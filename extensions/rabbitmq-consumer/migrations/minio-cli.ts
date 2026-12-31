import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import mysql from "mysql2/promise";
import { z } from "zod";
import { readRegular } from "../src/cluster-workspace.js";
import { minioStorage } from "../src/cluster.js";
import {
  isSessionLock,
  readArchive,
  receiptFor,
  scanSources,
  stageOnlineIndex,
  writeArchive,
  type Catalog,
  type Source,
  type TransferStats,
} from "./minio-archive.js";
import { activate, planMigration } from "./minio-plan.js";

type Log = (summary: Record<string, unknown>) => void;
const absolute = z.string().refine((v) => path.isAbsolute(v), "Use an absolute path");
function env(name: string) {
  const value = process.env[name];
  if (!value) {
    throw new Error("Set " + name);
  }
  return value;
}
export function storageConfig() {
  const namespace = z
    .string()
    .regex(/^[a-z0-9_-]{1,48}$/u)
    .parse(env("OC_NAMESPACE"));
  const storage = minioStorage.parse({
    kind: "minio",
    endpoint: env("OC_MINIO_ENDPOINT"),
    region: process.env.OC_MINIO_REGION ?? "us-east-1",
    bucket: env("OC_MINIO_BUCKET"),
    ...(process.env.OC_MINIO_PREFIX !== undefined ? { prefix: process.env.OC_MINIO_PREFIX } : {}),
    allowInsecureHttp: process.env.OC_ALLOW_INSECURE_HTTP === "1",
  });
  const { prefix: runtimePrefix, ...origin } = storage;
  const archive = minioStorage.parse({
    ...origin,
    bucket: env("OC_ARCHIVE_BUCKET"),
    ...(process.env.OC_ARCHIVE_PREFIX !== undefined
      ? { prefix: process.env.OC_ARCHIVE_PREFIX }
      : {}),
  });
  if (
    storage.bucket === archive.bucket &&
    (!runtimePrefix || !archive.prefix || runtimePrefix === archive.prefix)
  ) {
    throw new Error(
      "Use separate private buckets or specify distinct OC_MINIO_PREFIX and OC_ARCHIVE_PREFIX",
    );
  }
  return { namespace, storage, archive };
}
function roots(coverage?: Source["coverage"]): Source {
  const stateDir = path.resolve(absolute.parse(env("OC_STATE")));
  return {
    stateDir,
    ...(coverage ? { coverage } : {}),
    workspaceDir: path.resolve(
      absolute.parse(process.env.OC_WORKSPACES ?? path.join(stateDir, "workspace")),
    ),
  };
}
export function counts(catalog: Catalog) {
  return {
    sessionTrees: catalog.directories.filter((x) => /^(agents\/[^/]+\/)?sessions$/u.test(x)).length,
    workspaces: catalog.directories.filter((x) =>
      /^(workspace\/rabbitmq-[^/]+|workspace(?:-[^/]+)?)$/u.test(x),
    ).length,
    files: catalog.files.length,
    bytes: catalog.files.reduce((sum, file) => sum + file.bytes, 0),
    looseJsonl: catalog.files.filter((f) => /^agents\/[^/]+\/sessions\/[^/]+\.jsonl$/u.test(f.path))
      .length,
    completedSnapshots: catalog.files.filter(
      (f) => f.path.startsWith("agents/") && f.path.endsWith(".completed.jsonl"),
    ).length,
  };
}
export function sessionLocks(catalog: Catalog) {
  return catalog.files.filter((file) => isSessionLock(file.path)).map((file) => file.path);
}
function requireStopped(catalog: Catalog) {
  if (sessionLocks(catalog).length) {
    throw new Error("Session lock detected. Stop writers and check the source before migrating.");
  }
}
async function outside(source: Source, name: string) {
  const file = absolute.parse(name);
  const parent = await fs.realpath(path.dirname(file));
  for (const base of source.coverage ? [source.stateDir] : [source.stateDir, source.workspaceDir]) {
    const rel = path.relative(await fs.realpath(base), parent);
    if (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep)) {
      throw new Error("Keep the plan outside the source directories");
    }
  }
  return path.join(parent, path.basename(file));
}

async function readJson(file: string): Promise<unknown> {
  return JSON.parse((await readRegular(file)).toString("utf8").replace(/^\uFEFF/u, ""));
}

// Recompute all source and database bindings. A plan is for inspection, never an input path authority.
export async function runMigration(
  args: string[],
  log: Log = console.log,
  coverage?: Source["coverage"],
) {
  const [command, argument, extra] = args;
  const usage =
    "Expected inventory | archive | verify-archive RECEIPT | restore RECEIPT NEW_DIR | plan|apply|verify PLAN [ASSIGNMENTS]";
  const transfer = (stats: TransferStats) => log({ transfer: stats });
  const desktop = coverage === "all-local";
  if (desktop && command === "prestage" && args.length === 1) {
    const { archive, namespace } = storageConfig();
    const { createPrivateStore } = await import("../src/cluster-oss.runtime.js");
    const store = createPrivateStore(archive, "archive");
    try {
      const { stats, onlineIndex } = await stageOnlineIndex(
        roots(coverage),
        store,
        namespace,
        transfer,
      );
      log({ staged: stats, onlineIndex });
    } finally {
      store.close?.();
    }
    return;
  }
  if (["inventory", "archive"].includes(command) && args.length === 1) {
    const source = roots(coverage);
    const catalog = await scanSources(source);
    log(counts(catalog));
    if (command === "inventory") {
      return;
    }
    if (coverage) {
      requireStopped(catalog);
      log({ expectedReceipt: receiptFor(catalog) });
    }
    const { archive, namespace } = storageConfig();
    const { createPrivateStore } = await import("../src/cluster-oss.runtime.js");
    const store = createPrivateStore(archive, "archive");
    try {
      const receipt = await writeArchive(source, catalog, store, namespace);
      log({ receipt });
      await readArchive(store, namespace, receipt);
      log({ archiveVerified: true });
    } finally {
      store.close?.();
    }
    return;
  }
  if (
    (command === "verify-archive" && args.length === 2) ||
    (command === "restore" && args.length === 3)
  ) {
    const { archive, namespace } = storageConfig();
    const { createPrivateStore } = await import("../src/cluster-oss.runtime.js");
    const store = createPrivateStore(archive, "archive");
    try {
      const catalog = await readArchive(
        store,
        namespace,
        argument,
        command === "restore" ? absolute.parse(extra) : undefined,
      );
      log({ archiveVerified: true, restored: command === "restore", ...counts(catalog) });
    } finally {
      store.close?.();
    }
    return;
  }
  const incremental = desktop && (command === "sync" || command === "finish") && args.length === 2;
  if (
    (!incremental && !["plan", "apply", "verify"].includes(command)) ||
    args.length < 2 ||
    args.length > 3
  ) {
    throw new Error(usage);
  }
  const source = roots(coverage);
  const output = await outside(source, argument);
  const config = storageConfig();
  const { storage, archive, namespace } = config;
  const database = {
    host: env("MYSQL_HOST"),
    port: z.coerce
      .number()
      .int()
      .min(1)
      .max(65535)
      .parse(process.env.MYSQL_PORT ?? 3306),
    database: env("MYSQL_DATABASE"),
  };
  const pool = mysql.createPool({
    ...database,
    user: env("MYSQL_USER"),
    password: env("MYSQL_PASSWORD"),
    supportBigNumbers: true,
    bigNumberStrings: true,
    connectionLimit: 1,
  });
  const db = { pool, table: "history_messages" };
  try {
    const catalog = await scanSources(source);
    requireStopped(catalog);
    if (incremental && !catalog.files.length) {
      throw new Error("No local session or workspace files found");
    }
    const plan = await planMigration(
      db,
      source,
      namespace,
      catalog,
      extra ? await readJson(absolute.parse(extra)) : [],
    );
    const report = { format: 1, source, database, ...config, ...plan };
    log({
      ...counts(catalog),
      eligible: plan.candidates.length,
      review: plan.review.length,
      archiveOnly: plan.archiveOnly.length,
    });
    if (command === "plan" || command === "sync") {
      await fs.writeFile(output, JSON.stringify(report, null, 2) + "\n", {
        flag: "wx",
        mode: 0o600,
      });
      log({ planned: true });
      if (command === "sync") {
        const { createPrivateStore } = await import("../src/cluster-oss.runtime.js");
        const backup = createPrivateStore(archive, "archive");
        try {
          const receipt = await writeArchive(source, catalog, backup, namespace, transfer);
          log({ receipt });
        } finally {
          backup.close?.();
        }
      }
      return;
    }
    if (!isDeepStrictEqual(report, await readJson(output))) {
      throw new Error(
        "Source, destination or history changed. Review a fresh plan before applying.",
      );
    }
    const { createPrivateStore } = await import("../src/cluster-oss.runtime.js");
    const target = createPrivateStore(storage);
    try {
      const backup = createPrivateStore(archive, "archive");
      try {
        if (command === "apply") {
          if (coverage) {
            log({ expectedReceipt: plan.receipt });
          }
          const receipt = await writeArchive(source, catalog, backup, namespace);
          log({ receipt });
        }
        const confirmFrozen = async () => {
          const current = await scanSources(source);
          requireStopped(current);
          if (
            !isDeepStrictEqual(current, catalog) ||
            !isDeepStrictEqual(await planMigration(db, source, namespace, current), plan)
          ) {
            throw new Error("Source or history changed during verification");
          }
        };
        if (command === "finish") {
          log({ expectedReceipt: plan.receipt });
        }
        await activate(
          db,
          target,
          backup,
          namespace,
          plan,
          command === "verify",
          command === "finish" ? confirmFrozen : undefined,
        );
        if (command === "finish") {
          await confirmFrozen();
        }
        log({
          archiveVerified: true,
          verifiedWindows: plan.candidates.length,
          requiresReview: plan.review.length,
        });
      } finally {
        backup.close?.();
      }
    } finally {
      target.close?.();
    }
  } finally {
    await pool.end();
  }
}
