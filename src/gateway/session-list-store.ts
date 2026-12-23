import fs from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { getSessionStoreTtl } from "../config/sessions/store-cache.js";
import { normalizeSessionStore } from "../config/sessions/store-load.js";
import { applySessionStoreMigrations } from "../config/sessions/store-migrations.js";
import type { SessionEntry } from "../config/sessions/types.js";

type Store = Record<string, SessionEntry>;
type Snapshot = { signature: string; store: Store; at: number; size: number };

// Dashboard reads must never populate the write path's serialized store cache.
// Bound both the number of historical agents and their total unparsed bytes.
const snapshots = new Map<string, Snapshot>();
const pending = new Map<string, Promise<Store>>();
const byteLimit = 32 * 1024 * 1024;
let bytes = 0;

function forget(file: string) {
  const old = snapshots.get(file);
  if (old) {
    snapshots.delete(file);
    bytes -= old.size;
  }
}

async function readStore(file: string): Promise<Store> {
  const ttl = getSessionStoreTtl();
  const attempts = process.platform === "win32" ? 3 : 1;
  for (let i = 0; i < attempts; i++) {
    try {
      const stat = await fs.stat(file);
      const signature = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
      const cached = snapshots.get(file);
      if (cached?.signature === signature && Date.now() - cached.at < ttl) {
        return cached.store;
      }
      forget(file);
      const raw = await fs.readFile(file, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {};
      }
      const store = parsed as Store;
      applySessionStoreMigrations(store);
      normalizeSessionStore(store);
      if (ttl > 0 && stat.size <= byteLimit) {
        while (snapshots.size >= 512 || bytes + stat.size > byteLimit) {
          const oldest = snapshots.keys().next();
          if (oldest.done) {
            break;
          }
          forget(oldest.value);
        }
        snapshots.set(file, { signature, store, at: Date.now(), size: stat.size });
        bytes += stat.size;
      }
      return store;
    } catch (error) {
      forget(file);
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        break;
      }
      // During a Windows file swap, retry without blocking the Gateway thread.
      if (i + 1 < attempts) {
        await delay(50);
      }
    }
  }
  return {};
}

/** Borrowed for read-only listing. Merge into new rows before returning to callers. */
export function loadSessionListStore(file: string): Promise<Readonly<Store>> {
  const previous = pending.get(file);
  if (previous) {
    return previous;
  }
  const current = readStore(file).finally(() => pending.delete(file));
  pending.set(file, current);
  return current;
}
