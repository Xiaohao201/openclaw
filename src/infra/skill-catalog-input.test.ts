import { describe, expect, it } from "vitest";
import { buildCatalogSnapshot, catalogSkillInputSchema } from "./skill-catalog-input.js";

const input = { name: "daily-report", title: "日报", description: "摘要", content: "正文\r\n" };
const file = { path: "references/a.md", mediaType: "text/markdown" as const, content: "原文\r\n" };
const script = {
  script_name: "scripts/check.py",
  script_content: "print(1)\n",
  language: "python",
};
describe("catalog snapshot compatibility", () => {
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
