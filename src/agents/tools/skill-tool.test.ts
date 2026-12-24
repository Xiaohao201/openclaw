import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SkillRow } from "../../infra/skills-mysql.js";

vi.mock("../skills/refresh-state.js", () => ({
  bumpSkillsSnapshotVersion: vi.fn(),
}));

vi.mock("../../infra/skills-mysql.js", async (importActual) => {
  const actual = await importActual<typeof import("../../infra/skills-mysql.js")>();
  return {
    ...actual,
    getSkillByName: vi.fn(),
    getSkillResourcesForUser: vi.fn(),
    getSkillResourceForUser: vi.fn(),
    createSkill: vi.fn(),
    updateSkill: vi.fn(),
    listSkills: vi.fn(),
    materializeSkillsForUser: vi.fn(),
    invalidateSkillsMaterializeCache: vi.fn(),
    saveSkillToCatalog: vi.fn(),
  };
});

const { bumpSkillsSnapshotVersion } = await import("../skills/refresh-state.js");
const skillsMysql = await import("../../infra/skills-mysql.js");
const { createSkillSaveTool, createSkillGetTool, createSkillListTool, createSkillResourceGetTool } =
  await import("./skill-tool.js");

const getSkillByName = vi.mocked(skillsMysql.getSkillByName);
const createSkill = vi.mocked(skillsMysql.createSkill);
const updateSkill = vi.mocked(skillsMysql.updateSkill);
const listSkills = vi.mocked(skillsMysql.listSkills);
const materializeSkillsForUser = vi.mocked(skillsMysql.materializeSkillsForUser);
const invalidateSkillsMaterializeCache = vi.mocked(skillsMysql.invalidateSkillsMaterializeCache);
const bump = vi.mocked(bumpSkillsSnapshotVersion);
const saveSkillToCatalog = vi.mocked(skillsMysql.saveSkillToCatalog);

// A guardian session key whose 4th segment is the numeric skills user id.
const SESSION_KEY = "agent:rabbitmq-1749:rabbitmq:1749:session_abc";
const WORKSPACE = "/tmp/ws";

function row(over: Partial<SkillRow> = {}): SkillRow {
  return {
    id: 1,
    user_id: 1749,
    name: "flow",
    description: "d",
    content: "c",
    source: "workspace",
    category: null,
    is_enable: 1,
    references: null,
    scripts: null,
    created_at: new Date(0),
    updated_at: new Date(0),
    ...over,
  };
}

function saveTool() {
  return createSkillSaveTool({ agentSessionKey: SESSION_KEY, workspaceDir: WORKSPACE });
}

function parse(result: Awaited<ReturnType<NonNullable<ReturnType<typeof saveTool>["execute"]>>>) {
  const text = result.content.find((c) => c.type === "text");
  return JSON.parse((text as { text: string }).text);
}

beforeEach(() => {
  vi.clearAllMocks();
  materializeSkillsForUser.mockResolvedValue([]);
  listSkills.mockResolvedValue({ skills: [], total: 0 });
  vi.mocked(skillsMysql.getSkillResourcesForUser).mockResolvedValue([]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("skill_save", () => {
  it("labels visible public skills as read-only even for their storage owner", async () => {
    vi.stubEnv("SKILLS_UNIFIED_ENABLED", "true");
    vi.stubEnv("SKILL_ADMIN_ACCOUNT_IDS", "1749");
    const skill = row({
      scope: "public",
      current_version: 2,
      snapshot: {
        schema: 1,
        slug: "flow",
        name: "Flow",
        description: "d",
        content: "c",
        references: "",
        resources: [],
        scripts: [],
        requiredCapabilities: [],
      },
    });
    getSkillByName.mockResolvedValue(skill);
    listSkills.mockResolvedValue({ skills: [skill], total: 1 });
    const opts = { agentSessionKey: SESSION_KEY };
    const access = { scope: "public", canEditInChat: false };
    expect(parse(await createSkillGetTool(opts).execute("get", { name: "flow" }))).toMatchObject(
      access,
    );
    expect(parse(await createSkillListTool(opts).execute("list", {})).skills).toMatchObject([
      access,
    ]);
  });

  it("refuses legacy public edits and promotions from the storage owner's chat", async () => {
    vi.stubEnv("SKILLS_UNIFIED_ENABLED", "false");
    const tool = createSkillSaveTool({ agentId: "rabbitmq-126" });
    getSkillByName.mockResolvedValueOnce(row({ user_id: 126, category: "builtin" }));
    await expect(tool.execute("edit", { name: "flow", resources: [] })).rejects.toThrow(
      /read-only/,
    );
    getSkillByName.mockResolvedValueOnce(null);
    await expect(
      tool.execute("new", {
        name: "flow",
        category: "PUBLIC",
        description: "d",
        content: "c",
      }),
    ).rejects.toThrow(/read-only/);
    expect(updateSkill).not.toHaveBeenCalled();
    expect(createSkill).not.toHaveBeenCalled();
  });

  it("saves with the existing database and trusted owner without HTTP configuration", async () => {
    vi.stubEnv("SKILLS_UNIFIED_ENABLED", "true");
    vi.stubEnv("SKILL_CATALOG_WRITES_ENABLED", undefined);
    vi.stubEnv("SKILL_CATALOG_URL", undefined);
    vi.stubEnv("SKILL_CATALOG_SERVICE_SECRET", undefined);
    const receipt = {
      ok: true as const,
      id: 7,
      version: 2,
      sha256: "a".repeat(64),
      scope: "personal" as const,
      published: true as const,
      enabled: true,
      replayed: false,
      action: "updated" as const,
      resourceCount: 0,
      scriptCount: 0,
    };
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(receipt));
    vi.stubGlobal("fetch", fetcher);
    saveSkillToCatalog.mockResolvedValue(receipt);
    const tool = saveTool();
    const originalSchema = JSON.stringify(tool.parameters);
    const result = parse(
      await tool.execute("trusted-tool-call", {
        id: 7,
        expectedVersion: 1,
        description: "Updated",
      }),
    );
    expect(result).toMatchObject({ ok: true, id: 7, version: 2, runtimeVerified: false });
    expect(fetcher).not.toHaveBeenCalled();
    expect(saveSkillToCatalog).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "1749",
        input: { id: 7, expectedVersion: 1, description: "Updated" },
      }),
    );
    expect(createSkill).not.toHaveBeenCalled();
    expect(updateSkill).not.toHaveBeenCalled();
    expect(materializeSkillsForUser).not.toHaveBeenCalled();
    expect(invalidateSkillsMaterializeCache).toHaveBeenCalledOnce();
    expect(bump).toHaveBeenCalledOnce();
    expect(JSON.stringify(tool.parameters)).toBe(originalSchema);
  });

  it("exposes version and snapshot attachments when reading an editable unified skill", async () => {
    vi.stubEnv("SKILLS_UNIFIED_ENABLED", "true");
    const snapshot = {
      schema: 1 as const,
      slug: "flow",
      name: "Flow",
      description: "d",
      content: "pinned",
      references: "",
      resources: [
        { path: "templates/report.html", mediaType: "text/html", content: "<h1>Version 2</h1>" },
      ],
      scripts: [
        { script_name: "scripts/check.py", script_content: "private-source", language: "python" },
      ],
      requiredCapabilities: [],
    };
    getSkillByName.mockResolvedValue(
      row({ id: 7, current_version: 2, scope: "personal", snapshot }),
    );
    const result = parse(
      await createSkillGetTool({ agentSessionKey: SESSION_KEY }).execute("read", { name: "flow" }),
    );
    expect(result).toMatchObject({
      id: 7,
      version: 2,
      scope: "personal",
      canEditInChat: true,
      resources: [{ path: "templates/report.html" }],
      scripts: [{ path: "scripts/check.py", language: "python", bytes: 14 }],
    });
    expect(JSON.stringify(result)).not.toContain("private-source");
    expect(skillsMysql.getSkillResourcesForUser).not.toHaveBeenCalled();
  });

  it("reports a catalog identity error without falling back to legacy writes", async () => {
    vi.stubEnv("SKILLS_UNIFIED_ENABLED", "true");
    getSkillByName.mockResolvedValue(null);
    createSkill.mockResolvedValue(row());
    saveSkillToCatalog.mockResolvedValue({
      ok: false,
      code: "SKILL_IDENTITY_UNAVAILABLE",
      message: "Sign in first",
      retryable: false,
    });
    try {
      await expect(
        saveTool().execute?.("id", { name: "flow", description: "d", content: "c" }),
      ).rejects.toThrow("SKILL_IDENTITY_UNAVAILABLE");
      expect(getSkillByName).not.toHaveBeenCalled();
      expect(createSkill).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it.each([true, false])(
    "passes incremental attachments through (existing=%s)",
    async (existing) => {
      getSkillByName.mockResolvedValue(existing ? row() : null);
      updateSkill.mockResolvedValue(row());
      createSkill.mockResolvedValue(row());
      const resourceUpdates = [
        { path: "references/guide.md", mediaType: "text/markdown", content: "guide" },
      ];
      await saveTool().execute?.("id", {
        name: "flow",
        description: "d",
        content: "c",
        resourceUpdates,
      });
      const patch = existing ? updateSkill.mock.calls[0][1] : createSkill.mock.calls[0][0];
      expect(patch).toMatchObject({ resourceUpdates });
      expect(patch).not.toHaveProperty("resources");
    },
  );

  it("rejects mixed attachment modes and unsafe incremental paths", async () => {
    getSkillByName.mockResolvedValue(row());
    await expect(
      saveTool().execute?.("id", { name: "flow", resources: [], resourceUpdates: [] }),
    ).rejects.toThrow(/mutually exclusive/);
    await expect(
      saveTool().execute?.("id", {
        name: "flow",
        resourceUpdates: [{ path: "../bad.md", mediaType: "text/markdown", content: "bad" }],
      }),
    ).rejects.toThrow(/Invalid resource path/);
    expect(updateSkill).not.toHaveBeenCalled();
  });

  it("rejects sessions without a numeric user id", async () => {
    const tool = createSkillSaveTool({
      agentSessionKey: "agent:main:main",
      workspaceDir: WORKSPACE,
    });
    await expect(
      tool.execute?.("id", { name: "flow", description: "d", content: "c" }),
    ).rejects.toThrow(/per-user agent session/);
  });

  it.each([["bad name"], [".."], ["a/b"], ["a\\b"], [""]])(
    "rejects unsafe name %j",
    async (name) => {
      await expect(
        saveTool().execute?.("id", { name, description: "d", content: "c" }),
      ).rejects.toThrow();
    },
  );

  it("rejects oversized content", async () => {
    const content = "x".repeat(200_001);
    await expect(
      saveTool().execute?.("id", { name: "flow", description: "d", content }),
    ).rejects.toThrow(/content too large/);
  });

  it("rejects oversized description", async () => {
    await expect(
      saveTool().execute?.("id", { name: "flow", description: "d".repeat(1025), content: "c" }),
    ).rejects.toThrow(/description too long/);
  });

  it("rejects oversized category", async () => {
    await expect(
      saveTool().execute?.("id", {
        name: "flow",
        description: "d",
        content: "c",
        category: "c".repeat(129),
      }),
    ).rejects.toThrow(/category too long/);
  });

  it("resolves the user id from the agentId fallback when no session key", async () => {
    getSkillByName.mockResolvedValue(null);
    createSkill.mockResolvedValue(row({ id: 5 }));
    const tool = createSkillSaveTool({ agentId: "rabbitmq-2024", workspaceDir: WORKSPACE });

    await tool.execute?.("id", { name: "flow", description: "d", content: "c" });
    expect(createSkill).toHaveBeenCalledWith(expect.anything(), 2024);
  });

  it("returns a sanitized error (no raw DB detail) when the lookup fails", async () => {
    getSkillByName.mockRejectedValue(new Error("Access denied for user 'btclaw'@'10.0.0.5'"));
    await expect(
      saveTool().execute?.("id", { name: "flow", description: "d", content: "c" }),
    ).rejects.toThrow(/Could not reach the skill library/);
  });

  it("returns a sanitized error (no raw DB detail) when the write fails", async () => {
    getSkillByName.mockResolvedValue(null);
    createSkill.mockRejectedValue(new Error("Access denied for user 'btclaw'@'10.0.0.5'"));
    await expect(
      saveTool().execute?.("id", { name: "flow", description: "d", content: "c" }),
    ).rejects.toThrow(/Could not save the skill/);
  });

  it("requires description and content when creating a brand-new skill", async () => {
    getSkillByName.mockResolvedValue(null);
    await expect(saveTool().execute?.("id", { name: "flow", content: "c" })).rejects.toThrow(
      /both description and content are required/,
    );
    expect(createSkill).not.toHaveBeenCalled();
  });

  it("creates a new skill when none exists, tagging source=workspace", async () => {
    getSkillByName.mockResolvedValue(null);
    createSkill.mockResolvedValue(row({ id: 42 }));

    const result = await saveTool().execute?.("id", {
      name: "my-flow",
      description: "summarize the daily report",
      content: "# do the thing",
      category: "reports",
    });

    expect(createSkill).toHaveBeenCalledWith(
      {
        name: "my-flow",
        slug: "my-flow",
        description: "summarize the daily report",
        content: "# do the thing",
        source: "workspace",
        category: "reports",
      },
      1749,
    );
    expect(updateSkill).not.toHaveBeenCalled();
    const payload = parse(result);
    expect(payload).toMatchObject({ ok: true, action: "created", id: 42, name: "my-flow" });
  });

  it("overwrites an existing same-named skill (upsert)", async () => {
    getSkillByName.mockResolvedValue(row({ id: 7 }));
    updateSkill.mockResolvedValue(row({ id: 7 }));

    const result = await saveTool().execute?.("id", {
      name: "flow",
      description: "new desc",
      content: "new body",
    });

    expect(updateSkill).toHaveBeenCalledWith(
      7,
      expect.objectContaining({
        slug: "flow",
        description: "new desc",
        is_enable: 1,
        source: "workspace",
      }),
      1749,
    );
    expect(createSkill).not.toHaveBeenCalled();
    expect(parse(result)).toMatchObject({ action: "updated", id: 7 });
  });

  it("edits only the supplied fields on an existing skill", async () => {
    getSkillByName.mockResolvedValue(row({ id: 7, description: "old desc", content: "old body" }));
    updateSkill.mockResolvedValue(row({ id: 7 }));

    await saveTool().execute?.("id", { name: "flow", description: "new desc" });

    const [, patch] = updateSkill.mock.calls[0] ?? [];
    expect(patch).toMatchObject({ slug: "flow", description: "new desc", is_enable: 1 });
    expect(patch).not.toHaveProperty("name");
    expect(patch).not.toHaveProperty("content");
    expect(patch).not.toHaveProperty("category");
  });

  it("refreshes visibility: invalidate + materialize + bump version", async () => {
    getSkillByName.mockResolvedValue(null);
    createSkill.mockResolvedValue(row({ id: 1 }));

    await saveTool().execute?.("id", { name: "flow", description: "d", content: "c" });

    expect(invalidateSkillsMaterializeCache).toHaveBeenCalledOnce();
    expect(materializeSkillsForUser).toHaveBeenCalledWith(WORKSPACE, "1749");
    expect(bump).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceDir: WORKSPACE, changedPath: "skills/flow/SKILL.md" }),
    );
  });

  it("still succeeds when the post-save materialize fails", async () => {
    getSkillByName.mockResolvedValue(null);
    createSkill.mockResolvedValue(row({ id: 1 }));
    materializeSkillsForUser.mockRejectedValue(new Error("db down"));

    const result = await saveTool().execute?.("id", {
      name: "flow",
      description: "d",
      content: "c",
    });
    expect(parse(result)).toMatchObject({ ok: true, action: "created" });
    expect(bump).toHaveBeenCalledOnce();
  });
});

describe("skill_get", () => {
  it("returns the stored body so an edit round-trips through the catalog", async () => {
    getSkillByName.mockResolvedValue(
      row({
        id: 9,
        slug: "flow",
        name: "中文显示名称",
        description: "d",
        content: "# stored body",
      }),
    );
    const result = await createSkillGetTool({ agentSessionKey: SESSION_KEY }).execute?.("id", {
      name: "flow",
    });
    expect(parse(result)).toMatchObject({
      ok: true,
      found: true,
      id: 9,
      name: "flow",
      title: "中文显示名称",
      content: "# stored body",
    });
    expect(getSkillByName).toHaveBeenCalledWith("flow", 1749);
  });

  it("reports a miss instead of inventing content", async () => {
    getSkillByName.mockResolvedValue(null);
    const result = await createSkillGetTool({ agentSessionKey: SESSION_KEY }).execute?.("id", {
      name: "nope",
    });
    expect(parse(result)).toMatchObject({ ok: true, found: false, name: "nope" });
  });

  it("returns a sanitized error when the lookup fails", async () => {
    getSkillByName.mockRejectedValue(new Error("ETIMEDOUT 10.0.0.5:3306"));
    await expect(
      createSkillGetTool({ agentSessionKey: SESSION_KEY }).execute?.("id", { name: "flow" }),
    ).rejects.toThrow(/Could not reach the skill library/);
  });
});

describe("skill_list", () => {
  it("lists the user's skills", async () => {
    listSkills.mockResolvedValue({
      skills: [row({ id: 3, name: "alpha", description: "a", is_enable: 1, source: "agent" })],
      total: 1,
    });
    const tool = createSkillListTool({ agentSessionKey: SESSION_KEY });
    const result = await tool.execute?.("id", {});
    const text = result.content.find((c) => c.type === "text") as { text: string };
    const payload = JSON.parse(text.text);
    expect(payload).toMatchObject({
      ok: true,
      total: 1,
      skills: [{ id: 3, name: "alpha", description: "a", enabled: true, source: "agent" }],
    });
    expect(listSkills).toHaveBeenCalledWith(1749, { limit: undefined });
  });

  it("passes a positive limit through", async () => {
    listSkills.mockResolvedValue({ skills: [], total: 0 });
    await createSkillListTool({ agentSessionKey: SESSION_KEY }).execute?.("id", { limit: 10 });
    expect(listSkills).toHaveBeenCalledWith(1749, { limit: 10 });
  });

  it("returns a sanitized error when listing fails", async () => {
    listSkills.mockRejectedValue(new Error("ETIMEDOUT 10.0.0.5:3306"));
    await expect(
      createSkillListTool({ agentSessionKey: SESSION_KEY }).execute?.("id", {}),
    ).rejects.toThrow(/Could not list skills/);
  });
});

describe("skill_resource_get", () => {
  const readResource = vi.mocked(skillsMysql.getSkillResourceForUser);
  const args = { name: "flow", path: "references/guide.md" };

  it("reads one attachment without local files and ignores a forged user id", async () => {
    readResource.mockResolvedValue({
      path: args.path,
      mediaType: "text/markdown",
      content: "指南",
    });
    const result = await createSkillResourceGetTool({ agentSessionKey: SESSION_KEY }).execute?.(
      "id",
      { ...args, userId: 126 },
    );
    expect(readResource).toHaveBeenCalledWith("flow", args.path, 1749, undefined);
    expect(parse(result)).toMatchObject({
      ok: true,
      found: true,
      name: "flow",
      path: args.path,
      content: "指南",
      bytes: 6,
    });
    expect(materializeSkillsForUser).not.toHaveBeenCalled();
  });

  it("passes the trusted workspace through for local-first reads", async () => {
    readResource.mockResolvedValue(null);
    await createSkillResourceGetTool({
      agentSessionKey: SESSION_KEY,
      workspaceDir: "/trusted/workspace",
    }).execute?.("id", { ...args, workspaceDir: "/forged/workspace" });
    expect(readResource).toHaveBeenCalledWith("flow", args.path, 1749, "/trusted/workspace");
  });

  it("reports unavailable skills and attachments without revealing another owner", async () => {
    readResource.mockResolvedValue(null);
    const result = await createSkillResourceGetTool({ agentSessionKey: SESSION_KEY }).execute?.(
      "id",
      args,
    );
    expect(parse(result)).toMatchObject({ ok: true, found: false, ...args });
  });

  it.each([
    "../secret.md",
    "/etc/passwd",
    "C:\\secret.md",
    "references/../secret.md",
    "https://example.com/a.md",
  ])("rejects unsafe paths before querying: %s", async (path) => {
    await expect(
      createSkillResourceGetTool({ agentSessionKey: SESSION_KEY }).execute?.("id", {
        ...args,
        path,
      }),
    ).rejects.toThrow();
    expect(readResource).not.toHaveBeenCalled();
  });

  it("requires a trusted user identity", async () => {
    await expect(createSkillResourceGetTool().execute?.("id", args)).rejects.toThrow(
      /per-user agent session/,
    );
    expect(readResource).not.toHaveBeenCalled();
  });

  it("sanitizes database errors", async () => {
    readResource.mockRejectedValue(new Error("private database host"));
    await expect(
      createSkillResourceGetTool({ agentSessionKey: SESSION_KEY }).execute?.("id", args),
    ).rejects.toThrow("Could not read the skill attachment right now. Please try again.");
  });
});
