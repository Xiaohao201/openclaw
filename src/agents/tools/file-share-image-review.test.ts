import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AnyAgentTool, textResult } from "./common.js";
import { createFileShareTool } from "./file-share-tool.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);
const requirements = "制作华为AI异化日报，新增32条，删除4条";

describe("file_share image review gate", () => {
  let workspaceDir: string;
  const execute = vi.fn<AnyAgentTool["execute"]>();
  const uploadFile = vi.fn(async (_params: { localPath: string; buffer?: Buffer }) => ({
    url: "https://example.com/report.png",
    objectKey: "report.png",
    size: PNG.length,
  }));
  function makeTool(withReviewer = true) {
    return createFileShareTool({
      workspaceDir,
      imageReviewer: withReviewer
        ? {
            name: "image",
            label: "Image",
            description: "Inspect image",
            parameters: { type: "object", properties: {} },
            execute,
          }
        : null,
      deps: {
        resolveConfig: () => ({
          accessKeyId: "test",
          accessKeySecret: "test",
          bucket: "test",
          endpoint: "example.com",
          customDomain: "https://example.com",
          pathPrefix: "outputs",
          maxFileSizeMb: 1,
          allowedExtensions: ["png", "txt"],
        }),
        uploadFile,
      },
    })!;
  }
  beforeEach(async () => {
    workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "image-delivery-test-"));
    await fs.writeFile(path.join(workspaceDir, "report.png"), PNG);
    execute.mockReset();
    uploadFile.mockClear();
    execute.mockResolvedValue(
      textResult('{"status":"pass","observed":"日报新增32条、删除4条","issues":[]}', {}),
    );
  });
  afterEach(async () => {
    await fs.rm(workspaceDir, { recursive: true, force: true });
  });

  it("blocks a wrong-page screenshot before upload, then accepts a corrected image", async () => {
    execute.mockResolvedValueOnce(
      textResult('{"status":"reject","observed":"抖音加载页面","issues":["不是日报"]}', {}),
    );
    const tool = makeTool();
    const args = { path: "report.png", filename: "日报.png", imageRequirements: requirements };
    await expect(tool.execute("wrong", args)).rejects.toThrow(/不是日报/);
    expect(uploadFile).not.toHaveBeenCalled();
    const result = await tool.execute("corrected", args);
    expect(uploadFile).toHaveBeenCalledOnce();
    expect(result.details).toMatchObject({
      imageReview: { status: "passed", sha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
    });
  });

  it("uploads the reviewed bytes even if the local file changes during review", async () => {
    execute.mockImplementationOnce(async () => {
      await fs.writeFile(path.join(workspaceDir, "report.png"), "replacement page");
      return textResult('{"status":"pass","observed":"日报","issues":[]}', {});
    });
    await makeTool().execute("stable", { path: "report.png", imageRequirements: requirements });
    expect(uploadFile.mock.calls[0]?.[0].buffer).toEqual(PNG);
    expect(execute.mock.calls[0]?.[1]).toMatchObject({
      image: `data:image/png;base64,${PNG.toString("base64")}`,
    });
  });

  it("blocks invalid images and missing reviewers without an upload", async () => {
    await expect(
      makeTool(false).execute("missing", { path: "report.png", imageRequirements: requirements }),
    ).rejects.toThrow(/核验不可用/);
    await fs.writeFile(path.join(workspaceDir, "report.png"), "not an image");
    await expect(
      makeTool().execute("invalid", { path: "report.png", imageRequirements: requirements }),
    ).rejects.toThrow(/不是可识别的图片/);
    expect(uploadFile).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("does not run image review for a text document", async () => {
    await fs.writeFile(path.join(workspaceDir, "report.txt"), "report text");
    await makeTool(false).execute("text", { path: "report.txt", imageRequirements: requirements });
    expect(execute).not.toHaveBeenCalled();
    expect(uploadFile).toHaveBeenCalledOnce();
  });

  it("cannot bypass image review by changing the download extension or emptying requirements", async () => {
    execute.mockResolvedValueOnce(
      textResult('{"status":"reject","observed":"抖音加载页面","issues":["不是日报"]}', {}),
    );
    await expect(
      makeTool().execute("renamed", {
        path: "report.png",
        filename: "report.txt",
        imageRequirements: requirements,
      }),
    ).rejects.toThrow(/不是日报/);
    await expect(
      makeTool().execute("empty", { path: "report.png", imageRequirements: " " }),
    ).rejects.toThrow(/完整且明确/);
    expect(uploadFile).not.toHaveBeenCalled();
  });
});
