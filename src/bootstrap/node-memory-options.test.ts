import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  extractNodeHeapLimitArgs,
  resolveGatewayMemoryNodeOptions,
} from "./node-memory-options.js";

describe("gateway memory options", () => {
  it.each([undefined, "", "  ", "--no-warnings", "--max-semi-space-size=16"])(
    "defaults to 16 GiB without an explicit heap limit: %s",
    (nodeOptions) => {
      expect(resolveGatewayMemoryNodeOptions(nodeOptions)).toBe("--max-old-space-size=16384");
    },
  );

  it.each([
    ["--max-old-space-size=4096", "--max-old-space-size=4096"],
    ["--max_old_space_size 6144", "--max-old-space-size=6144"],
    ['"--max-old-space-size=3072"', "--max-old-space-size=3072"],
    ['--max-old-space-size="2048"', "--max-old-space-size=2048"],
    ["--max-heap-size=4096", "--max-heap-size=4096"],
    ["--max-old-space-size-percentage=50", "--max-old-space-size-percentage=50"],
    [
      "--max-old-space-size=2048 --max-old-space-size=4096",
      "--max-old-space-size=2048 --max-old-space-size=4096",
    ],
  ])("preserves explicit memory limits from %s", (input, expected) => {
    expect(resolveGatewayMemoryNodeOptions(input)).toBe(expected);
  });

  it("persists only memory options, without development hooks or inspector settings", () => {
    expect(
      resolveGatewayMemoryNodeOptions(
        '--require="C:\\Dev Tools\\hook.js" --inspect=9229 --max-old-space-size=6144',
      ),
    ).toBe("--max-old-space-size=6144");
    expect(extractNodeHeapLimitArgs("--max-old-space-size-invalid=4096")).toEqual([]);
    expect(
      extractNodeHeapLimitArgs('--require="C:\\Dev Tools\\ --max-old-space-size=2048"'),
    ).toEqual([]);
    expect(extractNodeHeapLimitArgs("--max-old-space-size invalid")).toEqual([]);
    expect(extractNodeHeapLimitArgs("--max-old-space-size")).toEqual([]);
  });

  it("applies the 16 GiB limit to a real Node process", () => {
    const output = execFileSync(
      process.execPath,
      ["-p", "require('node:v8').getHeapStatistics().heap_size_limit / 1024 / 1024"],
      {
        env: { ...process.env, NODE_OPTIONS: resolveGatewayMemoryNodeOptions() },
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    expect(Number(output)).toBeGreaterThanOrEqual(16384);
    expect(Number(output)).toBeLessThan(16896);
  });
});
