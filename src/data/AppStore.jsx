import React, { createContext, useContext, useState, useCallback, useRef, useEffect } from 'react';
import { TABLE_CARD } from '@/lib/posTables';
import { useAuth } from '@/lib/AuthContext';
import { posService } from '@/services/posService';
import { createKeyedQueue } from '@/lib/keyedQueue';
import { getUnsettledReceiptSettings } from '@/services/settingsService';
import { printOrderByCategory } from '@/services/printService';
import {
  PrinterStatus, PrintJobStatus, testConnection as psTestConnection,
  pairUsbDevice, pairBluetoothDevice, pairSerialDevice, forgetDevice,
  sendPrintJob, buildTestPageText,
} from '@/services/printerService';

const StoreContext = createContext(null);

// Active POS sessions are loaded from Supabase (public.pos_table_sessions);
// there are no seeded production sessions.
// Printers carry a `purposes` list (order / bill / receipt) and, when used as
// an order printer, a `center` (Kitchen / Bar / Dessert / All) for routing.
// `status` reflects a REAL connectivity result (see services/printerService)
// — it is never set to CONNECTED just because a config was saved.

let counter = 0;
const newId = (prefix) => `${prefix}-${Date.now()}-${counter++}`;

export function StoreProvider({ children }) {
  const { user } = useAuth();
  const propertyId = user?.property?.id;

  // Supabase is authoritative; localStorage remains only as a one-time import/backup.
  const zonesKey = propertyId ? `olitech_pos_floor:${propertyId}` : null;
  const [zones, setZones] = useState([]);
  const [zonesFor, setZonesFor] = useState(null);
  const [floorLoading, setFloorLoading] = useState(true);
  const [floorError, setFloorError] = useState('');
  const [floorDirty, setFloorDirty] = useState(false);
  // Shared active table sessions are consumed by the effects and callbacks below.
  const [sessions, setSessions] = useState({});
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const floorSaveTimer = useRef(null);
  const floorWriteQueue = useRef(Promise.resolve());
  const floorRefreshRef = useRef(null);
  const sessionsRefreshRef = useRef(null);
  const kitchenRefreshRef = useRef(null);
  const printersRefreshRef = useRef(null);

  useEffect(() => {
    let active = true;
    if (!propertyId) { setZones([]); setZonesFor(null); setFloorLoading(false); setFloorError(''); return undefined; }
    setFloorLoading(true); setFloorError(''); setFloorDirty(false); setZonesFor(null);
    const refreshFloor = async () => {
      if (!active) return;
      try {
        const remote = await posService.getFloorLayout(propertyId);
        const remoteZones = Array.isArray(remote?.zones) ? remote.zones : [];
        if (!active || !remoteZones.length) return;
        setZones(remoteZones); setZonesFor(propertyId); setFloorError('');
      } catch (error) {
        // Offline or transient failure: keep the current/cached floor layout.
        console.warn('[POS] floor layout refresh skipped', error);
      }
    };
    floorRefreshRef.current = refreshFloor;
    (async () => {
      try {
        const remote = await posService.getFloorLayout(propertyId);
        if (!active) return;
        const remoteZones = Array.isArray(remote?.zones) ? remote.zones : [];
        let legacy = [];
        try {
          const parsed = JSON.parse(localStorage.getItem(zonesKey) || 'null');
          if (Array.isArray(parsed)) legacy = parsed;
        } catch (error) {
          console.warn('[POS] legacy floor backup could not be read', error);
        }

        // An empty row can be left behind after an interrupted setup/import.
        // Prefer a valid local backup in that case instead of hiding existing tables.
        if (remoteZones.length) {
          setZones(remoteZones);
        } else if (legacy.length) {
          // Keep the local backup available without silently creating a shared row.
          // Only an explicit floor-plan edit should write through the RLS policy.
          setZones(legacy);
        } else {
          setZones(remoteZones);
        }
        setZonesFor(propertyId); setFloorError('');
      } catch (error) {
        console.error('[POS] shared floor configuration could not be loaded', error);
        if (active) setFloorError(error?.message || 'Floor configuration could not be loaded.');
      } finally { if (active) setFloorLoading(false); }
    })();
    const channel = posService.subscribeToFloorLayout(propertyId, { onChange: (remoteZones) => {
      if (active) { setZones(remoteZones); setZonesFor(propertyId); }
    } });
    return () => { active = false; floorRefreshRef.current = null; channel?.unsubscribe?.(); if (floorSaveTimer.current) clearTimeout(floorSaveTimer.current); };
  }, [propertyId]);

  useEffect(() => {
    if (!propertyId || zonesFor !== propertyId || floorLoading || !floorDirty) return undefined;
    if (floorSaveTimer.current) clearTimeout(floorSaveTimer.current);
    floorSaveTimer.current = setTimeout(() => {
      const snapshot = zones;
      try { localStorage.setItem(zonesKey, JSON.stringify(snapshot)); } catch { /* best-effort backup */ }
      floorWriteQueue.current = floorWriteQueue.current.catch(() => null)
        .then(() => posService.saveFloorLayout({ propertyId, zones: snapshot }))
        .then(() => { setFloorError(''); setFloorDirty(false); })
        .catch((error) => { console.error('[POS] shared floor configuration could not be saved', error); setFloorError(error?.message || 'Floor configuration could not be saved.'); });
    }, 400);
    return () => { if (floorSaveTimer.current) clearTimeout(floorSaveTimer.current); };
  }, [zones, zonesKey, zonesFor, propertyId, floorLoading, floorDirty]);
  useEffect(() => {
    let active = true;
    if (!propertyId) { setSessions({}); setSessionsLoading(false); return undefined; }
    setSessions({});
    setSessionsLoading(true);

    const hydrateSession = (row) => ({
      status: row.status,
      guests: Number(row.guests || 1),
      waiter: row.waiter || '',
      openedAt: row.opened_at ? new Date(row.opened_at).getTime() : Date.now(),
      kotSentAt: row.kot_sent_at ? new Date(row.kot_sent_at).getTime() : null,
      kotSentOrderLines: Array.isArray(row.kot_sent_order_lines) ? row.kot_sent_order_lines : [],
      vatSnapshot: row.vat_snapshot || null,
      total: 0,
      orderCount: Array.isArray(row.order_lines) ? row.order_lines.length : 0,
      tableNumber: row.table_number,
      zoneId: row.zone_id || null,
      orderNumber: row.order_number || null,
      orderLines: Array.isArray(row.order_lines) ? row.order_lines : [],
    });

    const applyServerRows = (rows) => {
      if (!active || !Array.isArray(rows)) return;
      setSessions((prev) => {
        const next = { ...prev };
        for (const row of rows) {
          if (!row?.table_key) continue;
          if (row.status === 'closed') { delete next[row.table_key]; continue; }
          const hydrated = hydrateSession(row);
          const existing = prev[row.table_key];
          // Keep local totals/counts on active sessions while refreshing server
          // order lines; local-only sessions missing from the snapshot stay.
          next[row.table_key] = existing
            ? { ...hydrated, total: existing.total ?? hydrated.total, orderCount: existing.orderCount ?? hydrated.orderCount }
            : hydrated;
        }
        return next;
      });
    };
    sessionsRefreshRef.current = async () => {
      try {
        const rows = await posService.listActiveSessions(propertyId);
        applyServerRows(rows || []);
      } catch (error) {
        console.warn('[POS] session refresh skipped', error);
      }
    };

    posService.listActiveSessions(propertyId).then((rows) => {
      if (!active) return;
      const next = {};
      for (const row of rows || []) {
        next[row.table_key] = hydrateSession(row);
      }
      setSessions(next);
    }).catch((error) => {
      console.error('[POS] failed to load persisted sessions', error);
    }).finally(() => {
      if (active) setSessionsLoading(false);
    });

    const channel = posService.subscribeToTableSessions?.(propertyId, {
      onChange: ({ eventType, row }) => {
        if (!active || !row?.table_key) return;
        setSessions((prev) => {
          const next = { ...prev };
          if (eventType === 'DELETE' || row.status === 'closed') {
            delete next[row.table_key];
          } else {
            next[row.table_key] = hydrateSession(row);
          }
          return next;
        });
      },
    });

    return () => {
      active = false;
      sessionsRefreshRef.current = null;
      if (channel) channel.unsubscribe?.();
    };
  }, [propertyId]);
  const [kitchenOrders, setKitchenOrders] = useState([]);
  const kitchenOrdersRef = useRef(kitchenOrders);
  kitchenOrdersRef.current = kitchenOrders;

  useEffect(() => {
    let active = true;
    if (!propertyId) { setKitchenOrders([]); return undefined; }

    const hydrate = async () => {
      try {
        const rows = await posService.listActiveKitchenOrders(propertyId);
        if (!active) return;
        setKitchenOrders((rows || []).map((row) => ({
          id: row.id,
          tableId: row.table_key || row.table_number,
          tableNumber: row.table_number,
          orderNumber: row.order_number,
          waiter: row.waiter || '',
          orderLines: Array.isArray(row.order_lines) ? row.order_lines : [],
          firedAt: row.fired_at ? new Date(row.fired_at).getTime() : Date.now(),
          status: row.status || 'new',
          printJobs: row.print_jobs || {},
        })));
      } catch (error) {
        console.error('[KDS] failed to load persisted kitchen orders', error);
        if (active) setKitchenOrders([]);
      }
    };

    kitchenRefreshRef.current = hydrate;
    hydrate();
    const channel = posService.subscribeToKitchenOrders?.(propertyId, {
      onChange: ({ eventType, row }) => {
        if (!active || !row?.id) return;
        setKitchenOrders((prev) => {
          const next = [...prev];
          const mapped = {
            id: row.id,
            tableId: row.table_key || row.table_number,
            tableNumber: row.table_number,
            orderNumber: row.order_number,
            waiter: row.waiter || '',
            orderLines: Array.isArray(row.order_lines) ? row.order_lines : [],
            firedAt: row.fired_at ? new Date(row.fired_at).getTime() : Date.now(),
            status: row.status || 'new',
            printJobs: row.print_jobs || {},
          };
          const index = next.findIndex((item) => item.id === row.id);
          if (eventType === 'DELETE' || row.status === 'served') {
            if (index >= 0) next.splice(index, 1);
          } else if (index >= 0) {
            next[index] = mapped;
          } else {
            next.push(mapped);
          }
          return next.sort((a, b) => Number(a.firedAt || 0) - Number(b.firedAt || 0));
        });
      },
    });
    return () => {
      active = false;
      kitchenRefreshRef.current = null;
      channel?.unsubscribe?.();
    };
  }, [propertyId]);
  const [printers, setPrinters] = useState([]);

  useEffect(() => {
    let active = true;
    if (!propertyId) { setPrinters([]); return undefined; }
    const hydratePrinters = (rows) => {
      if (!active || !Array.isArray(rows)) return;
      setPrinters((prev) => {
        const prevById = new Map(prev.map((printer) => [printer.id, printer]));
        return rows.map((row) => {
          const id = row.client_key;
          const existing = prevById.get(id);
          return {
            ...(existing || { id, propertyId, status: PrinterStatus.NOT_CONFIGURED, lastChecked: null, lastError: null }),
            id,
            propertyId,
            name: row.name,
            connectionType: row.connection_type,
            host: row.host || '',
            port: row.port || '',
            agentUrl: row.agent_url || '',
            baudRate: Number(row.baud_rate) || 9600,
            purposes: Array.isArray(row.purposes) ? row.purposes : ['receipt'],
            center: row.center || '',
          };
        });
      });
    };
    const loadPrinters = () => posService.listPrinters(propertyId).then(hydratePrinters);
    printersRefreshRef.current = () => loadPrinters().catch((error) => console.warn('[POS] printer refresh skipped', error));
    loadPrinters().catch((error) => {
      console.error('[POS] failed to load persisted printer configuration', error);
      if (active) setPrinters([]);
    });
    return () => { active = false; printersRefreshRef.current = null; };
  }, [propertyId]);

  // Automatic module refresh event from the offline runtime (Realtime events,
  // polling fallback, reconnect, visibility). Refresh paths merge into existing
  // state so active sessions/forms are preserved.
  useEffect(() => {
    if (typeof window === 'undefined' || !propertyId) return undefined;
    const onRefresh = (event) => {
      const module = event?.detail?.module;
      if (['pos', 'dashboard'].includes(module)) {
        floorRefreshRef.current?.();
        sessionsRefreshRef.current?.();
      }
      if (['kds', 'dashboard'].includes(module)) kitchenRefreshRef.current?.();
      if (['printers', 'dashboard'].includes(module)) printersRefreshRef.current?.();
    };
    window.addEventListener('olitechs:refresh-module', onRefresh);
    return () => window.removeEventListener('olitechs:refresh-module', onRefresh);
  }, [propertyId]);
  // Async connectivity/print calls span multiple ticks, so callbacks read
  // through refs (kept in sync below) instead of capturing stale state.
  const printersRef = useRef(printers);
  printersRef.current = printers;

  // KOT sent-item snapshots are full-column updates per table. Serialise them so
  // a slow earlier write can never overwrite a newer snapshot written after it.
  const kotSnapshotQueueRef = useRef(null);
  if (!kotSnapshotQueueRef.current) kotSnapshotQueueRef.current = createKeyedQueue();

  const getSession = useCallback((id) => sessions[id] || null, [sessions]);

  const persistSession = useCallback((id, session) => {
    if (!propertyId || !session) return Promise.resolve(null);
    return posService.saveSession({
      propertyId,
      tableKey: id,
      tableNumber: session.tableNumber || id,
      zoneId: session.zoneId || null,
      status: session.status || 'occupied',
      guests: session.guests || 1,
      waiter: session.waiter || null,
      orderNumber: session.orderNumber || null,
      orderLines: session.orderLines || [],
    }).catch((error) => {
      console.error('[POS] failed to persist table session', error);
      return null;
    });
  }, [propertyId]);

  const openTable = useCallback((id, { guests, waiter, tableNumber, zoneId, orderNumber = null }) => {
    const next = { status: 'occupied', guests: Number(guests) || 1, waiter: waiter || '', openedAt: Date.now(), total: 0, orderCount: 0, tableNumber: String(tableNumber ?? ''), zoneId: zoneId || null, orderNumber, orderLines: [], vatSnapshot: null };
    setSessions((prev) => ({ ...prev, [id]: next }));
    persistSession(id, next).then(async (row) => {
      const serverOpenedAt = row?.opened_at ? new Date(row.opened_at).getTime() : null;
      if (Number.isFinite(serverOpenedAt) && serverOpenedAt > 0) {
        setSessions((prev) => prev[id] ? {
          ...prev,
          [id]: { ...prev[id], openedAt: serverOpenedAt },
        } : prev);
      }
      // Freeze the property's VAT treatment when this table session starts so
      // later setting changes cannot alter an existing order's unsettled bill.
      if (propertyId) {
        try {
          const settings = await getUnsettledReceiptSettings(propertyId);
          const vatSnapshot = {
            enabled: settings.unsettled_receipt_show_vat === true,
            rate: Number(settings.unsettled_receipt_vat_rate ?? 16),
            mode: settings.unsettled_receipt_vat_mode === 'inclusive' ? 'inclusive' : 'exclusive',
            discountId: null,
            currency: 'KES',
          };
          await posService.saveVatSnapshot({ propertyId, tableKey: id, snapshot: vatSnapshot });
          setSessions((prev) => prev[id] ? { ...prev, [id]: { ...prev[id], vatSnapshot } } : prev);
        } catch (error) {
          console.error('[POS] could not snapshot VAT settings when opening table', error);
        }
      }
    }).catch((error) => console.error('[POS] failed to persist opened table session', error));
  }, [persistSession, propertyId]);

  const updateSessionTotals = useCallback((id, { total = 0, orderCount = 0 } = {}) => {
    setSessions((prev) => {
      const next = prev[id] ? { ...prev, [id]: { ...prev[id], total: Number(total) || 0, orderCount: Number(orderCount) || 0 } } : prev;
      if (next[id]) persistSession(id, next[id]);
      return next;
    });
  }, [persistSession]);

  const setSessionOrderLines = useCallback((id, orderLines, orderNumber = null) => {
    setSessions((prev) => {
      if (!prev[id]) return prev;
      const next = { ...prev, [id]: { ...prev[id], orderLines: Array.isArray(orderLines) ? orderLines : [], orderCount: Array.isArray(orderLines) ? orderLines.length : 0, orderNumber: orderNumber || prev[id].orderNumber || null } };
      persistSession(id, next[id]);
      return next;
    });
  }, [persistSession]);

  const setKotSentOrderLines = useCallback((id, orderLines, { markSent = false } = {}) => {
    const snapshot = Array.isArray(orderLines) ? orderLines : [];
    setSessions((prev) => prev[id]
      ? { ...prev, [id]: { ...prev[id], kotSentOrderLines: snapshot, ...(markSent ? { kotSentAt: Date.now() } : {}) } }
      : prev);
    if (!propertyId) return Promise.resolve(null);
    // markKotSent / saveKotSentSnapshot replace the whole snapshot column for the
    // table, so they must reach the database in the order they were requested.
    return kotSnapshotQueueRef.current(id, () => (
      markSent
        ? posService.markKotSent({ propertyId, tableKey: id, orderLines: snapshot })
        : posService.saveKotSentSnapshot({ propertyId, tableKey: id, orderLines: snapshot })
    ));
  }, [propertyId]);

  const setUnsettled = useCallback((id) => {
    setSessions((prev) => {
      if (!prev[id]) return prev;
      const next = { ...prev, [id]: { ...prev[id], status: 'unsettled' } };
      persistSession(id, next[id]);
      return next;
    });
  }, [persistSession]);

  const closeTable = useCallback((id) => {
    setSessions((prev) => {
      const session = prev[id];
      if (session && propertyId) {
        posService.closeSession({ propertyId, tableKey: id, orderLines: session.orderLines || [] })
          .catch((error) => console.error('[POS] failed to close table session', error));
      }
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
  }, [propertyId]);

  // Local-only session removal for flows where the database session was already
  // closed by an atomic RPC (table move/join). Re-closing through the service
  // would write a second closed row from stale client state.
  const closeTableLocal = useCallback((id) => {
    setSessions((prev) => {
      if (!prev[id]) return prev;
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
  }, []);

  // Adopt a server-returned session row (snake_case) into local state without
  // writing back. Used after atomic RPCs (move/merge) whose result is the
  // source of truth; without this, a table with no local session stayed absent
  // from the floor and a later touch could overwrite the server order lines.
  const applyServerSession = useCallback((id, row) => {
    if (!row || !row.table_key) return;
    setSessions((prev) => ({
      ...prev,
      [id]: {
        status: row.status,
        guests: Number(row.guests || 1),
        waiter: row.waiter || '',
        openedAt: row.opened_at ? new Date(row.opened_at).getTime() : Date.now(),
        kotSentAt: row.kot_sent_at ? new Date(row.kot_sent_at).getTime() : null,
        kotSentOrderLines: Array.isArray(row.kot_sent_order_lines) ? row.kot_sent_order_lines : [],
        vatSnapshot: row.vat_snapshot || null,
        total: 0,
        orderCount: Array.isArray(row.order_lines) ? row.order_lines.length : 0,
        tableNumber: row.table_number,
        zoneId: row.zone_id || null,
        orderNumber: row.order_number || null,
        orderLines: Array.isArray(row.order_lines) ? row.order_lines : [],
      },
    }));
  }, []);

  // Stable keys are preserved because live sessions and KOTs reference them.
  const addZone = useCallback((name) => {
    const clean = String(name || '').trim(); if (!clean) return false;
    setFloorDirty(true); setZones((prev) => [...prev, { id: newId('z'), name: clean, tables: [] }]); return true;
  }, []);
  const renameZone = useCallback((zoneId, name) => {
    const clean = String(name || '').trim(); if (!clean) return false;
    setFloorDirty(true); setZones((prev) => prev.map((z) => z.id === zoneId ? { ...z, name: clean } : z)); return true;
  }, []);
  const removeZone = useCallback((zoneId) => {
    const zone = zones.find((z) => z.id === zoneId);
    if (!zone || zone.tables.some((t) => sessions[t.id] && sessions[t.id].status !== 'closed')) return false;
    setFloorDirty(true); setZones((prev) => prev.filter((z) => z.id !== zoneId)); return true;
  }, [zones, sessions]);
  const addTable = useCallback((zoneId, options = {}) => {
    const zone = zones.find((z) => z.id === zoneId); if (!zone) return false;
    const next = zone.tables.reduce((m, t) => Math.max(m, Number(t.number) || 0), 0) + 1;
    const number = String(options.number ?? next).trim();
    const seats = Math.max(1, Math.min(50, Number(options.seats) || 4));
    if (!number || zone.tables.some((t) => String(t.number) === number)) return false;
    const col = zone.tables.length % 5, row = Math.floor(zone.tables.length / 5);
    const table = { id: newId(zoneId), number, seats, x: TABLE_CARD.pad + col * TABLE_CARD.stepX, y: TABLE_CARD.pad + row * TABLE_CARD.stepY, w: TABLE_CARD.w, h: TABLE_CARD.h };
    setFloorDirty(true); setZones((prev) => prev.map((z) => z.id === zoneId ? { ...z, tables: [...z.tables, table] } : z)); return table.id;
  }, [zones]);
  const removeTable = useCallback((zoneId, tableId) => {
    if (sessions[tableId] && sessions[tableId].status !== 'closed') return false;
    setFloorDirty(true); setZones((prev) => prev.map((z) => z.id === zoneId ? { ...z, tables: z.tables.filter((t) => t.id !== tableId) } : z)); return true;
  }, [sessions]);
  const updateTable = useCallback((zoneId, tableId, patch) => {
    const zone = zones.find((z) => z.id === zoneId), current = zone?.tables.find((t) => t.id === tableId);
    if (!current) return false;
    const number = patch.number === undefined ? current.number : String(patch.number).trim();
    const seats = patch.seats === undefined ? current.seats : Math.max(1, Math.min(50, Number(patch.seats) || 1));
    if (sessions[tableId] && sessions[tableId].status !== 'closed' && String(number) !== String(current.number)) return false;
    if (!String(number).trim() || zone.tables.some((t) => t.id !== tableId && String(t.number) === String(number))) return false;
    setFloorDirty(true); setZones((prev) => prev.map((z) => z.id === zoneId ? { ...z, tables: z.tables.map((t) => t.id === tableId ? { ...t, ...patch, number, seats } : t) } : z)); return true;
  }, [zones, sessions]);
  const moveTable = useCallback((zoneId, tableId, x, y) => {
    setFloorDirty(true); setZones((prev) => prev.map((z) => z.id === zoneId ? { ...z, tables: z.tables.map((t) => t.id === tableId ? { ...t, x: Math.round(x), y: Math.round(y) } : t) } : z));
  }, []);
  // Staff ops (Staff admin) — read-only here. Staff records, roles and PINs are
  // owned by Supabase (`public.staff`) and managed on the Users & Roles screen.

  // Printer ops (Settings > Printers) — see services/printerService for the
  // actual connectivity/printing logic. This layer only owns state.
  const persistPrinter = useCallback((printer) => {
    if (!propertyId || !printer) return;
    posService.savePrinter({
      propertyId,
      clientKey: printer.id,
      name: printer.name,
      connectionType: printer.connectionType,
      host: printer.host,
      port: printer.port,
      agentUrl: printer.agentUrl,
      purposes: printer.purposes,
      center: printer.center,
      baudRate: Number(printer.baudRate) || 9600,
    }).catch((error) => console.error('[POS] failed to persist printer configuration', error));
  }, [propertyId]);

  const addPrinter = useCallback((partial) => {
    const id = newId('p');
    const printer = {
      id,
      name: partial.name || 'New Printer',
      connectionType: partial.connectionType || 'network',
      host: partial.host || '',
      port: partial.port || '',
      agentUrl: partial.agentUrl || '',
      baudRate: Number(partial.baudRate) || 9600,
      status: PrinterStatus.NOT_CONFIGURED,
      lastChecked: null,
      lastError: null,
      purposes: partial.purposes || ['receipt'],
      center: partial.center || '',
    };
    setPrinters((prev) => [...prev, printer]);
    persistPrinter(printer);
    return id;
  }, [persistPrinter]);

  const updatePrinter = useCallback((id, patch) => {
    setPrinters((prev) => {
      const next = prev.map((p) => (p.id === id ? {
        ...p, ...patch,
        // Editing connection settings invalidates any prior verified status —
        // saving a config must never be conflated with "connected".
        status: ('host' in patch || 'port' in patch || 'connectionType' in patch || 'agentUrl' in patch || 'baudRate' in patch) ? PrinterStatus.NOT_CONFIGURED : p.status,
      } : p));
      const changed = next.find((p) => p.id === id);
      if (changed) persistPrinter(changed);
      return next;
    });
  }, [persistPrinter]);

  const removePrinter = useCallback((id) => {
    forgetDevice(id);
    if (propertyId) posService.deletePrinter({ propertyId, clientKey: id }).catch((error) => console.error('[POS] failed to delete printer configuration', error));
    setPrinters((prev) => prev.filter((p) => p.id !== id));
  }, [propertyId]);

  const togglePurpose = useCallback((id, purpose) => {
    setPrinters((prev) => {
      const next = prev.map((p) => {
        if (p.id !== id) return p;
        const has = p.purposes.includes(purpose);
        const purposes = has ? p.purposes.filter((x) => x !== purpose) : [...p.purposes, purpose];
        return { ...p, purposes, center: purpose === 'order' && !has ? (p.center || 'All') : p.center };
      });
      const changed = next.find((p) => p.id === id);
      if (changed) persistPrinter(changed);
      return next;
    });
  }, [persistPrinter]);

  // Real connectivity test — sets CONNECTING immediately, then the genuine
  // result (see printerService: network needs a print agent, USB/Bluetooth
  // use real browser device APIs, system is always available).
  const testPrinterConnection = useCallback(async (id) => {
    setPrinters((prev) => prev.map((p) => (p.id === id ? { ...p, status: PrinterStatus.CONNECTING, lastError: null } : p)));
    const printer = printersRef.current.find((p) => p.id === id);
    if (!printer) return null;
    const result = await psTestConnection(printer);
    setPrinters((prev) => prev.map((p) => (p.id === id ? {
      ...p, status: result.status, lastChecked: result.checkedAt, lastError: result.friendlyError || null,
    } : p)));
    return result;
  }, []);

  // Pairing is a real, user-gesture-triggered permission prompt (WebUSB /
  // Web Bluetooth). It does not by itself guarantee CONNECTED — we
  // immediately follow up with a real test.
  const connectPrinter = useCallback(async (id) => {
    const printer = printersRef.current.find((p) => p.id === id);
    if (!printer) return null;
    setPrinters((prev) => prev.map((p) => (p.id === id ? { ...p, status: PrinterStatus.CONNECTING, lastError: null } : p)));
    const pair = printer.connectionType === 'usb'
      ? pairUsbDevice
      : printer.connectionType === 'bluetooth'
        ? pairBluetoothDevice
        : printer.connectionType === 'serial'
          ? pairSerialDevice
          : null;
    if (pair) {
      const result = await pair(printer);
      if (!result.ok) {
        setPrinters((prev) => prev.map((p) => (p.id === id ? { ...p, status: PrinterStatus.FAILED, lastError: result.friendlyError } : p)));
        return result;
      }
    }
    return testPrinterConnection(id);
  }, [testPrinterConnection]);

  const disconnectPrinter = useCallback((id) => {
    forgetDevice(id);
    setPrinters((prev) => prev.map((p) => (p.id === id ? { ...p, status: PrinterStatus.DISCONNECTED, lastError: null } : p)));
  }, []);

  const testPrint = useCallback(async (id) => {
    const printer = printersRef.current.find((p) => p.id === id);
    if (!printer) return { ok: false, friendlyError: 'Printer not found.' };
    return sendPrintJob(printer, buildTestPageText(printer), { title: `Test — ${printer.name}` });
  }, []);

  // Routing helpers — "connected" now means a REAL verified status, not a toggle.
  const isPrinterReady = (p) => p.status === PrinterStatus.CONNECTED;
  const receiptPrinter = useCallback(() => printers.find((p) => p.purposes.includes('receipt') && isPrinterReady(p)) || null, [printers]);
  const receiptPrinterName = useCallback(() => (receiptPrinter() || {}).name || null, [receiptPrinter]);
  const billPrinter = useCallback(() => printers.find((p) => p.purposes.includes('bill') && isPrinterReady(p)) || null, [printers]);
  const billPrinterName = useCallback(() => (billPrinter() || {}).name || null, [billPrinter]);
  const printBill = useCallback(async ({ text, tableNumber } = {}) => {
    const printer = billPrinter();
    if (!printer) return { ok: false, friendlyError: 'No bill printer is connected.' };
    return sendPrintJob(printer, text || '', { title: `Bill — Table ${tableNumber ?? ''}` });
  }, [billPrinter]);
  const orderPrinters = useCallback(() => printers.filter((p) => p.purposes.includes('order') && isPrinterReady(p)), [printers]);
  const orderPrinterForCenter = useCallback(
    (center) => printers.find((p) => p.purposes.includes('order') && isPrinterReady(p) && (!p.center || p.center === 'All' || p.center === center)) || null,
    [printers]
  );

  // --- Sale receipts: payment success is recorded independently of print
  // outcome, so a printer failure can NEVER duplicate/cancel/lose a sale. ---
  const [saleReceipts, setSaleReceipts] = useState([]);
  const saleReceiptsRef = useRef(saleReceipts);
  saleReceiptsRef.current = saleReceipts;

  const completeSale = useCallback(async ({ table, orderLines, total, method, receiptText, skipPrint = false }) => {
    const id = newId('sale');
    const printer = receiptPrinter();
    const record = {
      id, tableId: table.id, tableNumber: table.number, total, method,
      orderLines, createdAt: Date.now(),
      printerId: printer?.id || null, printerName: printer?.name || null,
      printStatus: printer ? PrintJobStatus.PRINTING : PrintJobStatus.FAILED,
      printError: printer ? null : 'No receipt printer is connected.',
    };
    setSaleReceipts((prev) => [record, ...prev]);
    if (skipPrint) {
      setSaleReceipts((prev) => prev.map((r) => (r.id === id ? { ...r, printStatus: 'skipped', printError: null } : r)));
      return { id, printStatus: 'skipped', printError: null };
    }
    if (printer) {
      try {
        const result = await sendPrintJob(printer, receiptText, { title: `Receipt — Table ${table.number}` });
        setSaleReceipts((prev) => prev.map((r) => (r.id === id ? {
          ...r, printStatus: result.ok ? PrintJobStatus.PRINTED : PrintJobStatus.FAILED, printError: result.ok ? null : result.friendlyError,
        } : r)));
        return { id, printStatus: result.ok ? PrintJobStatus.PRINTED : PrintJobStatus.FAILED, printError: result.ok ? null : result.friendlyError };
      } catch (error) {
        // Printing is a secondary side effect. The PMS sale has already been
        // recorded by BillPayment before completeSale is called, so a printer
        // adapter exception must be reported as a print failure rather than
        // bubbling up and making the UI treat the paid sale as unsuccessful.
        const printError = error?.friendlyError || error?.message || 'Receipt printer failed.';
        setSaleReceipts((prev) => prev.map((r) => (r.id === id ? {
          ...r, printStatus: PrintJobStatus.FAILED, printError,
        } : r)));
        return { id, printStatus: PrintJobStatus.FAILED, printError };
      }
    }
    return { id, printStatus: record.printStatus, printError: record.printError };
  }, [receiptPrinter]);

  // Retries ONLY the print job — the sale itself was already recorded and is
  // never resubmitted, so retrying can't duplicate a charge.
  const retryReceiptPrint = useCallback(async (saleId, receiptText) => {
    const sale = saleReceiptsRef.current.find((s) => s.id === saleId);
    if (!sale) return { ok: false, friendlyError: 'Receipt not found.' };
    setSaleReceipts((prev) => prev.map((r) => (r.id === saleId ? { ...r, printStatus: PrintJobStatus.RETRYING } : r)));
    const printer = receiptPrinter();
    if (!printer) {
      setSaleReceipts((prev) => prev.map((r) => (r.id === saleId ? { ...r, printStatus: PrintJobStatus.FAILED, printError: 'No receipt printer is connected.' } : r)));
      return { ok: false, friendlyError: 'No receipt printer is connected.' };
    }
    const result = await sendPrintJob(printer, receiptText, { title: `Receipt — Table ${sale.tableNumber}` });
    setSaleReceipts((prev) => prev.map((r) => (r.id === saleId ? {
      ...r, printerId: printer.id, printerName: printer.name,
      printStatus: result.ok ? PrintJobStatus.PRINTED : PrintJobStatus.FAILED, printError: result.ok ? null : result.friendlyError,
    } : r)));
    return result;
  }, [receiptPrinter]);

  // --- Kitchen orders: firing is persisted before printer work so a KDS
  // terminal can recover the order even when a printer is offline. ---
  const persistKitchenOrder = useCallback((order) => {
    if (!propertyId || !order?.id || String(order.id).startsWith('korder-')) return;
    posService.updateKitchenOrder({
      propertyId,
      orderId: order.id,
      status: order.status || 'new',
      printJobs: order.printJobs || {},
    }).catch((error) => console.error('[KDS] failed to persist kitchen order update', error));
  }, [propertyId]);

  const fireKitchenOrder = useCallback(async ({ table, orderLines, orderNumber, buildTicketText, printTickets = true }) => {
    const centers = [...new Set(orderLines.map((l) => l.center).filter(Boolean))];
    const printJobs = {};
    for (const center of centers) printJobs[center] = { status: PrintJobStatus.PENDING, printerId: null, printerName: null, error: null };

    const draft = {
      id: newId('korder'),
      tableId: table.id,
      tableNumber: table.number,
      orderNumber,
      waiter: storeStaffName(table),
      orderLines,
      firedAt: Date.now(),
      status: 'new',
      printJobs,
    };

    let record = draft;
    if (propertyId) {
      try {
        const saved = await posService.createKitchenOrder({
          propertyId,
          tableKey: table.id,
          tableNumber: table.number,
          orderNumber,
          waiter: draft.waiter,
          orderLines,
          printJobs,
        });
        if (saved?.id) record = { ...draft, id: saved.id, firedAt: saved.fired_at ? new Date(saved.fired_at).getTime() : draft.firedAt };
      } catch (error) {
        // Keep the POS usable if the new KDS migration has not reached the
        // connected Supabase project yet. Once 0036 is applied, the server row
        // becomes the source of truth and is shared across terminals.
        console.error('[KDS] failed to persist fired order', error);
      }
    }

    setKitchenOrders((prev) => [record, ...prev]);

    const updateLocal = (patch) => {
      setKitchenOrders((prev) => {
        const next = prev.map((o) => (o.id === record.id ? { ...o, ...patch } : o));
        const changed = next.find((o) => o.id === record.id);
        if (changed) persistKitchenOrder(changed);
        return next;
      });
    };

    if (!printTickets) return { id: record.id, failedCenters: [] };

    const routed = await printOrderByCategory({
      propertyId, table: table.number, tableNumber: table.number, orderNumber, checkNo: orderNumber,
      waiter: draft.waiter, createdAt: new Date().toISOString(), items: orderLines,
    });
    const resultsByArea = {
      food_orders: routed.results?.filter((r) => r.assignmentType === 'food_orders') || [],
      drinks_orders: routed.results?.filter((r) => r.assignmentType === 'drinks_orders') || [],
    };
    const nextPrintJobs = { ...record.printJobs };
    for (const center of centers) {
      const isBar = String(center).toLowerCase().includes('bar') || orderLines.some((l) => l.center === center && ['drink','drinks','bibite'].includes(String(l.category || '').toLowerCase()));
      const assignmentType = isBar ? 'drinks_orders' : 'food_orders';
      // Department routing prints one ticket per centre, so match the centre
      // first; with no department configured this falls back to the old route.
      const result = routed.results?.find((r) => String(r.department || '').toLowerCase() === String(center).toLowerCase())
        || resultsByArea[assignmentType]?.[0];
      nextPrintJobs[center] = {
        status: result?.ok ? PrintJobStatus.PRINTED : PrintJobStatus.FAILED,
        printerId: result?.printerId || null, printerName: result?.printerName || null,
        error: result?.friendlyError || (result ? null : 'No printer assigned to ' + assignmentType + '.'),
        jobId: result?.jobId || null,
      };
    }
    const finalRecord = { ...record, printJobs: nextPrintJobs };
    setKitchenOrders((prev) => prev.map((o) => (o.id === record.id ? finalRecord : o)));
    persistKitchenOrder(finalRecord);
    const failedCenters = Object.entries(finalRecord.printJobs || {}).filter(([, j]) => j.status === PrintJobStatus.FAILED).map(([c]) => c);
    return { id: record.id, failedCenters };
  }, [orderPrinterForCenter, persistKitchenOrder, propertyId]);

  const storeStaffName = (table) => {
    const session = sessions[table.id];
    return session?.waiter || '';
  };

  const updateKitchenOrderStatus = useCallback(async (orderId, status) => {
    const current = kitchenOrdersRef.current.find((o) => o.id === orderId);
    if (!current) return null;
    const previousStatus = current.status;

    setKitchenOrders((prev) => prev.map((o) => (
      o.id === orderId ? { ...o, status } : o
    )));

    if (propertyId && !String(orderId).startsWith('korder-')) {
      try {
        const saved = await posService.updateKitchenOrder({
          propertyId,
          orderId,
          status,
          printJobs: current.printJobs || {},
        });

        if (saved) {
          setKitchenOrders((prev) => prev.map((o) => (
            o.id === orderId
              ? {
                  ...o,
                  status: saved.status || status,
                  servedAt: saved.served_at
                    ? new Date(saved.served_at).getTime()
                    : o.servedAt,
                }
              : o
          )));
        }
        return saved;
      } catch (error) {
        setKitchenOrders((prev) => prev.map((o) => (
          o.id === orderId ? { ...o, status: previousStatus } : o
        )));
        throw error;
      }
    }

    return { ...current, status };
  }, [propertyId]);

  // Retries ONLY the kitchen ticket for one center — never re-fires the order.
  const retryKitchenPrint = useCallback(async (orderId, center, buildTicketText) => {
    const order = kitchenOrdersRef.current.find((o) => o.id === orderId);
    if (!order) return { ok: false, friendlyError: 'Order not found.' };
    const retryJobs = { ...order.printJobs, [center]: { ...order.printJobs[center], status: PrintJobStatus.RETRYING } };
    setKitchenOrders((prev) => prev.map((o) => (o.id === orderId ? { ...o, printJobs: retryJobs } : o)));
    const printer = orderPrinterForCenter(center);
    if (!printer) {
      const error = `No order printer configured for ${center}.`;
      const failedJobs = { ...retryJobs, [center]: { status: PrintJobStatus.FAILED, printerId: null, printerName: null, error } };
      const nextOrder = { ...order, printJobs: failedJobs };
      setKitchenOrders((prev) => prev.map((o) => (o.id === orderId ? nextOrder : o)));
      persistKitchenOrder(nextOrder);
      return { ok: false, friendlyError: error };
    }
    const text = buildTicketText(center, order.orderLines.filter((l) => l.center === center));
    const result = await sendPrintJob(printer, text, { title: `Kitchen Ticket — ${center}`, thermal: true });
    const finalJobs = { ...order.printJobs, [center]: { status: result.ok ? PrintJobStatus.PRINTED : PrintJobStatus.FAILED, printerId: printer.id, printerName: printer.name, error: result.ok ? null : result.friendlyError } };
    const nextOrder = { ...order, printJobs: finalJobs };
    setKitchenOrders((prev) => prev.map((o) => (o.id === orderId ? nextOrder : o)));
    persistKitchenOrder(nextOrder);
    return result;
  }, [orderPrinterForCenter, persistKitchenOrder]);

  const value = {
    zones, floorLoading, floorError, sessions, sessionsLoading, printers, saleReceipts, kitchenOrders,
    getSession, openTable, updateSessionTotals, setSessionOrderLines, setKotSentOrderLines, setUnsettled, closeTable,
    closeTableLocal, applyServerSession,
    addZone, renameZone, removeZone, addTable, removeTable, updateTable, moveTable,
    addPrinter, updatePrinter, removePrinter, togglePurpose,
    testPrinterConnection, connectPrinter, disconnectPrinter, testPrint,
    orderPrinters, orderPrinterForCenter, billPrinter, billPrinterName, printBill, receiptPrinter, receiptPrinterName,
    completeSale, retryReceiptPrint, fireKitchenOrder, retryKitchenPrint, updateKitchenOrderStatus,
  };

  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

// Null-safe hook: degrades to an inert fallback if ever called without a provider.
const FALLBACK = {
  zones: [], floorLoading: false, floorError: '', sessions: {}, sessionsLoading: false, printers: [], saleReceipts: [], kitchenOrders: [],
  getSession: () => null, openTable: () => {}, updateSessionTotals: () => {}, setSessionOrderLines: () => {}, setKotSentOrderLines: () => Promise.resolve(null), setUnsettled: () => {}, closeTable: () => {},
  closeTableLocal: () => {}, applyServerSession: () => {},
  addZone: () => {}, renameZone: () => {}, removeZone: () => {}, addTable: () => {}, removeTable: () => {}, updateTable: () => {}, moveTable: () => {},
  addPrinter: () => {}, updatePrinter: () => {}, removePrinter: () => {}, togglePurpose: () => {},
  testPrinterConnection: async () => null, connectPrinter: async () => null, disconnectPrinter: () => {}, testPrint: async () => ({ ok: false, friendlyError: 'No provider' }),
  orderPrinters: () => [], orderPrinterForCenter: () => null, billPrinter: () => null, billPrinterName: () => null, printBill: async () => ({ ok: false, friendlyError: 'No provider' }), receiptPrinter: () => null, receiptPrinterName: () => null,
  completeSale: async () => ({ id: null, printStatus: 'failed', printError: 'No provider' }),
  retryReceiptPrint: async () => ({ ok: false, friendlyError: 'No provider' }),
  fireKitchenOrder: async () => ({ id: null, failedCenters: [] }),
  retryKitchenPrint: async () => ({ ok: false, friendlyError: 'No provider' }),
  updateKitchenOrderStatus: () => {},
};

export const useStore = () => useContext(StoreContext) || FALLBACK;