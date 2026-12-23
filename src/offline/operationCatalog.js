// Explicit catalog of what may be queued offline and how the server treats it.
//
// This is intentionally conservative: every offline action is named, typed and
// classified. There is no generic "write anything offline" escape hatch.
// Financial postings, authoritative reservation changes, stock deductions and
// folio postings are ONLINE-ONLY: the UI must not queue them as if they had
// succeeded offline. Draft/operational records may be queued and are clearly
// labelled as drafts until acknowledged by the server. Payment intents can be
// queued for verification but are NEVER treated as paid from cached state.

export const OPERATION_POLICIES = Object.freeze({
  DRAFT: 'draft', // safe operational draft; server records/acknowledges it
  PAYMENT_VERIFICATION: 'payment_verification', // requires trusted confirmation
  ONLINE_ONLY: 'online_only', // cannot be queued offline
});

export const OPERATIONS = Object.freeze({
  'pos.order.draft': {
    module: 'pos',
    policy: OPERATION_POLICIES.DRAFT,
    label: 'POS order draft',
    description: 'Table/order draft captured on the device; the sale is completed online.',
  },
  'pos.table.session.draft': {
    module: 'pos',
    policy: OPERATION_POLICIES.DRAFT,
    label: 'Table session draft',
    description: 'Open table session draft; authoritative table state stays server-owned.',
  },
  'pos.kds.status': {
    module: 'kds',
    policy: OPERATION_POLICIES.DRAFT,
    label: 'Kitchen ticket status',
    description: 'Kitchen display status change recorded for reconciliation.',
  },
  'pos.payment.intent': {
    module: 'pos',
    policy: OPERATION_POLICIES.PAYMENT_VERIFICATION,
    label: 'Payment verification',
    description: 'Queued payment intent; it is not reported as paid until the server confirms it.',
    requiresVerification: true,
  },
  'housekeeping.room.status': {
    module: 'housekeeping',
    policy: OPERATION_POLICIES.DRAFT,
    label: 'Housekeeping room status',
    description: 'Housekeeping status update recorded for server acknowledgment.',
  },
  'housekeeping.task.note': {
    module: 'housekeeping',
    policy: OPERATION_POLICIES.DRAFT,
    label: 'Housekeeping note',
    description: 'Operational note attached to a room/task.',
  },
  'reservation.draft': {
    module: 'reservations',
    policy: OPERATION_POLICIES.DRAFT,
    label: 'Reservation draft',
    description: 'Draft enquiry/booking details, never an allocation or confirmation.',
  },
  'guest.lookup.cache': {
    module: 'guests',
    policy: OPERATION_POLICIES.DRAFT,
    label: 'Guest cache refresh',
    description: 'Read-only permitted guest lookup cache refresh marker.',
  },
  'inventory.count.draft': {
    module: 'inventory',
    policy: OPERATION_POLICIES.DRAFT,
    label: 'Stock count draft',
    description: 'Counted quantities saved as a draft; no stock deduction is applied offline.',
  },
  'inventory.adjustment': {
    module: 'inventory',
    policy: OPERATION_POLICIES.ONLINE_ONLY,
    label: 'Stock adjustment',
    description: 'Stock movements require the authoritative server ledger and must be online.',
  },
  'folio.draft': {
    module: 'folio',
    policy: OPERATION_POLICIES.DRAFT,
    label: 'Folio draft note',
    description: 'Operational draft note; no charge is posted to a folio offline.',
  },
  'folio.posting': {
    module: 'folio',
    policy: OPERATION_POLICIES.ONLINE_ONLY,
    label: 'Folio posting',
    description: 'Folio charges/payments require online posting to the authoritative ledger.',
  },
  'reservation.change': {
    module: 'reservations',
    policy: OPERATION_POLICIES.ONLINE_ONLY,
    label: 'Reservation allocation change',
    description: 'Room allocation and reservation changes require live availability checks.',
  },
  'report.export.request': {
    module: 'reports',
    policy: OPERATION_POLICIES.DRAFT,
    label: 'Report refresh marker',
    description: 'Requests a report refresh; reports always show last synchronized time.',
  },
});

export const MODULE_SUPPORT_MATRIX = Object.freeze([
  { module: 'pos', name: 'Point of Sale', offline: ['Order and table session drafts (no payment confirmation)', 'Local LAN printing'], onlineOnly: ['Completing a sale', 'Taking/settling payment', 'Shift close'], evidence: 'Drafts are queued in the device outbox; payment status stays unverified until server confirmation.' },
  { module: 'kds', name: 'Kitchen Display', offline: ['View last cached queue', 'Record prep status change as draft'], onlineOnly: ['Final ticket void'], evidence: 'Cached queue labelled last synchronized; status updates reconcile via outbox.' },
  { module: 'housekeeping', name: 'Housekeeping', offline: ['Room status update draft', 'Task notes'], onlineOnly: [], evidence: 'Queued updates show pending/synced/failed/conflict labels.' },
  { module: 'reservations', name: 'Reservations', offline: ['Reservation draft', 'Guest lookup from permitted cache'], onlineOnly: ['Room allocation', 'Date/rate/status change', 'Check-in/check-out'], evidence: 'Allocation conflicts are surfaced; no silent last-write-wins.' },
  { module: 'guests', name: 'Guests', offline: ['Lookup from permitted property-scoped cache'], onlineOnly: ['Permanent guest merge/edit'], evidence: 'Cache is scope-isolated and cleared on logout/account change.' },
  { module: 'inventory', name: 'Inventory', offline: ['Stock count draft'], onlineOnly: ['Stock deductions/adjustments/transfers'], evidence: 'Server ledger remains authoritative; counts never deduct stock offline.' },
  { module: 'folio', name: 'Folio', offline: ['Operational draft notes'], onlineOnly: ['Posting charges or payments'], evidence: 'No financial posting is queued offline.' },
  { module: 'reports', name: 'Reports', offline: ['Last synchronized cached report view'], onlineOnly: ['Fresh report generation'], evidence: 'Reports display last successful synchronization timestamp.' },
  { module: 'printers', name: 'Printers & KDS printing', offline: ['Durable local print queue', 'LAN printer dispatch via local agent', 'Automatic retry when printer reachable'], onlineOnly: [], evidence: 'Print job is persisted before transmission; uncertain jobs require controlled confirmation.' },
]);

export function getOperationDefinition(operationType) {
  return OPERATIONS[operationType] || null;
}

export function isOperationPermittedOffline(operationType) {
  const def = getOperationDefinition(operationType);
  return Boolean(def && def.policy !== OPERATION_POLICIES.ONLINE_ONLY);
}

export function assertOperationPermittedOffline(operationType) {
  const def = getOperationDefinition(operationType);
  if (!def) throw new Error(`Unknown offline operation: ${operationType}`);
  if (def.policy === OPERATION_POLICIES.ONLINE_ONLY) {
    const error = new Error(`${def.label} requires an online connection and server validation.`);
    error.code = 'OFFLINE_OPERATION_NOT_PERMITTED';
    throw error;
  }
  return def;
}

export function isPaymentVerificationOperation(operationType) {
  return getOperationDefinition(operationType)?.policy === OPERATION_POLICIES.PAYMENT_VERIFICATION;
}

export function listOperationsForModule(module) {
  return Object.entries(OPERATIONS)
    .filter(([, def]) => def.module === module)
    .map(([type, def]) => ({ type, ...def }));
}
