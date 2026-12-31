import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { BlobStore } from "../src/cluster-workspace.js";
import {
  checkDirectory,
  fetchArchiveFile,
  readCatalog,
  readOnlineIndex,
  type ArchiveFile,
  type Catalog,
} from "./minio-archive.js";

export async function readBrowserIndex(store: BlobStore, namespace: string, ref: string) {
  const result = ref.startsWith("online:")
    ? await readOnlineIndex(store, namespace, ref)
    : { kind: "archive", catalog: await readCatalog(store, namespace, ref), deferred: 0 };
  // Reject ambiguous file/directory identities on case-insensitive Windows volumes.
  const names = new Map<string, string>();
  for (const dir of directories(result.catalog)) {
    const lower = dir.toLowerCase();
    if (names.has(lower)) {
      throw new Error("Conflicting archive paths");
    }
    names.set(lower, dir);
  }
  for (const file of result.catalog.files) {
    const lower = file.path.toLowerCase();
    if (names.has(lower)) {
      throw new Error("Conflicting archive paths");
    }
    names.set(lower, file.path);
  }
  return result;
}

function directories(catalog: Catalog) {
  const dirs = new Set(catalog.directories);
  for (const key of [...dirs, ...catalog.files.map((f) => f.path)]) {
    let split = key.lastIndexOf("/");
    while (split > 0) {
      dirs.add(key.slice(0, split));
      split = key.lastIndexOf("/", split - 1);
    }
  }
  return dirs;
}

async function bytesOf(store: BlobStore, namespace: string, file: ArchiveFile) {
  const chunks: Buffer[] = [];
  await fetchArchiveFile(store, namespace, file, async (bytes) => {
    chunks.push(bytes);
  });
  return Buffer.concat(chunks);
}

const sessionEntry = z.object({
  sessionId: z.string().min(1).max(512),
  sessionFile: z.string().optional(),
});
type BrowserRow = { path: string; size?: number; alias?: string };
export async function browserRows(
  store: BlobStore,
  namespace: string,
  catalog: Catalog,
  warn?: () => void,
) {
  const rows: BrowserRow[] = Array.from(directories(catalog), (dir) => ({ path: dir }));
  const aliases = new Map<string, string>();
  let budget = 32 * 1024 * 1024;
  for (const file of catalog.files) {
    const match = /^(agents\/[^/]+\/sessions\/|sessions\/)sessions\.json$/u.exec(file.path);
    if (!match) {
      continue;
    }
    if (file.bytes > budget) {
      warn?.();
      continue;
    }
    budget -= file.bytes;
    let data: unknown;
    try {
      const bytes = await bytesOf(store, namespace, file);
      data = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/u, ""));
    } catch {
      // Session aliases are optional. Never use an unverified index for search.
      warn?.();
      continue;
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      continue;
    }
    for (const [key, value] of Object.entries(data)) {
      const parsed = sessionEntry.safeParse(value);
      if (!parsed.success) {
        continue;
      }
      const { sessionId, sessionFile } = parsed.data;
      const alias = (key + " " + sessionId).replace(/\p{Cc}/gu, " ").slice(0, 1024);
      // Only use old absolute filenames as search hints, never as disk paths.
      const leaf = sessionFile?.replaceAll("\\", "/").split("/sessions/").at(-1);
      for (const id of [sessionId + ".jsonl", leaf]) {
        if (!id) {
          continue;
        }
        const full = match[1] + id;
        const previous = aliases.get(full);
        aliases.set(full, previous ? (previous + " " + alias).slice(0, 2048) : alias);
      }
    }
  }
  for (const file of catalog.files) {
    rows.push({ path: file.path, size: file.bytes, alias: aliases.get(file.path) });
  }
  return rows;
}

function selectFile(catalog: Catalog, key: string) {
  const file = catalog.files.find((item) => item.path === key);
  if (!file) {
    throw new Error("Missing selection");
  }
  return file;
}

export async function previewFile(
  store: BlobStore,
  namespace: string,
  catalog: Catalog,
  key: string,
) {
  const file = selectFile(catalog, key);
  const ext = path.posix.extname(key).toLowerCase();
  if (ext === ".jsonl" && file.bytes > 8 * 1024 * 1024) {
    // Verify every chunk, retaining only complete recent lines for long chats.
    const limit = 2 * 1024 * 1024;
    let tail: Buffer = Buffer.alloc(0);
    await fetchArchiveFile(store, namespace, file, async (bytes) => {
      tail = Buffer.concat([tail, bytes.subarray(-limit)]).subarray(-limit);
    });
    const start = tail.indexOf(10);
    if (start < 0 || start === tail.length - 1) {
      throw new Error("Preview limit");
    }
    return Buffer.concat([
      Buffer.from("【大文件，仅预览最近的完整记录。请下载查看全文。】\n"),
      tail.subarray(start + 1),
    ]);
  }
  const limit =
    ext === ".pdf" ? 64 : [".xlsx", ".png", ".jpg", ".jpeg", ".bmp", ".gif"].includes(ext) ? 24 : 8;
  if (file.bytes > limit * 1024 * 1024) {
    throw new Error("Preview limit");
  }
  return await bytesOf(store, namespace, file);
}

const message = z.object({
  message: z.object({
    role: z.enum(["assistant", "user"]),
    content: z.union([z.string(), z.array(z.unknown())]),
  }),
});
const textPart = z.object({ type: z.literal("text"), text: z.string() });
export function chatText(source: string) {
  const chunks: string[] = [];
  let clipped = source.startsWith("【大文件，仅预览");
  let total = 0;
  const lines = source.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.trim()) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const entry = message.safeParse(parsed);
    if (!entry.success) {
      continue;
    }
    const { role, content } = entry.data.message;
    const text =
      typeof content === "string"
        ? content
        : content
            .map((part) => textPart.safeParse(part).data?.text)
            .filter(Boolean)
            .join("\n");
    if (!text.trim()) {
      continue;
    }
    chunks.push((role === "user" ? "用户" : "助手") + "\n" + text);
    total += text.length + 4;
    if (total > 500000) {
      clipped = true;
      break;
    }
  }
  return (
    (clipped ? "仅预览最近的记录，下载可查看全文。\n\n" : "") +
    chunks.toReversed().join("\n\n").slice(-500000)
  );
}

async function writeOne(store: BlobStore, namespace: string, file: ArchiveFile, target: string) {
  const handle = await fs.open(target, "wx", 0o600);
  try {
    await fetchArchiveFile(store, namespace, file, async (bytes) => handle.writeFile(bytes));
  } finally {
    await handle.close();
  }
}

// The selector is relative to the pinned catalog. A fresh staging directory
// keeps partial downloads out of the chosen destination until all hashes pass.
export async function exportSelection(
  store: BlobStore,
  namespace: string,
  catalog: Catalog,
  key: string,
  dest: string,
  kind: "file" | "folder",
) {
  if (!path.isAbsolute(dest) || path.resolve(dest) !== dest) {
    throw new Error("Invalid export destination");
  }
  const parent = path.dirname(dest);
  await checkDirectory(parent);
  try {
    await fs.lstat(dest);
    throw Object.assign(new Error("Destination exists"), { code: "EEXIST" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  const dirs = directories(catalog);
  if (kind === "folder" && !dirs.has(key)) {
    throw new Error("Missing selection");
  }
  const staging = await fs.mkdtemp(path.join(parent, ".openclaw-download-"));
  try {
    if (kind === "file") {
      const temp = path.join(staging, "verified");
      await writeOne(store, namespace, selectFile(catalog, key), temp);
      await fs.copyFile(temp, dest, constants.COPYFILE_EXCL);
      return 1;
    }
    const prefix = key + "/";
    const target = path.join(staging, "verified");
    await fs.mkdir(target, { mode: 0o700 });
    for (const dir of dirs) {
      if (dir.startsWith(prefix)) {
        await fs.mkdir(path.join(target, dir.slice(prefix.length)), {
          recursive: true,
          mode: 0o700,
        });
      }
    }
    let count = 0;
    for (const file of catalog.files) {
      if (!file.path.startsWith(prefix)) {
        continue;
      }
      await writeOne(store, namespace, file, path.join(target, file.path.slice(prefix.length)));
      count++;
    }
    await fs.rename(target, dest);
    return count;
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}
