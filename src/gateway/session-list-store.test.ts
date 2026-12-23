import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { loadSessionListStore } from "./session-list-store.js";

it("shares reads, refreshes changed files and drops removed or invalid session stores", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "session-list-"));
  const file = path.join(root, "sessions.json");
  const other = path.join(root, "other.json");
  const row = { main: { sessionId: "a", updatedAt: 1 } };
  const read = vi.spyOn(fs, "readFile");
  vi.stubEnv("OPENCLAW_SESSION_CACHE_TTL_MS", "45000");
  try {
    await fs.writeFile(file, JSON.stringify(row));
    await fs.writeFile(other, JSON.stringify(row));
    const load = () => loadSessionListStore(file);
    expect(await Promise.all([load(), load()])).toEqual([row, row]);
    await loadSessionListStore(other);
    expect(await load()).toEqual(row);
    expect(read.mock.calls.filter(([p]) => p === file)).toHaveLength(1);
    await fs.writeFile(file, JSON.stringify({ main: { sessionId: "replacement", updatedAt: 2 } }));
    expect((await load()).main.sessionId).toBe("replacement");
    await fs.writeFile(file, "{");
    expect(await load()).toEqual({});
    await fs.unlink(file);
    expect(await load()).toEqual({});
    expect(await loadSessionListStore(other)).toEqual(row);
    expect(read.mock.calls.filter(([p]) => p === other)).toHaveLength(1);
  } finally {
    read.mockRestore();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  }
});
