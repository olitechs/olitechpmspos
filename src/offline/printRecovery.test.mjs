import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createMemoryAdapter, createOfflineDatabase, resetBrowserOfflineDatabaseForTests } from './db.js';
import { createPrintJobRepository } from './printJobRepository.js';
import { PRINT_JOB_STATES, computePrintRetryDelay, decideControlledConfirmation, isEligibleForAutoRetry, selectPrinterForJob, summarizePrintQueue } from './printRecoveryCore.js';
import { createPrintRecoveryService } from './printRecoveryService.js';
import { beginPrintJob, bindServerPrintJob, listLocalPrintJobs, recordPrintOutcome, resetPrintJournalForTests, setActivePrintScope } from './printJournal.js';

const SCOPE = 'u:user-a:p:property-a';
const PRINTER = {
  id: 'printer-1',
  name: 'Kitchen LAN printer',
  connection_type: 'network_ip',
  ip_address: '192.168.1.50',
  port: 9100,
  agent_url: 'http://127.0.0.1:8631',
  is_online: true,
  last_status: 'connected',
  status: 'connected',
};

function createHarness({ initial, sendJob, probePrinter = true, getAgentQueue = async () => [], getServerJobs = async () => [], listPrinters = async () => [PRINTER], listAssignments = async () => [] } = {}) {
  const adapter = createMemoryAdapter(initial || {});
  const db = createOfflineDatabase(adapter);
  let clock = 100_000;
  const now = () => clock;
  const repo = createPrintJobRepository({ db, now, random: () => 0 });
  const sends = [];
  const probes = [];
  const service = createPrintRecoveryService({
    repository: repo,
    scopeProvider: () => SCOPE,
    propertyIdProvider: () => 'property-a',
    listPrinters,
    listAssignments,
    getServerJobs,
    probePrinter: async (printer) => {
      probes.push(printer?.id || null);
      return typeof probePrinter === 'function' ? probePrinter(printer) : probePrinter;
    },
    getAgentQueue: async (printer) => getAgentQueue(printer),
    sendJob: async (job, printer) => {
      sends.push({ job, printer });
      return sendJob ? sendJob(job, printer, sends.length) : { ok: true, outcome: 'printed' };
    },
    now,
    lock: async (_key, fn) => fn(),
  });
  return {
    adapter, db, repo, service, sends, probes,
    advance(ms) { clock += ms; },
    get clock() { return clock; },
    setClock(value) { clock = value; },
  };
}

test('print recovery 8. failed printer job retries with bounded backoff when the printer is reachable, preserving identity', async () => {
  const h = createHarness({
    probePrinter: async () => h.probesEnabled,
    sendJob: async (job) => (h.sends.length === 1
      ? { ok: false, outcome: 'failed', code: 'PAPER_JAM', friendlyError: 'Paper jam' }
      : { ok: true, outcome: 'printed' }),
  });
  h.probesEnabled = false;
  const job = await h.repo.enqueuePrintJob(SCOPE, {
    propertyId: 'property-a',
    printerId: PRINTER.id,
    printerSnapshot: PRINTER,
    assignmentType: 'order',
    jobType: 'kot',
    ticketId: 'ticket-77',
    orderId: 'order-9',
    stationId: 'kitchen',
    payload: { orderId: 'order-9', ticketId: 'ticket-77', lines: [{ name: 'Steak', qty: 1 }] },
    idempotencyKey: 'stable-ticket-key-77',
  });

  // Printer/agent unreachable: no transmission attempt.
  await h.service.recoverOnce({ reason: 'offline-printer' });
  assert.equal(h.sends.length, 0);
  assert.equal((await h.repo.getJob(SCOPE, job.id)).state, PRINT_JOB_STATES.PENDING);

  // Printer reachable, first transmission fails cleanly.
  h.probesEnabled = true;
  await h.service.recoverOnce({ reason: 'printer-back' });
  let stored = await h.repo.getJob(SCOPE, job.id);
  assert.equal(h.sends.length, 1);
  assert.equal(stored.state, PRINT_JOB_STATES.FAILED);
  assert.equal(stored.attempts, 1);
  assert.equal(stored.lastError.code, 'PAPER_JAM');
  assert.ok(new Date(stored.nextRetryAt).getTime() > h.clock);

  // Before nextRetryAt -> no retry. After backoff -> retried and printed.
  await h.service.recoverOnce({ reason: 'too-early' });
  assert.equal(h.sends.length, 1);
  const wait = new Date(stored.nextRetryAt).getTime() - h.clock;
  assert.ok(wait > 0 && wait <= 60_000);
  h.advance(wait + 1);
  const result = await h.service.recoverOnce({ reason: 'retry-due' });
  stored = await h.repo.getJob(SCOPE, job.id);
  assert.equal(stored.state, PRINT_JOB_STATES.PRINTED);
  assert.equal(stored.attempts, 2);
  assert.equal(stored.uncertain, false);
  assert.equal(result.printed, 1);

  // Every attempt preserved the stable ticket/order/station/job identifiers.
  assert.equal(h.sends.length, 2);
  for (const { job: sent } of h.sends) {
    assert.equal(sent.id, job.id);
    assert.equal(sent.ticketId, 'ticket-77');
    assert.equal(sent.orderId, 'order-9');
    assert.equal(sent.stationId, 'kitchen');
    assert.equal(sent.idempotencyKey, 'stable-ticket-key-77');
  }
  // Bounded retry delay helper never exceeds cap.
  assert.equal(computePrintRetryDelay(20, { maxMs: 60_000, random: () => 0.5 }), 60_000);
});

test('print recovery 9. a printed ticket is terminal and is never transmitted again', async () => {
  const h = createHarness();
  const job = await h.repo.enqueuePrintJob(SCOPE, {
    propertyId: 'property-a', printerId: PRINTER.id, printerSnapshot: PRINTER,
    payload: { orderId: 'order-1', ticketId: 'ticket-1' },
  });
  await h.service.recoverOnce({ reason: 'first' });
  assert.equal(h.sends.length, 1);
  assert.equal((await h.repo.getJob(SCOPE, job.id)).state, PRINT_JOB_STATES.PRINTED);

  await h.service.recoverOnce({ reason: 'again' });
  await h.service.recoverOnce({ reason: 'again-2' });
  assert.equal(h.sends.length, 1);
  const counts = await h.repo.listCounts(SCOPE);
  assert.equal(counts.printed, 1);
  assert.equal(counts.pendingCount, 0);
  // Direct update cannot downgrade or rewrite a printed record.
  const after = await h.repo.applyPrintResult(SCOPE, job.id, { ok: false, outcome: 'failed' });
  assert.equal(after.state, PRINT_JOB_STATES.PRINTED);
  // Printed jobs cannot be manually retried either.
  await h.service.retryJob(job.id);
  assert.equal(h.sends.length, 1);
});

test('print recovery 10. uncertain outcomes are reconciled against server/agent evidence and never blindly auto-reprinted', async () => {
  let agentQueue = [];
  let serverJobs = [];
  const h = createHarness({
    getAgentQueue: async () => agentQueue,
    getServerJobs: async () => serverJobs,
    sendJob: async () => ({ ok: false, outcome: 'uncertain', code: 'PRINT_OUTCOME_UNCERTAIN', friendlyError: 'Connection lost after send' }),
  });
  const job = await h.repo.enqueuePrintJob(SCOPE, {
    propertyId: 'property-a', printerId: PRINTER.id, printerSnapshot: PRINTER,
    ticketId: 'ticket-u1', orderId: 'order-u1',
  });
  await h.service.recoverOnce({ reason: 'send' });
  let stored = await h.repo.getJob(SCOPE, job.id);
  assert.equal(stored.state, PRINT_JOB_STATES.UNCERTAIN);
  assert.equal(stored.requiresConfirmation, true);
  assert.equal(stored.uncertain, true);
  assert.equal(h.sends.length, 1);
  assert.equal(isEligibleForAutoRetry(stored, { now: h.clock + 999999, printerReachable: true }), false);

  // No evidence anywhere: must stay uncertain and not resend.
  await h.service.recoverOnce({ reason: 'no-evidence' });
  stored = await h.repo.getJob(SCOPE, job.id);
  assert.equal(stored.state, PRINT_JOB_STATES.UNCERTAIN);
  assert.equal(h.sends.length, 1);

  // Agent queue proves the ticket printed: reconcile without resending.
  agentQueue = [{ id: 'agent-row-1', status: 'printed', payload: { offlineJobId: job.id } }];
  await h.service.recoverOnce({ reason: 'evidence' });
  stored = await h.repo.getJob(SCOPE, job.id);
  assert.equal(stored.state, PRINT_JOB_STATES.PRINTED);
  assert.equal(stored.reconciliation.code, 'RECONCILED_PRINTED');
  assert.equal(h.sends.length, 1);

  // Server evidence also reconciles a different uncertain job.
  const job2 = await h.repo.enqueuePrintJob(SCOPE, {
    propertyId: 'property-a', printerId: PRINTER.id, printerSnapshot: PRINTER,
    ticketId: 'ticket-u2', orderId: 'order-u2',
  });
  agentQueue = [];
  await h.service.recoverOnce({ reason: 'send-2' });
  assert.equal((await h.repo.getJob(SCOPE, job2.id)).state, PRINT_JOB_STATES.UNCERTAIN);
  serverJobs = [{ id: job2.id, status: 'printed', idempotency_key: job2.idempotencyKey }];
  await h.service.recoverOnce({ reason: 'server-evidence' });
  assert.equal((await h.repo.getJob(SCOPE, job2.id)).state, PRINT_JOB_STATES.PRINTED);
});

test('print recovery 10b. controlled confirmation: printed, not printed/discard, and explicit reprint use a new job id/key', async () => {
  let failOutcome = 'uncertain';
  const h = createHarness({
    sendJob: async (job) => (failOutcome === 'uncertain'
      ? { ok: false, outcome: 'uncertain', code: 'PRINT_OUTCOME_UNCERTAIN' }
      : { ok: true, outcome: 'printed' }),
  });
  const confirmPrinted = await h.repo.enqueuePrintJob(SCOPE, { propertyId: 'property-a', printerId: PRINTER.id, printerSnapshot: PRINTER, ticketId: 't-printed' });
  await h.service.recoverOnce({ reason: 'uncertain' });
  assert.equal((await h.repo.getJob(SCOPE, confirmPrinted.id)).state, PRINT_JOB_STATES.UNCERTAIN);
  const before = h.sends.length;
  const confirmed = await h.service.confirmJob(confirmPrinted.id, 'printed');
  assert.equal(confirmed.action, 'mark_printed');
  assert.equal(confirmed.job.state, PRINT_JOB_STATES.PRINTED);
  await h.service.recoverOnce({ reason: 'after-confirm' });
  assert.equal(h.sends.length, before);

  // "discard"/not printed: terminal failed with no automatic retry, but manual retry works.
  const discardJob = await h.repo.enqueuePrintJob(SCOPE, { propertyId: 'property-a', printerId: PRINTER.id, printerSnapshot: PRINTER, ticketId: 't-discard' });
  await h.service.recoverOnce({ reason: 'uncertain-2' });
  assert.equal((await h.repo.getJob(SCOPE, discardJob.id)).state, PRINT_JOB_STATES.UNCERTAIN);
  const discarded = await h.service.confirmJob(discardJob.id, 'not_printed');
  assert.equal(discarded.job.state, PRINT_JOB_STATES.FAILED);
  assert.equal(discarded.job.doNotAutoRetry, true);
  const sendsAfterDiscard = h.sends.length;
  h.advance(10 * 60_000);
  await h.service.recoverOnce({ reason: 'no-auto-retry' });
  assert.equal(h.sends.length, sendsAfterDiscard);
  failOutcome = 'printed';
  await h.service.retryJob(discardJob.id);
  assert.equal((await h.repo.getJob(SCOPE, discardJob.id)).state, PRINT_JOB_STATES.PRINTED);

  // Explicit reprint creates a brand-new pending job with a new id/idempotency
  // key and supersedes the uncertain original; original is not resent.
  const reprintSource = await h.repo.enqueuePrintJob(SCOPE, { propertyId: 'property-a', printerId: PRINTER.id, printerSnapshot: PRINTER, ticketId: 't-reprint' });
  failOutcome = 'uncertain';
  await h.service.recoverOnce({ reason: 'uncertain-3' });
  assert.equal((await h.repo.getJob(SCOPE, reprintSource.id)).state, PRINT_JOB_STATES.UNCERTAIN);
  const sendsBeforeReprint = h.sends.length;
  failOutcome = 'printed';
  const reprint = await h.service.confirmJob(reprintSource.id, 'reprint');
  assert.equal(reprint.action, 'create_reprint');
  assert.notEqual(reprint.job.id, reprintSource.id);
  assert.equal(reprint.job.retryOf, reprintSource.id);
  assert.notEqual(reprint.job.idempotencyKey, reprintSource.idempotencyKey);
  assert.equal(reprint.job.idempotencyKey, reprint.job.id);
  const original = await h.repo.getJob(SCOPE, reprintSource.id);
  assert.equal(original.supersededBy, reprint.job.id);
  assert.equal(original.state, PRINT_JOB_STATES.UNCERTAIN);
  assert.equal(h.sends.length, sendsBeforeReprint + 1);
  assert.equal(h.sends[h.sends.length - 1].job.id, reprint.job.id);
  const counts = await h.repo.listCounts(SCOPE);
  assert.equal(summarizePrintQueue([original, reprint.job]).total, 2);
  assert.ok(counts.printed >= 1);
});

test('print recovery 11. durable journaling survives a print-agent/browser restart and crash-left printing jobs are reconciled, not resent', async () => {
  const adapter = createMemoryAdapter();
  let clock = 500_000;
  const now = () => clock;
  const repoBeforeRestart = createPrintJobRepository({ db: createOfflineDatabase(adapter), now });
  const pending = await repoBeforeRestart.enqueuePrintJob(SCOPE, {
    propertyId: 'property-a', printerId: PRINTER.id, printerSnapshot: PRINTER,
    assignmentType: 'order', jobType: 'kot', ticketId: 'ticket-restart', orderId: 'order-restart', stationId: 'bar',
    payload: { orderId: 'order-restart', ticketId: 'ticket-restart' },
    idempotencyKey: 'restart-key',
  });
  const leftPrinting = await repoBeforeRestart.enqueuePrintJob(SCOPE, {
    propertyId: 'property-a', printerId: PRINTER.id, printerSnapshot: PRINTER,
    ticketId: 'ticket-printing', orderId: 'order-printing', idempotencyKey: 'printing-key',
  });
  const missingAfterCrash = await repoBeforeRestart.enqueuePrintJob(SCOPE, {
    propertyId: 'property-a', printerId: PRINTER.id, printerSnapshot: PRINTER,
    ticketId: 'ticket-lost', orderId: 'order-lost', idempotencyKey: 'lost-key',
  });
  await repoBeforeRestart.markAttempt(SCOPE, leftPrinting.id, { printerId: PRINTER.id, timestamp: clock });
  await repoBeforeRestart.markAttempt(SCOPE, missingAfterCrash.id, { printerId: PRINTER.id, timestamp: clock });

  // New process/repository over the same durable storage.
  clock += 1_000;
  const db2 = createOfflineDatabase(adapter);
  const repoAfterRestart = createPrintJobRepository({ db: db2, now });
  const sends = [];
  const service = createPrintRecoveryService({
    repository: repoAfterRestart,
    scopeProvider: () => SCOPE,
    propertyIdProvider: () => 'property-a',
    listPrinters: async () => [PRINTER],
    listAssignments: async () => [],
    getServerJobs: async () => [],
    getAgentQueue: async () => [{ id: 'agent-inflight', status: 'printing', idempotencyKey: 'printing-key' }],
    probePrinter: async () => true,
    sendJob: async (job) => { sends.push(job); return { ok: true, outcome: 'printed' }; },
    now,
    lock: async (_key, fn) => fn(),
  });
  const result = await service.recoverOnce({ reason: 'agent-restart' });
  assert.equal(result.sent, 1);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].id, pending.id);
  assert.equal(sends[0].ticketId, 'ticket-restart');
  assert.equal(sends[0].orderId, 'order-restart');
  assert.equal(sends[0].stationId, 'bar');
  assert.equal(sends[0].idempotencyKey, 'restart-key');
  assert.equal((await repoAfterRestart.getJob(SCOPE, pending.id)).state, PRINT_JOB_STATES.PRINTED);
  assert.equal((await repoAfterRestart.getJob(SCOPE, leftPrinting.id)).state, PRINT_JOB_STATES.PRINTING);
  assert.equal((await repoAfterRestart.getJob(SCOPE, leftPrinting.id)).requiresConfirmation, true);
  assert.equal((await repoAfterRestart.getJob(SCOPE, missingAfterCrash.id)).state, PRINT_JOB_STATES.UNCERTAIN);
  assert.equal((await repoAfterRestart.getJob(SCOPE, missingAfterCrash.id)).requiresConfirmation, true);
});

test('print recovery: job journal persists before transmission and links the server job idempotently', async () => {
  resetBrowserOfflineDatabaseForTests();
  resetPrintJournalForTests();
  const scope = 'u:journal-user:p:journal-property';
  setActivePrintScope(scope);
  const local = await beginPrintJob({
    propertyId: 'journal-property', printer: PRINTER, assignmentType: 'receipt', jobType: 'receipt',
    title: 'Receipt', contentHtml: '<p>Receipt</p>', thermalText: 'Receipt', payload: { orderId: 'order-j' },
  });
  assert.ok(local?.id);
  assert.equal(local.state, PRINT_JOB_STATES.PENDING);
  let jobs = await listLocalPrintJobs(scope);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].id, local.id);
  const bound = await bindServerPrintJob(local, 'server-job-1');
  assert.equal(bound.serverJobId, 'server-job-1');
  assert.equal(bound.idempotencyKey, 'server-job-1');
  await recordPrintOutcome(bound, { ok: true, outcome: 'printed' });
  jobs = await listLocalPrintJobs(scope);
  assert.equal(jobs[0].state, PRINT_JOB_STATES.PRINTED);
  resetPrintJournalForTests();
  resetBrowserOfflineDatabaseForTests();
});

test('printer selection prefers the assigned connected printer and never picks an unassigned one', () => {
  const printers = [
    { id: 'p-off', status: 'offline', is_online: false },
    { id: 'p-on', status: 'connected', is_online: true },
    { id: 'p-unassigned', status: 'connected', is_online: true },
  ];
  const assignments = [{ assignment_type: 'order', printer_id: 'p-on' }];
  const selected = selectPrinterForJob({ printerId: 'p-off', assignmentType: 'order' }, { printers, assignments });
  assert.equal(selected.id, 'p-on');
  // With no assignment for the type, the offline original is not replaced by
  // an arbitrary unassigned printer.
  assert.equal(selectPrinterForJob({ printerId: 'p-off', assignmentType: 'order' }, { printers, assignments: [] }), null);
  assert.equal(selectPrinterForJob({ printerId: 'p-missing', assignmentType: 'receipt' }, { printers, assignments: [] }), null);
  assert.throws(() => decideControlledConfirmation({ id: 'x', state: PRINT_JOB_STATES.PRINTED }, 'printed'));
  assert.equal(decideControlledConfirmation({ id: 'x', state: PRINT_JOB_STATES.UNCERTAIN }, 'printed').action, 'mark_printed');
});

test('printer recovery source contract: local journal before cloud/transmission, offline LAN path, uncertain status preserved', async () => {
  const service = await readFile(new URL('../services/printService.js', import.meta.url), 'utf8');
  const recovery = await readFile(new URL('./printRecoveryService.js', import.meta.url), 'utf8');
  const printerService = await readFile(new URL('../services/printerService.js', import.meta.url), 'utf8');
  const journal = await readFile(new URL('./printJournal.js', import.meta.url), 'utf8');
  const indicator = await readFile(new URL('../components/offline/SyncStatusIndicator.jsx', import.meta.url), 'utf8');

  const journalIndex = service.indexOf('beginPrintJob({');
  const cloudIndex = service.indexOf('createFnbPrintJob({', service.indexOf('export async function printToPrinter'));
  assert.ok(journalIndex > 0 && cloudIndex > journalIndex, 'local print job must be persisted before cloud/transmission');
  assert.match(service, /skipLocalJournal/);
  assert.match(service, /existingServerJobId/);
  assert.match(service, /navigator\.onLine === false/);
  assert.match(service, /cloud print job persistence unavailable; continuing with local journal/);
  assert.match(service, /recordPrintOutcome\(localJournal/);
  assert.match(recovery, /existingServerJobId: job\.serverJobId/);
  assert.match(recovery, /skipLocalJournal: true/);
  assert.match(recovery, /idempotencyKey: job\.idempotencyKey \|\| job\.id/);
  assert.match(recovery, /supersededBy/);
  assert.match(printerService, /UNCERTAIN: 'uncertain'/);
  assert.match(journal, /setActivePrintScope/);
  assert.match(indicator, /Confirm printed/);
  assert.match(indicator, /Reprint explicitly/);
  assert.match(indicator, /Uncertain jobs are never auto-reprinted/);
});
