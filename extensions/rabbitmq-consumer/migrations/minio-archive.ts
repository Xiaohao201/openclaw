import { createHash } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { BlobStore } from "../src/cluster-workspace.js";

export type Source = { stateDir: string; workspaceDir: string; coverage?: "all-local" };
const chunkSize = 8 * 1024 * 1024;
const maxCatalog = 100 * 1024 * 1024;
export const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const relative = z.string().refine((name) => {
  const parts = name.split("/");
  return (
    /^(agents\/[^/]+\/sessions|sessions|workspace(?:-[^/]+)?)(\/|$)/u.test(name) &&
    parts.every(
      (part) =>
        part.length > 0 &&
        !/[\\:<>?"*|\p{Cc}]|[. ]$/u.test(part) &&
        !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part),
    )
  );
});
const record = z
  .strictObject({
    path: relative,
    bytes: z.number().int().nonnegative(),
    sha256: hash,
    chunks: z.array(hash),
  })
  .refine((f) => f.chunks.length === Math.ceil(f.bytes / chunkSize));
const legacyRoot = /^(agents\/rabbitmq-[^/]+\/sessions|workspace\/rabbitmq-[^/]+)(\/|$)/u;
const format = z
  .strictObject({
    version: z.literal(1),
    coverage: z.literal("all-local").optional(),
    directories: z.array(relative),
    files: z.array(record),
  })
  .refine(
    (catalog) =>
      catalog.coverage === "all-local" ||
      (catalog.directories.every((name) => legacyRoot.test(name)) &&
        catalog.files.every((file) => legacyRoot.test(file.path))),
  );
export type Catalog = z.infer<typeof format>;
export type ArchiveFile = Catalog["files"][number];

export async function checkDirectory(dir: string) {
  const stat = await fs.lstat(dir);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    path.relative(dir, await fs.realpath(dir)) !== ""
  ) {
    throw new Error("Unexpected linked source directory");
  }
}

async function scanFile(
  file: string,
  key: string,
  onChunk?: (hash: string, bytes: Buffer) => Promise<void>,
) {
  const before = await fs.lstat(file);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) {
    throw new Error("Unsupported archive entry or link: " + key);
  }
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const assertStable = async () => {
      const current = await handle.stat();
      if (
        before.dev !== current.dev ||
        before.ino !== current.ino ||
        current.nlink !== 1 ||
        before.size !== current.size ||
        before.mtimeMs !== current.mtimeMs
      ) {
        throw new SourceChanged("Source changed during scan");
      }
    };
    await assertStable();
    const sum = createHash("sha256");
    const chunks: string[] = [];
    for (let offset = 0; offset < before.size; ) {
      const buffer = Buffer.allocUnsafe(Math.min(chunkSize, before.size - offset));
      for (let n = 0; n < buffer.length; ) {
        const { bytesRead } = await handle.read(buffer, n, buffer.length - n, offset + n);
        if (!bytesRead) {
          throw new SourceChanged("Unexpected end of archive input");
        }
        n += bytesRead;
      }
      sum.update(buffer);
      const sha = digest(buffer);
      chunks.push(sha);
      await onChunk?.(sha, buffer);
      offset += buffer.length;
    }
    await assertStable();
    return { path: key, bytes: before.size, sha256: sum.digest("hex"), chunks };
  } finally {
    await handle.close();
  }
}

// A live pass produces disposable chunks only. Never permit a partially visited
// tree to become a restorable catalog, even when every file appeared stable.
class SourceChanged extends Error {}
type Visitor = {
  directory: (key: string) => void;
  file: (file: string, key: string) => Promise<void>;
  defer?: () => void;
};

export function isSessionLock(key: string) {
  return /^(agents\/|sessions\/)/u.test(key) && key.toLowerCase().endsWith(".lock");
}

async function walkSources(source: Source, visitor: Visitor) {
  let roots = 0;
  async function attempt(operation: () => Promise<void>) {
    try {
      await operation();
    } catch (error) {
      const e = error as NodeJS.ErrnoException;
      const transientLocal =
        e.path !== undefined && ["ENOENT", "EBUSY", "ENOTDIR"].includes(e.code ?? "");
      if (!visitor.defer || (!(error instanceof SourceChanged) && !transientLocal)) {
        throw error;
      }
      visitor.defer();
    }
  }
  async function visit(dir: string, key: string) {
    await checkDirectory(dir);
    visitor.directory(relative.parse(key));
    const names = (await fs.readdir(dir)).toSorted();
    const locked = new Set(
      names
        .filter((name) => isSessionLock(key + "/" + name))
        .map((name) => name.slice(0, -5).toLowerCase()),
    );
    for (const name of names) {
      const child = path.join(dir, name);
      const label = relative.parse(key + "/" + name);
      await attempt(async () => {
        if ((await fs.lstat(child)).isDirectory()) {
          await visit(child, label);
        } else if (visitor.defer && (isSessionLock(label) || locked.has(name.toLowerCase()))) {
          visitor.defer();
        } else {
          await visitor.file(child, label);
        }
      });
    }
  }
  await checkDirectory(source.stateDir);
  if (source.coverage === "all-local") {
    if (path.relative(source.stateDir, source.workspaceDir) !== "workspace") {
      throw new Error("Full local coverage requires the standard workspace root");
    }
    for (const name of (await fs.readdir(source.stateDir)).toSorted()) {
      const dir = path.join(source.stateDir, name);
      if (name === "agents") {
        await checkDirectory(dir);
        for (const agent of (await fs.readdir(dir)).toSorted()) {
          await attempt(async () => {
            const base = path.join(dir, agent);
            if ((await fs.lstat(base)).isFile()) {
              return;
            }
            await checkDirectory(base);
            if ((await fs.readdir(base)).includes("sessions")) {
              roots++;
              await visit(path.join(base, "sessions"), "agents/" + agent + "/sessions");
            }
          });
        }
      } else if (name === "sessions" || /^workspace(?:-.+)?$/u.test(name)) {
        await attempt(async () => {
          if (!(await fs.lstat(dir)).isFile()) {
            roots++;
            await visit(dir, name);
          }
        });
      }
    }
    if (!roots) {
      throw new Error("No local session or workspace roots found");
    }
    return;
  }
  for (const parent of ["agents", "workspace"]) {
    const base = parent === "agents" ? path.join(source.stateDir, "agents") : source.workspaceDir;
    await checkDirectory(base);
    let found = false;
    for (const name of (await fs.readdir(base)).toSorted()) {
      if (!name.startsWith("rabbitmq-")) {
        continue;
      }
      const dir = path.join(base, name);
      await checkDirectory(dir);
      if (parent === "agents") {
        if (!(await fs.readdir(dir)).includes("sessions")) {
          continue;
        }
        await visit(path.join(dir, "sessions"), "agents/" + name + "/sessions");
      } else {
        await visit(dir, "workspace/" + name);
      }
      found = true;
    }
    if (!found) {
      throw new Error("No RabbitMQ sources found under " + parent);
    }
  }
}

export async function scanSources(
  source: Source,
  onChunk?: (hash: string, bytes: Buffer) => Promise<void>,
): Promise<Catalog> {
  const files: ArchiveFile[] = [];
  const directories: string[] = [];
  await walkSources(source, {
    directory: (key) => directories.push(key),
    async file(file, key) {
      files.push(await scanFile(file, key, onChunk));
    },
  });
  return {
    version: 1,
    ...(source.coverage ? { coverage: source.coverage } : {}),
    directories,
    files,
  };
}

const archiveScope = (namespace: string) => digest("openclaw-archive-v1/" + namespace) + "/";
export type TransferStats = {
  uploaded: number;
  reused: number;
  uploadedBytes: number;
  reusedBytes: number;
  deferred: number;
  files: number;
};
export type TransferProgress = (stats: TransferStats) => void;

function chunkTransfer(store: BlobStore, namespace: string, progress?: TransferProgress) {
  const stats: TransferStats = {
    uploaded: 0,
    reused: 0,
    uploadedBytes: 0,
    reusedBytes: 0,
    deferred: 0,
    files: 0,
  };
  const seen = new Set<string>();
  const prefix = archiveScope(namespace);
  let last = 0;
  function report(final = false) {
    if (final || Date.now() - last >= 1500) {
      progress?.({ ...stats });
      last = Date.now();
    }
  }
  async function send(sha: string, bytes: Buffer) {
    if (seen.has(sha)) {
      return;
    }
    const key = prefix + sha;
    try {
      if (await store.hasChunk?.(key, bytes.length)) {
        stats.reused++;
        stats.reusedBytes += bytes.length;
      } else {
        await store.put(key, bytes);
        stats.uploaded++;
        stats.uploadedBytes += bytes.length;
      }
    } catch (error) {
      // A storage error must never be mistaken for a file removed by a live writer.
      if ((error as NodeJS.ErrnoException).path !== undefined) {
        throw new Error("Archive transfer failed", { cause: error });
      }
      throw error;
    }
    seen.add(sha);
    report();
  }
  return { stats, send, report };
}

export async function stageOnline(
  source: Source,
  store: BlobStore,
  namespace: string,
  progress?: TransferProgress,
  entries?: Pick<Catalog, "directories" | "files">,
) {
  if (source.coverage !== "all-local") {
    throw new Error("Online transfer requires local roots");
  }
  const { stats, send, report } = chunkTransfer(store, namespace, progress);
  await walkSources(source, {
    directory: (key) => entries?.directories.push(key),
    defer: () => {
      stats.deferred++;
      report();
    },
    async file(file, key) {
      // Hash the file before sending it. If a writer wins the race, only chunks
      // from the first stable observation can be staged. A changed file must
      // never enter the browser index, even if some of its chunks made it.
      const snapshot = await scanFile(file, key);
      let index = 0;
      const next = await scanFile(file, key, async (sha, bytes) => {
        if (snapshot.chunks[index++] !== sha) {
          throw new SourceChanged("Source changed during scan");
        }
        await send(sha, bytes);
      });
      if (!isDeepStrictEqual(snapshot, next)) {
        throw new SourceChanged("Source changed during scan");
      }
      entries?.files.push(snapshot);
      stats.files++;
      report();
    },
  });
  report(true);
  return stats;
}

// Keep online observations out of the recovery key space. Removing "online:"
// must not turn an incomplete pass into a valid recovery or activation receipt.
const onlineScope = (namespace: string) => digest("openclaw-online-index-v1/" + namespace) + "/";
const onlineFormat = z.strictObject({
  kind: z.literal("prestage-v1"),
  deferred: z.number().int().nonnegative(),
  catalog: format,
});
export async function stageOnlineIndex(
  source: Source,
  store: BlobStore,
  namespace: string,
  progress?: TransferProgress,
) {
  const catalog: Catalog = { version: 1, coverage: "all-local", directories: [], files: [] };
  const stats = await stageOnline(source, store, namespace, progress, catalog);
  const bytes = Buffer.from(
    JSON.stringify({ kind: "prestage-v1", deferred: stats.deferred, catalog }),
  );
  if (bytes.length > maxCatalog) {
    throw new Error("Archive catalog exceeds 100 MiB");
  }
  const sha = digest(bytes);
  const key = onlineScope(namespace) + sha;
  await store.put(key, bytes);
  if (digest(await store.get(key, bytes.length)) !== sha) {
    throw new Error("Corrupt online catalog");
  }
  return { stats, onlineIndex: "online:" + sha + ":" + bytes.length };
}
export function receiptFor(catalog: Catalog) {
  const data = Buffer.from(JSON.stringify(catalog));
  if (data.length > maxCatalog) {
    throw new Error("Archive catalog exceeds 100 MiB");
  }
  return digest(data) + ":" + data.length;
}
export async function writeArchive(
  source: Source,
  catalog: Catalog,
  store: BlobStore,
  namespace: string,
  progress?: TransferProgress,
) {
  const prefix = archiveScope(namespace);
  const expected = new Set(catalog.files.flatMap((f) => f.chunks));
  const { send, stats, report } = chunkTransfer(store, namespace, progress);
  const current = await scanSources(source, async (sha, bytes) => {
    if (!expected.has(sha)) {
      throw new Error("Source changed after planning");
    }
    await send(sha, bytes);
  });
  if (!isDeepStrictEqual(current, catalog)) {
    throw new Error("Source changed after planning");
  }
  const data = Buffer.from(JSON.stringify(catalog));
  const receipt = receiptFor(catalog);
  await store.put(prefix + digest(data), data);
  stats.files = catalog.files.length;
  report(true);
  return receipt;
}

export async function fetchArchiveFile(
  store: BlobStore,
  namespace: string,
  file: ArchiveFile,
  write?: (data: Buffer) => Promise<void>,
) {
  const sum = createHash("sha256");
  let remaining = file.bytes;
  for (const sha of file.chunks) {
    const size = Math.min(chunkSize, remaining);
    const data = await store.get(archiveScope(namespace) + sha, size);
    if (data.length !== size || digest(data) !== sha) {
      throw new Error("Corrupt archive chunk");
    }
    sum.update(data);
    await write?.(data);
    remaining -= size;
  }
  if (remaining !== 0 || sum.digest("hex") !== file.sha256) {
    throw new Error("Corrupt archive file");
  }
}

async function readPinnedJson(store: BlobStore, prefix: string, receipt: string): Promise<unknown> {
  const match = /^([a-f0-9]{64}):([1-9]\d{0,8})$/u.exec(receipt);
  if (!match || Number(match[2]) > maxCatalog) {
    throw new Error("Invalid archive receipt");
  }
  const bytes = await store.get(prefix + match[1], Number(match[2]));
  if (digest(bytes) !== match[1] || bytes.length !== Number(match[2])) {
    throw new Error("Corrupt archive catalog");
  }
  return JSON.parse(bytes.toString("utf8"));
}

export async function readCatalog(store: BlobStore, namespace: string, receipt: string) {
  return format.parse(await readPinnedJson(store, archiveScope(namespace), receipt));
}

export async function readOnlineIndex(store: BlobStore, namespace: string, receipt: string) {
  if (!receipt.startsWith("online:")) {
    throw new Error("Invalid archive receipt");
  }
  return onlineFormat.parse(await readPinnedJson(store, onlineScope(namespace), receipt.slice(7)));
}

// A receipt pins a complete catalog including empty directories. Restoration only targets a new tree.
export async function readArchive(
  store: BlobStore,
  namespace: string,
  receipt: string,
  dest?: string,
) {
  const catalog = await readCatalog(store, namespace, receipt);
  if (dest) {
    if (!path.isAbsolute(dest)) {
      throw new Error("Use an absolute restore destination");
    }
    await checkDirectory(path.dirname(dest));
    await fs.mkdir(dest, { mode: 0o700 });
    for (const dir of catalog.directories) {
      await fs.mkdir(path.join(dest, dir), { recursive: true, mode: 0o700 });
    }
  }
  for (const file of catalog.files) {
    const handle = dest ? await fs.open(path.join(dest, file.path), "wx", 0o600) : undefined;
    try {
      await fetchArchiveFile(
        store,
        namespace,
        file,
        handle ? (data) => handle.writeFile(data) : undefined,
      );
    } finally {
      await handle?.close();
    }
  }
  if (dest) {
    const restored = await scanSources({
      stateDir: dest,
      workspaceDir: path.join(dest, "workspace"),
      coverage: catalog.coverage,
    });
    if (!isDeepStrictEqual(catalog, restored)) {
      throw new Error("Restored archive does not match source");
    }
  }
  return catalog;
}
