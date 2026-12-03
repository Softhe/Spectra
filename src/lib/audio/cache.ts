// Result cache: re-dropped files skip decode + DSP entirely.
// Identity is a digest of the COMPLETE file content (plus byte size): a
// sampled hash let two files that differ outside the sampled regions share a
// key, and a hit then showed one file's measurements under another's name
// and playback URL. The digest is computed chunk by chunk, so a multi-GB WAV
// on the streaming path is never held in memory at once. Renames still hit.
// objectUrls are per-session and never persisted.
import type { Analysis } from "./types";

/** Bump whenever detection constants OR the stored shape OR the key scheme change. */
export const DSP_VERSION = 10;

const DB_NAME = "spectra-analyses";
const STORE = "analyses";
const SAVED_AT_INDEX = "by-savedAt";
const MAX_ENTRIES = 50;
/** Bytes per hashed chunk: bounds memory while hashing very large files. */
export const HASH_CHUNK = 4 * 1024 * 1024;

type StoredEntry = {
  key: string;
  version: number;
  savedAt: number;
  analysis: Omit<Analysis, "objectUrl"> & { objectUrl: "" };
};

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** FNV-1a 32-bit, continued from `h`. Only used when crypto.subtle is absent. */
function fnv1a(bytes: Uint8Array, h = 0x811c9dc5): number {
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i]!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/**
 * Full-content key. With WebCrypto each chunk gets its own SHA-256 and the
 * key is the SHA-256 of the size plus the ordered chunk digests (a two-level
 * hash tree, so collisions need a SHA-256 collision). Without WebCrypto
 * (insecure contexts) two differently seeded FNV-1a passes cover every byte,
 * which is not collision-resistant, so that key also carries the name and
 * modification time.
 */
export async function cacheKeyForFile(
  file: Blob & { name?: string; lastModified?: number },
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const size = file.size;
    const subtle = typeof crypto?.subtle?.digest === "function" ? crypto.subtle : null;
    const digests: Uint8Array[] = [];
    let h1 = 0x811c9dc5;
    let h2 = (0x01000193 ^ 0x9e3779b9) >>> 0;
    let start = 0;
    do {
      // Hashing a large file takes a while: honour cancellation per chunk
      // (rethrown below, unlike other failures, which only skip the cache).
      if (signal?.aborted) throw new CacheHashAborted();
      const chunk = new Uint8Array(await file.slice(start, start + HASH_CHUNK).arrayBuffer());
      if (subtle) {
        digests.push(new Uint8Array(await subtle.digest("SHA-256", chunk)));
      } else {
        h1 = fnv1a(chunk, h1);
        h2 = fnv1a(chunk, h2);
      }
      start += HASH_CHUNK;
    } while (start < size);
    const sizeBytes = new TextEncoder().encode(`:${size}:`);
    if (!subtle) {
      const tag = new TextEncoder().encode(
        `${file.name ?? ""}\u0000${file.lastModified ?? 0}\u0000`,
      );
      const tail = (n: number) => n.toString(16).padStart(8, "0");
      return `v${DSP_VERSION}:w:${tail(fnv1a(tag))}:${tail(fnv1a(sizeBytes, h1))}${tail(h2)}`;
    }
    const joined = new Uint8Array(sizeBytes.length + digests.length * 32);
    joined.set(sizeBytes, 0);
    digests.forEach((d, i) => joined.set(d, sizeBytes.length + i * 32));
    const digest = await subtle.digest("SHA-256", joined);
    return `v${DSP_VERSION}:${hex(digest)}`;
  } catch (err) {
    if (err instanceof CacheHashAborted) throw err;
    return null;
  }
}

/** Thrown when the abort signal fires mid-hash; callers map it to their cancellation. */
export class CacheHashAborted extends Error {
  constructor() {
    super("Cache hashing cancelled.");
    this.name = "CacheHashAborted";
  }
}

function openDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      if (typeof indexedDB === "undefined") return resolve(null);
      const req = indexedDB.open(DB_NAME, 2);
      req.onupgradeneeded = () => {
        const db = req.result;
        const store = db.objectStoreNames.contains(STORE)
          ? req.transaction!.objectStore(STORE)
          : db.createObjectStore(STORE, { keyPath: "key" });
        if (!store.indexNames.contains(SAVED_AT_INDEX)) {
          store.createIndex(SAVED_AT_INDEX, "savedAt", { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      // A blocked upgrade (another tab holding the old version) must never
      // hang an analysis: skip the cache instead.
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function cacheGet(key: string): Promise<StoredEntry["analysis"] | null> {
  try {
    const db = await openDb();
    if (!db) return null;
    const entry: StoredEntry | undefined = await new Promise((resolve) => {
      // Every exit (success, request error, tx error/abort, a synchronous
      // throw) settles the promise and closes the DB — a read never hangs.
      let result: StoredEntry | undefined;
      const finish = () => {
        db.close();
        resolve(result);
      };
      try {
        const tx = db.transaction(STORE, "readonly");
        const req = tx.objectStore(STORE).get(key);
        req.onsuccess = () => {
          result = req.result as StoredEntry | undefined;
        };
        tx.oncomplete = finish;
        tx.onerror = finish;
        tx.onabort = finish;
      } catch {
        finish();
      }
    });
    if (!entry || entry.version !== DSP_VERSION) return null;
    return entry.analysis;
  } catch {
    return null;
  }
}

export async function cachePut(key: string, analysis: Analysis): Promise<void> {
  try {
    const db = await openDb();
    if (!db) return;
    const { objectUrl: _drop, ...rest } = analysis;
    const entry: StoredEntry = {
      key,
      version: DSP_VERSION,
      savedAt: Date.now(),
      analysis: { ...rest, objectUrl: "" },
    };
    await new Promise<void>((resolve) => {
      // A quota failure ABORTS the transaction (no error event on the tx), so
      // complete, error and abort all settle; close() is idempotent.
      const finish = () => {
        db.close();
        resolve();
      };
      let tx: IDBTransaction;
      try {
        tx = db.transaction(STORE, "readwrite");
      } catch {
        finish();
        return;
      }
      const store = tx.objectStore(STORE);
      // LRU eviction BEFORE the put: delete the oldest entries past budget
      // via the savedAt index cursor, so the write itself can never be a
      // victim and we never deserialize the whole store (the old getAll
      // pulled ~1 MB × entries on every save).
      const counted = store.count();
      counted.onsuccess = () => {
        let over = counted.result - MAX_ENTRIES + 1;
        if (over <= 0) {
          store.put(entry);
          return;
        }
        const cursorReq = store.index(SAVED_AT_INDEX).openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor) {
            store.put(entry);
            return;
          }
          // Entries from an older DSP_VERSION can never be read again —
          // they are dead weight, not history. They predate every current
          // entry (versions only bump on deploy), so the savedAt cursor frees
          // them first; each was in the count, so it pays down `over` too
          // instead of costing a current entry its slot.
          if ((cursor.value as StoredEntry | undefined)?.version !== DSP_VERSION) {
            cursor.delete();
            over--;
            cursor.continue();
            return;
          }
          if (over <= 0) {
            store.put(entry);
            return;
          }
          cursor.delete();
          over--;
          cursor.continue();
        };
        cursorReq.onerror = () => {
          store.put(entry);
        };
      };
      counted.onerror = () => {
        store.put(entry);
      };
      tx.oncomplete = finish;
      tx.onerror = finish;
      tx.onabort = finish;
    });
  } catch {
    // Quota or privacy mode: analysis just re-runs next time.
  }
}
