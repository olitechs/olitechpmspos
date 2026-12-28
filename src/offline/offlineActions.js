// Explicit offline workflow helpers. Every helper validates the operation
// against the catalog and records payloads in the property+user scoped outbox.
// Drafts never masquerade as completed financial transactions.

import { getOperationDefinition, OPERATION_POLICIES } from './operationCatalog.js';

export const POS_MENU_CACHE_BUCKET = 'pos-menu';
export const POS_MENU_CACHE_KEY = 'catalogue';

// The POS menu snapshot is a display-only view of the last successful online
// load. It is scoped to the signed-in user + property and labelled with its
// synchronization time wherever it is shown.
export async function cachePosMenuSnapshot({
  cache,
  scopeId,
  rows = [],
  categories = [],
  availability = [],
  now = () => Date.now(),
} = {}) {
  if (!cache) throw new Error('POS menu cache requires a cache repository.');
  if (!scopeId) throw new Error('POS menu cache requires an authenticated scope.');
  const at = now();
  const snapshot = {
    rows: Array.isArray(rows) ? rows : [],
    categories: Array.isArray(categories) ? categories : [],
    availability: Array.isArray(availability) ? availability : [],
    permittedCache: true,
  };
  await cache.set(scopeId, POS_MENU_CACHE_BUCKET, POS_MENU_CACHE_KEY, snapshot, { syncedAt: at });
  return {
    syncedAt: new Date(at).toISOString(),
    productCount: snapshot.rows.length,
    categoryCount: snapshot.categories.length,
  };
}

export async function readCachedPosMenu({ cache, scopeId } = {}) {
  if (!cache || !scopeId) return null;
  const record = await cache.get(scopeId, POS_MENU_CACHE_BUCKET, POS_MENU_CACHE_KEY);
  if (!record || record.scopeId !== scopeId || !record.data) return null;
  const data = record.data;
  return {
    rows: Array.isArray(data.rows) ? data.rows : [],
    categories: Array.isArray(data.categories) ? data.categories : [],
    availability: Array.isArray(data.availability) ? data.availability : [],
    syncedAt: record.syncedAt || null,
    cacheOnly: true,
    authority: 'display-only',
  };
}

export function buildOfflineScopeContext({ user, scopeId, outbox, cache, now = () => Date.now() } = {}) {
  if (!scopeId) throw new Error('An authenticated property scope is required.');
  const propertyId = user?.property?.id || null;

  async function enqueue(operationType, payload = {}, metadata = {}) {
    const def = getOperationDefinition(operationType);
    if (!def) throw new Error(`Unknown offline operation: ${operationType}`);
    const record = await outbox.addOperation(scopeId, {
      module: def.module,
      operationType,
      payload: { ...payload, propertyId: payload.propertyId || propertyId },
      metadata: { ...metadata, source: metadata.source || 'offline-workflow' },
    });
    return record;
  }

  return {
    enqueue,
    // POS: an order/table draft may be captured offline; completing the sale
    // or taking payment is an online-authoritative action.
    queuePosOrderDraft(order) { return enqueue('pos.order.draft', { order, draft: true, status: 'draft_awaiting_online_completion' }); },
    queuePosTableSessionDraft(session) { return enqueue('pos.table.session.draft', { session, draft: true, status: 'draft' }); },
    queueKdsStatus({ orderId, ticketId, stationId, status, updatedAt }) {
      return enqueue('pos.kds.status', { orderId, ticketId, stationId, status, updatedAt: updatedAt || new Date(now()).toISOString() });
    },
    // Payment intent is queued for verification only; it is never reported paid.
    queuePaymentIntent(payment) {
      return enqueue('pos.payment.intent', { ...payment, paymentStatus: 'unverified', requiresServerConfirmation: true });
    },
    queueHousekeepingRoomStatus({ roomId, status, notes = '', updatedAt }) {
      return enqueue('housekeeping.room.status', { roomId, status, notes, updatedAt: updatedAt || new Date(now()).toISOString() });
    },
    queueHousekeepingTaskNote(note) { return enqueue('housekeeping.task.note', note); },
    queueReservationDraft(draft) { return enqueue('reservation.draft', { ...draft, draft: true, allocationConfirmed: false }); },
    queueInventoryCountDraft({ countId, locationId, lines = [], notes = '' }) {
      return enqueue('inventory.count.draft', { countId, locationId, lines, notes, appliesStockMovement: false });
    },
    queueFolioDraftNote({ reservationId, guestId, note, amount = null }) {
      return enqueue('folio.draft', { reservationId, guestId, note, amount, posted: false });
    },
    // Cache helpers are display-only and explicitly stamped with sync time.
    async cacheGuestLookup(query, rows) {
      const at = now();
      await cache.set(scopeId, 'guests', String(query || '').toLowerCase(), {
        rows: Array.isArray(rows) ? rows : [],
        permittedCache: true,
      }, { syncedAt: at });
      return { syncedAt: new Date(at).toISOString(), count: Array.isArray(rows) ? rows.length : 0 };
    },
    async getCachedGuestLookup(query) {
      return cache.get(scopeId, 'guests', String(query || '').toLowerCase());
    },
    async cacheReportSnapshot(reportKey, data) {
      const at = now();
      await cache.set(scopeId, 'reports', reportKey, data, { syncedAt: at });
      return { syncedAt: new Date(at).toISOString(), label: 'Last synchronized' };
    },
    async cachePosMenu({ rows, categories, availability } = {}) {
      return cachePosMenuSnapshot({ cache, scopeId, rows, categories, availability, now });
    },
    async getCachedPosMenu() {
      return readCachedPosMenu({ cache, scopeId });
    },
    getOperationPolicies() { return OPERATION_POLICIES; },
  };
}
