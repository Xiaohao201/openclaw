import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  buildCatalogSnapshot,
  catalogSkillInputSchema,
  parseCatalogSkillInput,
} from "./skill-catalog-input.js";

const input = { name: "daily-report", title: "日报", description: "摘要", content: "正文\r\n" };
const file = { path: "references/a.md", mediaType: "text/markdown" as const, content: "原文\r\n" };
const script = {
  script_name: "scripts/check.py",
  script_content: "print(1)\n",
  language: "python",
};
describe("catalog snapshot compatibility", () => {
  it.each([
    [null, "Invalid skill input"],
    [{ scope: "public" }, "Invalid skill input"],
    [{ expectedVersion: 1 }, "id"],
    [{ id: 7, expectedVersion: "1" }, "expectedVersion"],
    [{ id: 7, expectedVersion: 1, description: 8 }, "description"],
    [
      { id: 7, expectedVersion: 1, scriptUpdates: [{ ...script, language: undefined }] },
      "scriptUpdates",
    ],
    [
      { id: 7, expectedVersion: 1, scriptUpdates: [{ ...script, script_name: "../outside.py" }] },
      "scriptUpdates",
    ],
    [
      {
        id: 7,
        expectedVersion: 1,
        scriptUpdates: [script, { ...script, script_name: "scripts/CHECK.py" }],
      },
      "scriptUpdates",
    ],
    [
      { id: 7, expectedVersion: 1, scriptUpdates: [{ ...script, script_content: "x\0y" }] },
      "scriptUpdates",
    ],
    [
      {
        id: 7,
        expectedVersion: 1,
        scriptUpdates: [{ ...script, script_content: "中".repeat(400000) }],
      },
      "scriptUpdates",
    ],
    [
      {
        id: 7,
        expectedVersion: 1,
        scriptUpdates: Array.from({ length: 5 }, (_, i) => ({
          ...script,
          script_name: `${i}.py`,
          script_content: "x".repeat(1048576),
        })),
      },
      "scriptUpdates",
    ],
    [
      { id: 7, expectedVersion: 1, resourceUpdates: [{ ...file, path: "../outside.md" }] },
      "resourceUpdates",
    ],
    [
      { id: 7, expectedVersion: 1, resourceUpdates: [{ ...file, mediaType: "text/plain" }] },
      "resourceUpdates",
    ],
    [
      {
        id: 7,
        expectedVersion: 1,
        resources: [
          { ...file, path: "a.json", mediaType: "application/json", content: "bad-json" },
        ],
      },
      "resources",
    ],
  ])("returns safe actionable diagnostics for invalid input %#", (value, hint) => {
    expect(() => parseCatalogSkillInput(value)).toThrow(String(hint));
  });
  it("keeps exact script text and supports the same document extensions case-insensitively", () => {
    const value = {
      id: 7,
      expectedVersion: 1,
      scriptUpdates: [script],
      resourceUpdates: [{ ...file, path: "README.MD" }],
    };
    expect(parseCatalogSkillInput(value)).toEqual(value);
    expect(
      buildCatalogSnapshot(parseCatalogSkillInput(value), buildCatalogSnapshot(input)).scripts,
    ).toEqual([script]);
  });
  it("advertises separate document and script contracts in the model tool schema", () => {
    const schema = z.toJSONSchema(catalogSkillInputSchema, { target: "draft-7" });
    expect(JSON.stringify(schema.properties?.resourceUpdates)).toContain("scriptUpdates");
    expect(JSON.stringify(schema.properties?.scriptUpdates)).toContain("script_name");
    expect(
      catalogSkillInputSchema.safeParse({
        id: 7,
        expectedVersion: 1,
        resourceUpdates: [
          { path: "scripts/check.py", mediaType: "text/plain", content: "print(1)" },
        ],
      }).success,
    ).toBe(false);
    expect(
      catalogSkillInputSchema.safeParse({ id: 7, expectedVersion: 1, scriptUpdates: [script] })
        .success,
    ).toBe(true);
  });
  it("keeps exact source bytes and deterministic ordering when merging attachments", () => {
    const before = buildCatalogSnapshot({ ...input, resources: [file], scripts: [script] });
    const updates = [
      { ...file, path: "references/c.md" },
      { ...file, path: "references/b.md" },
    ];
    expect(
      buildCatalogSnapshot(
        { resourceUpdates: updates, requiredCapabilities: ["write", "read"] },
        before,
      ),
    ).toEqual(
      buildCatalogSnapshot(
        { resourceUpdates: updates.toReversed(), requiredCapabilities: ["read", "write"] },
        before,
      ),
    );
    const edited = buildCatalogSnapshot(
      { description: "new", scriptUpdates: [{ ...script, script_content: "print(2)" }] },
      before,
    );
    expect(edited.content).toBe(input.content);
    expect(edited.resources).toEqual([file]);
    expect(edited.scripts[0].script_content).toBe("print(2)");
    expect(buildCatalogSnapshot({ resources: [], scripts: [] }, before)).toMatchObject({
      resources: [],
      scripts: [],
    });
    expect(buildCatalogSnapshot({ resourceUpdates: [], scriptUpdates: [] }, before)).toEqual(
      before,
    );
  });
  it.each([
    { title: " " },
    { title: "bad\nname" },
    { description: "bad\0text" },
    { references: "bad\0text" },
    { content: " " },
    { content: "bad\0text" },
    { category: "bad\0text" },
    { references: "中".repeat(100000) },
    { content: "中".repeat(100000) },
    { requiredCapabilities: ["same", "same"] },
    { resourceUpdates: [file, { ...file, path: "references/A.md" }] },
    { scripts: [script, { ...script, script_name: "scripts/CHECK.py" }] },
    { scripts: [{ ...script, script_name: "../escape.py" }] },
    { scripts: [{ ...script, script_content: "bad\0text" }] },
    { scripts: [{ ...script, script_content: "中".repeat(400000) }] },
    {
      resources: [
        {
          ...file,
          path: "references/data.json",
          mediaType: "application/json",
          content: "invalid json",
        },
      ],
    },
    { resources: [file], scripts: [{ ...script, script_name: file.path }] },
    { resources: [file], scripts: [{ ...script, script_name: "references" }] },
  ])("rejects invalid text or unsafe/colliding attachments: %j", (patch) => {
    expect(() =>
      buildCatalogSnapshot(catalogSkillInputSchema.parse({ ...input, ...patch })),
    ).toThrow();
  });
  it("does not rename the immutable slug on an edit", () => {
    expect(() => buildCatalogSnapshot({ name: "renamed" }, buildCatalogSnapshot(input))).toThrow();
  });
  it("rejects privilege controls before interpreting an archive", () => {
    expect(catalogSkillInputSchema.safeParse({ ...input, scope: "public" }).success).toBe(false);
    expect(
      catalogSkillInputSchema.safeParse({ ...input, resources: [{ ...file, extra: true }] })
        .success,
    ).toBe(false);
  });
});
