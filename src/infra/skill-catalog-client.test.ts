import { describe, expect, it, vi } from "vitest";
import { saveCatalogSkill } from "./skill-catalog-client.js";

const env = {
  SKILLS_UNIFIED_ENABLED: "true",
  SKILL_CATALOG_WRITES_ENABLED: "true",
  SKILL_CATALOG_URL: "https://catalog.example.test/api/internal/skill-catalog-save",
  SKILL_CATALOG_SERVICE_SECRET: "test-only-catalog-service-secret-32-bytes",
};
const input = {
  name: "huawei-links",
  title: "华为失效链接检测",
  description: "核查链接",
  content: "正文\r\n",
};
const receipt = {
  ok: true,
  id: 7,
  version: 1,
  sha256: "a".repeat(64),
  scope: "personal",
  published: true,
  enabled: true,
  replayed: false,
  action: "created",
  resourceCount: 0,
  scriptCount: 0,
};
const request = { userId: "1749", invocationId: "trusted-session:tool-call", input };
function envelope(body: RequestInit["body"]) {
  if (typeof body !== "string") {
    throw new Error("Expected a JSON request body");
  }
  return JSON.parse(body) as { userId: string; requestId: string; input: unknown };
}

describe("unified catalog write client", () => {
  it("returns the same script-channel guidance without sending invalid resources", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const result = await saveCatalogSkill(
      {
        ...request,
        input: {
          id: 7,
          expectedVersion: 1,
          resourceUpdates: [
            { path: "scripts/check.py", mediaType: "text/plain", content: "secret script" },
          ],
        },
      },
      { env, fetch: fetcher },
    );
    expect(result).toMatchObject({
      ok: false,
      code: "SKILL_INVALID",
      retryable: false,
      message: expect.stringContaining("scriptUpdates"),
    });
    expect(JSON.stringify(result)).not.toContain("secret script");
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("binds the trusted owner and reuses the exact request after a lost response", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error("lost response"))
      .mockResolvedValueOnce(Response.json(receipt));
    expect(await saveCatalogSkill(request, { env, fetch: fetcher })).toEqual(receipt);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const first = fetcher.mock.calls[0][1]!;
    expect(first.redirect).toBe("error");
    expect(first.headers).toMatchObject({
      "x-skill-catalog-service": env.SKILL_CATALOG_SERVICE_SECRET,
    });
    expect(first.body).toBe(fetcher.mock.calls[1][1]?.body);
    expect(envelope(first.body)).toMatchObject({ userId: "1749", input });
    expect(envelope(first.body).requestId).toMatch(/^[a-f0-9]{64}$/);
  });

  it("uses deterministic keys independent of property ordering", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(receipt));
    await saveCatalogSkill(request, { env, fetch: fetcher });
    await saveCatalogSkill(
      {
        ...request,
        input: {
          content: input.content,
          description: input.description,
          title: input.title,
          name: input.name,
        },
      },
      { env, fetch: fetcher },
    );
    const keys = fetcher.mock.calls.map(([, init]) => envelope(init?.body).requestId);
    expect(keys[0]).toBe(keys[1]);
  });

  it.each([
    { userId: "43", ...input },
    { scope: "public", ...input },
    { id: 7, content: "missing version" },
    { name: "new", description: "missing content" },
    { ...input, resources: [], resourceUpdates: [] },
    { ...input, scripts: [], scriptUpdates: [] },
    { ...input, description: null },
    { ...input, content: "x".repeat(12_582_913) },
  ])("rejects invalid/model-owned identity fields before sending", async (invalid) => {
    const fetcher = vi.fn<typeof fetch>();
    expect(
      await saveCatalogSkill({ ...request, input: invalid }, { env, fetch: fetcher }),
    ).toMatchObject({ ok: false, code: "SKILL_INVALID" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    { SKILL_CATALOG_WRITES_ENABLED: "false" },
    { SKILLS_UNIFIED_ENABLED: "false" },
    { SKILL_CATALOG_URL: "http://public.example.test/api/internal/skill-catalog-save" },
    { SKILL_CATALOG_URL: "https://user:pass@example.test/api/internal/skill-catalog-save" },
    { SKILL_CATALOG_URL: "https://example.test/api/internal/skill-catalog-save?token=secret" },
    { SKILL_CATALOG_SERVICE_SECRET: "short" },
  ])("fails closed for unsafe or disabled configuration: %j", async (overrides) => {
    const fetcher = vi.fn<typeof fetch>();
    expect(
      await saveCatalogSkill(request, { env: { ...env, ...overrides }, fetch: fetcher }),
    ).toMatchObject({ ok: false, code: "SKILL_WRITE_REQUIRES_CATALOG" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    "SKILL_EDIT_CONFLICT",
    "SKILL_WRITE_DISABLED",
    "SKILL_STORAGE_NOT_READY",
    "SKILL_SERVICE_UNAUTHORIZED",
  ])("does not retry a definite %s", async (code) => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ ok: false, data: { code } }, { status: 409 }));
    expect(await saveCatalogSkill(request, { env, fetch: fetcher })).toMatchObject({
      ok: false,
      code,
      retryable: false,
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    () => Response.json({ ...receipt, id: 99, version: 2 }),
    () => Response.json({ ...receipt, version: 1 }),
    () => Response.json({ ...receipt, sha256: "bad" }),
    () => new Response("x".repeat(16_385)),
    () => Response.json({ detail: "private DB credential" }, { status: 503 }),
    () =>
      new Response(null, { status: 302, headers: { location: "https://elsewhere.example.test/" } }),
  ])("reports uncertain writes without exposing raw server errors", async (response) => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => response());
    const result = await saveCatalogSkill(
      { ...request, input: { id: 7, expectedVersion: 1, description: "edit" } },
      { env, fetch: fetcher },
    );
    expect(result).toMatchObject({ ok: false, code: "SKILL_SAVE_UNCONFIRMED", retryable: true });
    expect(JSON.stringify(result)).not.toContain("private DB credential");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("does not send after cancellation or retry an unrecognized definite rejection", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ private: "details" }, { status: 403 }));
    expect(
      await saveCatalogSkill({ ...request, signal: AbortSignal.abort() }, { env, fetch: fetcher }),
    ).toMatchObject({ code: "SKILL_SAVE_UNCONFIRMED" });
    expect(fetcher).not.toHaveBeenCalled();
    expect(await saveCatalogSkill(request, { env, fetch: fetcher })).toMatchObject({
      code: "SKILL_SAVE_REJECTED",
      retryable: false,
    });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("accepts bounded scripts and HTML resources while retaining disabled state", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        ...receipt,
        enabled: false,
        version: 2,
        action: "updated",
        resourceCount: 1,
        scriptCount: 1,
      }),
    );
    const update = {
      id: 7,
      expectedVersion: 1,
      resourceUpdates: [
        { path: "templates/report.html", mediaType: "text/html", content: "<h1>原文</h1>" },
      ],
      scriptUpdates: [
        {
          script_name: "scripts/check.py",
          script_content: "print('fixture')\r\n",
          language: "python",
        },
      ],
    };
    expect(
      await saveCatalogSkill({ ...request, input: update }, { env, fetch: fetcher }),
    ).toMatchObject({ ok: true, enabled: false, version: 2 });
    expect(envelope(fetcher.mock.calls[0][1]?.body).input).toEqual(update);
  });
});
