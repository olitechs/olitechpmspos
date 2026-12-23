// Cross-tab / cross-engine sync lock.
//
// The outbox lease protects an individual operation; this lock stops two tabs
// from running a sync pass for the same scope at the same time. In the browser
// we prefer the Web Locks API and fall back to an in-memory guard (the lease
// remains the durable safety net across tabs when Web Locks is unavailable).

const localLocks = new Map();

export async function withInMemoryLock(key, fn) {
  const previous = localLocks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  localLocks.set(key, previous.then(() => current));
  await previous.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (localLocks.get(key) === previous) localLocks.delete(key);
  }
}

export async function withCrossTabLock(key, fn, { locks = typeof navigator !== 'undefined' ? navigator.locks : null } = {}) {
  if (locks && typeof locks.request === 'function') {
    let ran = false;
    let result;
    await locks.request(`olitechs-sync:${key}`, { ifAvailable: true }, async (lock) => {
      if (!lock) return;
      ran = true;
      result = await fn();
    });
    if (!ran) return { skipped: 'locked' };
    return result;
  }
  return withInMemoryLock(key, fn);
}
