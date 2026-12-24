import { describe, expect, it, vi } from "vitest";
import { TemplateLoader } from "./template-loader.js";

const { execute, end } = vi.hoisted(() => ({ execute: vi.fn(), end: vi.fn(async () => {}) }));
vi.mock("./db-pool.js", () => ({ createHistoryPool: () => ({ execute, end }) }));

describe("report writing instructions", () => {
  it("observes edits on the existing worker and falls back if settings cannot be loaded", async () => {
    const loader = new TemplateLoader({
      host: "localhost",
      port: 3306,
      user: "tester",
      password: "test",
      database: "test",
    });
    const logger = { warn: vi.fn() };
    execute
      .mockResolvedValueOnce([[{ id: 1, prompt: "先写结论" }]])
      .mockResolvedValueOnce([
        [
          { id: 1, prompt: "先写已知影响" },
          { id: 3, prompt: "报告新规" },
          { id: 4, prompt: "身份" },
        ],
      ])
      .mockResolvedValueOnce([[]])
      .mockResolvedValueOnce([[{ id: 1, prompt: "   " }]])
      .mockRejectedValueOnce(new Error("private error"));
    try {
      expect(await loader.getSystemPrompts(logger)).toEqual({ writing: "先写结论" });
      expect(await loader.getSystemPrompts(logger)).toEqual({
        writing: "先写已知影响",
        report: "报告新规",
        identity: "身份",
      });
      for (let i = 0; i < 3; i++) {
        expect(await loader.getSystemPrompts(logger)).toBeUndefined();
      }
      expect(execute).toHaveBeenCalledTimes(5);
      expect(execute).toHaveBeenCalledWith({
        sql: expect.stringContaining("FROM lobster_writing_prompt WHERE id IN (1, 3, 4)"),
        timeout: 1500,
      });
      expect(logger.warn).toHaveBeenCalledTimes(3);
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("private error");
    } finally {
      await loader.close();
    }
    expect(end).toHaveBeenCalledOnce();
  });
});
