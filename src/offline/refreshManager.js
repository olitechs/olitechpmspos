// Automatic, targeted module refresh.
//
// Goals:
//  - One property-scoped Realtime channel for all modules.
//  - Targeted React Query invalidation (never a global refetch, never a page
//    reload) plus a lightweight custom event for the existing store providers.
//  - Polling fallback only while Realtime is disconnected/unhealthy.
//  - Refresh on reconnect and when the tab becomes visible again.
//  - Per-module intervals; reports are labelled with their last refresh time.
//  - Full cleanup of channels, timers and listeners.

export const QUERY_KEYS_BY_MODULE = Object.freeze({
  pos: [['pos'], ['floor'], ['table-sessions'], ['pos-menu'], ['printers']],
  kds: [['kds'], ['kitchen-orders']],
  housekeeping: [['housekeeping'], ['rooms']],
  rooms: [['rooms'], ['room-planner'], ['room-types']],
  reservations: [['reservations']],
  guests: [['guests']],
  inventory: [['inventory'], ['products'], ['stock']],
  folio: [['folio']],
  reports: [['reports']],
  printers: [['printers'], ['print-jobs']],
  dashboard: [['dashboard']],
});

// PostgreSQL tables watched for each module. Every subscription includes the
// property filter so no cross-tenant row can trigger a refresh.
export const MODULE_TABLES = Object.freeze({
  pos: ['pos_floor_layouts', 'pos_table_sessions'],
  kds: ['pos_kitchen_orders'],
  rooms: ['rooms'],
  housekeeping: ['rooms'],
  reservations: ['reservations'],
  guests: ['guests'],
  inventory: ['products', 'pos_menu_categories'],
  folio: [],
  reports: [],
  printers: ['fnb_print_jobs'],
  dashboard: [],
});

export const TABLE_TO_MODULES = Object.freeze(
  Object.entries(MODULE_TABLES).reduce((map, [module, tables]) => {
    for (const table of tables) {
      if (!map[table]) map[table] = [];
      map[table].push(module);
    }
    return map;
  }, {}),
);

export const DEFAULT_MODULE_INTERVALS = Object.freeze({
  pos: 60_000,
  kds: 20_000,
  rooms: 60_000,
  housekeeping: 60_000,
  reservations: 60_000,
  guests: 120_000,
  inventory: 120_000,
  folio: 60_000,
  reports: 300_000,
  printers: 30_000,
  dashboard: 120_000,
});

// Polling fallback when Realtime is unavailable: fresher, bounded per module.
export const DEFAULT_POLLING_FALLBACK_INTERVALS = Object.freeze({
  pos: 15_000,
  kds: 10_000,
  rooms: 15_000,
  housekeeping: 20_000,
  reservations: 20_000,
  guests: 30_000,
  inventory: 30_000,
  folio: 20_000,
  reports: 60_000,
  printers: 15_000,
  dashboard: 30_000,
});

// Tables used for Realtime subscriptions. Each entry maps the property filter
// column; all listed tables carry property_id.
export const REALTIME_TABLES = Object.freeze([
  'pos_floor_layouts',
  'pos_table_sessions',
  'pos_kitchen_orders',
  'rooms',
  'reservations',
  'guests',
  'products',
  'pos_menu_categories',
  'fnb_print_jobs',
]);

export function resolveModuleForPath(pathname = '') {
  const path = String(pathname || '').toLowerCase();
  if (path.includes('/pos')) return 'pos';
  if (path.includes('kitchen') || path.includes('/kds')) return 'kds';
  if (path.includes('housekeeping')) return 'housekeeping';
  if (path.includes('room-planner') || path.includes('/rooms')) return 'rooms';
  if (path.includes('reservation')) return 'reservations';
  if (path.includes('folio') || path.includes('room-charges')) return 'folio';
  if (path.includes('guest') || path.includes('customers')) return 'guests';
  if (path.includes('inventory') || path.includes('stock') || path.includes('store')) return 'inventory';
  if (path.includes('printer')) return 'printers';
  if (path.includes('report') || path.includes('audit') || path.includes('shift')) return 'reports';
  if (path.includes('dashboard') || path === '/' || path === '') return 'dashboard';
  return 'dashboard';
}

export function createModuleRefreshManager({
  supabase,
  queryClient,
  propertyId,
  now = () => Date.now(),
  intervals = DEFAULT_MODULE_INTERVALS,
  pollingIntervals = DEFAULT_POLLING_FALLBACK_INTERVALS,
  queryKeysByModule = QUERY_KEYS_BY_MODULE,
  realtimeTables = REALTIME_TABLES,
  tableToModules = TABLE_TO_MODULES,
  scheduleInterval = (fn, ms) => setInterval(fn, ms),
  cancelInterval = (id) => clearInterval(id),
  addEventListener = (event, fn) => { if (typeof window !== 'undefined') window.addEventListener(event, fn); },
  removeEventListener = (event, fn) => { if (typeof window !== 'undefined') window.removeEventListener(event, fn); },
  addVisibilityListener = (fn) => { if (typeof document !== 'undefined') document.addEventListener('visibilitychange', fn); },
  removeVisibilityListener = (fn) => { if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', fn); },
  getVisibility = () => (typeof document === 'undefined' ? 'visible' : document.visibilityState),
  onModuleRefresh = () => {},
  onChange = () => {},
} = {}) {
  let started = false;
  let channel = null;
  let timer = null;
  let activeModule = 'dashboard';
  let realtimeConnected = false;
  let lastRefreshByModule = new Map();
  let refreshing = false;

  function getInterval(module) {
    const table = realtimeConnected ? intervals : pollingIntervals;
    return Number(table?.[module] ?? intervals?.[module] ?? 0);
  }

  function snapshot() {
    return {
      activeModule,
      realtimeConnected,
      pollingFallback: !realtimeConnected,
      lastRefreshByModule: Object.fromEntries(lastRefreshByModule),
    };
  }

  function emit() { onChange(snapshot()); }

  function invalidateModuleQueries(module) {
    if (!queryClient || typeof queryClient.invalidateQueries !== 'function') return [];
    const keys = queryKeysByModule[module] || [];
    const invalidated = [];
    for (const queryKey of keys) {
      queryClient.invalidateQueries({ queryKey, refetchType: 'active' });
      invalidated.push(queryKey);
    }
    return invalidated;
  }

  function refreshModule(module, reason = 'manual') {
    if (!module) return null;
    const at = now();
    lastRefreshByModule.set(module, at);
    const invalidated = invalidateModuleQueries(module);
    const detail = { module, reason, at, invalidatedQueryKeys: invalidated, preserveUiState: true };
    onModuleRefresh(detail);
    emit();
    return detail;
  }

  function refreshTables(tables, reason = 'realtime') {
    const modules = new Set();
    for (const table of tables) {
      for (const module of tableToModules[table] || []) modules.add(module);
    }
    const results = [];
    for (const module of modules) results.push(refreshModule(module, reason));
    return results;
  }

  function runDue(timestamp = now()) {
    if (!started || refreshing) return [];
    if (getVisibility() === 'hidden') return [];
    const refreshed = [];
    for (const module of Object.keys(intervals || {})) {
      const interval = getInterval(module);
      if (!interval) continue;
      const last = lastRefreshByModule.get(module) ?? 0;
      if (timestamp - last >= interval) {
        refreshModule(module, realtimeConnected ? 'interval' : 'polling-fallback');
        refreshed.push(module);
      }
    }
    return refreshed;
  }

  function handleRealtimeStatus(status) {
    const nextConnected = status === 'SUBSCRIBED';
    const wasConnected = realtimeConnected;
    realtimeConnected = nextConnected;
    if (nextConnected && !wasConnected) {
      // Realtime recovered: immediately catch up on modules that may have
      // changed while the channel was down.
      for (const module of Object.keys(intervals || {})) lastRefreshByModule.set(module, 0);
      refreshTables(realtimeTables, 'realtime-reconnected');
    }
    emit();
    return realtimeConnected;
  }

  function handleVisibilityChange() {
    if (getVisibility() !== 'visible') return;
    refreshModule(activeModule, 'visibility');
    if (!realtimeConnected) {
      for (const module of Object.keys(intervals || {})) lastRefreshByModule.set(module, 0);
      runDue(now());
    }
  }

  function handleOnline() {
    refreshModule(activeModule, 'reconnect');
    if (!realtimeConnected) refreshTables(realtimeTables, 'reconnect-fallback');
  }

  function start() {
    if (started || !propertyId) return;
    started = true;
    // Seed the clock so polling fallback does not blast every module on first
    // tick; reconnect/visibility triggers refresh explicitly.
    for (const module of Object.keys(intervals || {})) lastRefreshByModule.set(module, now());
    if (supabase && typeof supabase.channel === 'function') {
      try {
        channel = supabase.channel(`module-refresh:${propertyId}`);
        for (const table of realtimeTables) {
          channel.on('postgres_changes', {
            event: '*',
            schema: 'public',
            table,
            filter: `property_id=eq.${propertyId}`,
          }, () => {
            refreshTables([table], 'realtime');
          });
        }
        channel.subscribe((status) => handleRealtimeStatus(status));
      } catch (error) {
        console.warn('[refresh] realtime subscription failed; polling fallback active', error);
        realtimeConnected = false;
      }
    }
    timer = scheduleInterval(() => runDue(now()), 1_000);
    addEventListener('online', handleOnline);
    addVisibilityListener(handleVisibilityChange);
    emit();
  }

  function stop() {
    if (!started) return;
    started = false;
    if (timer !== null) cancelInterval(timer);
    timer = null;
    removeEventListener('online', handleOnline);
    removeVisibilityListener(handleVisibilityChange);
    if (channel && supabase && typeof supabase.removeChannel === 'function') {
      try { supabase.removeChannel(channel); } catch { /* ignore */ }
    } else if (channel?.unsubscribe) {
      try { channel.unsubscribe(); } catch { /* ignore */ }
    }
    channel = null;
  }

  function setActiveModule(module) {
    if (!module || module === activeModule) return activeModule;
    activeModule = module;
    // Make the newly opened module refresh promptly (e.g. navigating to KDS).
    lastRefreshByModule.set(module, 0);
    emit();
    return activeModule;
  }

  return {
    start,
    stop,
    setActiveModule,
    refreshModule,
    refreshTables,
    runDue,
    handleRealtimeStatus,
    getSnapshot: snapshot,
  };
}
