import { createHash } from "node:crypto";
import type mysql from "mysql2/promise";
import { afterEach, describe, expect, it, vi } from "vitest";
import { saveCatalogSkillDirect } from "./skill-catalog-store.js";

const input = {
  name: "huawei-links",
  title: "华为检测",
  description: "核查链接",
  content: "正文\r\n",
};
const request = { userId: "42", invocationId: "session:call", input };
const resource = {
  path: "templates/report.html",
  mediaType: "text/html",
  content: "<h1>原文</h1>",
};
function snapshot(content = input.content) {
  return {
    schema: 1,
    name: input.title,
    slug: input.name,
    description: input.description,
    content,
    resources: [],
    scripts: [],
    references: "",
    requiredCapabilities: [],
  };
}
function fixture(
  options: {
    row?: Record<string, unknown>;
    snapshot?: object;
    principal?: boolean;
    fail?: string;
  } = {},
) {
  const raw = JSON.stringify(options.snapshot ?? snapshot());
  const db = {
    query: vi.fn(async () => [[], []]),
    beginTransaction: vi.fn(async () => {}),
    commit: vi.fn(async () => {}),
    rollback: vi.fn(async () => {}),
    release: vi.fn(),
    execute: vi.fn(async (sql: string, _values?: unknown[]) => {
      if (options.fail && sql.includes(options.fail)) {
        throw new Error("private-database-password");
      }
      if (sql.includes("FROM skill_principals")) {
        return [options.principal === false ? [] : [{ account_id: "142" }], []];
      }
      if (sql.includes("FROM skills")) {
        return [options.row ? [options.row] : [], []];
      }
      if (sql.includes("FROM skill_versions")) {
        return [
          [
            {
              version: 1,
              snapshot_json: raw,
              sha256: createHash("sha256").update(raw).digest("hex"),
              published_at: new Date(),
            },
          ],
          [],
        ];
      }
      return [{ insertId: 7, affectedRows: 1 }, []];
    }),
  };
  const pool = vi.fn(() => ({
    getConnection: vi.fn(async () => db as unknown as mysql.PoolConnection),
  }));
  return { db, pool };
}
const own = {
  id: 7,
  user_id: "42",
  scope: "personal",
  slug: input.name,
  category: null,
  draft_version: 1,
  current_version: 1,
  is_enable: 1,
  archived_at: null,
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("direct versioned skill saves", () => {
  it("explains that Python files belong in scriptUpdates before opening SQL", async () => {
    const { pool } = fixture({ row: own });
    const result = await saveCatalogSkillDirect(
      {
        ...request,
        input: {
          id: 7,
          expectedVersion: 1,
          resourceUpdates: [
            { path: "scripts/check.py", mediaType: "text/plain", content: "private-script-text" },
          ],
        },
      },
      { pool },
    );
    expect(result).toMatchObject({ ok: false, code: "SKILL_INVALID", retryable: false });
    if (result.ok) {
      throw new Error("Expected rejection");
    }
    expect(result.message).toContain("resourceUpdates");
    expect(result.message).toContain("scriptUpdates");
    expect(result.message).toContain("script_content");
    expect(result.message).not.toContain("private-script-text");
    expect(pool).not.toHaveBeenCalled();
  });
  it("adds a script to the exact existing skill while preserving all reference files", async () => {
    const before = { ...snapshot(), resources: [resource] };
    const script = {
      script_name: "scripts/check.py",
      script_content: "print('exact bytes')\r\n",
      language: "python",
    };
    const { db, pool } = fixture({ row: own, snapshot: before });
    const result = await saveCatalogSkillDirect(
      { ...request, input: { id: 7, expectedVersion: 1, scriptUpdates: [script] } },
      { pool },
    );
    expect(result).toMatchObject({
      ok: true,
      id: 7,
      version: 2,
      action: "updated",
      resourceCount: 1,
      scriptCount: 1,
    });
    const values = db.execute.mock.calls.find(([sql]) =>
      sql.startsWith("INSERT INTO skill_versions"),
    )?.[1];
    expect(JSON.parse(String(values?.[2]))).toEqual({ ...before, scripts: [script] });
    expect(db.execute).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO skill_scripts"), [
      7,
      script.script_name,
      script.script_content,
      "python",
    ]);
    expect(
      db.execute.mock.calls.some(([sql]) =>
        /INSERT INTO skills |DELETE|INSERT INTO skill_resources/.test(sql),
      ),
    ).toBe(false);
  });
  it("gives a version-specific instruction only when expectedVersion is missing", async () => {
    const { pool } = fixture();
    const result = await saveCatalogSkillDirect(
      { ...request, input: { id: 7, content: "edit" } },
      { pool },
    );
    expect(result).toMatchObject({
      ok: false,
      code: "SKILL_INVALID",
      message: expect.stringContaining("expectedVersion"),
    });
    expect(pool).not.toHaveBeenCalled();
  });
  it("uses the existing database without HTTP settings or a new receipt table", async () => {
    for (const key of [
      "SKILL_CATALOG_WRITES_ENABLED",
      "SKILL_CATALOG_URL",
      "SKILL_CATALOG_SERVICE_SECRET",
    ]) {
      vi.stubEnv(key, undefined);
    }
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const { db, pool } = fixture();
    const result = await saveCatalogSkillDirect(
      { ...request, input: { ...input, resources: [resource] } },
      { pool },
    );
    expect(result).toMatchObject({
      ok: true,
      id: 7,
      version: 1,
      action: "created",
      scope: "personal",
      resourceCount: 1,
    });
    expect(fetcher).not.toHaveBeenCalled();
    expect(db.query).toHaveBeenCalledWith("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
    expect(db.execute).toHaveBeenCalledWith(expect.stringContaining("FROM skill_principals"), [
      "42",
    ]);
    expect(
      db.execute.mock.calls.some(([sql]) =>
        /skill_save_requests|CREATE TABLE|ALTER TABLE/.test(sql),
      ),
    ).toBe(false);
    expect(db.execute).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO skill_catalog_audit"),
      [7, 1, "142", "save"],
    );
    expect(db.commit).toHaveBeenCalledOnce();
    expect(db.release).toHaveBeenCalledOnce();
  });
  it.each([
    { ...input, userId: "43" },
    { ...input, scope: "public" },
    { ...input, isAdmin: true },
    { id: 7, content: "edit" },
    { ...input, description: "" },
    { ...input, resources: [], resourceUpdates: [] },
    { ...input, scripts: [], scriptUpdates: [] },
    { ...input, name: "../bad" },
  ])("rejects invalid or model-owned fields before SQL: %j", async (bad) => {
    const { pool } = fixture();
    expect(await saveCatalogSkillDirect({ ...request, input: bad }, { pool })).toMatchObject({
      ok: false,
      code: "SKILL_INVALID",
    });
    expect(pool).not.toHaveBeenCalled();
  });
  it.each(["142", "999"])(
    "denies public resource and script edits with admin list %s",
    async (admins) => {
      vi.stubEnv("SKILL_ADMIN_ACCOUNT_IDS", admins);
      const { db, pool } = fixture({ row: { ...own, scope: "public" } });
      const edit = {
        id: 7,
        expectedVersion: 1,
        resourceUpdates: [resource],
        scriptUpdates: [
          { script_name: "scripts/run.py", script_content: "print(1)", language: "python" },
        ],
      };
      expect(await saveCatalogSkillDirect({ ...request, input: edit }, { pool })).toMatchObject({
        ok: false,
        code: "SKILL_NOT_AVAILABLE",
        retryable: false,
      });
      expect(db.execute.mock.calls.some(([sql]) => /^(INSERT|UPDATE|DELETE)/u.test(sql))).toBe(
        false,
      );
      expect(db.rollback).toHaveBeenCalledOnce();
      expect(db.commit).not.toHaveBeenCalled();
    },
  );
  it("requires an existing trusted principal", async () => {
    const { db, pool } = fixture({ principal: false });
    expect(await saveCatalogSkillDirect(request, { pool })).toMatchObject({
      ok: false,
      code: "SKILL_IDENTITY_UNAVAILABLE",
    });
    expect(db.rollback).toHaveBeenCalledOnce();
    expect(db.commit).not.toHaveBeenCalled();
  });
  it.each([
    { ...own, scope: "public" },
    { ...own, user_id: "43" },
    { ...own, archived_at: new Date() },
  ])("rejects public, foreign and archived edits", async (row) => {
    const { db, pool } = fixture({ row });
    expect(
      await saveCatalogSkillDirect(
        { ...request, input: { id: 7, expectedVersion: 1, content: "edit" } },
        { pool },
      ),
    ).toMatchObject({ ok: false, code: "SKILL_NOT_AVAILABLE" });
    expect(db.execute.mock.calls.some(([sql]) => /INSERT|UPDATE skills SET|DELETE/.test(sql))).toBe(
      false,
    );
  });
  it("preserves omitted files and disabled state while creating an immutable version", async () => {
    const before = {
      ...snapshot(),
      resources: [resource],
      scripts: [{ script_name: "scripts/run.py", script_content: "print(1)", language: "python" }],
    };
    const { db, pool } = fixture({ row: { ...own, is_enable: 0 }, snapshot: before });
    const result = await saveCatalogSkillDirect(
      { ...request, input: { id: 7, expectedVersion: 1, description: "new", resourceUpdates: [] } },
      { pool },
    );
    expect(result).toMatchObject({ ok: true, version: 2, enabled: false });
    const values = db.execute.mock.calls.find(([sql]) =>
      sql.startsWith("INSERT INTO skill_versions"),
    )?.[1];
    expect(JSON.parse(String(values?.[2]))).toEqual({ ...before, description: "new" });
    expect(db.execute.mock.calls.some(([sql]) => /skill_resources|skill_scripts/.test(sql))).toBe(
      false,
    );
  });
  it("returns the same version for an identical create retry", async () => {
    const { db, pool } = fixture({ row: own });
    expect(await saveCatalogSkillDirect(request, { pool })).toMatchObject({
      ok: true,
      replayed: true,
      version: 1,
    });
    expect(db.execute.mock.calls.some(([sql]) => /INSERT|DELETE|UPDATE skills SET/.test(sql))).toBe(
      false,
    );
  });
  it("does not silently replace a different same-name skill or stale version", async () => {
    const { pool } = fixture({ row: own });
    expect(
      await saveCatalogSkillDirect(
        { ...request, input: { ...input, content: "different" } },
        { pool },
      ),
    ).toMatchObject({ ok: false, code: "SKILL_EDIT_CONFLICT" });
    expect(
      await saveCatalogSkillDirect(
        { ...request, input: { id: 7, expectedVersion: 3, content: "different" } },
        { pool },
      ),
    ).toMatchObject({ ok: false, code: "SKILL_EDIT_CONFLICT" });
  });
  it.each([
    "INSERT INTO skill_versions",
    "INSERT INTO skill_resources",
    "INSERT INTO skill_catalog_audit",
  ])("rolls back the complete write when %s fails without leaking internals", async (fail) => {
    const { db, pool } = fixture({ fail });
    const result = await saveCatalogSkillDirect(
      { ...request, input: { ...input, resources: [resource] } },
      { pool },
    );
    expect(result).toMatchObject({ ok: false, code: "SKILL_SAVE_UNCONFIRMED" });
    expect(JSON.stringify(result)).not.toContain("private-database-password");
    expect(db.rollback).toHaveBeenCalledOnce();
    expect(db.commit).not.toHaveBeenCalled();
    expect(db.release).toHaveBeenCalledOnce();
  });
  it.each(["../escape.md", "SKILL.md", "references/a.md/child.md"])(
    "rejects unsafe attachment paths: %s",
    async (path) => {
      const { db, pool } = fixture();
      expect(
        await saveCatalogSkillDirect(
          { ...request, input: { ...input, resources: [{ ...resource, path }] } },
          { pool },
        ),
      ).toMatchObject({ ok: false, code: "SKILL_INVALID" });
      expect(
        db.execute.mock.calls.some(([sql]) => /INSERT|DELETE|UPDATE skills SET/.test(sql)),
      ).toBe(false);
    },
  );
  it("does not start a write after cancellation", async () => {
    const { pool } = fixture();
    expect(
      await saveCatalogSkillDirect({ ...request, signal: AbortSignal.abort() }, { pool }),
    ).toMatchObject({ ok: false });
    expect(pool).not.toHaveBeenCalled();
  });
  it.each(["ER_NO_SUCH_TABLE", "ER_BAD_FIELD_ERROR"])(
    "identifies a missing unified schema: %s",
    async (code) => {
      const { db, pool } = fixture();
      db.execute.mockRejectedValueOnce(Object.assign(new Error("private"), { code }));
      expect(await saveCatalogSkillDirect(request, { pool })).toMatchObject({
        ok: false,
        code: "SKILL_STORAGE_NOT_READY",
      });
      expect(db.release).toHaveBeenCalledOnce();
    },
  );
  it("handles connection failure and missing update targets safely", async () => {
    const { pool } = fixture();
    expect(
      await saveCatalogSkillDirect(
        { ...request, input: { id: 8, expectedVersion: 1, content: "edit" } },
        { pool },
      ),
    ).toMatchObject({ code: "SKILL_NOT_AVAILABLE" });
    pool.mockImplementation(() => {
      throw new Error("password");
    });
    expect(await saveCatalogSkillDirect(request, { pool })).toMatchObject({
      code: "SKILL_SAVE_UNCONFIRMED",
    });
  });
  it.each([
    { ...own, draft_version: 2 },
    { ...own, current_version: 0, draft_version: 0 },
  ])("refuses inconsistent version pointers", async (row) => {
    const { pool } = fixture({ row });
    expect(
      await saveCatalogSkillDirect({ ...request, input: { id: 7, expectedVersion: 1 } }, { pool }),
    ).toMatchObject({ code: "SKILL_VERSION_INVALID" });
  });
});
