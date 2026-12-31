import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createDirectoryStore,
  createNasStore,
  createWorkspace,
  scopeForTurn,
} from "./cluster-workspace.js";

let root: string;
const turn = { userId: "42", sessionId: "session-a", historyId: 7 };
const scope = scopeForTurn("tenant-a", turn);
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "cluster-workspace-"));
  await fs.mkdir(path.join(root, "shared"));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function fixture() {
  const store = await createDirectoryStore(path.join(root, "shared"));
  const a = path.join(root, "node-a");
  const b = path.join(root, "node-b");
  await fs.mkdir(path.join(a, "runs", "7", "reports"), { recursive: true });
  await fs.mkdir(path.join(a, "uploads"));
  await fs.writeFile(path.join(a, "uploads", "1-sheet.xlsx"), "sales");
  await fs.writeFile(path.join(a, "runs", "7", "reports", "图表.pdf"), "report");
  await fs.writeFile(path.join(a, "runs", "7", "tmp.py"), "private script");
  await fs.writeFile(path.join(a, "USER.md"), "private");
  const snapshot = path.join(root, "snapshot.jsonl");
  await fs.writeFile(snapshot, '{"type":"session","id":"a"}\n');
  const node = createWorkspace(store, scope, turn.historyId, null);
  await node.restore(a);
  const recovery = await node.recovery(snapshot, ["uploads/1-sheet.xlsx"]);
  await fs.appendFile(snapshot, '{"type":"message"}\n');
  const completed = await node.complete(snapshot);
  return { a, b, snapshot, store, recovery, completed };
}

it("moves a frozen prefix, original attachments and nested outputs between separate hosts", async () => {
  const { b, snapshot, store, completed, recovery } = await fixture();
  expect(recovery.files).toHaveLength(1);
  expect(completed.files).toHaveLength(2);
  const next = createWorkspace(store, scope, 8, completed);
  expect(await next.restore(b)).toEqual(await fs.readFile(snapshot));
  expect(await fs.readFile(path.join(b, "uploads", "1-sheet.xlsx"), "utf8")).toBe("sales");
  expect(await fs.readFile(path.join(b, "runs", "7", "reports", "图表.pdf"), "utf8")).toBe(
    "report",
  );
  expect(await fs.readdir(b)).not.toContain("USER.md");
  expect(await next.restore(b)).toEqual(await fs.readFile(snapshot));
  const another = createWorkspace(store, scope, 9, recovery);
  expect((await another.restore(path.join(root, "node-c")))?.toString()).not.toContain("message");
});

it("imports only the matching child's outputs into the parent execution", async () => {
  const { store, completed, b } = await fixture();
  const target = createWorkspace(
    store,
    scopeForTurn("tenant-a", { ...turn, sessionId: "parent" }),
    3,
    null,
  );
  await target.restore(b);
  const names = await target.importResults(scope, 7, completed);
  expect(names).toEqual(["runs/3/inputs/7/reports/图表.pdf"]);
  expect(await fs.readFile(path.join(b, names[0]), "utf8")).toBe("report");
  await expect(target.importResults(scope, 6, completed)).rejects.toThrow();
  await expect(target.importResults("wrong", 7, completed)).rejects.toThrow();
});
it("repairs evicted MinIO cache files even when the local transcript is still warm", async () => {
  const { store, snapshot, a } = await fixture();
  const isolated = { ...store, isolateWorkspace: true };
  const first = createWorkspace(isolated, scope, 12, null);
  await first.restore(a);
  await first.storeAttachment("uploads/one.csv", Buffer.from("cache"));
  const head = await first.recovery(snapshot, ["uploads/one.csv"]);
  const target = path.join(first.businessRoot!, "uploads", "one.csv");
  await fs.unlink(target);
  const second = createWorkspace(isolated, scope, 13, head);
  await second.restore(a);
  expect(await fs.readFile(target, "utf8")).toBe("cache");
});

it("rejects a manifest for another identity, an escaping path, or conflicting local bytes", async () => {
  const { b, store, completed } = await fixture();
  for (const other of [
    scopeForTurn("tenant-b", turn),
    scopeForTurn("tenant-a", { ...turn, userId: "5" }),
    scopeForTurn("tenant-a", { ...turn, sessionId: "b" }),
  ]) {
    expect(() => createWorkspace(store, other, 8, completed)).toThrow();
  }
  for (const name of [
    "../x",
    "runs/7/../../x",
    "runs/7/C:stream",
    "runs/7/con.txt",
    "USER.md",
    "runs/7/a\\b.pdf",
  ]) {
    expect(() =>
      createWorkspace(store, scope, 8, {
        ...completed,
        files: [{ ...completed.files[0], path: name }],
      }),
    ).toThrow();
  }
  const next = createWorkspace(store, scope, 8, completed);
  await next.restore(b);
  await fs.writeFile(path.join(b, "uploads", "1-sheet.xlsx"), "changed");
  await expect(next.restore(b)).rejects.toThrow();
});

it("installs immutable uploads and refuses a second file with conflicting bytes", async () => {
  const { b, store } = await fixture();
  const node = createWorkspace(store, scope, 8, null);
  await node.restore(b);
  await node.storeAttachment("uploads/a.pdf", Buffer.from("first"));
  await node.storeAttachment("uploads/a.pdf", Buffer.from("first"));
  await expect(node.storeAttachment("uploads/a.pdf", Buffer.from("replacement"))).rejects.toThrow();
  await expect(
    node.storeAttachment("uploads/../../USER.md", Buffer.from("outside")),
  ).rejects.toThrow();
  expect(await fs.readFile(path.join(b, "uploads", "a.pdf"), "utf8")).toBe("first");
});
it("rejects missing remote objects, hardlinks, and linked workspace parents", async () => {
  const { a, b, store, snapshot, completed } = await fixture();
  await expect(
    createWorkspace({ ...store, get: async () => Buffer.from("bad") }, scope, 8, completed).restore(
      path.join(root, "bad"),
    ),
  ).rejects.toThrow();
  await fs.mkdir(path.join(root, "outside"));
  await fs.mkdir(b, { recursive: true });
  await fs.symlink(path.join(root, "outside"), path.join(b, "runs"), "junction");
  await expect(createWorkspace(store, scope, 8, completed).restore(b)).rejects.toThrow();
  expect(await fs.readdir(path.join(root, "outside"))).toEqual([]);
  await fs.link(snapshot, path.join(a, "runs", "7", "secret.txt"));
  const first = createWorkspace(store, scope, 7, null);
  await first.restore(a);
  await expect(first.complete(snapshot)).rejects.toThrow();
});

it("keeps NAS business files in place, reuses only matching local checkpoints and recovers on a cold worker", async () => {
  const folder = path.join(root, "shared");
  await expect(createNasStore(folder, "tenant-a")).rejects.toThrow();
  await fs.writeFile(path.join(folder, ".openclaw-namespace"), "tenant-a\n");
  await expect(createNasStore(folder, "tenant-b")).rejects.toThrow();
  const store = await createNasStore(folder, "tenant-a");
  const get = vi.spyOn(store, "get");
  const put = vi.spyOn(store, "put");
  const first = createWorkspace(store, scope, 7, null);
  const local = path.join(root, "local");
  await first.restore(local);
  const business = first.businessRoot;
  expect(business).toBe(path.join(await fs.realpath(folder), "workspaces", scope));
  await first.storeAttachment("uploads/a.csv", Buffer.from("sales"));
  const transcript = path.join(root, "7.completed.jsonl");
  await fs.writeFile(transcript, "snapshot");
  await first.recovery(transcript, ["uploads/a.csv"]);
  const output = path.join(business!, "runs", "7", "report.pdf");
  await fs.writeFile(output, "report");
  const completed = await first.complete(transcript);
  expect(put).toHaveBeenCalledTimes(2);
  expect(completed.version).toBe(2);
  const warm = createWorkspace(store, scope, 8, completed);
  const open = vi.spyOn(fs, "open");
  try {
    expect((await warm.restore(local))?.toString()).toBe("snapshot");
    expect(get).not.toHaveBeenCalled();
    expect(open.mock.calls.some(([file]) => file === output)).toBe(false);
  } finally {
    open.mockRestore();
  }
  await fs.writeFile(transcript, "tampered");
  expect((await warm.restore(local))?.toString()).toBe("snapshot");
  expect(get).toHaveBeenCalledOnce();
  const cold = createWorkspace(await createNasStore(folder, "tenant-a"), scope, 9, completed);
  expect((await cold.restore(path.join(root, "other")))?.toString()).toBe("snapshot");
  expect(cold.businessRoot).toBe(business);
  expect(await fs.readFile(path.join(cold.businessRoot!, "uploads", "a.csv"), "utf8")).toBe(
    "sales",
  );
  await expect(fs.stat(path.join(root, "other", "uploads", "a.csv"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(() => createWorkspace({ ...store, nas: undefined }, scope, 10, completed)).toThrow();
  await fs.unlink(path.join(folder, ".openclaw-namespace"));
  await expect(warm.restore(local)).rejects.toThrow();
});

it("upgrades existing directory snapshots once and validates shared workflow inputs", async () => {
  const { store, completed, snapshot } = await fixture();
  const folder = path.join(root, "shared");
  await fs.writeFile(path.join(folder, ".openclaw-namespace"), "tenant-a");
  const nas = await createNasStore(folder, "tenant-a");
  const next = createWorkspace(nas, scope, 8, completed);
  expect((await next.restore(path.join(root, "new")))?.toString()).toContain("message");
  expect(await fs.readFile(path.join(next.businessRoot!, "uploads", "1-sheet.xlsx"), "utf8")).toBe(
    "sales",
  );
  const out = path.join(next.businessRoot!, "runs", "8", "a.pdf");
  await fs.writeFile(out, "a");
  const v2 = await next.complete(snapshot);
  const parent = createWorkspace(
    nas,
    scopeForTurn("tenant-a", { ...turn, sessionId: "parent" }),
    9,
    null,
  );
  await parent.restore(path.join(root, "parent"));
  expect(await parent.importResults(scope, 8, v2)).toEqual(["runs/9/inputs/8/a.pdf"]);
  await fs.writeFile(out, "b");
  await expect(parent.importResults(scope, 8, v2)).rejects.toThrow();
  expect(() => createWorkspace(store, scope, 10, v2)).toThrow();
});
