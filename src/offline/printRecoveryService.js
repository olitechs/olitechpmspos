// Automatic printer recovery coordinator.
//
// Runs independently of internet connectivity: the local print agent talks to
// LAN/USB/Windows printers even when Supabase is unreachable. When online it
// also reconciles uncertain/printing jobs against fnb_print_jobs. It never
// prints a sale twice: uncertain outcomes require reconciliation or explicit
// human confirmation, and printed records are terminal.

import { getPrintRepository } from './printJournal.js';
import { withCrossTabLock } from './lock.js';
import { createUuid } from './scope.js';
import {
  PRINT_JOB_STATES,
  isEligibleForAutoRetry,
  isPendingResumable,
  needsReconciliation,
  selectPrinterForJob,
} from './printRecoveryCore.js';

const DEFAULT_AGENT_URL = 'http://127.0.0.1:8631';

function normalizeAgentBase(url) {
  const value = String(url || DEFAULT_AGENT_URL).trim().replace(/\/+$/, '').replace(/\/(?:api|print-agent)$/i, '');
  return value || DEFAULT_AGENT_URL;
}

export async function probePrintAgent(printer, { timeoutMs = 3000, fetchImpl = fetch } = {}) {
  if (!printer) return false;
  const base = normalizeAgentBase(printer.agent_url || printer.agentUrl);
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(`${base}/health`, { signal: controller.signal });
      if (!response?.ok) return false;
      const data = await response.json().catch(() => ({}));
      return data?.ok !== false;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

export async function fetchAgentQueue(printer, { timeoutMs = 3000, fetchImpl = fetch } = {}) {
  if (!printer) return [];
  const base = normalizeAgentBase(printer.agent_url || printer.agentUrl);
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${base}/queue`, { signal: controller.signal });
      if (!response?.ok) return [];
      const data = await response.json().catch(() => ({}));
      const rows = data?.jobs || data?.queue || (Array.isArray(data) ? data : []);
      return Array.isArray(rows) ? rows : [];
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return [];
  }
}

function printerReachability(printer) {
  if (!printer) return false;
  if (printer.is_online === false) return false;
  if (['offline', 'failed', 'error', 'not_configured'].includes(String(printer.status || printer.last_status || '').toLowerCase())) return false;
  return true;
}

export function createPrintRecoveryService({
  repository = null,
  scopeProvider = () => null,
  propertyIdProvider = () => null,
  listPrinters = async () => [],
  listAssignments = async () => [],
  getServerJobs = async () => [],
  probePrinter = probePrintAgent,
  getAgentQueue = fetchAgentQueue,
  sendJob = null,
  now = () => Date.now(),
  onState = () => {},
  lock = (key, fn) => withCrossTabLock(key, fn),
  maxAttemptsPerPass = 25,
} = {}) {
  const repo = repository || getPrintRepository();
  let running = false;
  let stopped = false;
  let summary = { running: false, lastRunAt: null, lastError: null, lastResult: null };

  const emit = (next) => {
    summary = { ...summary, ...next };
    onState(summary);
  };

  async function defaultSend(job, printer) {
    // Loaded lazily so the recovery service can be unit-tested without the
    // browser Supabase/transport module graph.
    const { printToPrinter } = await import('@/services/printService');
    return printToPrinter(printer, job.contentHtml || '', {
      propertyId: job.propertyId || propertyIdProvider(),
      jobType: job.jobType || 'document',
      copyType: job.copyType || null,
      title: job.title || 'OliTechs Print',
      assignmentType: job.assignmentType || 'document',
      payload: {
        ...(job.payload || {}),
        offlineJobId: job.id,
        ticketId: job.ticketId || job.payload?.ticketId || null,
        orderId: job.orderId || job.payload?.orderId || null,
        stationId: job.stationId || job.payload?.stationId || null,
      },
      retryOf: job.retryOf || null,
      thermalText: job.thermalText || null,
      thermalBase64: job.thermalBase64 || null,
      idempotencyKey: job.idempotencyKey || job.id,
      existingServerJobId: job.serverJobId || null,
      skipLocalJournal: true,
    });
  }

  async function loadServerConfig() {
    let printers = [];
    let assignments = [];
    let serverReachable = false;
    try {
      const [p, a] = await Promise.all([listPrinters(), listAssignments()]);
      printers = Array.isArray(p) ? p : [];
      assignments = Array.isArray(a) ? a : [];
      serverReachable = true;
    } catch {
      serverReachable = false;
    }
    return { printers, assignments, serverReachable };
  }

  function resolvePrinter(job, config) {
    const selected = selectPrinterForJob(
      { ...job, printerId: job.printerId, assignmentType: job.assignmentType },
      { printers: config.printers, assignments: config.assignments },
    );
    if (selected) return selected;
    if (job.printerSnapshot) return job.printerSnapshot;
    return null;
  }

  async function sendOne(job, printer) {
    await repo.markAttempt(job.scopeId, job.id, { printerId: printer?.id || null, timestamp: now() });
    let result;
    try {
      result = await (sendJob || defaultSend)(job, printer);
    } catch (error) {
      result = { ok: false, outcome: 'failed', code: error?.code || 'PRINT_DISPATCH_ERROR', friendlyError: error?.message || 'Print dispatch failed.' };
    }
    const updated = await repo.applyPrintResult(job.scopeId, job.id, result);
    // A job originally created while offline has no server row yet. Record the
    // first server job id created when connectivity returned without changing
    // the stable agent idempotency key/ticket identity.
    if (result?.jobId && !job.serverJobId) {
      const linked = await repo.updateJob(job.scopeId, job.id, { serverJobId: result.jobId });
      return { job: linked || updated, result };
    }
    return { job: updated, result };
  }

  async function recoverOnce({ reason = 'manual' } = {}) {
    if (running || stopped) return { skipped: true, reason };
    const scopeId = scopeProvider();
    if (!scopeId) return { skipped: true, reason: 'no-scope' };
    running = true;
    emit({ running: true, lastError: null });
    try {
      const outcome = await lock(`print-recovery:${scopeId}`, async () => {
        const jobs = await repo.listJobs(scopeId);
        if (!jobs.length) return { scanned: 0, reconciled: 0, sent: 0, printed: 0, failed: 0, uncertain: 0 };
        const propertyId = propertyIdProvider() || jobs[0]?.propertyId || null;
        const config = await loadServerConfig();

        let serverJobs = [];
        if (config.serverReachable) {
          try { serverJobs = await getServerJobs(propertyId); } catch { serverJobs = []; }
        }

        const result = { scanned: jobs.length, reconciled: 0, sent: 0, printed: 0, failed: 0, uncertain: 0 };
        const agentQueues = new Map();
        const getQueueFor = async (printer) => {
          const base = normalizeAgentBase(printer?.agent_url || printer?.agentUrl);
          if (!agentQueues.has(base)) agentQueues.set(base, await getAgentQueue(printer).catch(() => []));
          return agentQueues.get(base);
        };
        const sentThisPass = new Set();

        for (const job of jobs) {
          if (sentThisPass.size >= maxAttemptsPerPass) break;
          if (job.state === PRINT_JOB_STATES.PRINTED) continue;
          if (job.supersededBy || job.confirmationDecision === 'reprint') continue;

          if (needsReconciliation(job)) {
            const printer = resolvePrinter(job, config);
            const agentQueue = printer ? await getQueueFor(printer) : [];
            const reconciled = await repo.reconcile(scopeId, job.id, { serverJobs, agentQueue }, { timestamp: now() });
            result.reconciled += 1;
            if (reconciled?.state === PRINT_JOB_STATES.PRINTED) { result.printed += 1; continue; }
            if (reconciled?.state === PRINT_JOB_STATES.FAILED && !isEligibleForAutoRetry(reconciled, { now: now(), printerReachable: true })) continue;
            if (reconciled?.state !== PRINT_JOB_STATES.FAILED) continue;
            const retryPrinter = resolvePrinter(reconciled, config);
            if (!retryPrinter || !(await probePrinter(retryPrinter))) continue;
            sentThisPass.add(reconciled.id);
            const sendResult = await sendOne(reconciled, retryPrinter);
            result.sent += 1;
            if (sendResult.job?.state === PRINT_JOB_STATES.PRINTED) result.printed += 1;
            else if (sendResult.job?.state === PRINT_JOB_STATES.UNCERTAIN) { result.uncertain += 1; result.failed += 0; }
            else if (sendResult.job?.state === PRINT_JOB_STATES.FAILED) result.failed += 1;
            continue;
          }

          const pending = isPendingResumable(job);
          const failedDue = job.state === PRINT_JOB_STATES.FAILED && Number(job.attempts || 0) < 5;
          if (!pending && !failedDue) continue;
          if (failedDue && !isEligibleForAutoRetry(job, { now: now(), printerReachable: true })) continue;

          const printer = resolvePrinter(job, config);
          if (!printer) continue;
          // Verify the printer/agent is actually reachable before auto-retrying.
          // A stored snapshot can still target a LAN agent while the cloud is down.
          const reachable = await probePrinter(printer);
          if (!reachable) continue;
          if (!pending && !isEligibleForAutoRetry(job, { now: now(), printerReachable: reachable })) continue;

          sentThisPass.add(job.id);
          const sendResult = await sendOne(job, printer);
          result.sent += 1;
          if (sendResult.job?.state === PRINT_JOB_STATES.PRINTED) result.printed += 1;
          else if (sendResult.job?.state === PRINT_JOB_STATES.UNCERTAIN) result.uncertain += 1;
          else if (sendResult.job?.state === PRINT_JOB_STATES.FAILED) result.failed += 1;
        }
        return result;
      });

      if (outcome?.skipped === 'locked') {
        return outcome;
      }
      const counts = await repo.listCounts(scopeId);
      emit({ running: false, lastRunAt: new Date(now()).toISOString(), lastResult: { ...outcome, counts } });
      return { ...outcome, counts, reason };
    } catch (error) {
      emit({ running: false, lastRunAt: new Date(now()).toISOString(), lastError: { code: error?.code || 'PRINT_RECOVERY_ERROR', message: error?.message || 'Print recovery failed.' } });
      return { error: { code: error?.code || 'PRINT_RECOVERY_ERROR', message: error?.message || 'Print recovery failed.' } };
    } finally {
      running = false;
    }
  }

  async function confirmJob(jobId, decision) {
    const scopeId = scopeProvider();
    if (!scopeId) throw new Error('No active print scope.');
    const result = await repo.confirmUncertain(scopeId, jobId, decision, { newId: createUuid() });
    if (result?.action === 'create_reprint') {
      // The new job is pending; recovery pass prints it via the assigned
      // printer with a fresh idempotency key (deliberate reprint).
      await recoverOnce({ reason: 'manual-reprint' });
    }
    await emitCounts();
    return result;
  }

  async function retryJob(jobId) {
    const scopeId = scopeProvider();
    if (!scopeId) throw new Error('No active print scope.');
    const job = await repo.getJob(scopeId, jobId);
    if (!job) throw new Error('Print job not found.');
    if (job.state === PRINT_JOB_STATES.UNCERTAIN || job.state === PRINT_JOB_STATES.PRINTING) {
      throw new Error('Uncertain print jobs require controlled confirmation before reprinting.');
    }
    if (job.state === PRINT_JOB_STATES.PRINTED) return job;
    if (job.state === PRINT_JOB_STATES.FAILED) {
      await repo.updateJob(scopeId, jobId, {
        state: PRINT_JOB_STATES.PENDING,
        status: PRINT_JOB_STATES.PENDING,
        attempts: 0,
        nextRetryAt: new Date(now()).toISOString(),
        lastError: null,
        autoRetryExhausted: false,
        doNotAutoRetry: false,
      });
    }
    await recoverOnce({ reason: 'manual-retry' });
    return repo.getJob(scopeId, jobId);
  }

  async function emitCounts() {
    const scopeId = scopeProvider();
    if (!scopeId) return;
    try {
      const counts = await repo.listCounts(scopeId);
      emit({ counts });
    } catch { /* ignore */ }
  }

  function stop() { stopped = true; }

  return { recoverOnce, confirmJob, retryJob, stop, getSummary: () => summary };
}
