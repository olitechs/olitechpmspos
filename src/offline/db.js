// Durable browser storage for the offline layer.
//
// The app ships without a third-party IndexedDB wrapper: this module exposes a
// tiny adapter contract that works with native IndexedDB in the browser and an
// injected in-memory implementation in tests. Records are stored per named
// object store; scope isolation is enforced by the repositories (every record
// carries scopeId and reads filter by the active scope).

export const DB_NAME = 'olitechs-offline';
export const DB_VERSION = 1;

// Schema versioning: when the shape changes, bump DB_VERSION and add the new
// object store/index creation inside the upgrade path below. Existing stores
// are never deleted, so a future migration can copy records forward.
export const STORES = Object.freeze({
  OUTBOX: 'outbox',
  CACHE: 'cache',
  PRINT_JOBS: 'print_jobs',
  META: 'meta',
});

export function createMemoryAdapter(initial = {}) {
  const tables = new Map();
  for (const store of Object.values(STORES)) tables.set(store, new Map());
  for (const [store, rows] of Object.entries(initial)) {
    const table = tables.get(store) || new Map();
    for (const row of rows) table.set(row.id ?? row.key, structuredClone(row));
    tables.set(store, table);
  }
  const ensure = (store) => {
    if (!tables.has(store)) tables.set(store, new Map());
    return tables.get(store);
  };
  return {
    kind: 'memory',
    async get(store, id) {
      const row = ensure(store).get(id);
      return row ? structuredClone(row) : null;
    },
    async put(store, record) {
      const key = record.id ?? record.key;
      ensure(store).set(key, structuredClone(record));
      return record;
    },
    async delete(store, id) {
      return ensure(store).delete(id);
    },
    async getAll(store) {
      return [...ensure(store).values()].map((row) => structuredClone(row));
    },
    async clear(store) {
      ensure(store).clear();
    },
    async clearAll() {
      for (const table of tables.values()) table.clear();
    },
    _tables: tables,
  };
}

export function createIndexedDbAdapter({ factory, name = DB_NAME, version = DB_VERSION } = {}) {
  const indexedDb = factory || (typeof indexedDB !== 'undefined' ? indexedDB : null);
  if (!indexedDb) throw new Error('IndexedDB is not available in this environment.');
  let dbPromise = null;

  const open = () => {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDb.open(name, version);
      request.onupgradeneeded = () => {
        const db = request.result;
        for (const store of Object.values(STORES)) {
          if (!db.objectStoreNames.contains(store)) {
            const keyPath = store === STORES.META ? 'key' : 'id';
            const objectStore = db.createObjectStore(store, { keyPath });
            if (store !== STORES.META) {
              objectStore.createIndex('scopeId', 'scopeId', { unique: false });
              objectStore.createIndex('scopeStatus', ['scopeId', 'status'], { unique: false });
            }
          }
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('Unable to open offline database.'));
      request.onblocked = () => reject(new Error('Offline database upgrade blocked by another tab.'));
    });
    return dbPromise;
  };

  const run = async (store, mode, action) => {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, mode);
      const request = action(tx.objectStore(store));
      tx.oncomplete = () => resolve(request?.result);
      tx.onerror = () => reject(tx.error || request?.error);
      tx.onabort = () => reject(tx.error || new Error('Offline database transaction aborted.'));
    });
  };

  return {
    kind: 'indexeddb',
    async get(store, id) {
      return (await run(store, 'readonly', (os) => os.get(id))) || null;
    },
    async put(store, record) {
      await run(store, 'readwrite', (os) => os.put(record));
      return record;
    },
    async delete(store, id) {
      await run(store, 'readwrite', (os) => os.delete(id));
      return true;
    },
    async getAll(store) {
      const rows = await run(store, 'readonly', (os) => os.getAll());
      return rows || [];
    },
    async clear(store) {
      await run(store, 'readwrite', (os) => os.clear());
    },
    async clearAll() {
      for (const store of Object.values(STORES)) {
        await run(store, 'readwrite', (os) => os.clear());
      }
    },
    close() {
      if (!dbPromise) return Promise.resolve();
      return dbPromise.then((db) => { db.close(); dbPromise = null; }).catch(() => {});
    },
  };
}

export function createOfflineDatabase(adapter) {
  if (!adapter) throw new Error('An offline storage adapter is required.');
  return {
    adapter,
    get: (store, id) => adapter.get(store, id),
    put: (store, record) => adapter.put(store, record),
    delete: (store, id) => adapter.delete(store, id),
    getAll: (store) => adapter.getAll(store),
    clear: (store) => adapter.clear(store),
    clearAll: () => adapter.clearAll(),
  };
}

/**
 * Browser singleton. Falls back to an in-memory database when IndexedDB is
 * unavailable (private mode/quota failure) and reports the degraded state so
 * the UI can warn instead of silently pretending data is durable.
 */
let browserDatabase = null;
export function getBrowserOfflineDatabase() {
  if (browserDatabase) return browserDatabase;
  try {
    browserDatabase = createOfflineDatabase(createIndexedDbAdapter());
  } catch (error) {
    console.warn('[offline] IndexedDB unavailable; using volatile memory storage.', error);
    browserDatabase = createOfflineDatabase(createMemoryAdapter());
  }
  return browserDatabase;
}

export function resetBrowserOfflineDatabaseForTests() {
  browserDatabase = null;
}
