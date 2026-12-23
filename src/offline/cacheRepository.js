// Property-scoped read cache stored in the offline database. Cache entries are
// explicitly stamped with a scope and kind; they are display data only and are
// never used as an authorization decision. The UI labels cached data with the
// last successful synchronization time.

import { STORES } from './db.js';

export function createCacheRepository({ db, now = () => Date.now() } = {}) {
  if (!db) throw new Error('createCacheRepository requires a database adapter.');

  const idFor = (scopeId, bucket, key) => `${scopeId}|${bucket}|${key}`;

  async function set(scopeId, bucket, key, data, { syncedAt = now() } = {}) {
    if (!scopeId) throw new Error('scopeId is required.');
    const record = {
      id: idFor(scopeId, bucket, key),
      scopeId,
      bucket,
      key,
      data,
      syncedAt: new Date(syncedAt).toISOString(),
      cacheOnly: true,
      authority: 'display-only',
      updatedAt: new Date(now()).toISOString(),
    };
    await db.put(STORES.CACHE, record);
    return record;
  }

  async function get(scopeId, bucket, key) {
    const row = await db.get(STORES.CACHE, idFor(scopeId, bucket, key));
    if (!row || row.scopeId !== scopeId) return null;
    return row;
  }

  async function listBucket(scopeId, bucket) {
    const rows = await db.getAll(STORES.CACHE);
    return rows.filter((row) => row.scopeId === scopeId && row.bucket === bucket);
  }

  async function remove(scopeId, bucket, key) {
    await db.delete(STORES.CACHE, idFor(scopeId, bucket, key));
  }

  async function clearScope(scopeId) {
    const rows = await db.getAll(STORES.CACHE);
    for (const row of rows) {
      if (row.scopeId === scopeId) await db.delete(STORES.CACHE, row.id);
    }
  }

  async function clearBucket(scopeId, bucket) {
    const rows = await listBucket(scopeId, bucket);
    for (const row of rows) await db.delete(STORES.CACHE, row.id);
  }

  return { set, get, listBucket, remove, clearScope, clearBucket };
}
