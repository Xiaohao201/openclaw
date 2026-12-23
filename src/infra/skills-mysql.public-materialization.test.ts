import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { getSkillsDbCachedUserId } from "./skills-db-cache.js";
import {
  closePool,
  invalidateSkillsMaterializeCache,
  materializeSkillsForUser,
  type SkillRow,
} from "./skills-mysql.js";

const db = vi.hoisted(() => ({ execute: vi.fn(), end: vi.fn() }));
vi.mock("mysql2/promise", () => ({ default: { createPool: () => db } }));
const directories: string[] = [];

afterEach(async () => {
  await closePool();
  for (const directory of directories.splice(0)) {
    await fs.rm(directory, { recursive: true, force: true });
  }
  vi.clearAllMocks();
});

it("does not let a stale lookup repopulate the cache after invalidation", async () => {
  let signalStart!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    signalStart = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let lookups = 0;
  db.execute.mockImplementation(async (sql: string) => {
    if (sql.includes("FROM skills") && ++lookups === 1) {
      signalStart();
      await blocked;
    }
    return [[]];
  });
  const first = materializeSkillsForUser("workspace", "42");
  await started;
  invalidateSkillsMaterializeCache();
  const second = materializeSkillsForUser("workspace", "42");
  release();
  await Promise.all([first, second]);
  await materializeSkillsForUser("workspace", "42");
  expect(lookups).toBe(2);
});

it("coalesces simultaneous work per user and workspace, and expires all keys on invalidation", async () => {
  db.execute.mockResolvedValue([[]]);
  const load = (workspace = "workspace-a", user = "11") =>
    materializeSkillsForUser(workspace, user);
  const queries = () =>
    db.execute.mock.calls.filter(([sql]) => String(sql).includes("FROM skills")).length;
  await Promise.all([load(), load(), load()]);
  expect(queries()).toBe(1);
  await load("workspace-b");
  await load("workspace-a", "12");
  await load();
  expect(queries()).toBe(3);
  expect(getSkillsDbCachedUserId()).toBe(11);
  invalidateSkillsMaterializeCache();
  await load();
  expect(queries()).toBe(4);
});

it("materializes new public skills without a bundled folder and preserves prompt order across turns", async () => {
  let rows: SkillRow[] = ["z-public", "a-public"].map((name, index) => ({
    id: index + 1,
    user_id: 126,
    slug: name,
    name: `中文${index}`,
    description: name,
    content: `---\nname: ${name}\ndescription: ${name}\n---\nOriginal instructions\n`,
    source: "workspace",
    category: "builtin",
    is_enable: 1,
    references: "",
    scripts: null,
    created_at: new Date(0),
    updated_at: new Date(0),
  }));
  db.execute.mockImplementation(async (sql: string) => {
    if (sql.includes("FROM skills")) {
      return [rows];
    }
    return [[]];
  });
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "public-skill-materialization-"));
  directories.push(workspace);
  const first = await materializeSkillsForUser(workspace, "999");
  expect(first.map((entry) => entry.skill.name)).toEqual(["a-public", "z-public"]);
  for (const row of rows) {
    expect(
      await fs.readFile(
        path.join(workspace, ".openclaw-public-skills", row.slug!, "SKILL.md"),
        "utf8",
      ),
    ).toContain(`name: ${row.slug}\n`);
  }
  // Expire the per-turn cache without sleeping; the database returns a new order.
  rows = rows.toReversed();
  const file = first[0].skill.filePath;
  await fs.utimes(file, 1, 1);
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + 6000);
  try {
    const second = await materializeSkillsForUser(workspace, "999");
    expect(second).toEqual(first);
    expect((await fs.stat(file)).mtimeMs).toBe(1000);
  } finally {
    clock.mockRestore();
  }
});

// Pool policy and cross-owner lifecycle are covered by the shared pool tests.
vi.mock("./mysql-pool.js", async () => {
  const { default: mysql } = await import("mysql2/promise");
  return {
    acquireMysqlPool: (config: import("mysql2/promise").PoolOptions) => mysql.createPool(config),
  };
});
