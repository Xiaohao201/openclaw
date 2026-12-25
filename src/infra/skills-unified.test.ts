import { createHash } from "node:crypto";
import type mysql from "mysql2/promise";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchUnifiedSkills,
  readUnifiedSnapshot,
  readUnifiedSkillResource,
  unifiedSkillsEnabled,
} from "./skills-unified.js";

it("reads archived source from the authorized published snapshot without executing or writing", async () => {
  const { db, execute } = database([row()]);
  expect(await readUnifiedSkillResource(db, "42", "dynamic-skill", "helper.py")).toEqual({
    path: "helper.py",
    mediaType: "text/plain",
    content: "print('archived')",
  });
  expect(await readUnifiedSkillResource(db, "42", "dynamic-skill", "missing.py")).toBeNull();
  expect(execute.mock.calls.some(([sql]) => /INSERT|UPDATE|DELETE/.test(sql))).toBe(false);
});

it.each([{ user_id: 99 }, { is_enable: 0 }, { archived_at: new Date() }])(
  "never exposes scripts of unavailable skills: %j",
  async (changes) => {
    const { db } = database([row(11, changes)]);
    expect(await readUnifiedSkillResource(db, "42", "dynamic-skill", "helper.py")).toBeNull();
  },
);

function row(id = 11, changes: Record<string, unknown> = {}) {
  const snapshot_json = JSON.stringify({
    schema: 1,
    name: "动态技能",
    slug: changes.slug ?? "dynamic-skill",
    description: "从数据库发布",
    content: "Use current evidence.",
    resources: [
      { path: "references/guide.md", mediaType: "text/markdown", content: "version one" },
    ],
    scripts: [
      { script_name: "helper.py", script_content: "print('archived')", language: "python" },
    ],
    references: "references/guide.md",
    requiredCapabilities: [],
  });
  return {
    id,
    user_id: 42,
    slug: "dynamic-skill",
    name: "unpublished draft title",
    description: "draft",
    content: "unpublished draft",
    source: "workspace",
    category: "report",
    is_enable: 1,
    references: "",
    scripts: null,
    created_at: new Date(0),
    updated_at: new Date(0),
    scope: "personal",
    current_version: 1,
    archived_at: null,
    card_visibility: null,
    published_at: new Date(0),
    snapshot_json,
    sha256: createHash("sha256").update(snapshot_json).digest("hex"),
    ...changes,
  };
}

function database(rows: ReturnType<typeof row>[], accountId: string | null = "420") {
  const execute = vi.fn(async (sql: string) => {
    if (sql.includes("FROM skill_principals")) {
      return [accountId ? [{ account_id: accountId }] : []];
    }
    if (sql.includes("FROM entity_auth")) {
      return [[{ masterId: 10, slaveId: 12 }]];
    }
    if (sql.includes("FROM legal_user_group")) {
      return [[{ groupId: 7 }]];
    }
    if (sql.includes("FROM skills")) {
      return [rows];
    }
    throw new Error("Unexpected query");
  });
  return { db: { execute } as unknown as Pick<mysql.Pool, "execute">, execute };
}

afterEach(() => vi.unstubAllEnvs());

describe("unified skill snapshots", () => {
  it("requires an explicit opt-in", () => {
    vi.stubEnv("SKILLS_UNIFIED_ENABLED", "false");
    expect(unifiedSkillsEnabled()).toBe(false);
    vi.stubEnv("SKILLS_UNIFIED_ENABLED", "true");
    expect(unifiedSkillsEnabled()).toBe(true);
  });

  it("validates the exact stored bytes and resource paths", () => {
    const item = row();
    expect(readUnifiedSnapshot(item.snapshot_json, item.sha256).resources[0].content).toBe(
      "version one",
    );
    expect(() => readUnifiedSnapshot(item.snapshot_json + " ", item.sha256)).toThrow();
    const broken = item.snapshot_json.replace("references/guide.md", "../guide.md");
    expect(() =>
      readUnifiedSnapshot(broken, createHash("sha256").update(broken).digest("hex")),
    ).toThrow();
  });

  it.each([null, [], { schema: 2 }, { schema: 1, content: 7 }])(
    "rejects malformed snapshot %j",
    (data) => {
      const raw = JSON.stringify(data);
      expect(() =>
        readUnifiedSnapshot(raw, createHash("sha256").update(raw).digest("hex")),
      ).toThrow();
    },
  );

  it("reads public and owned personal data from the published version, never category or owner labels", async () => {
    const { db, execute } = database([
      row(15, { scope: "public", user_id: 999, slug: "shared", category: null }),
      row(11),
      row(12, { user_id: 420 }),
      row(13, { scope: null, user_id: 126, category: "builtin" }),
      row(14, { is_enable: 0 }),
      row(16, { archived_at: new Date() }),
    ]);
    const result = await fetchUnifiedSkills(db, "42");
    expect(result.map((r) => r.id)).toEqual([11, 15]);
    expect(result[0].name).toBe("动态技能");
    expect(result[0].content).toBe("Use current evidence.");
    expect(result[0].snapshot.resources[0].content).toBe("version one");
    expect(execute.mock.calls.some(([sql]) => /INSERT|UPDATE|DELETE/.test(sql))).toBe(false);
  });

  it("keeps userId and accountId separate and fails public access without verified mapping", async () => {
    const { db } = database([row(), row(12, { scope: "public", user_id: 42 })], null);
    expect((await fetchUnifiedSkills(db, "42")).map((r) => r.id)).toEqual([11]);
  });

  it.each([
    [{ masterIds: [10], slaveIds: [] }, true],
    [{ masterIds: [], slaveIds: [12] }, true],
    [{ masterIds: [], slaveIds: [], groupIds: [7] }, true],
    [{ masterIds: [], slaveIds: [], accountIds: [420] }, true],
    [{ masterIds: [], slaveIds: [], accountIds: [] }, true],
    [{ masterIds: [], slaveIds: [], groupIds: [7], accountIds: [99] }, true],
    [{ masterIds: [], slaveIds: [], accountIds: [42] }, false],
    [{ masterIds: [], slaveIds: [], accountIds: ["420"] }, false],
    [{ masterIds: [99], slaveIds: [], groupIds: [] }, false],
    [{ masterIds: "all", slaveIds: [] }, false],
  ])("enforces current public visibility %j", async (visibility, allowed) => {
    vi.stubEnv("SKILL_ADMIN_ACCOUNT_IDS", "");
    const { db } = database([
      row(11, { scope: "public", user_id: 900, card_visibility: JSON.stringify(visibility) }),
    ]);
    expect((await fetchUnifiedSkills(db, "42")).length).toBe(allowed ? 1 : 0);
  });

  it("never promotes personal ownership for a public administrator", async () => {
    vi.stubEnv("SKILL_ADMIN_ACCOUNT_IDS", "420");
    const { db } = database([
      row(11, { user_id: 99 }),
      row(12, {
        scope: "public",
        user_id: 99,
        card_visibility: JSON.stringify({ masterIds: [99], slaveIds: [], accountIds: [99] }),
      }),
    ]);
    expect((await fetchUnifiedSkills(db, "42")).map((r) => r.id)).toEqual([12]);
  });

  it("does not load another user's rows for an invalid or absent caller", async () => {
    const { db, execute } = database([row()]);
    for (const user of ["", "0", "../42", "NaN"]) {
      await expect(fetchUnifiedSkills(db, user)).rejects.toThrow();
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it("accepts archived scripts in safe relative directories", () => {
    const data = JSON.parse(row().snapshot_json);
    data.scripts[0].script_name = "scripts/report.py";
    const raw = JSON.stringify(data);
    expect(
      readUnifiedSnapshot(raw, createHash("sha256").update(raw).digest("hex")).scripts[0]
        .script_name,
    ).toBe("scripts/report.py");
  });

  it.each(["CON", "name."])("rejects storage-unsafe slug %s", (slug) => {
    const item = row(11, { slug });
    expect(() => readUnifiedSnapshot(item.snapshot_json, item.sha256)).toThrow();
  });

  it("rejects duplicate script/resource paths and file/directory collisions", () => {
    for (const scriptName of ["references/guide.md", "references", "../outside.py", "SKILL.md"]) {
      const data = JSON.parse(row().snapshot_json);
      data.scripts[0].script_name = scriptName;
      const raw = JSON.stringify(data);
      expect(() =>
        readUnifiedSnapshot(raw, createHash("sha256").update(raw).digest("hex")),
      ).toThrow();
    }
  });

  it("cannot read a known-hash draft or a disabled version through an ID selector", async () => {
    const { db } = database([
      row(11, { published_at: null }),
      row(12, { is_enable: 0 }),
      row(13, { current_version: 0 }),
    ]);
    expect(await fetchUnifiedSkills(db, "42", { id: 11 })).toEqual([]);
    expect(await fetchUnifiedSkills(db, "42")).toEqual([]);
  });

  it("checks an ID selector and immutable slug even when a database adapter returns extra rows", async () => {
    const { db, execute } = database([row(12), row(11)]);
    expect((await fetchUnifiedSkills(db, "42", { id: 11 })).map((r) => r.id)).toEqual([11]);
    expect(execute.mock.calls[0][0]).toContain("s.id = ?");
    await expect(fetchUnifiedSkills(db, "42", { id: NaN })).rejects.toThrow("Invalid skill ID");
    const { db: mismatched } = database([{ ...row(), slug: "another" }]);
    await expect(fetchUnifiedSkills(mismatched, "42")).rejects.toThrow("SKILL_VERSION_INVALID");
  });

  it("fails closed on database errors and malformed principal mappings", async () => {
    const { db } = database([row(11, { scope: "public" })], "unsafe account");
    expect(await fetchUnifiedSkills(db, "42")).toEqual([]);
    const unavailable = { execute: vi.fn().mockRejectedValue(new Error("database unavailable")) };
    await expect(
      fetchUnifiedSkills(unavailable as unknown as Pick<mysql.Pool, "execute">, "42"),
    ).rejects.toThrow("database unavailable");
  });
});
