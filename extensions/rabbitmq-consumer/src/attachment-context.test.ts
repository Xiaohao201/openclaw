import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prepareAttachmentContext } from "./attachment-context.js";

describe("attachment context", () => {
  let workspaceDir: string;
  beforeEach(async () => {
    workspaceDir = await mkdtemp(path.join(os.tmpdir(), "attachment-context-"));
  });
  afterEach(async () => {
    await rm(workspaceDir, { recursive: true, force: true });
  });
  const boundary = "\n\n以下是用户提供的附件内容，请结合附件作答：\n\n";
  const body =
    "【附件 1：report.xlsx】\n### Sheet1\n- 共 4305 行数据\n" + "| row | detail |\n".repeat(10000);

  it("archives full input and extracted detail while sending a bounded file index", async () => {
    const message = "只分析附件，保留原文件" + boundary + body;
    const result = await prepareAttachmentContext({ message, hasAttachment: true, workspaceDir });
    expect(result.message).toContain("只分析附件，保留原文件");
    expect(result.message).toContain("report.xlsx");
    expect(result.message.length).toBeLessThan(6000);
    expect(result.message).not.toContain("| row | detail |\n".repeat(500));
    expect(result.archivePath).toBeDefined();
    expect(await readFile(path.join(workspaceDir, result.archivePath!), "utf8")).toBe(message);
    expect(result.message).toContain(result.archivePath);
  });

  it("keeps the exact task and enterprise instructions around the attachment", async () => {
    const prefix =
      "<enterprise-default-skill>Keep all rules</enterprise-default-skill>\n<user-task>请分析";
    const message = prefix + boundary + body + "</user-task>";
    const result = await prepareAttachmentContext({ message, hasAttachment: true, workspaceDir });
    expect(result.message.startsWith(prefix)).toBe(true);
    expect(result.message.endsWith("</user-task>")).toBe(true);
  });

  it("keeps references stable across retries and verifies previously saved content", async () => {
    const args = { message: "Analyze" + boundary + body, hasAttachment: true, workspaceDir };
    const first = await prepareAttachmentContext(args);
    const second = await prepareAttachmentContext(args);
    expect(second).toEqual(first);
    expect(
      (await readdir(path.join(workspaceDir, ".openclaw", "context", "attachments"))).length,
    ).toBeGreaterThan(0);
  });

  it.each([false, true])(
    "does not shorten an ordinary user request (attachment=%s)",
    async (hasAttachment) => {
      const message = "Important requirements\n".repeat(2000);
      expect(await prepareAttachmentContext({ message, hasAttachment, workspaceDir })).toEqual({
        message,
      });
    },
  );

  it("keeps small evidence inline", async () => {
    const message = "Analyze" + boundary + "【附件 1：small.txt】\nshort evidence";
    expect(await prepareAttachmentContext({ message, hasAttachment: true, workspaceDir })).toEqual({
      message,
    });
  });

  it("handles concurrent identical inputs without reading partially written archives", async () => {
    const args = { message: "Analyze" + boundary + body, hasAttachment: true, workspaceDir };
    const results = await Promise.all(
      Array.from({ length: 6 }, () => prepareAttachmentContext(args)),
    );
    expect(results.every((result) => JSON.stringify(result) === JSON.stringify(results[0]))).toBe(
      true,
    );
  });

  it("indexes every attachment while bounding previews and long filenames", async () => {
    const attachments = Array.from(
      { length: 9 },
      (_, index) =>
        `【附件 ${index + 1}：${"file".repeat(1000)}.txt】\n${"evidence ".repeat(1000)}`,
    ).join("\n\n");
    const result = await prepareAttachmentContext({
      message: "Analyze" + boundary + attachments,
      hasAttachment: true,
      workspaceDir,
    });
    expect(result.message.length).toBeLessThan(8000);
    const files = await readdir(path.join(workspaceDir, ".openclaw", "context", "attachments"));
    const indexFile = files.find((file) => file.endsWith(".index.json"))!;
    const index = JSON.parse(
      await readFile(
        path.join(workspaceDir, ".openclaw", "context", "attachments", indexFile),
        "utf8",
      ),
    );
    expect(index.entries).toHaveLength(9);
    expect(index.entries[0].name.length).toBeGreaterThan(4000);
  });

  it("rejects altered archives instead of discarding the original input", async () => {
    const args = { message: "Analyze" + boundary + body, hasAttachment: true, workspaceDir };
    const result = await prepareAttachmentContext(args);
    await writeFile(path.join(workspaceDir, result.archivePath!), "altered");
    await expect(prepareAttachmentContext(args)).rejects.toThrow("does not match");
  });

  it("rejects linked context directories", async () => {
    const outside = path.join(workspaceDir, "outside");
    await mkdir(outside);
    await symlink(
      outside,
      path.join(workspaceDir, ".openclaw"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(
      prepareAttachmentContext({
        message: "Analyze" + boundary + body,
        hasAttachment: true,
        workspaceDir,
      }),
    ).rejects.toThrow("Invalid attachment context directory");
    expect(await readdir(outside)).toEqual([]);
  });
});
