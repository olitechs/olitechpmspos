// Durable local print job repository (IndexedDB backed in the browser).
// Every job is persisted before any network/agent transmission and survives
// refresh/restart. Records are scope-isolated like the rest of the offline DB.

import { STORES } from './db.js';
import { createUuid } from './scope.js';
import {
  PRINT_JOB_STATES,
  classifyPrintResult,
  computePrintRetryDelay,
  decideControlledConfirmation,
  isEligibleForAutoRetry,
  reconcilePrintJob,
  summarizePrintQueue,
} from './printRecoveryCore.js';

export function createPrintJobRepository({ db, now = () => Date.now(), random = Math.random, uuid = createUuid } = {}) {
  if (!db) throw new Error('createPrintJobRepository requires a database adapter.');

  const rows = async (scopeId) => (await db.getAll(STORES.PRINT_JOBS))
    .filter((row) => row.scopeId === scopeId)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));

  async function getJob(scopeId, id) {
    const row = await db.get(STORES.PRINT_JOBS, id);
    if (!row || row.scopeId !== scopeId) return null;
    return row;
  }

  async function enqueuePrintJob(scopeId, job = {}) {
    if (!scopeId) throw new Error('A print scope is required.');
    const timestamp = now();
    const record = {
      id: job.id || uuid(),
      scopeId,
      propertyId: job.propertyId || null,
      printerId: job.printerId || null,
      printerSnapshot: job.printerSnapshot || null,
      assignmentType: job.assignmentType || 'document',
      jobType: job.jobType || 'document',
      copyType: job.copyType || null,
      title: job.title || 'OliTechs Print',
      contentHtml: job.contentHtml || '',
      thermalText: job.thermalText || null,
      thermalBase64: job.thermalBase64 || null,
      payload: job.payload || {},
      ticketId: job.ticketId || job.payload?.ticketId || job.payload?.ticket_id || null,
      orderId: job.orderId || job.payload?.orderId || job.payload?.order_id || null,
      stationId: job.stationId || job.payload?.stationId || job.payload?.station_id || null,
      serverJobId: job.serverJobId || null,
      retryOf: job.retryOf || null,
      parentJobId: job.parentJobId || null,
      idempotencyKey: job.idempotencyKey || job.id || null,
      state: PRINT_JOB_STATES.PENDING,
      status: PRINT_JOB_STATES.PENDING,
      attempts: 0,
      lastAttemptAt: null,
      nextRetryAt: new Date(timestamp).toISOString(),
      printerIdUsed: null,
      lastError: null,
      uncertain: false,
      requiresConfirmation: false,
      manualReprint: job.manualReprint === true,
      createdAt: new Date(job.createdAt || timestamp).toISOString(),
      updatedAt: new Date(timestamp).toISOString(),
    };
    if (!record.idempotencyKey) record.idempotencyKey = record.id;
    await db.put(STORES.PRINT_JOBS, record);
    return record;
  }

  async function updateJob(scopeId, id, patch = {}) {
    const existing = await getJob(scopeId, id);
    if (!existing) return null;
    const next = { ...existing, ...patch, updatedAt: new Date(now()).toISOString() };
    if (patch.state && !patch.status) next.status = patch.state;
    await db.put(STORES.PRINT_JOBS, next);
    return next;
  }

  async function markAttempt(scopeId, id, { printerId = null, timestamp = now() } = {}) {
    return updateJob(scopeId, id, {
      state: PRINT_JOB_STATES.PRINTING,
      status: PRINT_JOB_STATES.PRINTING,
      attempts: Number((await getJob(scopeId, id))?.attempts || 0) + 1,
      lastAttemptAt: new Date(timestamp).toISOString(),
      printerIdUsed: printerId,
    });
  }

  async function applyPrintResult(scopeId, id, result, { timestamp = now(), maxAutoAttempts = 5 } = {}) {
    const job = await getJob(scopeId, id);
    if (!job) return null;
    if (job.state === PRINT_JOB_STATES.PRINTED) return job; // never overwrite printed
    const classified = classifyPrintResult(result);
    if (classified.state === PRINT_JOB_STATES.PRINTED) {
      return updateJob(scopeId, id, {
        state: PRINT_JOB_STATES.PRINTED,
        status: PRINT_JOB_STATES.PRINTED,
        printedAt: new Date(timestamp).toISOString(),
        lastError: null,
        nextRetryAt: null,
        uncertain: false,
        requiresConfirmation: false,
      });
    }
    if (classified.state === PRINT_JOB_STATES.UNCERTAIN) {
      return updateJob(scopeId, id, {
        state: PRINT_JOB_STATES.UNCERTAIN,
        status: PRINT_JOB_STATES.UNCERTAIN,
        uncertain: true,
        requiresConfirmation: true,
        lastError: { code: classified.code, message: classified.message },
        nextRetryAt: null,
      });
    }
    if (classified.state === PRINT_JOB_STATES.PRINTING) {
      return updateJob(scopeId, id, {
        state: PRINT_JOB_STATES.PRINTING,
        status: PRINT_JOB_STATES.PRINTING,
        lastError: { code: classified.code, message: classified.message },
        requiresConfirmation: true,
      });
    }
    const attempts = Number(job.attempts || 0);
    const delay = computePrintRetryDelay(attempts, { random, maxMs: 60_000 });
    const exhausted = attempts >= maxAutoAttempts;
    return updateJob(scopeId, id, {
      state: PRINT_JOB_STATES.FAILED,
      status: PRINT_JOB_STATES.FAILED,
      lastError: { code: classified.code, message: classified.message },
      nextRetryAt: exhausted ? null : new Date(timestamp + delay).toISOString(),
      autoRetryExhausted: exhausted,
      uncertain: false,
      requiresConfirmation: false,
    });
  }

  async function reconcile(scopeId, id, evidence = {}, { timestamp = now() } = {}) {
    const job = await getJob(scopeId, id);
    if (!job) return null;
    const outcome = reconcilePrintJob(job, evidence);
    if (outcome.state === PRINT_JOB_STATES.PRINTED) {
      return updateJob(scopeId, id, {
        state: PRINT_JOB_STATES.PRINTED,
        status: PRINT_JOB_STATES.PRINTED,
        printedAt: new Date(timestamp).toISOString(),
        requiresConfirmation: false,
        uncertain: false,
        lastError: null,
        reconciliation: { code: outcome.code, source: outcome.source, at: new Date(timestamp).toISOString() },
      });
    }
    if (outcome.state === PRINT_JOB_STATES.PRINTING) {
      return updateJob(scopeId, id, {
        state: PRINT_JOB_STATES.PRINTING,
        status: PRINT_JOB_STATES.PRINTING,
        requiresConfirmation: true,
        reconciliation: { code: outcome.code, source: outcome.source, at: new Date(timestamp).toISOString() },
      });
    }
    if (outcome.state === PRINT_JOB_STATES.UNCERTAIN) {
      return updateJob(scopeId, id, {
        state: PRINT_JOB_STATES.UNCERTAIN,
        status: PRINT_JOB_STATES.UNCERTAIN,
        uncertain: true,
        requiresConfirmation: true,
        lastError: { code: outcome.code, message: outcome.message },
        reconciliation: { code: outcome.code, at: new Date(timestamp).toISOString() },
      });
    }
    if (outcome.state === PRINT_JOB_STATES.FAILED) {
      const delay = computePrintRetryDelay(Number(job.attempts || 0) + 1, { random });
      return updateJob(scopeId, id, {
        state: PRINT_JOB_STATES.FAILED,
        status: PRINT_JOB_STATES.FAILED,
        nextRetryAt: new Date(timestamp + delay).toISOString(),
        requiresConfirmation: false,
        uncertain: false,
        reconciliation: { code: outcome.code, source: outcome.source, at: new Date(timestamp).toISOString() },
      });
    }
    return job;
  }

  async function confirmUncertain(scopeId, id, decision, { newId = null } = {}) {
    const job = await getJob(scopeId, id);
    if (!job) return null;
    const { action, patch } = decideControlledConfirmation(job, decision, { newId, now: now() });
    if (action === 'create_reprint') {
      const reprint = await enqueuePrintJob(scopeId, patch);
      await updateJob(scopeId, id, {
        supersededBy: reprint.id,
        requiresConfirmation: false,
        uncertain: false,
        doNotAutoRetry: true,
        confirmationDecision: 'reprint',
        confirmedAt: new Date(now()).toISOString(),
      });
      return { action, job: reprint, source: await getJob(scopeId, id) };
    }
    const updated = await updateJob(scopeId, id, { ...patch, confirmationDecision: decision });
    return { action, job: updated };
  }

  async function requeueFailed(scopeId, id, { timestamp = now() } = {}) {
    const job = await getJob(scopeId, id);
    if (!job) return null;
    if (job.state === PRINT_JOB_STATES.PRINTED || job.state === PRINT_JOB_STATES.UNCERTAIN || job.state === PRINT_JOB_STATES.PRINTING) return job;
    return updateJob(scopeId, id, {
      state: PRINT_JOB_STATES.PENDING,
      status: PRINT_JOB_STATES.PENDING,
      attempts: 0,
      nextRetryAt: new Date(timestamp).toISOString(),
      lastError: null,
      autoRetryExhausted: false,
      doNotAutoRetry: false,
    });
  }

  async function listJobs(scopeId, { states = null } = {}) {
    let rowsForScope = await rows(scopeId);
    if (states?.length) rowsForScope = rowsForScope.filter((job) => states.includes(job.state));
    return rowsForScope;
  }

  async function listCounts(scopeId) {
    const scopeRows = await rows(scopeId);
    return summarizePrintQueue(scopeRows.filter((job) => !job.supersededBy));
  }

  async function listActionable(scopeId, { now: timestamp = now(), maxAutoAttempts = 5 } = {}) {
    const scopeRows = await rows(scopeId);
    const pending = scopeRows.filter((job) => job.state === PRINT_JOB_STATES.PENDING);
    const reconciliation = scopeRows.filter((job) => job.state === PRINT_JOB_STATES.PRINTING || job.state === PRINT_JOB_STATES.UNCERTAIN);
    const failedDue = scopeRows.filter((job) => isEligibleForAutoRetry(job, { now: timestamp, printerReachable: true, maxAutoAttempts }));
    return { pending, reconciliation, failedDue };
  }

  async function clearScope(scopeId) {
    const all = await db.getAll(STORES.PRINT_JOBS);
    for (const row of all) {
      if (row.scopeId === scopeId) await db.delete(STORES.PRINT_JOBS, row.id);
    }
  }

  async function clearByProperty(propertyId) {
    if (!propertyId) return;
    const all = await db.getAll(STORES.PRINT_JOBS);
    for (const row of all) {
      if (row.propertyId === propertyId) await db.delete(STORES.PRINT_JOBS, row.id);
    }
  }

  return {
    enqueuePrintJob,
    getJob,
    updateJob,
    markAttempt,
    applyPrintResult,
    reconcile,
    confirmUncertain,
    requeueFailed,
    listJobs,
    listCounts,
    listActionable,
    clearScope,
    clearByProperty,
  };
}
