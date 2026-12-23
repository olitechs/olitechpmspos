// Browser-facing print journal helpers used by printService.js.
//
// Persistence is best-effort with respect to failures: if the local database
// cannot be written, printing is not blocked (the existing in-memory/agent
// flow still runs), but the failure is logged so the UI can surface degraded
// durability. In normal operation the job row is written BEFORE any bytes are
// transmitted.

import { getBrowserOfflineDatabase } from './db.js';
import { createPrintJobRepository } from './printJobRepository.js';
import { PRINT_JOB_STATES } from './printRecoveryCore.js';

let activeScopeId = null;
let repository = null;

export function setActivePrintScope(scopeId) {
  activeScopeId = scopeId || null;
}

export function getActivePrintScope() {
  return activeScopeId;
}

function getRepository() {
  if (!repository) repository = createPrintJobRepository({ db: getBrowserOfflineDatabase() });
  return repository;
}

export function resolvePrintScope(propertyId) {
  if (activeScopeId) return activeScopeId;
  if (propertyId) return `property:${propertyId}`;
  return null;
}

export async function beginPrintJob({ propertyId, printer = null, assignmentType, jobType, copyType, title, contentHtml, thermalText, thermalBase64, payload = {}, serverJobId = null, retryOf = null, idempotencyKey = null } = {}) {
  const scopeId = resolvePrintScope(propertyId);
  if (!scopeId) return null;
  try {
    const printerSnapshot = printer ? {
      id: printer.id || null,
      name: printer.name || null,
      connection_type: printer.connection_type || printer.connectionType || 'network_ip',
      ip_address: printer.ip_address || printer.host || null,
      host: printer.host || printer.ip_address || null,
      port: printer.port || 9100,
      agent_url: printer.agent_url || printer.agentUrl || null,
      windows_printer_name: printer.windows_printer_name || null,
    } : null;
    return await getRepository().enqueuePrintJob(scopeId, {
      propertyId,
      printerId: printer?.id || null,
      printerSnapshot,
      assignmentType,
      jobType,
      copyType,
      title,
      contentHtml,
      thermalText,
      thermalBase64,
      payload,
      serverJobId,
      retryOf,
      idempotencyKey: idempotencyKey || serverJobId || null,
    });
  } catch (error) {
    console.warn('[print] local journal could not record job before transmission', error);
    return null;
  }
}

export async function bindServerPrintJob(localRecord, serverJobId) {
  if (!localRecord?.id || !localRecord.scopeId || !serverJobId) return localRecord;
  try {
    return await getRepository().updateJob(localRecord.scopeId, localRecord.id, {
      serverJobId,
      idempotencyKey: serverJobId,
    });
  } catch (error) {
    console.warn('[print] local journal could not link server print job', error);
    return localRecord;
  }
}

export async function recordPrintOutcome(localRecord, result) {
  if (!localRecord?.id || !localRecord.scopeId) return localRecord;
  try {
    if (result?.ok === false && result?.outcome === 'pending') {
      return await getRepository().updateJob(localRecord.scopeId, localRecord.id, {
        state: PRINT_JOB_STATES.PRINTING,
        status: PRINT_JOB_STATES.PRINTING,
        requiresConfirmation: true,
        lastError: { code: result.code || 'PRINT_IN_PROGRESS', message: result.friendlyError || result.message || 'Print agent still processing.' },
      });
    }
    return await getRepository().applyPrintResult(localRecord.scopeId, localRecord.id, result);
  } catch (error) {
    console.warn('[print] local journal could not record print outcome', error);
    return localRecord;
  }
}

export function getPrintRepository() {
  return getRepository();
}

export async function listLocalPrintJobs(scopeId) {
  if (!scopeId) return [];
  try {
    return await getRepository().listJobs(scopeId);
  } catch {
    return [];
  }
}

export async function listLocalPrintCounts(scopeId) {
  if (!scopeId) return null;
  try {
    return await getRepository().listCounts(scopeId);
  } catch {
    return null;
  }
}

export async function clearPrintLocalData({ scopeId = null, propertyId = null } = {}) {
  try {
    if (scopeId) await getRepository().clearScope(scopeId);
    if (propertyId) await getRepository().clearByProperty(propertyId);
  } catch (error) {
    console.warn('[print] failed to clear local print data', error);
  }
}

export function resetPrintJournalForTests() {
  activeScopeId = null;
  repository = null;
}
