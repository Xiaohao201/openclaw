import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  digest,
  readArchive,
  scanSources,
  stageOnline,
  stageOnlineIndex,
  writeArchive,
  type Source,
} from "../migrations/minio-archive.js";
import {
  browserRows,
  chatText,
  exportSelection,
  previewFile,
  readBrowserIndex,
} from "../migrations/minio-browser.js";
import type { BlobStore } from "./cluster-workspace.js";

let root: string;
let source: Source;
let ws: string;
let sessions: string;
const ns = "browse-test";
const data = new Map<string, Buffer>();
const store: BlobStore = {
  hasChunk: async (key) => data.has(key),
  async put(key, value) {
    data.set(key, Buffer.from(value));
  },
  async get(key) {
    const b = data.get(key);
    if (!b) {
      throw new Error("Missing");
    }
    return b;
  },
};
const conversation = "agents/rabbitmq-42/sessions/old.jsonl";
const indexFile = "workspace/rabbitmq-42/资料/报告.txt";
const messages = [
  { type: "session", id: "old", version: 3 },
  { type: "message", message: { role: "user", content: "测试" } },
  {
    type: "message",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "internal" },
        { type: "text", text: "回答" },
      ],
    },
  },
]
  .map((x) => JSON.stringify(x))
  .join("\n");
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "browser-"));
  const stateDir = path.join(root, "old");
  source = { stateDir, workspaceDir: path.join(stateDir, "workspace"), coverage: "all-local" };
  ws = path.join(stateDir, "workspace", "rabbitmq-42");
  sessions = path.join(stateDir, "agents", "rabbitmq-42", "sessions");
  await fs.mkdir(path.join(ws, "资料", "空"), { recursive: true });
  await fs.mkdir(sessions, { recursive: true });
  await fs.writeFile(path.join(stateDir, indexFile), "内容");
  await fs.writeFile(path.join(stateDir, conversation), messages);
  await fs.writeFile(
    path.join(sessions, "sessions.json"),
    JSON.stringify({ "agent:rabbitmq-42:rabbitmq:42:window-abc": { sessionId: "old" } }),
  );
});
afterEach(async () => {
  data.clear();
  await fs.rm(root, { recursive: true, force: true });
});
it("adds a separate immutable online index on retry and never treats it as a recovery receipt", async () => {
  await fs.writeFile(path.join(sessions, "live.jsonl"), "busy");
  await fs.writeFile(path.join(sessions, "live.jsonl.lock"), "active");
  await stageOnline(source, store, ns);
  const prior = data.size;
  const first = await stageOnlineIndex(source, store, ns);
  expect(first.stats).toMatchObject({ deferred: 2, uploaded: 0 });
  expect(data.size).toBe(prior + 1);
  expect(first.onlineIndex).toMatch(/^online:/u);
  const index = await readBrowserIndex(store, ns, first.onlineIndex);
  expect(index.deferred).toBe(2);
  expect(index.catalog.files.map((f) => f.path)).not.toContainEqual(
    expect.stringContaining("live.jsonl"),
  );
  await expect(readArchive(store, ns, first.onlineIndex)).rejects.toThrow(
    "Invalid archive receipt",
  );
  await expect(readArchive(store, ns, first.onlineIndex.slice(7))).rejects.toThrow();
  await fs.writeFile(path.join(source.stateDir, indexFile), "修改");
  const second = await stageOnlineIndex(source, store, ns);
  expect(second.onlineIndex).not.toBe(first.onlineIndex);
  expect((await previewFile(store, ns, index.catalog, indexFile)).toString()).toBe("内容");
  const rows = await browserRows(store, ns, index.catalog);
  expect(rows.find((r) => r.path === conversation)?.alias).toContain("window-abc");
  expect(chatText(messages)).toContain("测试");
  expect(chatText(messages)).toContain("回答");
  expect(chatText(messages)).not.toContain("internal");
});
it("only indexes stable files when live data changes as a chunk is sent", async () => {
  const changing = {
    ...store,
    async put(key: string, value: Buffer) {
      await store.put(key, value);
      if (value.toString() === "内容") {
        await fs.appendFile(path.join(source.stateDir, indexFile), "changed");
      }
    },
  };
  const pass = await stageOnlineIndex(source, changing, ns);
  const index = await readBrowserIndex(store, ns, pass.onlineIndex);
  expect(index.deferred).toBe(1);
  expect(index.catalog.files.some((f) => f.path === indexFile)).toBe(false);
});
it("browses existing v1 receipts and fetches only verified selected items into fresh destinations", async () => {
  const large = Buffer.alloc(8 * 1024 * 1024 + 11, 37);
  await fs.writeFile(path.join(ws, "资料", "分块.bin"), large);
  const catalog = await scanSources(source);
  const receipt = await writeArchive(source, catalog, store, ns);
  const found = await readBrowserIndex(store, ns, receipt);
  expect(found.catalog).toEqual(catalog);
  const file = path.join(root, "download.bin");
  await exportSelection(store, ns, catalog, "workspace/rabbitmq-42/资料/分块.bin", file, "file");
  expect(digest(await fs.readFile(file))).toEqual(digest(large));
  const folder = path.join(root, "download-dir");
  await exportSelection(store, ns, catalog, "workspace/rabbitmq-42", folder, "folder");
  expect(await fs.readdir(path.join(folder, "资料", "空"))).toEqual([]);
  expect(await fs.readFile(path.join(folder, "资料", "报告.txt"), "utf8")).toBe("内容");
  await expect(exportSelection(store, ns, catalog, indexFile, file, "file")).rejects.toThrow();
  expect(digest(await fs.readFile(file))).toEqual(digest(large));
  await expect(
    exportSelection(store, ns, catalog, "workspace/../agents", folder + "2", "folder"),
  ).rejects.toThrow();
  await expect(
    exportSelection(store, ns, catalog, "workspace/rabbitmq-4", folder + "3", "folder"),
  ).rejects.toThrow();
  await expect(previewFile(store, ns, catalog, "unknown")).rejects.toThrow();
});
it("keeps a bounded, verified tail for long chats and skips corrupt optional aliases", async () => {
  const line =
    JSON.stringify({
      type: "message",
      message: { role: "user", content: "start" + "x".repeat(2000) },
    }) + "\n";
  await fs.writeFile(path.join(source.stateDir, conversation), line.repeat(4300) + messages);
  const { onlineIndex } = await stageOnlineIndex(source, store, ns);
  const { catalog } = await readBrowserIndex(store, ns, onlineIndex);
  const preview = await previewFile(store, ns, catalog, conversation);
  expect(preview.length).toBeLessThan(2100000);
  expect(preview.toString()).toContain("回答");
  expect(chatText(preview.toString())).toContain("回答");
  const alias = catalog.files.find((f) => f.path.endsWith("sessions.json"));
  const key = Array.from(data.keys()).find((v) => v.endsWith(alias?.sha256 ?? "no-key"));
  if (!key) {
    throw new Error("missing alias chunk");
  }
  data.set(key, Buffer.from("damaged"));
  let warnings = 0;
  const rows = await browserRows(store, ns, catalog, () => {
    warnings++;
  });
  expect(warnings).toBe(1);
  expect(rows.find((r) => r.path === conversation)?.alias).toBeUndefined();
  expect(rows.some((r) => r.path === indexFile)).toBe(true);
});
it("rejects corrupted content and never leaves a partially verified download", async () => {
  const { onlineIndex } = await stageOnlineIndex(source, store, ns);
  const { catalog } = await readBrowserIndex(store, ns, onlineIndex);
  const key = Array.from(data.keys()).find((k) => k.endsWith(digest("内容")));
  if (!key) {
    throw new Error("missing test chunk");
  }
  data.set(key, Buffer.from("篡改"));
  await expect(previewFile(store, ns, catalog, indexFile)).rejects.toThrow("Corrupt");
  await expect(
    exportSelection(store, ns, catalog, indexFile, path.join(root, "target"), "file"),
  ).rejects.toThrow("Corrupt");
  await expect(
    exportSelection(store, ns, catalog, "workspace", path.join(root, "dir"), "folder"),
  ).rejects.toThrow("Corrupt");
  expect(await fs.readdir(root)).toEqual(["old"]);
  await expect(readBrowserIndex(store, "elsewhere", onlineIndex)).rejects.toThrow();
});
