import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { scopeForTurn } from "../routing.js";
export { scopeForTurn } from "../routing.js";
import type { ChatCancelMessage } from "./types.js";

const MAX_BYTES = 100 * 1024 * 1024;
const MAX_TOTAL = 512 * 1024 * 1024;
const MAX_FILES = 512;
const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const blobSchema = z.object({ sha256: hash, bytes: z.number().int().min(0).max(MAX_BYTES) });
const output =
  /\.(?:csv|tsv|json|jsonl|txt|md|pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|webp|svg|zip|mp3|mp4|wav|html)$/iu;
const evidence =
  /^\.openclaw\/context\/attachments\/[a-f0-9]{64}\.(?:message\.txt|txt|index\.json)$/u;

export function safePath(name: string): boolean {
  if (name.length > 512 || Buffer.byteLength(name) > 1024) {
    return false;
  }
  const parts = name.split("/");
  if (
    parts.length > 12 ||
    parts.some(
      (p) =>
        !p ||
        p.length > 255 ||
        /[. ]$/u.test(p) ||
        /[\\:*?"<>|\p{Cc}]/u.test(p) ||
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(p),
    )
  ) {
    return false;
  }
  return (
    evidence.test(name) ||
    (parts.length === 2 && parts[0] === "uploads") ||
    (/^runs\/[1-9]\d*\//u.test(name) && !parts.some((p) => p.startsWith(".")) && output.test(name))
  );
}
export const manifestSchema = z
  .object({
    version: z.union([z.literal(1), z.literal(2)]),
    scope: hash,
    historyId: z.number().int().positive(),
    kind: z.enum(["recovery", "completed"]),
    checkpoint: blobSchema,
    files: z.array(blobSchema.extend({ path: z.string().refine(safePath) })).max(MAX_FILES),
  })
  .superRefine((m, ctx) => {
    if (
      m.files.reduce((sum, f) => sum + f.bytes, 0) > MAX_TOTAL ||
      new Set(m.files.map((f) => f.path.toLowerCase())).size !== m.files.length ||
      m.files.some((f) => f.path.startsWith("runs/") && Number(f.path.split("/")[1]) > m.historyId)
    ) {
      ctx.addIssue({ code: "custom", message: "Invalid cluster artifact list" });
    }
  });
export type Manifest = z.infer<typeof manifestSchema>;
type BlobRef = z.infer<typeof blobSchema>;
type LocalHead = {
  file: string;
  root: string;
  checkpoint: string;
  historyId: number;
  kind: Manifest["kind"];
};
export type BlobStore = {
  // A positive probe only avoids a redundant upload. Always verify the bytes before use.
  hasChunk?: (key: string, bytes: number) => Promise<boolean>;
  isolateWorkspace?: boolean;
  nas?: {
    businessRoot: (scope: string, create: boolean) => Promise<string>;
    check: () => Promise<void>;
  };
  heads?: Map<string, LocalHead>;
  put: (key: string, bytes: Buffer) => Promise<void>;
  get: (key: string, size: number) => Promise<Buffer>;
  close?: () => void;
};

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

// Only descend through real directories. Shared storage must be provisioned outside agent workspaces.
async function directory(root: string, parts: string[], create = true) {
  let current = root;
  for (const part of parts) {
    const next = path.join(current, part);
    if (create) {
      await fs.mkdir(next, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "EEXIST") {
          throw err;
        }
      });
    }
    const stat = await fs.lstat(next);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      path.relative(next, await fs.realpath(next)) !== ""
    ) {
      throw new Error("Unsafe cluster directory");
    }
    current = next;
  }
  return current;
}

export async function readRegular(file: string, limit = MAX_BYTES) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) {
    throw new Error("Invalid cluster file");
  }
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const current = await handle.stat();
    if (
      current.dev !== stat.dev ||
      current.ino !== stat.ino ||
      current.size !== stat.size ||
      current.nlink !== 1
    ) {
      throw new Error("Cluster file changed");
    }
    const data = Buffer.alloc(current.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) {
        throw new Error("Incomplete cluster file");
      }
      offset += bytesRead;
    }
    if ((await handle.stat()).size !== offset) {
      throw new Error("Cluster file changed");
    }
    return data;
  } finally {
    await handle.close();
  }
}

async function matches(file: string, ref: BlobRef) {
  try {
    if (digest(await readRegular(file, ref.bytes)) !== ref.sha256) {
      throw new Error("Conflicting cluster file");
    }
    return true;
  } catch (err) {
    if (missing(err)) {
      return false;
    }
    throw err;
  }
}

async function install(file: string, data: Buffer, ref: BlobRef) {
  if (data.length !== ref.bytes || digest(data) !== ref.sha256) {
    throw new Error("Corrupt cluster object");
  }
  // Publish a complete file without replacing an existing path, even on concurrent downloads.
  const tmp = path.join(path.dirname(file), ".cluster-" + randomUUID());
  await fs.writeFile(tmp, data, { flag: "wx", mode: 0o600 });
  try {
    await fs.copyFile(tmp, file, constants.COPYFILE_EXCL);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST" || !(await matches(file, ref))) {
      throw err;
    }
  } finally {
    await fs.unlink(tmp);
  }
}

export async function createDirectoryStore(folder: string): Promise<BlobStore> {
  if (!path.isAbsolute(folder)) {
    throw new Error("Cluster storage must be absolute");
  }
  const root = await fs.realpath(folder);
  if (!(await fs.stat(root)).isDirectory()) {
    throw new Error("Expected a storage directory");
  }
  async function locate(key: string, create: boolean) {
    if (!/^[a-f0-9]{64}\/[a-f0-9]{64}$/u.test(key)) {
      throw new Error("Invalid cluster key");
    }
    const [scope, id] = key.split("/");
    return path.join(await directory(root, [scope], create), id);
  }
  return {
    heads: new Map(),
    async get(key, size) {
      return readRegular(await locate(key, false), size);
    },
    async put(key, data) {
      const file = await locate(key, true);
      const ref = { bytes: data.length, sha256: path.basename(file) };
      if (!(await matches(file, ref))) {
        await install(file, data, ref);
      }
    },
  };
}

// A missing mount must never silently become a new local workspace.
export async function createNasStore(folder: string, namespace: string): Promise<BlobStore> {
  const store = await createDirectoryStore(folder);
  const root = await fs.realpath(folder);
  const check = async () => {
    const marker = await readRegular(path.join(root, ".openclaw-namespace"), 128);
    if (marker.toString("utf8").trim() !== namespace) {
      throw new Error("Wrong NAS namespace");
    }
  };
  await check();
  return {
    ...store,
    nas: {
      check,
      async businessRoot(scope, create) {
        hash.parse(scope);
        await check();
        return directory(root, ["workspaces", scope], create);
      },
    },
  };
}

async function listOutputs(root: string, relative: string, files: string[]) {
  const dir = await directory(root, relative.split("/"), false);
  for (const entry of (await fs.readdir(dir, { withFileTypes: true })).toSorted((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )) {
    if (entry.name.startsWith(".")) {
      continue;
    }
    const name = relative + "/" + entry.name;
    if (entry.isSymbolicLink() || name.split("/").length > 12) {
      throw new Error("Unsafe output tree");
    }
    if (entry.isDirectory()) {
      await listOutputs(root, name, files);
    } else if (output.test(name)) {
      if (!safePath(name) || files.length >= MAX_FILES) {
        throw new Error("Invalid output path or count");
      }
      files.push(name);
    }
  }
}

export function createWorkspace(
  store: BlobStore,
  scope: string,
  historyId: number,
  previous: unknown,
) {
  const prior = previous === null ? null : manifestSchema.parse(previous);
  if (prior && (prior.scope !== scope || prior.historyId >= historyId)) {
    throw new Error("Unexpected conversation checkpoint");
  }
  if (prior?.version === 2 && !store.nas) {
    throw new Error("NAS session requires its shared mount");
  }
  const files = new Map(prior?.files.map((f) => [f.path, f]));
  let root: string;
  // Cache only a path to a frozen checkpoint. MySQL still decides which revision can be used.
  async function cachedPrefix(head: Manifest) {
    const entry = store.heads?.get(scope);
    if (
      !entry ||
      entry.root !== root ||
      entry.historyId !== head.historyId ||
      entry.kind !== head.kind ||
      entry.checkpoint !== head.checkpoint.sha256
    ) {
      return undefined;
    }
    try {
      const bytes = await readRegular(entry.file, head.checkpoint.bytes);
      if (digest(bytes) === entry.checkpoint) {
        return bytes;
      }
    } catch {
      // A rotated or unavailable local file is just a cache miss.
    }
    store.heads?.delete(scope);
    return undefined;
  }
  async function download(ref: BlobRef) {
    const bytes = await store.get(scope + "/" + ref.sha256, ref.bytes);
    if (bytes.length !== ref.bytes || digest(bytes) !== ref.sha256) {
      throw new Error("Corrupt cluster object");
    }
    return bytes;
  }
  async function upload(file: string, shared = false) {
    const data = await readRegular(file);
    const sha256 = digest(data);
    if (!shared) {
      await store.put(scope + "/" + sha256, data);
    }
    return { bytes: data.length, sha256 };
  }
  async function local(name: string, create: boolean) {
    if (!safePath(name)) {
      throw new Error("Unsafe artifact path");
    }
    const parts = name.split("/");
    const file = parts.pop()!;
    return path.join(await directory(root, parts, create), file);
  }
  async function publish(
    kind: Manifest["kind"],
    file: string,
    names: string[],
    seed = false,
  ): Promise<Manifest> {
    const shared = !!store.nas && !seed;
    await store.nas?.check();
    for (const name of [...new Set(names)].toSorted()) {
      const target = await local(name, false);
      const old = files.get(name);
      if (old) {
        if (!(await matches(target, old))) {
          throw new Error("Missing artifact");
        }
      } else {
        if (files.size >= MAX_FILES) {
          throw new Error("Too many cluster files");
        }
        files.set(name, { path: name, ...(await upload(target, shared)) });
      }
    }
    const head = manifestSchema.parse({
      version: shared ? 2 : 1,
      scope,
      historyId,
      kind,
      checkpoint: await upload(file),
      files: [...files.values()].toSorted((a, b) =>
        a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
      ),
    });
    if (store.heads && !seed) {
      store.heads.delete(scope);
      if (store.heads.size >= 1024) {
        const oldest = store.heads.keys().next();
        if (!oldest.done) {
          store.heads.delete(oldest.value);
        }
      }
      store.heads.set(scope, { file, root, checkpoint: head.checkpoint.sha256, historyId, kind });
    }
    return head;
  }
  return {
    get businessRoot() {
      return store.nas || store.isolateWorkspace ? root : undefined;
    },
    async seed(workspace: string, stateDir: string, turn: ChatCancelMessage, paths: string[]) {
      root = await fs.realpath(workspace);
      const sessions = await directory(
        await fs.realpath(stateDir),
        ["agents", "rabbitmq-" + turn.userId, "sessions", turn.sessionId],
        false,
      );
      const file = path.join(sessions, String(historyId) + ".completed.jsonl");
      const data = await readRegular(file);
      const header = JSON.parse(
        data.toString("utf8", 0, Math.min(data.length, 65536)).split("\n")[0],
      );
      if (header?.type !== "session" || typeof header.id !== "string") {
        throw new Error("Expected a frozen session header");
      }
      return publish("completed", file, paths, true);
    },
    async restore(workspace: string) {
      if (store.nas) {
        root = await store.nas.businessRoot(scope, prior?.version !== 2);
      } else {
        await fs.mkdir(workspace, { recursive: true });
        root = await fs.realpath(workspace);
        if (store.isolateWorkspace) {
          root = await directory(root, [".openclaw", "cluster", hash.parse(scope)]);
        }
      }
      await directory(root, ["runs", String(historyId)]);
      await directory(root, ["uploads"]);
      if (!prior) {
        return null;
      }
      const prefix = await cachedPrefix(prior);
      if (prefix && !store.isolateWorkspace) {
        return prefix;
      }
      // Local MinIO artifacts may have been evicted independently of the transcript.
      const bytes = prefix ?? (await download(prior.checkpoint));
      for (const ref of prior.files) {
        const target = await local(ref.path, prior.version === 1);
        if (!(await matches(target, ref))) {
          if (prior.version === 2) {
            throw new Error("Missing shared NAS artifact");
          }
          await install(target, await download(ref), ref);
        }
      }
      return bytes;
    },
    async importResults(source: string, id: number, raw: unknown) {
      const manifest = manifestSchema.parse(raw);
      if (manifest.scope !== source || manifest.historyId !== id || manifest.kind !== "completed") {
        throw new Error("Unexpected workflow output");
      }
      const names: string[] = [];
      const sourceRoot =
        manifest.version === 2 ? await store.nas?.businessRoot(source, false) : undefined;
      if (manifest.version === 2 && !sourceRoot) {
        throw new Error("Missing workflow NAS mount");
      }
      const prefix = "runs/" + id + "/";
      for (const item of manifest.files) {
        if (!item.path.startsWith(prefix) || item.path.startsWith(prefix + "inputs/")) {
          continue;
        }
        const name = "runs/" + historyId + "/inputs/" + id + "/" + item.path.slice(prefix.length);
        const parts = item.path.split("/");
        const basename = parts.pop()!;
        const bytes = sourceRoot
          ? await readRegular(
              path.join(await directory(sourceRoot, parts, false), basename),
              item.bytes,
            )
          : await store.get(source + "/" + item.sha256, item.bytes);
        await install(await local(name, true), bytes, item);
        names.push(name);
      }
      return names;
    },
    async storeAttachment(this: void, name: string, bytes: Buffer) {
      if (!name.startsWith("uploads/")) {
        throw new Error("Expected an upload");
      }
      const file = await local(name, true);
      await install(file, bytes, { bytes: bytes.length, sha256: digest(bytes) });
    },
    recovery: (file: string, inputs: string[]) => publish("recovery", file, inputs),
    async complete(file: string) {
      const names: string[] = [];
      await listOutputs(root, "runs/" + historyId, names);
      return publish("completed", file, names);
    },
  };
}
