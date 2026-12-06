import { createHash } from "node:crypto";
import mysql from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { saveCatalogSkillDirect } from "./skill-catalog-store.js";
import { fetchUnifiedSkills } from "./skills-unified.js";

const connection = process.env.OPENCLAW_TEST_SKILL_DB_URL;
describe.skipIf(!connection)("direct catalog MySQL integration", () => {
  let pool: mysql.Pool;
  const input = {
    name: "direct-report",
    title: "每日负面舆情速报",
    description: "根据真实数据生成速报",
    content: "正文\r\n不编造数据。",
    resources: [
      { path: "templates/report.html", mediaType: "text/html", content: "<h1>{{TOTAL}}</h1>\r\n" },
    ],
    scripts: [
      { script_name: "scripts/check.py", script_content: "print('fixture')\n", language: "python" },
    ],
  };
  const save = (userId: string, value: unknown = input, invocationId = "same-call") =>
    saveCatalogSkillDirect({ userId, input: value, invocationId }, { pool: () => pool });
  let id: number;
  beforeAll(async () => {
    const url = new URL(connection!);
    if (!/^\/agentscope_skills_test_\d{8}_\d{6}$/u.test(url.pathname)) {
      throw new Error("Unsafe test database");
    }
    pool = mysql.createPool(url.href);
    await pool.execute(
      "INSERT INTO skill_principals (user_id,account_id) VALUES ('42','142'),('43','143')",
    );
    for (const key of [
      "SKILL_CATALOG_WRITES_ENABLED",
      "SKILL_CATALOG_URL",
      "SKILL_CATALOG_SERVICE_SECRET",
    ]) {
      vi.stubEnv(key, undefined);
    }
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await pool?.end();
  });

  it("creates exactly one complete version for concurrent retries without extra tables", async () => {
    const [tables] = await pool.query<mysql.RowDataPacket[]>(
      "SHOW TABLES LIKE 'skill_save_requests'",
    );
    expect(tables).toHaveLength(0);
    const results = await Promise.all([save("42"), save("42")]);
    expect(results.every((result) => result.ok)).toBe(true);
    if (!results[0].ok || !results[1].ok) {
      throw new Error(JSON.stringify(results));
    }
    id = results[0].id;
    expect(results[1].id).toBe(id);
    expect(
      [results[0].replayed, results[1].replayed].toSorted((a, b) => Number(a) - Number(b)),
    ).toEqual([false, true]);
    const [versions] = await pool.execute<mysql.RowDataPacket[]>(
      "SELECT * FROM skill_versions WHERE skill_id=?",
      [id],
    );
    expect(versions).toHaveLength(1);
    expect(createHash("sha256").update(versions[0].snapshot_json).digest("hex")).toBe(
      results[0].sha256,
    );
    expect(JSON.parse(versions[0].snapshot_json)).toMatchObject({
      name: input.title,
      content: input.content,
      resources: input.resources,
      scripts: input.scripts,
    });
    const rows = await fetchUnifiedSkills(pool, "42", { id });
    expect(rows[0].content).toBe(input.content);
    expect(rows[0].snapshot.resources).toEqual(input.resources);
  });

  it("isolates different owners creating the same slug concurrently", async () => {
    const results = await Promise.all(
      ["42", "43"].map((userId) =>
        save(userId, { ...input, name: "shared-direct", content: "private:" + userId }),
      ),
    );
    expect(results.every((result) => result.ok)).toBe(true);
    if (!results[0].ok || !results[1].ok) {
      throw new Error(JSON.stringify(results));
    }
    expect(results[0].id).not.toBe(results[1].id);
    expect(await fetchUnifiedSkills(pool, "42", { id: results[1].id })).toEqual([]);
    expect(
      await save("43", { id: results[0].id, expectedVersion: 1, content: "stolen" }),
    ).toMatchObject({ ok: false, code: "SKILL_NOT_AVAILABLE" });
  });

  it("preserves bytes on edits and replays only identical immediately-following versions", async () => {
    const patch = {
      id,
      expectedVersion: 1,
      description: "更新说明",
      resourceUpdates: [
        { path: "references/new.md", mediaType: "text/markdown", content: "新增证据" },
      ],
    };
    expect(await save("42", patch)).toMatchObject({ ok: true, version: 2, replayed: false });
    expect(await save("42", patch)).toMatchObject({ ok: true, version: 2, replayed: true });
    expect(await save("42", { ...patch, content: "stale different edit" })).toMatchObject({
      ok: false,
      code: "SKILL_EDIT_CONFLICT",
    });
    const [row] = await fetchUnifiedSkills(pool, "42", { id });
    expect(row.content).toBe(input.content);
    expect(row.snapshot.scripts).toEqual(input.scripts);
    expect(row.snapshot.resources).toEqual([patch.resourceUpdates[0], ...input.resources]);
  });

  it("allows only one of two conflicting concurrent edits", async () => {
    const results = await Promise.all(
      ["A", "B"].map((description) => save("42", { id, expectedVersion: 2, description })),
    );
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(
      results.filter((result) => !result.ok && result.code === "SKILL_EDIT_CONFLICT"),
    ).toHaveLength(1);
  });

  it("rejects public edits even for an administrator and refuses missing identities", async () => {
    vi.stubEnv("SKILL_ADMIN_ACCOUNT_IDS", "142");
    const created = await save("42", { ...input, name: "public-read-only" });
    if (!created.ok) {
      throw new Error(JSON.stringify(created));
    }
    await pool.execute("UPDATE skills SET scope='public' WHERE id=?", [created.id]);
    expect((await fetchUnifiedSkills(pool, "43", { id: created.id }))[0].content).toBe(
      input.content,
    );
    for (const userId of ["42", "43"]) {
      expect(
        await save(userId, { id: created.id, expectedVersion: 1, content: "forbidden" }),
      ).toMatchObject({ ok: false, code: "SKILL_NOT_AVAILABLE" });
    }
    expect(await save("999")).toMatchObject({ ok: false, code: "SKILL_IDENTITY_UNAVAILABLE" });
  });

  it("rolls back skill, version and attachments when auditing fails", async () => {
    const [[before]] = await pool.query<mysql.RowDataPacket[]>(
      "SELECT (SELECT COUNT(*) FROM skills) skills,(SELECT COUNT(*) FROM skill_versions) versions,(SELECT COUNT(*) FROM skill_resources) resources",
    );
    await pool.query(
      "CREATE TRIGGER test_fail_direct_audit BEFORE INSERT ON skill_catalog_audit FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture failure'",
    );
    try {
      expect(await save("42", { ...input, name: "rollback-direct" })).toMatchObject({ ok: false });
    } finally {
      await pool.query("DROP TRIGGER test_fail_direct_audit");
    }
    const [[after]] = await pool.query<mysql.RowDataPacket[]>(
      "SELECT (SELECT COUNT(*) FROM skills) skills,(SELECT COUNT(*) FROM skill_versions) versions,(SELECT COUNT(*) FROM skill_resources) resources",
    );
    expect(after).toEqual(before);
  });

  it("preserves disabled state and denies archived writes", async () => {
    const created = await save("42", { ...input, name: "disabled-direct" });
    if (!created.ok) {
      throw new Error(JSON.stringify(created));
    }
    await pool.execute("UPDATE skills SET is_enable=0 WHERE id=?", [created.id]);
    const patch = { id: created.id, expectedVersion: 1, description: "still disabled" };
    expect(await save("42", patch)).toMatchObject({ ok: true, enabled: false });
    expect(await fetchUnifiedSkills(pool, "42", { id: created.id })).toEqual([]);
    await pool.execute("UPDATE skills SET archived_at=NOW(3) WHERE id=?", [created.id]);
    expect(await save("42", patch)).toMatchObject({ ok: false, code: "SKILL_NOT_AVAILABLE" });
  });

  it("replaces attachment contents and removes only explicitly removed paths", async () => {
    const created = await save("42", { ...input, name: "projection-direct" });
    if (!created.ok) {
      throw new Error(JSON.stringify(created));
    }
    const resources = [{ ...input.resources[0], content: "updated template" }];
    const scripts = [{ ...input.scripts[0], script_content: "updated script" }];
    expect(
      await save("42", {
        id: created.id,
        expectedVersion: 1,
        resourceUpdates: resources,
        scriptUpdates: scripts,
      }),
    ).toMatchObject({ ok: true });
    const [[projected]] = await pool.execute<mysql.RowDataPacket[]>(
      "SELECT content FROM skill_resources WHERE skill_id=?",
      [created.id],
    );
    expect(projected.content).toBe(resources[0].content);
    const [[projectedScript]] = await pool.execute<mysql.RowDataPacket[]>(
      "SELECT script_content FROM skill_scripts WHERE skill_id=?",
      [created.id],
    );
    expect(projectedScript.script_content).toBe(scripts[0].script_content);
    expect(
      await save("42", { id: created.id, expectedVersion: 2, resources: [], scripts: [] }),
    ).toMatchObject({ ok: true });
    const [remaining] = await pool.execute<mysql.RowDataPacket[]>(
      "SELECT path FROM skill_resources WHERE skill_id=?",
      [created.id],
    );
    expect(remaining).toEqual([]);
  });

  it("confirms a committed create and update after a lost commit acknowledgement", async () => {
    const unreliable = {
      pool: () => ({
        getConnection: async () => {
          const db = await pool.getConnection();
          const commit = db.commit;
          db.commit = async () => {
            try {
              await commit.call(db);
              throw new Error("lost acknowledgement");
            } finally {
              db.commit = commit;
            }
          };
          return db;
        },
      }),
    };
    const value = { ...input, name: "lost-ack-direct" };
    expect(
      await saveCatalogSkillDirect(
        { userId: "42", invocationId: "lost", input: value },
        unreliable,
      ),
    ).toMatchObject({ code: "SKILL_SAVE_UNCONFIRMED" });
    const retried = await save("42", value);
    if (!retried.ok) {
      throw new Error(JSON.stringify(retried));
    }
    expect(retried).toMatchObject({ replayed: true, version: 1 });
    const patch = { id: retried.id, expectedVersion: 1, content: "committed update" };
    expect(
      await saveCatalogSkillDirect(
        { userId: "42", invocationId: "lost-update", input: patch },
        unreliable,
      ),
    ).toMatchObject({ code: "SKILL_SAVE_UNCONFIRMED" });
    expect(await save("42", patch)).toMatchObject({ ok: true, replayed: true, version: 2 });
  });

  it("does not leak transaction isolation into a pooled session", async () => {
    const url = new URL(connection!);
    const single = mysql.createPool({
      host: url.hostname,
      port: Number(url.port || 3306),
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      database: url.pathname.slice(1),
      connectionLimit: 1,
    });
    try {
      const [[before]] = await single.query<mysql.RowDataPacket[]>(
        "SELECT @@session.transaction_isolation level",
      );
      expect(
        await saveCatalogSkillDirect(
          {
            userId: "42",
            invocationId: "isolation",
            input: { ...input, name: "isolation-direct" },
          },
          { pool: () => single },
        ),
      ).toMatchObject({ ok: true });
      const [[after]] = await single.query<mysql.RowDataPacket[]>(
        "SELECT @@session.transaction_isolation level",
      );
      expect(after).toEqual(before);
    } finally {
      await single.end();
    }
  });
});
