import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  digest,
  readArchive,
  scanSources,
  stageOnline,
  writeArchive,
  type Source,
} from "../migrations/minio-archive.js";
import type { BlobStore } from "./cluster-workspace.js";

let root: string;
let source: Source;
let ws: string;
let sessions: string;
const namespace = "online-test";
const chunks = new Map<string, Buffer>();
const put = vi.fn(async (key: string, data: Buffer) => {
  chunks.set(key, Buffer.from(data));
});
const store: BlobStore = {
  hasChunk: async (key) => chunks.has(key),
  put,
  async get(key) {
    const value = chunks.get(key);
    if (!value) {
      throw new Error("Missing");
    }
    return value;
  },
};
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "oc-online-"));
  const stateDir = path.join(root, "state");
  ws = path.join(stateDir, "workspace");
  sessions = path.join(stateDir, "agents", "main", "sessions");
  source = { stateDir, workspaceDir: ws, coverage: "all-local" };
  await fs.mkdir(ws, { recursive: true });
  await fs.mkdir(sessions, { recursive: true });
});
afterEach(async () => {
  put.mockClear();
  chunks.clear();
  await fs.rm(root, { recursive: true, force: true });
});
it("pre-stages immutable chunks, never publishes a live catalog and ignores active transcripts", async () => {
  await fs.writeFile(path.join(sessions, "current.jsonl.lock"), "lock");
  await fs.writeFile(path.join(sessions, "current.jsonl"), "live");
  await fs.writeFile(path.join(ws, "one"), "stable");
  await fs.writeFile(path.join(ws, "two"), "stable");
  const stats = await stageOnline(source, store, namespace);
  expect(stats).toMatchObject({ deferred: 2, uploaded: 1, uploadedBytes: 6 });
  expect([...chunks.values()].map((b) => b.toString())).toEqual(["stable"]);
  expect(stats).not.toHaveProperty("receipt");
  put.mockClear();
  expect(await stageOnline(source, store, namespace)).toMatchObject({ uploaded: 0, reused: 1 });
  expect(put).not.toHaveBeenCalled();
});
it("defers files being modified or removed during transfer and resumes without another PUT", async () => {
  const current = path.join(ws, "a");
  const removed = path.join(ws, "b");
  await fs.writeFile(current, "original");
  await fs.writeFile(removed, "removed");
  await fs.writeFile(path.join(ws, "c"), "stable");
  const mutating: BlobStore = {
    ...store,
    async put(key, data) {
      await put(key, data);
      if (data.toString() === "original") {
        await fs.appendFile(current, " changed");
        await fs.unlink(removed);
      }
    },
  };
  expect(await stageOnline(source, mutating, namespace)).toMatchObject({ deferred: 2 });
  put.mockClear();
  expect(await stageOnline(source, store, namespace)).toMatchObject({
    deferred: 0,
    uploaded: 1,
    reused: 1,
  });
  expect(put.mock.calls.map(([, b]) => b.toString())).toEqual(["original changed"]);
});
it("finishes from a fresh snapshot with new, replaced, deleted, and partly changed large files", async () => {
  const large = path.join(ws, "large");
  const first = Buffer.alloc(8 * 1024 * 1024, 5);
  await fs.writeFile(large, Buffer.concat([first, Buffer.from("before")]));
  await fs.writeFile(path.join(ws, "deleted"), "remove me");
  await fs.writeFile(path.join(sessions, "saved"), "old");
  await stageOnline(source, store, namespace);
  await fs.unlink(path.join(ws, "deleted"));
  await fs.writeFile(large, Buffer.concat([first, Buffer.from("after")]));
  await fs.writeFile(path.join(ws, "new"), "added");
  await fs.writeFile(path.join(sessions, "saved"), "replaced");
  await fs.mkdir(path.join(ws, "empty"));
  put.mockClear();
  const snapshot = await scanSources(source);
  const receipt = await writeArchive(source, snapshot, store, namespace);
  expect(
    put.mock.calls
      .slice(0, -1)
      .map(([, data]) => data.toString())
      .toSorted((a, b) => a.localeCompare(b)),
  ).toEqual(["added", "after", "replaced"]);
  expect(put).toHaveBeenCalledTimes(4);
  const dest = path.join(root, "restore");
  expect(await readArchive(store, namespace, receipt, dest)).toEqual(snapshot);
  expect(await fs.readdir(path.join(dest, "workspace"))).toEqual(["empty", "large", "new"]);
  expect(digest(await fs.readFile(path.join(dest, "workspace", "large")))).toBe(
    digest(await fs.readFile(large)),
  );
});
it("does not treat storage failures as busy files and recovers after interruption", async () => {
  await fs.writeFile(path.join(ws, "a"), "first");
  await fs.writeFile(path.join(ws, "b"), "second");
  const interrupted: BlobStore = {
    ...store,
    async put(key, data) {
      if (data.toString() === "second") {
        throw Object.assign(new Error("network failed"), { code: "EBUSY" });
      }
      await put(key, data);
    },
  };
  await expect(stageOnline(source, interrupted, namespace)).rejects.toThrow("network failed");
  expect(await stageOnline(source, store, namespace)).toMatchObject({ uploaded: 1, reused: 1 });
});
it("repairs a missing chunk, rejects same-size corruption on verification and refuses unsafe links", async () => {
  await fs.writeFile(path.join(ws, "a"), "first");
  await stageOnline(source, store, namespace);
  const [key] = chunks.keys();
  chunks.clear();
  const snapshot = await scanSources(source);
  const receipt = await writeArchive(source, snapshot, store, namespace);
  expect(chunks.get(key)?.toString()).toEqual("first");
  chunks.set(key, Buffer.from("other"));
  await expect(readArchive(store, namespace, receipt)).rejects.toThrow("Corrupt archive chunk");
  await fs.link(path.join(ws, "a"), path.join(ws, "linked"));
  await expect(stageOnline(source, store, namespace)).rejects.toThrow("link");
});
