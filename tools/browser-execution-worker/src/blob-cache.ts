// Cache file contents only. Action and directory metadata still travels through
// the scheduler so it can authorize the input tree for each lease.
export const maxCacheBytes = 512 * 1024 * 1024;
const maxEntries = 20_000;
const minimumTouchIntervalMs = 30_000;

interface Entry {
  key: string;
  blob: Blob;
  lastUsed: number;
}

interface Usage {
  bytes: number;
  entries: number;
}

function request<T>(operation: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    operation.onsuccess = () => resolve(operation.result);
    operation.onerror = () => reject(operation.error);
  });
}

function committed(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
  });
}

export class BrowserBlobCache {
  private constructor(private readonly database: IDBDatabase) {}

  static async open(): Promise<BrowserBlobCache | undefined> {
    try {
      const database = await new Promise<IDBDatabase | undefined>((resolve, reject) => {
        const open = indexedDB.open("bcr-browser-inputs", 1);
        let blocked = false;
        open.onblocked = () => {
          blocked = true;
          resolve(undefined);
        };
        open.onupgradeneeded = () => {
          const blobs = open.result.createObjectStore("blobs", { keyPath: "key" });
          blobs.createIndex("lastUsed", "lastUsed");
          open.result.createObjectStore("usage");
        };
        open.onsuccess = () => {
          if (blocked) open.result.close();
          else resolve(open.result);
        };
        open.onerror = () => reject(open.error);
      });
      if (database) {
        database.onversionchange = () => database.close();
        return new BrowserBlobCache(database);
      }
    } catch {
      // Storage is optional, including when unavailable in a private window.
    }
    return undefined;
  }

  async usage(): Promise<Usage | undefined> {
    try {
      return await request(this.database.transaction("usage").objectStore("usage").get("total"))
        ?? { bytes: 0, entries: 0 };
    } catch {
      return undefined;
    }
  }

  async readMany(files: ReadonlyMap<string, number>): Promise<Map<string, Blob>> {
    const cached = new Map<string, Blob>();
    const stale: string[] = [];
    const now = Date.now();
    try {
      const blobs = this.database.transaction("blobs").objectStore("blobs");
      await Promise.all(Array.from(files, async ([key, size]) => {
        const entry: Entry | undefined = await request(blobs.get(key));
        if (entry?.blob.size !== size) return;
        cached.set(key, entry.blob);
        if (entry.lastUsed <= now - minimumTouchIntervalMs) stale.push(key);
      }));
    } catch {
      // A cache error leaves those files to the CAS download path.
    }
    if (stale.length) void this.#touch(stale, now);
    return cached;
  }

  async #touch(keys: string[], now: number): Promise<void> {
    try {
      const blobs = this.database.transaction("blobs", "readwrite").objectStore("blobs");
      await Promise.all(keys.map(async key => {
        // The entry may have been updated or evicted after the read transaction.
        const current: Entry | undefined = await request(blobs.get(key));
        if (current && current.lastUsed <= now - minimumTouchIntervalMs) {
          await request(blobs.put({ ...current, lastUsed: now } satisfies Entry));
        }
      }));
    } catch {
      // An eviction timestamp is best effort.
    }
  }

  async write(key: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    if (!bytes.length || bytes.length > maxCacheBytes) return;
    try {
      const transaction = this.database.transaction(["blobs", "usage"], "readwrite");
      const done = committed(transaction);
      // An aborted request can also reject before we await the transaction.
      void done.catch(() => {});
      const blobs = transaction.objectStore("blobs");
      const stats = transaction.objectStore("usage");
      const [saved, existing]: [Usage | undefined, Entry | undefined] = await Promise.all([
        request(stats.get("total")), request(blobs.get(key)),
      ]);
      const usage = saved ?? { bytes: 0, entries: 0 };
      if (existing) {
        usage.bytes -= existing.blob.size;
        usage.entries--;
      }
      if (usage.bytes + bytes.length > maxCacheBytes || usage.entries >= maxEntries) {
        if (existing) await request(blobs.delete(key));
        await new Promise<void>((resolve, reject) => {
          const cursor = blobs.index("lastUsed").openCursor();
          cursor.onerror = () => reject(cursor.error);
          cursor.onsuccess = () => {
            if (usage.bytes + bytes.length <= maxCacheBytes && usage.entries < maxEntries) {
              resolve();
              return;
            }
            const oldest = cursor.result;
            if (!oldest) {
              transaction.abort();
              reject(new Error("Browser input cache usage does not match its contents"));
              return;
            }
            const entry: Entry = oldest.value;
            oldest.delete();
            usage.bytes -= entry.blob.size;
            usage.entries--;
            oldest.continue();
          };
        });
      }
      blobs.put({ key, blob: new Blob([bytes]), lastUsed: Date.now() } satisfies Entry);
      stats.put({ bytes: usage.bytes + bytes.length, entries: usage.entries + 1 } satisfies Usage, "total");
      await done;
    } catch {
      // A full or unavailable cache must not fail the action.
    }
  }

  close(): void {
    this.database.close();
  }
}
