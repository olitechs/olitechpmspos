// Durable mutation outbox backed by the offline database adapter.
//
// Guarantees:
//  - Stable UUID operation IDs (idempotency key sent to the backend).
//  - Monotonic sequence per scope for deterministic ordering.
//  - Lease-based claim so two workers/tabs cannot process the same op at once.
//  - Exponential backoff with jitter for transient failures.
//  - Conflicts and permanent failures are stored with structured detail.
//  - Synced records are retained (bounded) as local receipts and are never
//    re-applied when a worker reconnects.

import { STORES } from './db.js';
import { createUuid, isUuid } from './scope.js';
import { assertOperationPermittedOffline, getOperationDefinition, isPaymentVerificationOperation } from './operationCatalog.js';

export const OUTBOX_STATUSES = Object.freeze({
  PENDING: 'pending',
  SYNCING: 'syncing',
  SYNCED: 'synced',
  FAILED: 'failed',
  CONFLICT: 'conflict',
});

export const DEFAULT_LEASE_MS = 30_000;
export const DEFAULT_BACKOFF_BASE_MS = 1_000;
export const DEFAULT_BACKOFF_MAX_MS = 5 * 60_000;
export const MAX_BACKOFF_JITTER_RATIO = 0.25;
const MAX_RETAINED_SYNCED = 200;

export function computeBackoffMs(attempt, { baseMs = DEFAULT_BACKOFF_BASE_MS, maxMs = DEFAULT_BACKOFF_MAX_MS, random = Math.random } = {}) {
  const safeAttempt = Math.max(1, Number(attempt) || 1);
  const raw = Math.min(maxMs, baseMs * 2 ** (safeAttempt - 1));
  const jitter = raw * MAX_BACKOFF_JITTER_RATIO * random();
  return Math.min(maxMs, Math.round(raw + jitter));
}

export function createOutboxRepository({ db, now = () => Date.now(), random = Math.random, uuid = createUuid } = {}) {
  if (!db) throw new Error('createOutboxRepository requires a database adapter.');

  const all = () => db.getAll(STORES.OUTBOX);

  const scoped = async (scopeId) => (await all())
    .filter((op) => op.scopeId === scopeId)
    .sort((a, b) => (a.sequence - b.sequence) || String(a.createdAt).localeCompare(String(b.createdAt)));

  async function addOperation(scopeId, { module, operationType, payload = {}, clientCreatedAt = null, metadata = {}, idempotencyKey = null } = {}) {
    if (!scopeId) throw new Error('An offline scope is required.');
    const def = assertOperationPermittedOffline(operationType);
    if (module && def.module !== module) {
      throw new Error(`Operation ${operationType} belongs to module ${def.module}, not ${module}.`);
    }
    const existing = await scoped(scopeId);
    const nextSequence = existing.reduce((max, op) => Math.max(max, Number(op.sequence) || 0), 0) + 1;
    const timestamp = now();
    const op = {
      id: uuid(),
      scopeId,
      sequence: nextSequence,
      module: def.module,
      operationType,
      policy: def.policy,
      requiresVerification: Boolean(def.requiresVerification || isPaymentVerificationOperation(operationType)),
      payload,
      metadata,
      idempotencyKey: idempotencyKey || null,
      clientCreatedAt: clientCreatedAt || new Date(timestamp).toISOString(),
      createdAt: new Date(timestamp).toISOString(),
      updatedAt: new Date(timestamp).toISOString(),
      status: OUTBOX_STATUSES.PENDING,
      attempts: 0,
      lastAttemptAt: null,
      nextAttemptAt: timestamp,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastError: null,
      conflict: null,
      serverResult: null,
      syncedAt: null,
    };
    if (!isUuid(op.id)) throw new Error('Failed to allocate a stable operation UUID.');
    await db.put(STORES.OUTBOX, op);
    return op;
  }

  async function listOperations(scopeId, { statuses = null, includeSynced = false, limit = 500 } = {}) {
    let rows = await scoped(scopeId);
    if (statuses?.length) rows = rows.filter((op) => statuses.includes(op.status));
    else if (!includeSynced) rows = rows.filter((op) => op.status !== OUTBOX_STATUSES.SYNCED);
    return rows.slice(0, Math.max(1, limit));
  }

  async function getOperation(scopeId, id) {
    const op = await db.get(STORES.OUTBOX, id);
    if (!op || op.scopeId !== scopeId) return null;
    return op;
  }

  async function counts(scopeId) {
    const rows = await scoped(scopeId);
    const result = { pending: 0, syncing: 0, synced: 0, failed: 0, conflict: 0, total: rows.length };
    for (const op of rows) {
      if (result[op.status] !== undefined) result[op.status] += 1;
    }
    result.pendingCount = result.pending + result.syncing;
    result.needsAttention = result.failed + result.conflict;
    return result;
  }

  async function claimDue({ scopeId, workerId, limit = 10, leaseMs = DEFAULT_LEASE_MS, timestamp = now() } = {}) {
    if (!scopeId || !workerId) throw new Error('claimDue requires scopeId and workerId.');
    const rows = await scoped(scopeId);
    const claimed = [];
    for (const op of rows) {
      if (claimed.length >= limit) break;
      const isDuePending = op.status === OUTBOX_STATUSES.PENDING && Number(op.nextAttemptAt || 0) <= timestamp;
      const hasExpiredLease = op.status === OUTBOX_STATUSES.SYNCING && Number(op.leaseExpiresAt || 0) <= timestamp;
      if (!isDuePending && !hasExpiredLease) continue;
      const next = {
        ...op,
        status: OUTBOX_STATUSES.SYNCING,
        leaseOwner: workerId,
        leaseExpiresAt: timestamp + leaseMs,
        updatedAt: new Date(timestamp).toISOString(),
      };
      await db.put(STORES.OUTBOX, next);
      claimed.push(next);
    }
    return claimed;
  }

  async function applySynced(scopeId, id, { serverResult = null, timestamp = now() } = {}) {
    const op = await getOperation(scopeId, id);
    if (!op) return null;
    // Never downgrade a payment to synced unless the trusted server confirmed it.
    if (op.requiresVerification && !isServerPaymentConfirmed(serverResult)) {
      return markFailed(scopeId, id, {
        code: 'PAYMENT_NOT_CONFIRMED',
        message: 'The server did not confirm this payment. It remains unverified and unpaid.',
        permanent: true,
        serverResult,
        requiresConfirmation: true,
        timestamp,
      });
    }
    const next = {
      ...op,
      status: OUTBOX_STATUSES.SYNCED,
      attempts: Number(op.attempts || 0) + 1,
      lastAttemptAt: new Date(timestamp).toISOString(),
      syncedAt: new Date(timestamp).toISOString(),
      updatedAt: new Date(timestamp).toISOString(),
      leaseOwner: null,
      leaseExpiresAt: null,
      lastError: null,
      conflict: null,
      serverResult: serverResult ?? null,
    };
    await db.put(STORES.OUTBOX, next);
    await pruneSynced(scopeId);
    return next;
  }

  async function markAttempted(scopeId, id, { timestamp = now() } = {}) {
    const op = await getOperation(scopeId, id);
    if (!op) return null;
    const next = {
      ...op,
      attempts: Number(op.attempts || 0) + 1,
      lastAttemptAt: new Date(timestamp).toISOString(),
      updatedAt: new Date(timestamp).toISOString(),
    };
    await db.put(STORES.OUTBOX, next);
    return next;
  }

  async function markSynced(scopeId, id, { serverResult = null, timestamp = now() } = {}) {
    const op = await getOperation(scopeId, id);
    if (!op) return null;
    return applySynced(scopeId, id, { serverResult, timestamp });
  }

  async function markRetry(scopeId, id, error, { baseMs = DEFAULT_BACKOFF_BASE_MS, maxMs = DEFAULT_BACKOFF_MAX_MS, timestamp = now() } = {}) {
    const op = await getOperation(scopeId, id);
    if (!op) return null;
    const attempts = Number(op.attempts || 0) + 1;
    const delay = computeBackoffMs(attempts, { baseMs, maxMs, random });
    const next = {
      ...op,
      status: OUTBOX_STATUSES.PENDING,
      attempts,
      lastAttemptAt: new Date(timestamp).toISOString(),
      nextAttemptAt: timestamp + delay,
      updatedAt: new Date(timestamp).toISOString(),
      leaseOwner: null,
      leaseExpiresAt: null,
      lastError: normalizeError(error),
    };
    await db.put(STORES.OUTBOX, next);
    return next;
  }

  async function markFailed(scopeId, id, { code = 'SYNC_FAILED', message = 'Sync failed.', details = null, permanent = true, serverResult = null, requiresConfirmation = false, timestamp = now() } = {}) {
    const op = await getOperation(scopeId, id);
    if (!op) return null;
    const next = {
      ...op,
      status: OUTBOX_STATUSES.FAILED,
      attempts: Number(op.attempts || 0) + 1,
      lastAttemptAt: new Date(timestamp).toISOString(),
      updatedAt: new Date(timestamp).toISOString(),
      leaseOwner: null,
      leaseExpiresAt: null,
      lastError: { code, message, details, permanent: Boolean(permanent), requiresConfirmation: Boolean(requiresConfirmation) },
      serverResult: serverResult ?? op.serverResult ?? null,
      nextAttemptAt: null,
    };
    await db.put(STORES.OUTBOX, next);
    return next;
  }

  async function markConflict(scopeId, id, conflict = {}, { timestamp = now() } = {}) {
    const op = await getOperation(scopeId, id);
    if (!op) return null;
    const next = {
      ...op,
      status: OUTBOX_STATUSES.CONFLICT,
      attempts: Number(op.attempts || 0) + 1,
      lastAttemptAt: new Date(timestamp).toISOString(),
      updatedAt: new Date(timestamp).toISOString(),
      leaseOwner: null,
      leaseExpiresAt: null,
      conflict: {
        code: conflict.code || 'SYNC_CONFLICT',
        message: conflict.message || 'The server reported a conflict. Review before retrying.',
        serverState: conflict.serverState ?? null,
      },
      lastError: null,
      nextAttemptAt: null,
    };
    await db.put(STORES.OUTBOX, next);
    return next;
  }

  async function requeueFailed(scopeId, id, { timestamp = now(), includeConflict = false } = {}) {
    const op = await getOperation(scopeId, id);
    if (!op) return null;
    if (op.status !== OUTBOX_STATUSES.FAILED && !(includeConflict && op.status === OUTBOX_STATUSES.CONFLICT)) return op;
    if (op.requiresVerification && op.status === OUTBOX_STATUSES.FAILED) {
      // Payment verification retries are allowed, but the server still has to
      // confirm the payment before the operation can become synced.
    }
    const next = {
      ...op,
      status: OUTBOX_STATUSES.PENDING,
      nextAttemptAt: timestamp,
      leaseOwner: null,
      leaseExpiresAt: null,
      updatedAt: new Date(timestamp).toISOString(),
      lastError: null,
      conflict: includeConflict ? null : op.conflict,
    };
    await db.put(STORES.OUTBOX, next);
    return next;
  }

  async function releaseLease(scopeId, id, { reason = null, timestamp = now() } = {}) {
    const op = await getOperation(scopeId, id);
    if (!op || op.status !== OUTBOX_STATUSES.SYNCING) return op;
    const next = {
      ...op,
      status: OUTBOX_STATUSES.PENDING,
      leaseOwner: null,
      leaseExpiresAt: null,
      updatedAt: new Date(timestamp).toISOString(),
      lastError: reason ? { code: 'LEASE_RELEASED', message: reason } : op.lastError,
    };
    await db.put(STORES.OUTBOX, next);
    return next;
  }

  async function pruneSynced(scopeId) {
    const rows = await scoped(scopeId);
    const synced = rows.filter((op) => op.status === OUTBOX_STATUSES.SYNCED);
    if (synced.length <= MAX_RETAINED_SYNCED) return;
    const excess = synced.slice(0, synced.length - MAX_RETAINED_SYNCED);
    for (const op of excess) await db.delete(STORES.OUTBOX, op.id);
  }

  async function clearScope(scopeId) {
    const rows = await all();
    for (const row of rows) {
      if (row.scopeId === scopeId) await db.delete(STORES.OUTBOX, row.id);
    }
  }

  async function recoverySummary(scopeId) {
    const rows = await scoped(scopeId);
    return rows
      .filter((op) => [OUTBOX_STATUSES.FAILED, OUTBOX_STATUSES.CONFLICT].includes(op.status))
      .map((op) => ({
        id: op.id,
        module: op.module,
        operationType: op.operationType,
        label: getOperationDefinition(op.operationType)?.label || op.operationType,
        status: op.status,
        attempts: op.attempts,
        lastError: op.lastError,
        conflict: op.conflict,
        updatedAt: op.updatedAt,
      }));
  }

  return {
    addOperation,
    listOperations,
    getOperation,
    counts,
    claimDue,
    markAttempted,
    markSynced,
    markRetry,
    markFailed,
    markConflict,
    requeueFailed,
    releaseLease,
    clearScope,
    recoverySummary,
  };
}

export function isServerPaymentConfirmed(serverResult) {
  if (!serverResult || typeof serverResult !== 'object') return false;
  const status = String(serverResult.payment_status || serverResult.paymentStatus || '').toLowerCase();
  return serverResult.payment_confirmed === true || serverResult.confirmed === true || status === 'confirmed' || status === 'paid' || status === 'captured';
}

function normalizeError(error) {
  if (!error) return { code: 'UNKNOWN', message: 'Unknown sync error.' };
  if (typeof error === 'string') return { code: 'SYNC_ERROR', message: error };
  return {
    code: error.code || 'SYNC_ERROR',
    message: error.message || String(error),
    details: error.details ?? null,
    transient: Boolean(error.transient),
    permanent: error.permanent,
  };
}
