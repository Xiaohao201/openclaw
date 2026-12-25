import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { resolveVersionedSkills, skillRefsSchema } from "./versioned-skills.js";

afterEach(() => vi.unstubAllEnvs());
function fixture(overrides: Record<string, unknown> = {}, accountId: string | null = "42") {
  const snapshot_json = JSON.stringify({
    schema: 1,
    name: "Pinned report",
    slug: "pinned-report",
    description: "",
    content: "VERSION_ONE",
    references: "",
    resources: [
      { path: "references/context.md", mediaType: "text/markdown", content: "PINNED_RESOURCE" },
    ],
    scripts: [],
    requiredCapabilities: [],
  });
  const sha256 = createHash("sha256").update(snapshot_json).digest("hex");
  const ref = { id: 7, version: 1, sha256 };
  const execute = vi.fn(async (sql: string) => {
    if (sql.includes("JOIN skill_versions")) {
      return [
        [
          {
            id: 7,
            user_id: "42",
            scope: "personal",
            slug: "pinned-report",
            is_enable: 1,
            archived_at: null,
            version: 1,
            published_at: new Date(0),
            snapshot_json,
            sha256,
            ...overrides,
          },
        ],
        [],
      ];
    }
    if (sql.includes("skill_principals")) {
      return [accountId ? [{ account_id: accountId }] : [], []];
    }
    if (sql.includes("entity_auth")) {
      return [[{ masterId: 100, slaveId: 200 }], []];
    }
    if (sql.includes("legal_user_group")) {
      return [[{ groupId: 300 }], []];
    }
    throw new Error("Unexpected query");
  });
  return { pool: { execute } as never, execute, ref };
}

it("loads the selected published version and its resources without a mutable-content fallback", async () => {
  const f = fixture({ current_version: 9, content: "DRAFT" });
  const rows = await resolveVersionedSkills(f.pool, "42", [f.ref]);
  expect(rows[0].content).toContain("VERSION_ONE");
  expect(rows[0].content).toContain("PINNED_RESOURCE");
  expect(rows[0].content).not.toContain("DRAFT");
  expect(f.execute.mock.calls[0][0]).toContain("v.version=?");
});

it("reads HTML template source from the pinned snapshot without rendering it", async () => {
  const html = "<h1>{{COUNT}}</h1><script>fixture()</script>";
  const snapshot_json = JSON.stringify({
    schema: 1,
    name: "Report",
    slug: "pinned-report",
    description: "",
    content: "Use the template as source text.",
    references: "",
    resources: [{ path: "templates/report.html", mediaType: "text/html", content: html }],
    scripts: [],
    requiredCapabilities: [],
  });
  const sha256 = createHash("sha256").update(snapshot_json).digest("hex");
  const f = fixture({ snapshot_json, sha256 });
  const [skill] = await resolveVersionedSkills(f.pool, "42", [{ ...f.ref, sha256 }]);
  expect(skill.content).toContain(html);
});
it("rejects template paths containing control characters or Windows path separators", async () => {
  for (const path of [
    "templates/bad\u0000.html",
    "templates/bad\u001f.html",
    "C:/report.html",
    "templates\\report.html",
  ]) {
    const snapshot_json = JSON.stringify({
      schema: 1,
      name: "Report",
      slug: "pinned-report",
      description: "",
      content: "Template source",
      references: "",
      resources: [{ path, mediaType: "text/html", content: "<h1>Report</h1>" }],
      scripts: [],
      requiredCapabilities: [],
    });
    const sha256 = createHash("sha256").update(snapshot_json).digest("hex");
    const f = fixture({ snapshot_json, sha256 });
    await expect(resolveVersionedSkills(f.pool, "42", [{ ...f.ref, sha256 }])).rejects.toThrow(
      "SKILL_VERSION_INVALID",
    );
  }
});
it.each([
  { user_id: "43" },
  { archived_at: new Date() },
  { is_enable: 0 },
  { published_at: null },
  { version: 2 },
])("refuses inaccessible versions: %j", async (override) => {
  const f = fixture(override);
  await expect(resolveVersionedSkills(f.pool, "42", [f.ref])).rejects.toThrow("SKILL_UNAVAILABLE");
});
it("does not grant administrators access to somebody else's personal skill", async () => {
  const f = fixture({ user_id: "43" }, "126");
  await expect(resolveVersionedSkills(f.pool, "42", [f.ref])).rejects.toThrow("SKILL_UNAVAILABLE");
});
it("matches the mapped account when a public skill restricts access by account", async () => {
  vi.stubEnv("SKILL_ADMIN_ACCOUNT_IDS", "");
  const card_visibility = JSON.stringify({ masterIds: [], slaveIds: [], accountIds: [420, 421] });
  const skill = { scope: "public", user_id: "900", card_visibility };
  const allowed = fixture(skill, "420");
  expect(await resolveVersionedSkills(allowed.pool, "42", [allowed.ref])).toHaveLength(1);
  for (const denied of [
    fixture(skill, "42"),
    fixture(skill, null),
    fixture({ ...skill, is_enable: 0 }, "420"),
    fixture({ ...skill, archived_at: new Date() }, "420"),
  ]) {
    await expect(resolveVersionedSkills(denied.pool, "420", [denied.ref])).rejects.toThrow(
      "SKILL_UNAVAILABLE",
    );
  }
});

it("validates account visibility before applying the administrator override", async () => {
  vi.stubEnv("SKILL_ADMIN_ACCOUNT_IDS", "420");
  const visibility = { masterIds: [], slaveIds: [], accountIds: [421] };
  const admin = fixture({ scope: "public", card_visibility: visibility }, "420");
  expect(await resolveVersionedSkills(admin.pool, "42", [admin.ref])).toHaveLength(1);
  const invalid = fixture(
    { scope: "public", card_visibility: { ...visibility, accountIds: ["420"] } },
    "420",
  );
  await expect(resolveVersionedSkills(invalid.pool, "42", [invalid.ref])).rejects.toThrow(
    "SKILL_UNAVAILABLE",
  );
});

it("rechecks public grants and refuses absent principals or malformed visibility", async () => {
  vi.stubEnv("SKILL_ADMIN_ACCOUNT_IDS", "126");
  for (const visibility of [
    { masterIds: [100], slaveIds: [] },
    { masterIds: [], slaveIds: [], groupIds: [300] },
    { masterIds: [100], slaveIds: [], accountIds: [999] },
    { masterIds: [], slaveIds: [], accountIds: [] },
  ]) {
    const f = fixture({ scope: "public", card_visibility: visibility });
    expect(await resolveVersionedSkills(f.pool, "42", [f.ref])).toHaveLength(1);
  }
  for (const f of [
    fixture({ scope: "public", card_visibility: { masterIds: [999], slaveIds: [] } }),
    fixture({ scope: "public" }, null),
    fixture({ scope: "public", card_visibility: "broken" }, "126"),
  ]) {
    await expect(resolveVersionedSkills(f.pool, "42", [f.ref])).rejects.toThrow(
      "SKILL_UNAVAILABLE",
    );
  }
});
it("rejects digest corruption and duplicate or malformed references", async () => {
  const f = fixture({ snapshot_json: "{}" });
  await expect(resolveVersionedSkills(f.pool, "42", [f.ref])).rejects.toThrow(
    "SKILL_VERSION_INVALID",
  );
  expect(skillRefsSchema.safeParse([f.ref, f.ref]).success).toBe(false);
  expect(skillRefsSchema.safeParse([{ ...f.ref, id: "7" }]).success).toBe(false);
});
