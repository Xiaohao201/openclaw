import { describe, expect, it, vi } from "vitest";
import { type AnyAgentTool, textResult } from "./common.js";
import { reviewImageOutput } from "./image-output-review.js";

const requirements = "制作日报：新增32条，删除4条，日期12.14；不要改变数据。";
const buffer = Buffer.from("final image bytes");

function reviewer(text: string) {
  const execute = vi.fn<AnyAgentTool["execute"]>(async () => textResult(text, {}));
  const tool: AnyAgentTool = {
    name: "image",
    label: "Image",
    description: "Inspect an image",
    parameters: { type: "object", properties: {} },
    execute,
  };
  return { tool, execute };
}

describe("image output review", () => {
  it.each(["", " ", "x".repeat(60_001)])(
    "rejects missing or oversized requirements (%#)",
    async (invalidRequirements) => {
      const { tool, execute } = reviewer("");
      await expect(
        reviewImageOutput({
          buffer,
          mimeType: "image/png",
          requirements: invalidRequirements,
          reviewer: tool,
        }),
      ).rejects.toThrow(/完整且明确/);
      expect(execute).not.toHaveBeenCalled();
    },
  );
  it("inspects final bytes against requirements before accepting an image", async () => {
    const { tool, execute } = reviewer(
      JSON.stringify({ status: "pass", observed: "日报，新增32、删除4、日期12.14", issues: [] }),
    );
    await reviewImageOutput({ buffer, mimeType: "image/png", requirements, reviewer: tool });
    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0]?.[1]).toMatchObject({
      image: `data:image/png;base64,${buffer.toString("base64")}`,
      prompt: expect.stringContaining(requirements),
    });
  });

  it("rejects a Douyin loading page presented as a daily report", async () => {
    const { tool } = reviewer(
      JSON.stringify({
        status: "reject",
        observed: "抖音精选，视频数据加载中",
        issues: ["没有日报标题或数据"],
      }),
    );
    await expect(
      reviewImageOutput({ buffer, mimeType: "image/png", requirements, reviewer: tool }),
    ).rejects.toThrow(/没有日报标题或数据/);
  });

  it.each([
    "Looks good",
    '{"status":"pass"}',
    '{"status":"pass","observed":"日报","issues":["新增数字不一致"]}',
    '{"status":"uncertain","observed":"文字太小","issues":[]}',
  ])("does not approve ambiguous or inconsistent reviews: %s", async (text) => {
    await expect(
      reviewImageOutput({
        buffer,
        mimeType: "image/png",
        requirements,
        reviewer: reviewer(text).tool,
      }),
    ).rejects.toThrow(/核验/);
  });

  it("fails closed when vision is unavailable or fails", async () => {
    await expect(
      reviewImageOutput({ buffer, mimeType: "image/png", requirements, reviewer: null }),
    ).rejects.toThrow(/核验/);
    const { tool, execute } = reviewer("");
    execute.mockRejectedValue(new Error("private-provider-token"));
    await expect(
      reviewImageOutput({ buffer, mimeType: "image/png", requirements, reviewer: tool }),
    ).rejects.toMatchObject({ code: "unavailable", attempts: 3 });
    expect(execute).toHaveBeenCalledTimes(3);
  });

  it.each(["uncertain", "invalid", "service"])(
    "rechecks the same bytes after %s without changing the requirements",
    async (failure) => {
      const { tool, execute } = reviewer('{"status":"pass","observed":"日报","issues":[]}');
      if (failure === "service") {
        execute.mockRejectedValueOnce(new Error("temporary failure"));
      } else {
        execute.mockResolvedValueOnce(
          textResult(
            failure === "invalid"
              ? "not JSON"
              : '{"status":"uncertain","observed":"文字太小","issues":[]}',
            {},
          ),
        );
      }
      await expect(
        reviewImageOutput({ buffer, mimeType: "image/png", requirements, reviewer: tool }),
      ).resolves.toMatchObject({ status: "passed", attempts: 2 });
      expect(execute).toHaveBeenCalledTimes(2);
      expect(execute.mock.calls[0]?.[1]).toEqual(execute.mock.calls[1]?.[1]);
    },
  );

  it("does not retry an explicit mismatch hoping for a passing verdict", async () => {
    const { tool, execute } = reviewer(
      '{"status":"reject","observed":"抖音加载页","issues":["主题错误"]}',
    );
    await expect(
      reviewImageOutput({ buffer, mimeType: "image/png", requirements, reviewer: tool }),
    ).rejects.toMatchObject({ code: "rejected", attempts: 1 });
    expect(execute).toHaveBeenCalledOnce();
  });

  it("stops delivery when canceled while the review is running", async () => {
    const controller = new AbortController();
    const { tool, execute } = reviewer("");
    execute.mockImplementationOnce(async () => {
      controller.abort();
      return textResult('{"status":"pass","observed":"日报","issues":[]}', {});
    });
    await expect(
      reviewImageOutput({
        buffer,
        mimeType: "image/png",
        requirements,
        reviewer: tool,
        signal: controller.signal,
      }),
    ).rejects.toThrow();
  });
});
