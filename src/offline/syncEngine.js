// Ordered, idempotent outbox sync engine.
//
// Flow for one sync pass:
//   1. Verify backend reachability + authenticated user + active property
//      (via transport.verifyContext, which is server/RPC backed).
//   2. Claim due pending operations in creation order with a lease.
//   3. Send each operation with its stable operation UUID so the backend
//      receipt makes retries idempotent.
//   4. Apply the authoritative outcome:
//        - synced/duplicate/applied -> synced (payments need explicit confirm)
//        - conflict -> conflict (surfaced, never overwritten)
//        - transient -> pending with exponential backoff + jitter
//        - permanent -> failed
//      An operation's failure never blocks unrelated operations.
//   5. Never claim/execute while the scope has changed.

import { OUTBOX_STATUSES, isServerPaymentConfirmed } from './outbox.js';
import { withInMemoryLock } from './lock.js';
import { OPERATION_POLICIES, getOperationDefinition } from './operationCatalog.js';

export const SYNC_RESULT = Object.freeze({
  SYNCED: 'synced',
  CONFLICT: 'conflict',
  RETRY: 'retry',
  FAILED: 'failed',
  PAYMENT_UNVERIFIED: 'payment_unverified',
});

export function classifyTransportResult(result) {
  if (!result) return { kind: SYNC_RESULT.RETRY, error: { code: 'EMPTY_RESPONSE', message: 'No response from the sync backend.' } };
  if (result.ok === true && result.outcome === undefined && result.status === undefined) return { kind: SYNC_RESULT.SYNCED, result };
  const raw = String(result.outcome ?? result.status ?? (result.ok === true ? 'synced' : result.ok === false ? 'failed' : 'failed')).toLowerCase();
  if (result.transient === true || ['retry', 'transient', 'unavailable', 'rate_limited', 'timeout', 'network_error'].includes(raw)) {
    return { kind: SYNC_RESULT.RETRY, error: { code: result.code || 'TRANSIENT_ERROR', message: result.message || 'Temporary sync failure; will retry.', transient: true, details: result.details ?? null } };
  }
  if (['conflict', 'conflict_detected', 'stale_version', 'already_exists_different'].includes(raw)) {
    return {
      kind: SYNC_RESULT.CONFLICT,
      conflict: {
        code: result.code || 'SYNC_CONFLICT',
        message: result.message || 'The server reported a conflict for this operation.',
        serverState: result.server_state ?? result.serverState ?? result.server_result ?? null,
      },
    };
  }
  if (['pending_verification', 'unverified', 'requires_confirmation', 'awaiting_confirmation'].includes(raw)) {
    return {
      kind: SYNC_RESULT.PAYMENT_UNVERIFIED,
      error: { code: result.code || 'PAYMENT_NOT_CONFIRMED', message: result.message || 'Payment could not be verified by the server.', requiresConfirmation: true },
      result,
    };
  }
  if (['synced', 'applied', 'duplicate', 'already_applied', 'accepted'].includes(raw)) {
    return { kind: SYNC_RESULT.SYNCED, result };
  }
  if (['failed', 'rejected', 'error', 'forbidden', 'not_found', 'invalid', 'not_permitted', 'unauthorized'].includes(raw)) {
    return { kind: SYNC_RESULT.FAILED, error: { code: result.code || 'SYNC_REJECTED', message: result.message || 'The server rejected this operation.', permanent: true, details: result.details ?? null }, result };
  }
  return { kind: SYNC_RESULT.FAILED, error: { code: result.code || 'UNRECOGNIZED_RESULT', message: result.message || 'Unrecognized server response.', permanent: true }, result };
}

function isAuthOrContextError(error) {
  const code = String(error?.code || '').toUpperCase();
  return ['AUTH_REQUIRED', 'NOT_AUTHENTICATED', 'FORBIDDEN', 'NOT_AUTHORIZED', 'PROPERTY_MISMATCH', 'SCOPE_MISMATCH', '42501', 'PGRST301', 'CONTEXT_INVALID'].includes(code);
}

function isTransientError(error) {
  if (!error) return true;
  if (error.transient === true) return true;
  if (isAuthOrContextError(error)) return false;
  const code = String(error.code || '').toUpperCase();
  if (['42501', 'PGRST301', '22023', '23505', 'OFFLINE_OPERATION_NOT_PERMITTED', 'UNKNOWN_OPERATION'].includes(code)) return false;
  if (['VALIDATION_ERROR', 'PERMISSION_DENIED', 'INVALID_PAYLOAD'].includes(code)) return false;
  // Network / fetch / timeout / 5xx style failures are transient.
  return true;
}

export function createSyncEngine({
  outbox,
  transport,
  now = () => Date.now(),
  random = Math.random,
  batchSize = 25,
  leaseMs = 30_000,
  createWorkerId = () => `worker-${now()}-${Math.floor(random() * 1e9)}`,
  onProgress = () => {},
  runLock = (scopeId, fn) => withInMemoryLock(`sync:${scopeId}`, fn),
} = {}) {
  if (!outbox) throw new Error('createSyncEngine requires an outbox repository.');
  if (!transport) throw new Error('createSyncEngine requires a transport.');

  async function syncNow({ scopeId, userId, propertyId } = {}) {
    if (!scopeId || !userId || !propertyId) {
      return { ok: false, error: { code: 'CONTEXT_INVALID', message: 'User, property and scope are required to sync.' }, processed: 0, synced: 0, retried: 0, failed: 0, conflicts: 0 };
    }
    return runLock(scopeId, async () => {
      const verified = await verifyContext({ scopeId, userId, propertyId });
      if (!verified.ok) {
        return { ok: false, error: verified.error, contextError: true, processed: 0, synced: 0, retried: 0, failed: 0, conflicts: 0 };
      }

      const workerId = createWorkerId();
      const summary = { ok: true, processed: 0, synced: 0, retried: 0, failed: 0, conflicts: 0, paymentUnverified: 0, duplicates: 0, total: 0, error: null };
      let contextLost = null;

      while (true) {
        const claimed = await outbox.claimDue({ scopeId, workerId, limit: batchSize, leaseMs, timestamp: now() });
        if (!claimed.length) break;
        summary.total += claimed.length;

        for (const op of claimed) {
          summary.processed += 1;
          onProgress({ phase: 'applying', operationId: op.id, processed: summary.processed, total: summary.total, module: op.module });
          // Re-verify scope/context between operations if the worker was
          // switched to a different account/property. Never apply stale ops.
          const current = await verifyContext({ scopeId, userId, propertyId });
          if (!current.ok) {
            await outbox.releaseLease(scopeId, op.id, { reason: 'Sync context changed before operation could be applied.', timestamp: now() });
            contextLost = current.error;
            break;
          }

          let response;
          try {
            response = await transport.applyOperation({
              scopeId,
              userId,
              propertyId,
              operation: op,
              idempotencyKey: op.id,
            });
          } catch (error) {
            response = { ok: false, outcome: isTransientError(error) ? 'transient' : 'failed', code: error?.code || 'TRANSPORT_ERROR', message: error?.message || 'Sync transport failed.', details: error?.details ?? null };
          }

          const classified = classifyTransportResult(response);
          const def = getOperationDefinition(op.operationType);
          const paymentVerification = op.requiresVerification || def?.policy === OPERATION_POLICIES.PAYMENT_VERIFICATION;

          if (classified.kind === SYNC_RESULT.SYNCED) {
            if (paymentVerification && !(response?.payment_confirmed === true || isServerPaymentConfirmed(response))) {
              await outbox.markFailed(scopeId, op.id, {
                code: 'PAYMENT_NOT_CONFIRMED',
                message: 'The server recorded the request but did not confirm payment. It remains unverified and unpaid.',
                permanent: true,
                requiresConfirmation: true,
                serverResult: response,
                timestamp: now(),
              });
              summary.failed += 1;
              summary.paymentUnverified += 1;
              continue;
            }
            await outbox.markSynced(scopeId, op.id, { serverResult: response, timestamp: now() });
            summary.synced += 1;
            if (String(response?.outcome || response?.status || '').toLowerCase() === 'duplicate') summary.duplicates += 1;
          } else if (classified.kind === SYNC_RESULT.PAYMENT_UNVERIFIED) {
            await outbox.markFailed(scopeId, op.id, {
              code: classified.error.code,
              message: classified.error.message,
              permanent: true,
              requiresConfirmation: true,
              serverResult: response,
              timestamp: now(),
            });
            summary.failed += 1;
            summary.paymentUnverified += 1;
          } else if (classified.kind === SYNC_RESULT.CONFLICT) {
            await outbox.markConflict(scopeId, op.id, classified.conflict, { timestamp: now() });
            summary.conflicts += 1;
          } else if (classified.kind === SYNC_RESULT.RETRY) {
            await outbox.markRetry(scopeId, op.id, classified.error, { timestamp: now(), random });
            summary.retried += 1;
          } else {
            await outbox.markFailed(scopeId, op.id, {
              code: classified.error.code,
              message: classified.error.message,
              details: classified.error.details,
              permanent: true,
              serverResult: response,
              timestamp: now(),
            });
            summary.failed += 1;
          }
          onProgress({ phase: 'processed', operationId: op.id, status: classified.kind, processed: summary.processed, total: summary.total, module: op.module });
        }
        if (contextLost) break;
      }

      if (contextLost) {
        summary.ok = false;
        summary.error = contextLost;
        summary.contextError = true;
      } else if (summary.failed > 0 || summary.conflicts > 0) {
        // Transport worked; the pass is not failed as a whole. The UI exposes
        // per-operation failures/conflicts separately.
        summary.ok = true;
      }
      summary.counts = await outbox.counts(scopeId);
      return summary;
    });
  }

  async function verifyContext({ scopeId, userId, propertyId }) {
    try {
      const context = await transport.verifyContext({ scopeId, userId, propertyId });
      if (!context || context.ok !== true) {
        const error = context?.error || { code: context?.code || 'AUTH_REQUIRED', message: context?.message || 'The session could not be verified with the server.' };
        return { ok: false, error: { code: error.code || 'AUTH_REQUIRED', message: error.message || 'Not authenticated.', transient: error.transient === true } };
      }
      const ctxUserId = context.userId ?? context.user_id ?? null;
      const ctxPropertyId = context.propertyId ?? context.property_id ?? null;
      if ((ctxUserId && ctxUserId !== userId) || (ctxPropertyId && ctxPropertyId !== propertyId)) {
        return { ok: false, error: { code: 'PROPERTY_MISMATCH', message: 'The active server session does not match the queued property/user scope.' } };
      }
      if (context.allowed === false || context.active === false) {
        return { ok: false, error: { code: 'FORBIDDEN', message: 'The server denied access for this property.' } };
      }
      return { ok: true, context };
    } catch (error) {
      return {
        ok: false,
        error: {
          code: error?.code || 'BACKEND_UNREACHABLE',
          message: error?.message || 'The backend could not be reached.',
          transient: isTransientError(error),
        },
      };
    }
  }

  return { syncNow, verifyContext };
}

export function describeSyncSummary(summary) {
  if (!summary) return 'No sync has run yet.';
  if (summary.contextError) return summary.error?.message || 'The sync session could not be verified.';
  const parts = [];
  if (summary.synced) parts.push(`${summary.synced} synced`);
  if (summary.retried) parts.push(`${summary.retried} waiting to retry`);
  if (summary.failed) parts.push(`${summary.failed} failed`);
  if (summary.conflicts) parts.push(`${summary.conflicts} conflict${summary.conflicts === 1 ? '' : 's'}`);
  return parts.length ? parts.join(', ') : 'Everything is up to date.';
}
