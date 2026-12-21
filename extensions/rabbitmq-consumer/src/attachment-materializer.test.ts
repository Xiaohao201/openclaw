import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig, PluginLogger } from "../api.js";
import { materializeAttachments } from "./attachment-materializer.js";
import type { AttachmentRef } from "./types.js";

describe("materializeAttachments Unicode paths", () => {
  const roots: string[] = [];

  afterEach(async () => {
    vi.unstubAllGlobals();
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it("stores all ten originals from the 22950 routing regression without interpreting their text", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "rabbitmq-attachment-routing-"));
    roots.push(root);
    const workspace = path.join(root, "user-workspace");
    const attachments: AttachmentRef[] = Array.from({ length: 10 }, (_, index) => ({
      fileId: `test-${index}`,
      filename: `测试表格${index + 1}.xlsx`,
      ext: "xlsx",
      kind: "spreadsheet",
      storage: "oss",
      ref: `https://oss.example.test/test-${index}.xlsx`,
    }));
    const originals = new Map(
      attachments.map((attachment, index) => [
        attachment.ref,
        new TextEncoder().encode(`PK\u0003\u0004original-${index}\u0000播放:12377`),
      ]),
    );
    const fetchMock = vi.fn(
      async (url: string) => new Response(originals.get(url), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const result = await materializeAttachments(
      attachments,
      "rabbitmq-test",
      { agents: { list: [{ id: "rabbitmq-test", workspace }] } } as OpenClawConfig,
      logger,
    );
    expect(result).toHaveLength(10);
    expect(fetchMock).toHaveBeenCalledTimes(10);
    expect(logger.warn).not.toHaveBeenCalled();
    for (const [index, file] of result.entries()) {
      expect(file.workspacePath).toBe(`uploads/test-${index}-测试表格${index + 1}.xlsx`);
      const bytes = await readFile(path.join(workspace, file.workspacePath));
      expect(bytes).toEqual(Buffer.from(originals.get(attachments[index].ref)!));
    }
  });

  it("keeps Chinese workspace and attachment names intact", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "rabbitmq-unicode-workspace-"));
    roots.push(root);
    const workspace = path.join(root, "夙衡工作区“客户A”");
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    } as unknown as PluginLogger;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new TextEncoder().encode("sheet-data"), { status: 200 })),
    );

    const result = await materializeAttachments(
      [
        {
          fileId: "file-1",
          filename: "八月舆情“摘要”.xlsx",
          ext: "xlsx",
          kind: "spreadsheet",
          storage: "oss",
          ref: "https://oss.example.test/report.xlsx",
        },
      ],
      "rabbitmq-42",
      {
        agents: {
          list: [{ id: "rabbitmq-42", workspace }],
        },
      } as OpenClawConfig,
      logger,
    );

    expect(result).toHaveLength(1);
    expect(result[0]?.workspacePath).toBe("uploads/file-1-八月舆情“摘要”.xlsx");
    expect(result[0]?.ossUrl).toBe("https://oss.example.test/report.xlsx");
    await expect(readFile(path.join(workspace, result[0].workspacePath), "utf8")).resolves.toBe(
      "sheet-data",
    );
  });

  it("downloads an original PDF document into the agent workspace", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "rabbitmq-pdf-workspace-"));
    roots.push(root);
    const workspace = path.join(root, "企业投诉工作区");
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    } as unknown as PluginLogger;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new TextEncoder().encode("%PDF-original"), { status: 200 })),
    );

    const result = await materializeAttachments(
      [
        {
          fileId: "pdf-1",
          filename: "大恒哥.pdf",
          ext: "pdf",
          kind: "document",
          storage: "oss",
          ref: "https://oss.example.test/complaint.pdf",
          ossKey: "ibtai/lobster/attachments/2026/08/pdf-1.pdf",
        },
      ],
      "rabbitmq-42",
      {
        agents: {
          list: [{ id: "rabbitmq-42", workspace }],
        },
      } as OpenClawConfig,
      logger,
    );

    expect(result).toEqual([
      {
        kind: "document",
        filename: "大恒哥.pdf",
        workspacePath: "uploads/pdf-1-大恒哥.pdf",
        ossKey: "ibtai/lobster/attachments/2026/08/pdf-1.pdf",
        ossUrl: "https://oss.example.test/complaint.pdf",
      },
    ]);
    await expect(readFile(path.join(workspace, "uploads/pdf-1-大恒哥.pdf"), "utf8")).resolves.toBe(
      "%PDF-original",
    );
  });
});
