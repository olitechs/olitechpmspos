// Global connection + sync state machine.
//
// navigator.onLine is only a hint: a device can be on Wi-Fi while the backend
// is unreachable. Every "online" state is therefore backed by a real probe
// against the backend (transport.verifyContext) before sync is attempted.

export const CONNECTION_STATES = Object.freeze({
  ONLINE: 'ONLINE',
  OFFLINE: 'OFFLINE',
  RECONNECTING: 'RECONNECTING',
  SYNCING: 'SYNCING',
  SYNC_ERROR: 'SYNC ERROR',
});

export const DEFAULT_HEALTH_INTERVAL_MS = 30_000;

export function createConnectionMonitor({
  probe,
  sync,
  getBrowserOnline = () => (typeof navigator === 'undefined' ? true : navigator.onLine !== false),
  now = () => Date.now(),
  intervalMs = DEFAULT_HEALTH_INTERVAL_MS,
  addEventListener = () => {},
  removeEventListener = () => {},
  addVisibilityListener = () => {},
  removeVisibilityListener = () => {},
  scheduleInterval = (fn, ms) => setInterval(fn, ms),
  cancelInterval = (id) => clearInterval(id),
  onChange = () => {},
} = {}) {
  let state = CONNECTION_STATES.RECONNECTING;
  let pendingCount = 0;
  let failedCount = 0;
  let conflictCount = 0;
  let lastSyncedAt = null;
  let lastError = null;
  let syncProgress = null;
  let started = false;
  let running = false;
  let rerunRequested = false;
  let timer = null;
  let sequence = 0;

  const snapshot = () => ({
    state,
    pendingCount,
    failedCount,
    conflictCount,
    lastSyncedAt,
    lastError,
    syncProgress,
    updatedAt: new Date(now()).toISOString(),
  });

  const emit = () => onChange(snapshot());
  const setState = (next, error = undefined) => {
    state = next;
    if (error !== undefined) lastError = error;
    emit();
  };

  function applyCounts(counts) {
    if (!counts) return;
    pendingCount = Number(counts.pendingCount ?? counts.pending ?? 0);
    failedCount = Number(counts.failed ?? 0);
    conflictCount = Number(counts.conflict ?? 0);
    emit();
  }

  async function runSync(reason = 'manual', { isReconnect = false } = {}) {
    if (running) { rerunRequested = true; return { skipped: 'busy', reason }; }
    running = true;
    const tick = ++sequence;
    try {
      if (!getBrowserOnline()) {
        setState(CONNECTION_STATES.OFFLINE, { code: 'BROWSER_OFFLINE', message: 'This device is offline. Actions are saved locally and will sync later.' });
        return { ok: false, offline: true, reason };
      }
      setState(isReconnect || state === CONNECTION_STATES.OFFLINE ? CONNECTION_STATES.RECONNECTING : state === CONNECTION_STATES.ONLINE ? CONNECTION_STATES.RECONNECTING : state, null);
      let probeResult;
      try {
        probeResult = await probe({ reason });
      } catch (error) {
        probeResult = { ok: false, error: { code: error?.code || 'BACKEND_UNREACHABLE', message: error?.message || 'Backend unreachable.' } };
      }
      if (tick !== sequence) return { ok: false, stale: true };
      if (!probeResult?.ok) {
        const error = probeResult?.error || { code: 'BACKEND_UNREACHABLE', message: 'The server could not be reached. Working offline.' };
        setState(CONNECTION_STATES.OFFLINE, error);
        if (probeResult?.counts) applyCounts(probeResult.counts);
        return { ok: false, offline: true, error, reason };
      }
      if (probeResult?.counts) applyCounts(probeResult.counts);

      setState(CONNECTION_STATES.SYNCING, null);
      syncProgress = { phase: 'starting', processed: 0, total: 0 };
      emit();
      let result;
      try {
        result = await sync({
          reason,
          onProgress: (progress) => { syncProgress = progress; emit(); },
          onCounts: applyCounts,
        });
      } catch (error) {
        result = { ok: false, error: { code: error?.code || 'SYNC_FAILED', message: error?.message || 'Sync failed unexpectedly.' } };
      }
      if (tick !== sequence) return { ok: false, stale: true };
      syncProgress = null;
      if (result?.counts) applyCounts(result.counts);
      if (result?.contextError || result?.ok === false) {
        const error = result?.error || { code: 'SYNC_FAILED', message: 'Sync could not be completed.' };
        if (error.transient === true || String(error.code || '').toUpperCase() === 'BACKEND_UNREACHABLE') {
          setState(CONNECTION_STATES.OFFLINE, error);
        } else if (String(error.code || '').toUpperCase() === 'AUTH_REQUIRED' || String(error.code || '').toUpperCase() === 'FORBIDDEN' || String(error.code || '').toUpperCase() === 'PROPERTY_MISMATCH') {
          setState(CONNECTION_STATES.SYNC_ERROR, error);
        } else {
          setState(CONNECTION_STATES.SYNC_ERROR, error);
        }
        return { ...result, ok: false, reason };
      }
      lastSyncedAt = new Date(now()).toISOString();
      const hasAttention = (result?.conflicts || 0) > 0 || (result?.failed || 0) > 0;
      // Connectivity is healthy even when individual operations failed or
      // conflicted; the indicator shows ONLINE with attention counts so staff
      // can continue working while reviewing the failures.
      setState(CONNECTION_STATES.ONLINE, hasAttention
        ? { code: 'SYNC_ATTENTION', message: `${(result?.failed || 0) + (result?.conflicts || 0)} operation(s) need attention.` }
        : null);
      return { ...result, ok: true, reason };
    } finally {
      running = false;
      if (rerunRequested) {
        rerunRequested = false;
        // Defer so we never recurse synchronously; the caller will get the
        // next state update through onChange.
        Promise.resolve().then(() => runSync('queued')).catch(() => {});
      }
    }
  }

  const onOnline = () => { runSync('browser-online', { isReconnect: true }).catch(() => {}); };
  const onOffline = () => {
    sequence += 1;
    setState(CONNECTION_STATES.OFFLINE, { code: 'BROWSER_OFFLINE', message: 'This device lost its network connection. Working offline.' });
  };
  const onVisibility = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      runSync('visibility', { isReconnect: true }).catch(() => {});
    }
  };

  function start() {
    if (started) return;
    started = true;
    addEventListener('online', onOnline);
    addEventListener('offline', onOffline);
    addVisibilityListener(onVisibility);
    timer = scheduleInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (!getBrowserOnline()) {
        if (state !== CONNECTION_STATES.OFFLINE) setState(CONNECTION_STATES.OFFLINE, { code: 'BROWSER_OFFLINE', message: 'This device is offline.' });
        return;
      }
      runSync('interval').catch(() => {});
    }, intervalMs);
    runSync('startup', { isReconnect: true }).catch(() => {});
  }

  function stop() {
    if (!started) return;
    started = false;
    sequence += 1;
    removeEventListener('online', onOnline);
    removeEventListener('offline', onOffline);
    removeVisibilityListener(onVisibility);
    if (timer !== null) cancelInterval(timer);
    timer = null;
  }

  function reset() {
    pendingCount = 0;
    failedCount = 0;
    conflictCount = 0;
    lastSyncedAt = null;
    lastError = null;
    syncProgress = null;
    state = CONNECTION_STATES.RECONNECTING;
    emit();
  }

  return {
    start,
    stop,
    reset,
    retryNow: (reason = 'manual') => runSync(reason, { isReconnect: true }),
    applyCounts,
    markOffline: (error) => setState(CONNECTION_STATES.OFFLINE, error),
    getSnapshot: snapshot,
  };
}
