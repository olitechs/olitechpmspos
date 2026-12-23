// Pure printer-recovery rules.
//
// Safety rules encoded here:
//  - A job is durably recorded BEFORE transmission.
//  - Printed jobs are never auto-retried or duplicated.
//  - Uncertain jobs (bytes may have reached the printer) are never blindly
//    auto-reprinted; they must be reconciled against server/agent records and,
//    if still unresolved, explicitly confirmed by a human.
//  - Failed jobs are retried only when the assigned/available printer is
//    reachable and bounded exponential backoff has elapsed.
//  - Pending jobs resume after reconnect/restart with the same ticket/order/
//    station identifiers and the same idempotency key.

export const PRINT_JOB_STATES = Object.freeze({
  PENDING: 'pending',
  PRINTING: 'printing',
  PRINTED: 'printed',
  FAILED: 'failed',
  UNCERTAIN: 'uncertain',
});

export const PRINT_RETRY_DEFAULTS = Object.freeze({
  baseMs: 2_000,
  maxMs: 60_000,
  maxAutoAttempts: 5,
  jitterRatio: 0.2,
});

export function computePrintRetryDelay(attempt, { baseMs = PRINT_RETRY_DEFAULTS.baseMs, maxMs = PRINT_RETRY_DEFAULTS.maxMs, random = Math.random, jitterRatio = PRINT_RETRY_DEFAULTS.jitterRatio } = {}) {
  const safeAttempt = Math.max(1, Number(attempt) || 1);
  const raw = Math.min(maxMs, baseMs * 2 ** (safeAttempt - 1));
  return Math.min(maxMs, Math.round(raw + raw * jitterRatio * random()));
}

export function classifyPrintResult(result, { fallbackState = PRINT_JOB_STATES.FAILED } = {}) {
  if (!result) return { state: fallbackState, code: 'NO_RESULT', message: 'No print result was returned.' };
  const outcome = String(result.outcome || '').toLowerCase();
  if (result.ok === true || outcome === 'printed') return { state: PRINT_JOB_STATES.PRINTED, code: result.code || null, message: null };
  if (outcome === 'pending' || result.status === 'printing' || result.status === 'queued' || result.code === 'PRINT_JOB_IN_PROGRESS') {
    return { state: PRINT_JOB_STATES.PRINTING, code: result.code || 'PRINT_IN_PROGRESS', message: result.message || 'Print agent is still processing this job.' };
  }
  if (outcome === 'uncertain' || result.status === 'uncertain' || result.code === 'PRINT_OUTCOME_UNCERTAIN') {
    return {
      state: PRINT_JOB_STATES.UNCERTAIN,
      code: result.code || 'PRINT_OUTCOME_UNCERTAIN',
      message: result.friendlyError || result.message || 'The printer may already have printed this job. Check the paper before reprinting.',
      requiresConfirmation: true,
    };
  }
  return {
    state: PRINT_JOB_STATES.FAILED,
    code: result.code || 'PRINT_FAILED',
    message: result.friendlyError || result.message || 'The print job could not be sent.',
  };
}

/**
 * @param {object} [options]
 * @param {object[]} [options.printers] List of available printers.
 * @param {object[]} [options.assignments] List of printer assignments.
 * Choose the best printer for a job: prefer the verified-connected original
 * printer, then a verified-connected printer assigned to the same assignment
 * type, then the original or assigned printer that is not explicitly offline.
 * Never falls back to an arbitrary unassigned printer.
 */
export function selectPrinterForJob(job, { printers = [], assignments = [] } = {}) {
  if (!job) return null;
  const byId = new Map(printers.map((printer) => [printer.id, printer]));
  const originalId = job.printerId || job.printer_id || null;
  const original = originalId ? byId.get(originalId) || null : null;
  const assignmentType = job.assignmentType || job.assignment_type || null;
  const assignedIds = new Set(
    assignments
      .filter((assignment) => assignment && (!assignmentType || assignment.assignment_type === assignmentType))
      .map((assignment) => assignment.printer_id),
  );
  if (originalId) assignedIds.add(originalId);
  const assigned = [...assignedIds].map((id) => byId.get(id)).filter(Boolean);
  const verifiedConnected = (printer) => printer.is_online !== false && (printer.last_status === 'connected' || printer.status === 'connected');
  if (original && original.is_online !== false && (verifiedConnected(original) || original.status === 'connected')) return original;
  const fallbackConnected = assigned.find((printer) => printer.id !== original?.id && verifiedConnected(printer));
  if (fallbackConnected) return fallbackConnected;
  if (original && original.is_online !== false && original.status !== 'offline' && original.status !== 'failed') return original;
  return assigned.find((printer) => printer.is_online !== false && printer.status !== 'offline' && printer.status !== 'failed') || null;
}

function normalizeQueueRows(rows = []) {
  return rows.map((row) => ({
    id: row.id || row.jobId || null,
    status: String(row.status || '').toLowerCase(),
    idempotencyKey: row.idempotencyKey || row.idempotency_key || null,
    retryOf: row.retry_of || row.retryOf || null,
    payload: row.payload || {},
    orderId: row.order_id || row.orderId || row.payload?.orderId || row.payload?.order_id || null,
    ticketId: row.ticket_id || row.ticketId || row.ticketId || row.ticket_id || row.payload?.ticketId || row.payload?.ticket_id || null,
  }));
}

/**
 * Reconcile a local print record against server print jobs and the print
 * agent's durable queue. Never treats "not found" as permission to reprint a
 * printing/uncertain job.
 */
export function reconcilePrintJob(job, { serverJobs = [], agentQueue = [] } = {}) {
  if (!job) return { state: PRINT_JOB_STATES.UNCERTAIN, resolved: false, reason: 'missing_job' };
  if (job.state === PRINT_JOB_STATES.PRINTED || job.status === PRINT_JOB_STATES.PRINTED) {
    return { state: PRINT_JOB_STATES.PRINTED, resolved: true, source: 'local', code: 'ALREADY_PRINTED' };
  }
  const jobKey = job.idempotencyKey || job.idempotency_key || job.id || null;
  const match = (row) => {
    if (!row) return false;
    if (row.id && (row.id === job.id || row.id === job.serverJobId)) return true;
    if (row.retryOf && (row.retryOf === job.id || row.retryOf === job.serverJobId)) return true;
    if (jobKey && row.idempotencyKey && row.idempotencyKey === jobKey) return true;
    if (jobKey && row.idempotencyKey === `fnb:${job.serverJobId || job.id}`) return true;
    if (row.payload?.offlineJobId && row.payload.offlineJobId === job.id) return true;
    return false;
  };
  const serverMatches = normalizeQueueRows(serverJobs).filter(match);
  const agentMatches = normalizeQueueRows(agentQueue).filter(match);

  const printed = [...serverMatches, ...agentMatches].find((row) => row.status === 'printed' || row.status === 'deduplicated' || row.status === 'completed');
  if (printed) return { state: PRINT_JOB_STATES.PRINTED, resolved: true, source: serverMatches.includes(printed) ? 'server' : 'agent', code: 'RECONCILED_PRINTED', evidence: printed };

  const inFlight = [...serverMatches, ...agentMatches].find((row) => ['printing', 'queued', 'pending', 'claimed', 'in_progress'].includes(row.status));
  if (inFlight) return { state: PRINT_JOB_STATES.PRINTING, resolved: true, source: serverMatches.includes(inFlight) ? 'server' : 'agent', code: 'RECONCILED_IN_PROGRESS', evidence: inFlight };

  const uncertain = [...serverMatches, ...agentMatches].find((row) => row.status === 'uncertain');
  if (uncertain || job.state === PRINT_JOB_STATES.PRINTING || job.state === PRINT_JOB_STATES.UNCERTAIN) {
    const failed = [...serverMatches, ...agentMatches].find((row) => ['failed', 'cancelled', 'error'].includes(row.status));
    if (failed && job.state !== PRINT_JOB_STATES.UNCERTAIN) {
      return { state: PRINT_JOB_STATES.FAILED, resolved: true, source: serverMatches.includes(failed) ? 'server' : 'agent', code: 'RECONCILED_FAILED', evidence: failed };
    }
    return {
      state: PRINT_JOB_STATES.UNCERTAIN,
      resolved: false,
      requiresConfirmation: true,
      code: 'PRINT_OUTCOME_UNKNOWN',
      message: 'The print outcome could not be confirmed. Check the paper before deciding whether to reprint.',
    };
  }

  const failed = [...serverMatches, ...agentMatches].find((row) => ['failed', 'cancelled', 'error'].includes(row.status));
  if (failed) return { state: PRINT_JOB_STATES.FAILED, resolved: true, source: serverMatches.includes(failed) ? 'server' : 'agent', code: 'RECONCILED_FAILED', evidence: failed };

  return { state: job.state || job.status || PRINT_JOB_STATES.FAILED, resolved: true, code: 'NO_CONTRADICTING_EVIDENCE' };
}

export function isEligibleForAutoRetry(job, { now = Date.now(), printerReachable = false, maxAutoAttempts = PRINT_RETRY_DEFAULTS.maxAutoAttempts } = {}) {
  if (!job) return false;
  const state = job.state || job.status;
  if (state !== PRINT_JOB_STATES.FAILED) return false; // pending is resumed by queue drain; uncertain needs confirmation
  if (job.uncertain === true || job.requiresConfirmation === true || job.doNotAutoRetry === true) return false;
  if (Number(job.attempts || 0) >= maxAutoAttempts) return false;
  if (job.nextRetryAt && new Date(job.nextRetryAt).getTime() > now) return false;
  if (!printerReachable) return false;
  return true;
}

export function isPendingResumable(job) {
  if (!job) return false;
  const state = job.state || job.status;
  if (state === PRINT_JOB_STATES.PENDING) return true;
  if (state === PRINT_JOB_STATES.PRINTING) {
    // A printing record left behind after restart/crash must be reconciled
    // first; it is never blindly resent.
    return false;
  }
  return false;
}

export function needsReconciliation(job) {
  const state = job?.state || job?.status;
  return state === PRINT_JOB_STATES.PRINTING || state === PRINT_JOB_STATES.UNCERTAIN;
}

export function decideControlledConfirmation(job, decision, { newId = null, now = Date.now() } = {}) {
  if (!job) throw new Error('A print job is required.');
  const state = job.state || job.status;
  if (state !== PRINT_JOB_STATES.UNCERTAIN && state !== PRINT_JOB_STATES.PRINTING) {
    throw new Error('Only printing/uncertain jobs require controlled confirmation.');
  }
  if (decision === 'printed') {
    return {
      action: 'mark_printed',
      patch: {
        state: PRINT_JOB_STATES.PRINTED,
        status: PRINT_JOB_STATES.PRINTED,
        requiresConfirmation: false,
        uncertain: false,
        confirmedBy: 'manual',
        confirmedAt: new Date(now).toISOString(),
        lastError: null,
      },
    };
  }
  if (decision === 'reprint') {
    if (!newId) throw new Error('An explicit reprint requires a new job id so the agent does not suppress it.');
    return {
      action: 'create_reprint',
      patch: {
        ...job,
        id: newId,
        idempotencyKey: newId,
        parentJobId: job.id,
        retryOf: job.id,
        state: PRINT_JOB_STATES.PENDING,
        status: PRINT_JOB_STATES.PENDING,
        attempts: 0,
        nextRetryAt: new Date(now).toISOString(),
        requiresConfirmation: false,
        uncertain: false,
        manualReprint: true,
        createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
        lastError: null,
        printerSnapshot: job.printerSnapshot || null,
      },
    };
  }
  if (decision === 'not_printed' || decision === 'discard') {
    return {
      action: 'mark_failed',
      patch: {
        state: PRINT_JOB_STATES.FAILED,
        status: PRINT_JOB_STATES.FAILED,
        requiresConfirmation: false,
        uncertain: false,
        doNotAutoRetry: true,
        confirmedBy: 'manual',
        confirmedAt: new Date(now).toISOString(),
        lastError: { code: 'CONFIRMED_NOT_PRINTED', message: 'Staff confirmed the ticket did not print.' },
        nextRetryAt: null,
      },
    };
  }
  throw new Error(`Unsupported print confirmation decision: ${decision}`);
}

export function summarizePrintQueue(jobs = []) {
  const counts = { pending: 0, printing: 0, printed: 0, failed: 0, uncertain: 0, total: jobs.length };
  for (const job of jobs) {
    const state = job.state || job.status;
    if (counts[state] !== undefined) counts[state] += 1;
  }
  counts.pendingCount = counts.pending + counts.printing + counts.failed + counts.uncertain;
  counts.needsAttention = counts.failed + counts.uncertain;
  return counts;
}

export function describePrintState(state) {
  switch (state) {
    case PRINT_JOB_STATES.PENDING: return 'Queued';
    case PRINT_JOB_STATES.PRINTING: return 'Printing (awaiting confirmation)';
    case PRINT_JOB_STATES.PRINTED: return 'Printed';
    case PRINT_JOB_STATES.FAILED: return 'Failed - will retry';
    case PRINT_JOB_STATES.UNCERTAIN: return 'Uncertain - check paper';
    default: return 'Unknown';
  }
}
