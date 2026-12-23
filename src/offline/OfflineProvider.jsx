import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { useAuth } from '@/lib/AuthContext';
import { supabase } from '@/lib/supabaseClient';
import { getBrowserOfflineDatabase } from '@/offline/db';
import { createOutboxRepository } from '@/offline/outbox';
import { createCacheRepository } from '@/offline/cacheRepository';
import { createPrintJobRepository } from '@/offline/printJobRepository';
import { createSyncEngine } from '@/offline/syncEngine';
import { createConnectionMonitor, CONNECTION_STATES } from '@/offline/connectionMonitor';
import { createModuleRefreshManager, resolveModuleForPath } from '@/offline/refreshManager';
import { createSupabaseTransport } from '@/offline/supabaseTransport';
import { createPrintRecoveryService } from '@/offline/printRecoveryService';
import { scopeIdFromUser } from '@/offline/scope';
import { setActivePrintScope } from '@/offline/printJournal';
import { buildOfflineScopeContext } from '@/offline/offlineActions';
import { getPrinters, getAssignments, listFnbPrintJobs } from '@/services/printService';

const OfflineContext = createContext(null);

const EMPTY_CONNECTION = {
  state: CONNECTION_STATES.RECONNECTING,
  pendingCount: 0,
  failedCount: 0,
  conflictCount: 0,
  lastSyncedAt: null,
  lastError: null,
  syncProgress: null,
};

const EMPTY_COUNTS = { pending: 0, syncing: 0, synced: 0, failed: 0, conflict: 0, total: 0, pendingCount: 0, needsAttention: 0 };
const EMPTY_PRINT_COUNTS = { pending: 0, printing: 0, printed: 0, failed: 0, uncertain: 0, total: 0, pendingCount: 0, needsAttention: 0 };

export function OfflineProvider({ children }) {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const location = useLocation();
  const db = useMemo(() => getBrowserOfflineDatabase(), []);
  const outbox = useMemo(() => createOutboxRepository({ db }), [db]);
  const cache = useMemo(() => createCacheRepository({ db }), [db]);
  const printRepo = useMemo(() => createPrintJobRepository({ db }), [db]);

  const scopeId = user && !user?.isPlatformOwner ? scopeIdFromUser(user) : null;
  const userId = user?.id || null;
  const propertyId = user?.property?.id || null;

  const [state, setState] = useState({
    connection: EMPTY_CONNECTION,
    counts: EMPTY_COUNTS,
    recovery: [],
    printCounts: EMPTY_PRINT_COUNTS,
    printJobs: [],
    printRecovery: { running: false, lastRunAt: null, lastError: null, lastResult: null },
    refresh: { activeModule: 'dashboard', realtimeConnected: false, pollingFallback: true, lastRefreshByModule: {} },
    printersSummary: { total: 0, connected: 0, offline: 0, known: false, updatedAt: null },
  });

  const runtimeRef = useRef(null);
  const scopeRef = useRef(null);
  const previousScopeRef = useRef({ scopeId: null, propertyId: null });
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const refreshLocalState = useCallback(async (activeScope = scopeRef.current) => {
    if (!activeScope) return;
    try {
      const [counts, recovery, printCounts, printJobs] = await Promise.all([
        outbox.counts(activeScope),
        outbox.recoverySummary(activeScope),
        printRepo.listCounts(activeScope),
        printRepo.listJobs(activeScope),
      ]);
      if (!mountedRef.current || scopeRef.current !== activeScope) return;
      setState((prev) => ({ ...prev, counts, recovery, printCounts, printJobs }));
    } catch (error) {
      console.warn('[offline] failed to refresh local state', error);
    }
  }, [outbox, printRepo]);

  // Clear the previous scope on logout/account/property switch so cached data
  // and pending mutations never leak across tenants or accounts.
  useEffect(() => {
    const previous = previousScopeRef.current;
    if (previous.scopeId && previous.scopeId !== scopeId) {
      const stale = previous;
      scopeRef.current = null;
      setActivePrintScope(null);
      (async () => {
        try {
          await outbox.clearScope(stale.scopeId);
          await cache.clearScope(stale.scopeId);
          await printRepo.clearScope(stale.scopeId);
        } catch (error) {
          console.warn('[offline] failed to clear previous scope', error);
        }
      })();
    }
    previousScopeRef.current = { scopeId: scopeId || null, propertyId: propertyId || null };
    scopeRef.current = scopeId || null;
    if (scopeId) setActivePrintScope(scopeId);
    if (!scopeId) {
      setState((prev) => ({
        ...prev,
        connection: EMPTY_CONNECTION,
        counts: EMPTY_COUNTS,
        recovery: [],
        printCounts: EMPTY_PRINT_COUNTS,
        printJobs: [],
        printersSummary: { total: 0, connected: 0, offline: 0, known: false, updatedAt: null },
      }));
    }
  }, [scopeId, propertyId, outbox, cache, printRepo]);

  useEffect(() => {
    if (!scopeId || !userId || !propertyId) {
      runtimeRef.current = null;
      return undefined;
    }
    let disposed = false;
    const transport = createSupabaseTransport({ client: supabase });
    let progressSink = null;
    const engine = createSyncEngine({
      outbox,
      transport,
      onProgress: (progress) => { if (!disposed) progressSink?.(progress); },
    });

    const probe = async () => {
      try {
        const [context, counts] = await Promise.all([
          engine.verifyContext({ scopeId, userId, propertyId }),
          outbox.counts(scopeId),
        ]);
        if (!context.ok) return { ok: false, error: context.error, counts };
        return { ok: true, counts };
      } catch (error) {
        return { ok: false, error: { code: error?.code || 'BACKEND_UNREACHABLE', message: error?.message || 'Backend unreachable.' } };
      }
    };

    const monitor = createConnectionMonitor({
      probe,
      sync: async ({ onProgress }) => {
        progressSink = onProgress;
        try {
          const result = await engine.syncNow({ scopeId, userId, propertyId });
          const [counts, recovery] = await Promise.all([outbox.counts(scopeId), outbox.recoverySummary(scopeId)]);
          if (!disposed && scopeRef.current === scopeId) {
            setState((prev) => ({ ...prev, counts, recovery }));
          }
          if (result?.ok && runtimeRef.current?.recovery) {
            runtimeRef.current.recovery.recoverOnce({ reason: 'post-sync' }).catch(() => {});
          }
          return { ...result, counts };
        } finally {
          progressSink = null;
        }
      },
      onChange: (snapshot) => {
        if (disposed) return;
        setState((prev) => ({
          ...prev,
          connection: snapshot,
          counts: {
            ...prev.counts,
            pendingCount: snapshot.pendingCount,
            failed: snapshot.failedCount,
            conflict: snapshot.conflictCount,
          },
        }));
        if (snapshot.lastSyncedAt) refreshLocalState(scopeId);
      },
    });

    const refresh = createModuleRefreshManager({
      supabase,
      queryClient,
      propertyId,
      onModuleRefresh: (detail) => {
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('olitechs:refresh-module', { detail }));
        }
      },
      onChange: (snapshot) => {
        if (disposed) return;
        setState((prev) => ({ ...prev, refresh: snapshot }));
      },
    });
    refresh.setActiveModule(resolveModuleForPath(location.pathname));

    const recovery = createPrintRecoveryService({
      repository: printRepo,
      scopeProvider: () => (scopeRef.current === scopeId ? scopeId : null),
      propertyIdProvider: () => propertyId,
      listPrinters: () => getPrinters(propertyId),
      listAssignments: () => getAssignments(propertyId),
      getServerJobs: () => listFnbPrintJobs(propertyId, { limit: 100 }),
      onState: (summary) => {
        if (disposed) return;
        setState((prev) => ({ ...prev, printRecovery: { ...prev.printRecovery, ...summary } }));
        refreshLocalState(scopeId);
      },
    });

    runtimeRef.current = { monitor, refresh, recovery, engine, scopeId, propertyId };

    monitor.start();
    refresh.start();
    refreshLocalState(scopeId);
    recovery.recoverOnce({ reason: 'startup' }).catch(() => {});

    const printTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      recovery.recoverOnce({ reason: 'interval' }).catch(() => {});
    }, 12_000);

    const printerTimer = setInterval(async () => {
      try {
        const printers = await getPrinters(propertyId);
        if (disposed) return;
        const connected = printers.filter((printer) => printer.is_online !== false && ['connected', 'online'].includes(String(printer.last_status || '').toLowerCase())).length;
        setState((prev) => ({
          ...prev,
          printersSummary: {
            total: printers.length,
            connected,
            offline: Math.max(0, printers.length - connected),
            known: true,
            updatedAt: new Date().toISOString(),
          },
        }));
      } catch {
        // Offline: keep last known summary and let local queue recovery work
        // through the stored printer/agent endpoint snapshots.
      }
    }, 30_000);

    const onOnline = () => {
      recovery.recoverOnce({ reason: 'browser-online' }).catch(() => {});
    };
    if (typeof window !== 'undefined') window.addEventListener('online', onOnline);
    const onRefreshRequest = (event) => {
      const detail = event?.detail;
      if (detail?.module) refresh.refreshModule(detail.module, detail.reason || 'manual');
    };
    if (typeof window !== 'undefined') window.addEventListener('olitechs:request-module-refresh', onRefreshRequest);

    return () => {
      disposed = true;
      clearInterval(printTimer);
      clearInterval(printerTimer);
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', onOnline);
        window.removeEventListener('olitechs:request-module-refresh', onRefreshRequest);
      }
      monitor.stop();
      refresh.stop();
      recovery.stop();
      if (runtimeRef.current?.scopeId === scopeId) runtimeRef.current = null;
    };
    // Runtime is bound to the authenticated property/user scope, not to route changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeId, userId, propertyId]);

  useEffect(() => {
    const runtime = runtimeRef.current;
    if (runtime?.refresh) runtime.refresh.setActiveModule(resolveModuleForPath(location.pathname));
  }, [location.pathname]);

  const enqueueOperation = useCallback(async (operationType, payload = {}, metadata = {}) => {
    if (!scopeId) throw new Error('No active property scope.');
    const workflows = buildOfflineScopeContext({ user, scopeId, outbox, cache });
    const record = await workflows.enqueue(operationType, payload, metadata);
    await refreshLocalState(scopeId);
    const syncPromise = runtimeRef.current?.monitor?.retryNow?.('operation-queued');
    if (syncPromise?.catch) syncPromise.catch(() => {});
    return record;
  }, [scopeId, user, outbox, cache, refreshLocalState]);

  const retrySync = useCallback(async () => {
    const runtime = runtimeRef.current;
    if (!runtime?.monitor) return null;
    const result = await runtime.monitor.retryNow('manual').catch(() => null);
    await refreshLocalState(scopeId);
    return result;
  }, [scopeId, refreshLocalState]);

  const retryOperation = useCallback(async (operationId, { includeConflict = false } = {}) => {
    if (!scopeId || !operationId) return null;
    await outbox.requeueFailed(scopeId, operationId, { includeConflict });
    await refreshLocalState(scopeId);
    const syncPromise = runtimeRef.current?.monitor?.retryNow?.('manual-operation-retry');
    if (syncPromise?.catch) syncPromise.catch(() => {});
    return syncPromise;
  }, [scopeId, outbox, refreshLocalState]);

  const clearCachedData = useCallback(async () => {
    if (!scopeId) return;
    await cache.clearScope(scopeId);
    await refreshLocalState(scopeId);
  }, [scopeId, cache, refreshLocalState]);

  const refreshModule = useCallback((module) => {
    const runtime = runtimeRef.current;
    if (!runtime?.refresh) return null;
    return runtime.refresh.refreshModule(module || runtime.refresh.getSnapshot().activeModule, 'manual');
  }, []);

  const retryPrintJob = useCallback(async (jobId) => {
    const runtime = runtimeRef.current;
    if (!runtime?.recovery) return null;
    const result = await runtime.recovery.retryJob(jobId);
    await refreshLocalState(scopeId);
    return result;
  }, [scopeId, refreshLocalState]);

  const confirmPrintJob = useCallback(async (jobId, decision) => {
    const runtime = runtimeRef.current;
    if (!runtime?.recovery) return null;
    const result = await runtime.recovery.confirmJob(jobId, decision);
    await refreshLocalState(scopeId);
    return result;
  }, [scopeId, refreshLocalState]);

  const recoverPrints = useCallback(async () => {
    const runtime = runtimeRef.current;
    if (!runtime?.recovery) return null;
    const result = await runtime.recovery.recoverOnce({ reason: 'manual' });
    await refreshLocalState(scopeId);
    return result;
  }, [scopeId, refreshLocalState]);

  const value = useMemo(() => ({
    scopeId,
    userId,
    propertyId,
    db,
    outbox,
    cache,
    printRepo,
    ...state,
    enqueueOperation,
    retrySync,
    retryOperation,
    clearCachedData,
    refreshModule,
    retryPrintJob,
    confirmPrintJob,
    recoverPrints,
  }), [scopeId, userId, propertyId, db, outbox, cache, printRepo, state, enqueueOperation, retrySync, retryOperation, clearCachedData, refreshModule, retryPrintJob, confirmPrintJob, recoverPrints]);

  return <OfflineContext.Provider value={value}>{children}</OfflineContext.Provider>;
}

export function useOffline() {
  const ctx = useContext(OfflineContext);
  if (!ctx) {
    // Components rendered in isolated unit tests without the provider should
    // degrade to a clearly offline-unknown snapshot rather than crash.
    return { connection: EMPTY_CONNECTION, counts: EMPTY_COUNTS, recovery: [], printCounts: EMPTY_PRINT_COUNTS, printJobs: [], printRecovery: {}, refresh: { activeModule: 'dashboard', realtimeConnected: false, pollingFallback: true, lastRefreshByModule: {} }, printersSummary: { total: 0, connected: 0, offline: 0, known: false }, scopeId: null, retrySync: async () => null, retryOperation: async () => null, clearCachedData: async () => {}, refreshModule: () => null, retryPrintJob: async () => null, confirmPrintJob: async () => null, recoverPrints: async () => null };
  }
  return ctx;
}
