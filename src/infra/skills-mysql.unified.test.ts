import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as safeFiles from "./fs-safe.js";
import {
  closePool,
  createSkill,
  deleteSkill,
  getSkillResourceForUser,
  loadSkillEntriesFromDbAsync,
  materializeSkillsForUser,
  updateSkill,
} from "./skills-mysql.js";

const db = vi.hoisted(() => ({ execute: vi.fn(), end: vi.fn() }));
const bundled = vi.hoisted(() => vi.fn(() => "D:/must-not-load-bundled-skills"));
vi.mock("./mysql-pool.js", () => ({ acquireMysqlPool: () => db }));
vi.mock("../agents/skills/bundled-dir.js", () => ({ resolveBundledSkillsDir: bundled }));
const directories: string[] = [];

function fixture(id: number, scope: string, slug = "new-report") {
  const snapshot_json = JSON.stringify({
    schema: 1,
    name: "新报告",
    slug,
    description: "版本说明",
    content: "PUBLISHED_VERSION_ONE",
    resources: [
      { path: "references/guide.md", mediaType: "text/markdown", content: "VERSION_ONE_RESOURCE" },
    ],
    scripts: [],
    references: "",
    requiredCapabilities: [],
  });
  return {
    id,
    user_id: scope === "public" ? 900 : 42,
    name: "draft",
    slug,
    content: "DRAFT",
    description: "draft",
    source: "workspace",
    category: "report",
    is_enable: 1,
    created_at: new Date(0),
    updated_at: new Date(0),
    scope,
    archived_at: null,
    current_version: 1,
    published_at: new Date(0),
    card_visibility: null,
    snapshot_json,
    sha256: createHash("sha256").update(snapshot_json).digest("hex"),
  };
}

let rows: ReturnType<typeof fixture>[];
it("checks current grants on every turn without rewriting identical catalog files", async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "catalog-refresh-"));
  directories.push(workspace);
  const first = await materializeSkillsForUser(workspace, "42");
  expect(first).toHaveLength(1);
  const write = vi.spyOn(safeFiles, "writeFileWithinRoot");
  expect(await materializeSkillsForUser(workspace, "42")).toEqual(first);
  expect(write).not.toHaveBeenCalled();
  rows = [];
  expect(await materializeSkillsForUser(workspace, "42")).toEqual([]);
});
beforeEach(() => {
  vi.stubEnv("SKILLS_UNIFIED_ENABLED", "true");
  rows = [fixture(7, "public")];
  db.execute.mockImplementation(async (sql: string) => {
    if (sql.includes("FROM skill_principals")) {
      return [[{ account_id: "420" }]];
    }
    if (sql.includes("FROM entity_auth") || sql.includes("FROM legal_user_group")) {
      return [[]];
    }
    if (sql.includes("FROM skills")) {
      return [rows];
    }
    throw new Error("Unexpected non-catalog query");
  });
});
afterEach(async () => {
  await closePool();
  for (const directory of directories.splice(0)) {
    await fs.rm(directory, { recursive: true, force: true });
  }
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("materializes only published database bytes without seeds or bundled resource copies", async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "unified-skill-"));
  directories.push(workspace);
  const [entry] = await materializeSkillsForUser(workspace, "42");
  expect(await fs.readFile(entry.skill.filePath, "utf8")).toContain("PUBLISHED_VERSION_ONE");
  expect(await fs.readFile(path.join(entry.skill.baseDir, "references/guide.md"), "utf8")).toBe(
    "VERSION_ONE_RESOURCE",
  );
  expect(entry.skill.baseDir).toBe(path.join(workspace, ".openclaw-catalog-skills", "7", "1"));
  expect(bundled).not.toHaveBeenCalled();
  expect(
    db.execute.mock.calls.some(([sql]) =>
      /INSERT|UPDATE|DELETE|FROM skill_scripts|FROM skill_resources/.test(sql),
    ),
  ).toBe(false);
});

it("does not keep a revoked public skill alive through the materialization TTL", async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "unified-revocation-"));
  directories.push(workspace);
  expect(await materializeSkillsForUser(workspace, "42")).toHaveLength(1);
  rows = [];
  expect(await materializeSkillsForUser(workspace, "42")).toEqual([]);
  expect(
    await getSkillResourceForUser("new-report", "references/guide.md", 42, workspace),
  ).toBeNull();
});

it("reads the authorized version from the database even if an old workspace copy exists", async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "unified-local-copy-"));
  directories.push(workspace);
  await fs.mkdir(path.join(workspace, "skills", "new-report", "references"), { recursive: true });
  await fs.writeFile(path.join(workspace, "skills", "new-report", "references/guide.md"), "STALE");
  expect(
    await getSkillResourceForUser("new-report", "references/guide.md", 42, workspace),
  ).toMatchObject({ content: "VERSION_ONE_RESOURCE" });
});

it("rejects ambiguous public/personal slugs instead of overriding an independent ID", async () => {
  rows = [fixture(7, "public"), fixture(8, "personal")];
  await expect(loadSkillEntriesFromDbAsync("42")).rejects.toThrow("SKILL_SELECTION_AMBIGUOUS");
  await expect(getSkillResourceForUser("new-report", "references/guide.md", 42)).rejects.toThrow(
    "SKILL_SELECTION_AMBIGUOUS",
  );
});

it("does not enumerate every account when no caller is provided", async () => {
  expect(await loadSkillEntriesFromDbAsync()).toEqual([]);
  expect(db.execute).not.toHaveBeenCalled();
});

it("blocks old writes before SQL so they cannot bypass immutable version creation", async () => {
  await expect(createSkill({ name: "new", content: "x" }, 42)).rejects.toThrow(
    "SKILL_WRITE_REQUIRES_CATALOG",
  );
  await expect(updateSkill(7, { content: "edit" }, 42)).rejects.toThrow(
    "SKILL_WRITE_REQUIRES_CATALOG",
  );
  await expect(deleteSkill(7, 42)).rejects.toThrow("SKILL_WRITE_REQUIRES_CATALOG");
  expect(db.execute).not.toHaveBeenCalled();
});

it("materializes nested archived scripts at their exact snapshot path", async () => {
  const snapshot = JSON.parse(rows[0].snapshot_json);
  snapshot.scripts = [
    {
      script_name: "scripts/report.py",
      script_content: "print('version one')",
      language: "python",
    },
  ];
  rows[0].snapshot_json = JSON.stringify(snapshot);
  rows[0].sha256 = createHash("sha256").update(rows[0].snapshot_json).digest("hex");
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "unified-script-"));
  directories.push(workspace);
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const chmod = vi.spyOn(fs, "chmod").mockResolvedValue(undefined);
  // Exercise the POSIX chmod branch while keeping filesystem helpers native to
  // the test host (their pinned writes need different system calls on Windows).
  const writeFile = safeFiles.writeFileWithinRoot;
  vi.spyOn(safeFiles, "writeFileWithinRoot").mockImplementation(async (params) => {
    Object.defineProperty(process, "platform", platform);
    try {
      return await writeFile(params);
    } finally {
      Object.defineProperty(process, "platform", { value: "linux" });
    }
  });
  let entry;
  try {
    Object.defineProperty(process, "platform", { value: "linux" });
    [entry] = await materializeSkillsForUser(workspace, "42");
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
  expect(chmod).not.toHaveBeenCalled();
  chmod.mockRestore();
  expect(await fs.readFile(path.join(entry.skill.baseDir, "scripts/report.py"), "utf8")).toBe(
    "print('version one')",
  );
  expect(bundled).not.toHaveBeenCalled();
});
