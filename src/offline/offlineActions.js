// Explicit offline workflow helpers. Every helper validates the operation
// against the catalog and records payloads in the property+user scoped outbox.
// Drafts never masquerade as completed financial transactions.

import { getOperationDefinition, OPERATION_POLICIES } from './operationCatalog.js';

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
    getOperationPolicies() { return OPERATION_POLICIES; },
  };
}
