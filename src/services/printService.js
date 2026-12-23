import { getPrinterPrintSettings } from '@/services/printerPrintSettings';
import { testConnection as testBrowserPrinterConnection, pairUsbDevice, pairBluetoothDevice, pairSerialDevice, sendPrintJob as sendBrowserPrintJob, buildTestPageText, PrinterStatus } from '@/services/printerService';
import { supabase } from '@/lib/supabaseClient';
import { buildOrderTicketText, buildUnsettledReceiptText, buildFinalReceiptText, toEscPosPayload, thermalTextToHtml } from '@/services/printTemplates';
import { getPrintColor } from '@/utils/printTheme';
import { classifyAgentPrintOutcome, copiesToPrint, durableJobStatus, outcomeAffectsConnection, summarizePrintOutcomes } from '@/services/printOutcomeCore';
import { planDepartmentTickets, printersForDepartment } from '@/services/printDepartmentRoutingCore';
import { beginPrintJob, bindServerPrintJob, recordPrintOutcome } from '@/offline/printJournal';

const normalizeNetworkEndpoint = (value, fallbackPort = 9100) => {
  let host = String(value || '').trim();
  let port = Number(fallbackPort || 9100);
  try {
    if (/^https?:\/\//i.test(host)) {
      const parsed = new URL(host);
      host = parsed.hostname;
      if (parsed.port) port = Number(parsed.port);
    } else if (/^[0-9.]+:\d+$/.test(host)) {
      const parts = host.split(':');
      host = parts[0];
      port = Number(parts[1]);
    }
  } catch (_) {}
  return { host, port };
};

const normalizeAgentUrl = (value = 'http://127.0.0.1:8631') => {
  let base = String(value || '').trim().replace(/\/+$/, '');
  if (!base) base = 'http://127.0.0.1:8631';
  base = base.replace(/\/(?:api|print-agent)$/i, '');
  return base.replace(/\/+$/, '');
};

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));

export async function getPrinters(propertyId) {
  if (!propertyId) return [];
  const { data, error } = await supabase.from('property_printers').select('*').eq('property_id', propertyId).order('created_at');
  if (error) throw error;
  return data || [];
}

export async function getAssignments(propertyId) {
  if (!propertyId) return [];
  const { data, error } = await supabase.from('printer_assignments').select('*, property_printers!printer_assignments_property_printer_fk(*)').eq('property_id', propertyId).order('created_at');
  if (error) throw error;
  return data || [];
}

async function resolveRetryPrinter(job, propertyId) {
  if (!propertyId) return null;
  const printers = await getPrinters(propertyId);
  const assignments = await getAssignments(propertyId);
  const original = job?.printer_id ? printers.find((printer) => printer.id === job.printer_id) : null;
  const fallbackIds = assignments
    .filter((assignment) => assignment.assignment_type === job?.assignment_type)
    .map((assignment) => assignment.printer_id);
  const assignedPrinters = fallbackIds
    .map((id) => printers.find((printer) => printer.id === id))
    .filter(Boolean);
  // Prefer the original target when it has a verified live connection. If it
  // is offline, fail over to another assigned printer that has been verified
  // connected; only retry the original as a last resort when no fallback is
  // known to be online.
  if (original && original.is_online !== false && original.last_status === 'connected') return original;
  const fallback = assignedPrinters.find((printer) =>
    printer.id !== original?.id && printer.is_online === true && printer.last_status === 'connected'
  );
  return fallback || original || assignedPrinters.find((printer) => printer.is_online !== false) || null;
}

// PostgreSQL text/JSONB cannot store NUL or unpaired UTF-16 surrogates.
// Keep normal Unicode (including emoji) and printable text, but strip control
// bytes before persisting HTML/JSON. Raw ESC/POS bytes stay in thermalText and
// are sent directly to the printer; they are never needed in the job record.
function sanitizeDatabaseValue(value) {
  if (typeof value === 'string') {
    let clean = '';
    for (const character of value) {
      const codePoint = character.codePointAt(0);
      if (codePoint === 0 || (codePoint >= 0xD800 && codePoint <= 0xDFFF)) continue;
      if ((codePoint >= 0x01 && codePoint <= 0x08) || codePoint === 0x0B || codePoint === 0x0C || (codePoint >= 0x0E && codePoint <= 0x1F)) continue;
      clean += character;
    }
    return clean;
  }
  if (Array.isArray(value)) return value.map(sanitizeDatabaseValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, nested]) => [sanitizeDatabaseValue(key), sanitizeDatabaseValue(nested)]));
  }
  return value;
}

async function createFnbPrintJob({propertyId,printerId,assignmentType,jobType,copyType=null,title='',contentHtml='',payload={},retryOf=null}) {
  if (!propertyId) return null;
  const {data,error}=await supabase.from('fnb_print_jobs').insert({
    property_id:propertyId, printer_id:printerId||null, assignment_type:assignmentType||'document',
    job_type:jobType||'document', copy_type:copyType, title:title||'OliTechs Print',
    content_html:sanitizeDatabaseValue(String(contentHtml||'')), payload:sanitizeDatabaseValue(payload||{}), retry_of:retryOf||null,
    created_by:(await supabase.auth.getUser()).data?.user?.id||null, status:'queued'
  }).select().single();
  if(error) throw error;
  return data;
}
async function updateFnbPrintJob(jobId,propertyId,status,errorMessage=null,printerId=null){
  if(!jobId||!propertyId) return null;
  const {data,error}=await supabase.rpc('fn_update_fnb_print_job',{
    p_property_id:propertyId,p_job_id:jobId,p_status:status,p_error_message:errorMessage,p_printer_id:printerId
  });
  if(error) throw error;
  return data;
}

async function logPrint(propertyId, printerId, jobType, copyType, status, errorMessage = null) {
  if (!propertyId) return;
  try {
    await supabase.from('print_logs').insert({
      property_id: propertyId,
      printer_id: printerId || null,
      job_type: jobType,
      copy_type: copyType || null,
      status,
      error_message: errorMessage,
    });
  } catch (error) {
    console.warn('[printService] failed to write print log', error);
  }
}

function htmlToThermalText(contentHtml) {
  if (typeof DOMParser === 'undefined') {
    return String(contentHtml || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  }
  const doc = new DOMParser().parseFromString(String(contentHtml || ''), 'text/html');
  return String(doc?.body?.innerText || '').replace(/\n{3,}/g, '\n\n').trim();
}

async function updatePrinterTransportStatus(printer, propertyId, status, errorMessage = null) {
  if (!printer?.id || !propertyId) return;
  try {
    const patch = {
      is_online: status === 'connected',
      last_status: status,
      last_error: errorMessage,
      last_tested_at: new Date().toISOString(),
    };
    if (status === 'connected') patch.last_connected_at = new Date().toISOString();
    await supabase.from('property_printers').update(patch).eq('id', printer.id).eq('property_id', propertyId);
  } catch (error) {
    console.warn('[printService] failed to update printer transport status', error);
  }
}

async function localAgentRequest(printer, propertyId, path, text = '', escposBase64 = null, options = {}) {
  const base = normalizeAgentUrl(printer.agent_url || printer.agentUrl);
  const endpoint = normalizeNetworkEndpoint(printer.ip_address || printer.host, printer.port || 9100);
  // The agent uses this key to recognise the same print job arriving twice: a
  // retried request, a double submit or a resend after a timeout. A deliberate
  // reprint is a new job row, so it gets a new key and is never suppressed.
  const idempotencyKey = options.idempotencyKey || null;
  const payload = {
    ...endpoint,
    printerId: printer.id || null,
    propertyId: propertyId || null,
    windowsPrinterName: printer.windows_printer_name || null,
    text,
    printSettings: getPrinterPrintSettings(printer),
    ...(escposBase64 ? { escposBase64 } : {}),
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };

  const paths = [path, '/api' + path, '/print-agent' + path];
  let last = null;

  for (const candidate of paths) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const response = await fetch(base + candidate, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(idempotencyKey ? { 'X-Idempotency-Key': idempotencyKey } : {}),
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const data = await response.json().catch(() => ({}));
      if (response.ok && data?.ok) return { ok: true, data };

      last = {
        ok: false,
        code: data?.code || `HTTP_${response.status}`,
        message: data?.message || 'The local print agent could not print to the configured printer.',
      };

      if (![404, 405].includes(response.status) && data?.code !== 'NOT_FOUND') break;
    } catch (error) {
      last = {
        ok: false,
        code: error?.name === 'AbortError' ? 'LOCAL_AGENT_TIMEOUT' : 'LOCAL_AGENT_UNAVAILABLE',
        message: error?.name === 'AbortError'
          ? 'The local print agent timed out while connecting to the printer.'
          : 'The local print agent could not be reached. Start the OliTechs Print Agent on this workstation.',
      };
      break;
    } finally {
      clearTimeout(timer);
    }
  }

  return last || {
    ok: false,
    code: 'LOCAL_AGENT_UNAVAILABLE',
    message: 'The local print agent could not be reached. Start the OliTechs Print Agent on this workstation.',
  };
}

async function directAgentPrint(printer, propertyId, text, path, escposBase64 = null, options = {}) {
  const result = await localAgentRequest(printer, propertyId, path, text, escposBase64, options);
  const outcome = classifyAgentPrintOutcome(result);
  if (outcome !== 'printed') {
    const code = result.code || 'LOCAL_AGENT_ERROR';
    const friendly = `[${code}] ${result.message}`;
    // A printer that may already have printed (uncertain), or one the agent is
    // still working on (pending), is not offline. Only a real transport failure
    // is allowed to change the printer's recorded connection state.
    if (outcomeAffectsConnection(outcome)) await updatePrinterTransportStatus(printer, propertyId, 'offline', friendly);
    return { ok:false, status: outcome, friendlyError:friendly, code, transport:'local_agent', outcome };
  }
  await updatePrinterTransportStatus(printer, propertyId, 'connected', null);
  return { ok:true, status:'connected', direct:true, transport:'local_agent', outcome:'printed' };
}

/**
 * Send the ESC/POS drawer pulse through the local agent. Only raw network
 * printers are eligible: a drawer command must never be sent to an arbitrary
 * browser device or guessed Windows printer.
 */
export async function openCashDrawer(printer, propertyId) {
  if (!printer || printer.connection_type !== 'network_ip') {
    return { ok:false, friendlyError:'Automatic cash drawer opening requires a configured LAN thermal printer.' };
  }
  const endpoint = normalizeNetworkEndpoint(printer.ip_address || printer.host, printer.port || 9100);
  if (!endpoint.host || !Number.isInteger(endpoint.port) || ![9100,9101,9102].includes(endpoint.port)) {
    return { ok:false, friendlyError:'The cash drawer printer IP address or TCP port is invalid.' };
  }
  const result = await localAgentRequest(printer, propertyId, '/open-drawer');
  if (!result.ok) {
    const message = result.message || 'The cash drawer command could not be sent.';
    await logPrint(propertyId, printer.id, 'cash_drawer', 'after_sale', 'failed', message);
    return { ok:false, code:result.code, friendlyError:message };
  }
  await logPrint(propertyId, printer.id, 'cash_drawer', 'after_sale', 'sent', null);
  return { ok:true, transport:'local_agent', printerId:printer.id || null };
}

async function directTcpPrint(printer, propertyId, text, action = 'print', escposBase64 = null, options = {}) {
  const endpoint = normalizeNetworkEndpoint(printer?.ip_address || printer?.host, printer?.port || 9100);
  const host = endpoint.host;
  if (!host) return { ok:false, friendlyError:'Printer IP address is not configured.' };
  const port = endpoint.port;
  if (!Number.isInteger(port) || ![9100,9101,9102].includes(port)) {
    return { ok:false, friendlyError:'Unsupported thermal printer port. Use TCP 9100, 9101 or 9102.' };
  }
  return directAgentPrint(printer, propertyId, text, action === 'test' ? '/test' : '/print', escposBase64, options);
}

async function directWindowsPrint(printer, propertyId, text, action = 'print', escposBase64 = null, options = {}) {
  if (!printer.windows_printer_name) {
    return { ok:false, friendlyError:'Select a Windows-installed printer first.' };
  }
  return directAgentPrint(printer, propertyId, text, action === 'test' ? '/windows-test' : '/windows-print', escposBase64, options);
}

function browserPrinterShape(printer) {
  return {
    ...printer,
    connectionType:
      printer.connection_type === 'usb' ? 'usb' :
      printer.connection_type === 'bluetooth' ? 'bluetooth' :
      printer.connection_type === 'serial' ? 'serial' :
      'network',
    host: printer.ip_address || '',
    agentUrl: printer.agent_url || 'http://127.0.0.1:8631',
    baudRate: Number(printer.baud_rate || 9600),
    status: PrinterStatus.CONNECTED,
  };
}

export async function testPrinterConnection(printer, propertyId) {
  if (!printer) return { ok: false, friendlyError: 'Printer not configured.' };
  try {
    let result;
    if (printer.connection_type === 'network_ip') {
      result = await directTcpPrint(printer, propertyId, '', 'test');
    } else if (printer.connection_type === 'windows_printer') {
      result = await directWindowsPrint(printer, propertyId, '', 'test');
    } else if (['usb','bluetooth','serial'].includes(printer.connection_type)) {
      const browser = browserPrinterShape(printer);
      const connection = await testBrowserPrinterConnection(browser);
      if (connection.status === PrinterStatus.CONNECTED) {
        const printed = await sendBrowserPrintJob(browser, buildTestPageText(browser), { thermal:true, title:'OliTechs Printer Test' });
        const printedOutcome = printed?.outcome || classifyAgentPrintOutcome(printed);
        result = {
          ok: !!printed?.ok,
          // A partial Bluetooth write is not proof the device is unreachable.
          status: printed?.ok ? PrinterStatus.CONNECTED
            : (printed?.status === 'uncertain' ? PrinterStatus.CONNECTED : PrinterStatus.FAILED),
          outcome: printed?.ok ? 'printed' : printedOutcome,
          friendlyError: printed?.friendlyError,
          transport: printer.connection_type,
        };
      } else {
        result = {
          ok:false,
          status:connection.status,
          friendlyError:connection.friendlyError,
          transport: printer.connection_type,
        };
      }
      await updatePrinterTransportStatus(printer, propertyId, outcomeAffectsConnection(result.outcome || (result.ok ? 'printed' : 'failed')) ? 'offline' : 'connected', result.friendlyError || null);
    } else {
      result = { ok:false, friendlyError:'Unsupported printer connection type.' };
    }
    if (result.ok) {
      await logPrint(propertyId, printer.id, 'test', 'connection', 'printed', null);
    } else {
      await logPrint(propertyId, printer.id, 'test', 'connection', 'failed', result.friendlyError || null);
    }
    return result;
  } catch (error) {
    // A logging/database/transport exception must never strand the printer UI
    // in its "Testing…" state.
    const friendlyError = error?.message || 'Printer verification failed unexpectedly.';
    try {
      await updatePrinterTransportStatus(printer, propertyId, 'offline', friendlyError);
      await logPrint(propertyId, printer.id, 'test', 'connection', 'failed', friendlyError);
    } catch (_) {
      // Keep the original failure; status persistence is best effort.
    }
    return {
      ok: false,
      friendlyError,
      code: 'PRINTER_TEST_FAILED',
    };
  }
}

export async function printToPrinter(printer, contentHtml, { propertyId, jobType = 'document', copyType = null, title = 'OliTechs Print', assignmentType = 'document', payload = {}, retryOf = null, persistJob = true, thermalText = null, thermalBase64 = null, printSettings: settingsOverride = null, idempotencyKey: idempotencyKeyOverride = null, skipLocalJournal = false, existingServerJobId = null } = {}) {
  if (!printer) return { ok: false, friendlyError: 'Printer not configured.' };
  const text = typeof thermalText === 'string' ? thermalText : htmlToThermalText(contentHtml);
  const printSettings = getPrinterPrintSettings(printer, settingsOverride || {});
  const finalThermalBase64 = thermalBase64 || bytesToBase64(new TextEncoder().encode(toEscPosPayload(text, printSettings)));
  // A job claimed by the agent later can only print if the bytes travel with the
  // row. Keep the ESC/POS payload and its target on the job, capped so a huge
  // logo cannot bloat the queue table.
  const claimTarget = printer.connection_type === 'windows_printer'
    ? { windowsPrinterName: printer.windows_printer_name || null }
    : normalizeNetworkEndpoint(printer.ip_address || printer.host, printer.port || 9100);
  const claimablePayload = {
    ...payload,
    printTarget: claimTarget,
    ...(finalThermalBase64 && finalThermalBase64.length <= 400000 ? { escposBase64: finalThermalBase64 } : {}),
  };
  // Persist locally before any transmission so a browser refresh/restart or a
  // cloud outage can never lose the ticket before it reaches the printer.
  let localJournal = null;
  if (!skipLocalJournal && propertyId) {
    localJournal = await beginPrintJob({
      propertyId, printer, assignmentType, jobType, copyType, title, contentHtml, thermalText: text, thermalBase64: finalThermalBase64,
      payload: claimablePayload, retryOf, idempotencyKey: idempotencyKeyOverride || null,
    });
  }
  let job = existingServerJobId ? { id: existingServerJobId } : null;
  // Browser reports no network: skip cloud job calls so LAN/agent printing is
  // never delayed or blocked during an internet outage.
  const browserOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
  if (persistJob && propertyId && !browserOffline) {
    try {
      if (existingServerJobId) {
        await updateFnbPrintJob(existingServerJobId, propertyId, 'printing', null, printer.id);
      } else {
        job = await createFnbPrintJob({propertyId,printerId:printer.id,assignmentType,jobType,copyType,title,contentHtml,payload:claimablePayload,retryOf});
        await updateFnbPrintJob(job.id,propertyId,'printing',null,printer.id);
        if (localJournal) localJournal = await bindServerPrintJob(localJournal, job.id);
      }
    } catch (error) {
      // Cloud persistence can fail during an internet outage; the LAN printer
      // must still work. The local durable journal keeps the job and will
      // create/reconcile the server record when connectivity returns.
      console.warn('[printService] cloud print job persistence unavailable; continuing with local journal', error);
    }
  }
  // One key per queued print job: the id of the fnb_print_jobs row created
  // above (or the stable local journal id while offline). Reprints create a
  // new row, so they are intentionally not deduplicated; recovery retries
  // reuse the original key so the agent cannot print the ticket twice.
  const agentOptions = { idempotencyKey: job?.id || null };
  if (idempotencyKeyOverride || !agentOptions.idempotencyKey) {
    agentOptions.idempotencyKey = idempotencyKeyOverride || localJournal?.id || null;
  }
  let result;
  if (printer.connection_type === 'network_ip') {
    result = await directTcpPrint(printer, propertyId, text, 'print', finalThermalBase64, agentOptions);
  } else if (printer.connection_type === 'windows_printer') {
    result = await directWindowsPrint(printer, propertyId, text, 'print', finalThermalBase64, agentOptions);
  } else if (['usb','bluetooth','serial'].includes(printer.connection_type)) {
    const transport = browserPrinterShape(printer);
    const verified = await testBrowserPrinterConnection(transport);
    if (verified.status !== PrinterStatus.CONNECTED) {
      result = { ok:false, friendlyError:verified.friendlyError || 'The physical printer is no longer connected to this browser session.' };
      await updatePrinterTransportStatus(printer, propertyId, 'offline', result.friendlyError);
    } else {
      result = await sendBrowserPrintJob(transport, text, { thermal:true, title, printSettings });
      // A half-written Bluetooth job proves the device is reachable, so it must
      // not be marked offline (or re-queued as a clean failure).
      const browserOutcome = result.outcome || classifyAgentPrintOutcome(result);
      if (outcomeAffectsConnection(browserOutcome)) {
        await updatePrinterTransportStatus(printer, propertyId, 'offline', result.friendlyError || null);
      } else if (browserOutcome === 'printed') {
        await updatePrinterTransportStatus(printer, propertyId, 'connected', null);
      }
    }
  } else {
    result = { ok:false, friendlyError:'Unsupported printer connection type.' };
  }
  const outcome = result.outcome || classifyAgentPrintOutcome(result);
  const durableStatus = durableJobStatus(outcome);
  // "pending" means the agent already holds this exact job; the row stays
  // 'printing' rather than being written off as a failure.
  if (!browserOffline) {
    await logPrint(propertyId, printer.id, jobType, copyType, outcome === 'pending' ? 'sending' : durableStatus, result.friendlyError || null);
    if (job && outcome !== 'pending') { try { await updateFnbPrintJob(job.id,propertyId,durableStatus,result.friendlyError||null,printer.id); } catch (e) { console.warn('[printService] failed to update durable print job',e); } }
  }
  if (localJournal) await recordPrintOutcome(localJournal, { ...result, outcome, durableStatus });
  return {...result,outcome,jobId:job?.id||null,localPrintJobId:localJournal?.id||null,printerId:printer.id||null,printerName:printer.name||null,assignmentType};
}

export async function connectPrinter(printer, propertyId) {
  if (!printer) return { ok:false, friendlyError:'Printer not configured.' };
  try {
    let result;
    if (printer.connection_type === 'usb') result = await pairUsbDevice(browserPrinterShape(printer));
    else if (printer.connection_type === 'bluetooth') result = await pairBluetoothDevice(browserPrinterShape(printer));
    else if (printer.connection_type === 'serial') result = await pairSerialDevice(browserPrinterShape(printer));
    else if (printer.connection_type === 'windows_printer') {
      const base = normalizeAgentUrl(printer.agent_url);
      const response = await fetch(`${base}/windows-printers`);
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) throw new Error(data.message || 'Unable to read Windows installed printers.');
      const exists = (data.printers || []).some(p => p.Name === printer.windows_printer_name);
      result = exists ? {ok:true} : {ok:false, friendlyError:'The selected Windows printer is not installed on this POS computer.'};
    } else {
      return testPrinterConnection(printer, propertyId);
    }
    if (result?.ok) await updatePrinterTransportStatus(printer, propertyId, 'connected', null);
    else await updatePrinterTransportStatus(printer, propertyId, 'offline', result?.friendlyError || null);
    return result;
  } catch (error) {
    const friendlyError = error?.message || 'Unable to connect to the printer.';
    await updatePrinterTransportStatus(printer, propertyId, 'offline', friendlyError);
    return {ok:false, friendlyError};
  }
}

export async function testPrint(printer, propertyId) {
  return testPrinterConnection(printer, propertyId);
}

const isMissingRelation = (error) => ['42P01', 'PGRST205'].includes(error?.code)
  || /could not find (the )?(table|relation)|does not exist/i.test(error?.message || '');

/**
 * Printer groups are optional: they let a manager map several categories to one
 * production centre. Installations without groups route on the category's own
 * production centre instead, so a missing group table must never block a
 * kitchen ticket.
 */
async function loadPropertyPrinterGroups(propertyId) {
  if (!propertyId) return [];
  const { data, error } = await supabase.from('printer_groups')
    .select('id,name,production_center')
    .eq('property_id', propertyId);
  if (error) {
    if (isMissingRelation(error)) return [];
    throw error;
  }
  const groups = data || [];
  if (!groups.length) return [];
  const { data: links, error: linkError } = await supabase.from('printer_group_categories')
    .select('printer_group_id,category_id')
    .in('printer_group_id', groups.map((group) => group.id));
  if (linkError && !isMissingRelation(linkError)) throw linkError;
  const rows = linkError ? [] : (links || []);
  return groups.map((group) => ({
    ...group,
    productionCenter: group.production_center || '',
    categoryIds: rows.filter((link) => link.printer_group_id === group.id).map((link) => link.category_id),
  }));
}

/**
 * Prints one ticket per production department. The department comes from the
 * printer group that owns the item's category, else the category's production
 * centre; the printer is the property printer set to that department. Until a
 * printer has a department, the old food_orders/drinks_orders assignment is
 * used, so existing installations keep printing while they are configured.
 */
export async function printOrderByCategory(order) {
  const propertyId = order.propertyId;
  const [printers, assignments, settingsResult, categoriesResult, groups] = await Promise.all([
    getPrinters(propertyId),
    getAssignments(propertyId),
    supabase.from('property_settings').select('*').eq('property_id', propertyId).maybeSingle(),
    supabase.from('pos_menu_categories').select('id,name,production_center').eq('property_id', propertyId),
    loadPropertyPrinterGroups(propertyId),
  ]);
  if (settingsResult.error) throw settingsResult.error;
  if (categoriesResult.error && !isMissingRelation(categoriesResult.error)) throw categoriesResult.error;
  const settings = settingsResult.data || {};
  const categories = categoriesResult.data || [];
  const tickets = planDepartmentTickets(order.items || [], { categories, groups });
  const results = [];
  for (const ticket of tickets) {
    const departmentKey = String(ticket.department || 'Kitchen').toUpperCase();
    const isDrinks = ticket.assignmentType === 'drinks_orders';
    const jobType = isDrinks ? 'BOT' : 'KOT';
    const title = `${ticket.department} Order`;
    const payload = {
      orderNumber: order.orderNumber || order.checkNo || null,
      table: order.table || order.tableNumber || null,
      department: ticket.department,
      groupId: ticket.groupId || null,
    };
    const assignedPrinters = assignments
      .filter((assignment) => assignment.assignment_type === ticket.assignmentType)
      .map((assignment) => printers.find((printer) => printer.id === assignment.printer_id))
      .filter(Boolean);
    const targets = (printersForDepartment(ticket.department, printers).length
      ? printersForDepartment(ticket.department, printers)
      : assignedPrinters)
      .filter((printer, index, list) => list.findIndex((candidate) => candidate.id === printer.id) === index);

    if (!targets.length) {
      const ticketText = buildOrderTicketText(order, { settings, center: departmentKey, items: ticket.lines });
      const queued = await createFnbPrintJob({
        propertyId,
        printerId: null,
        assignmentType: ticket.assignmentType,
        jobType,
        title,
        contentHtml: thermalTextToHtml(ticketText),
        payload,
      });
      const message = `No printer is assigned to the ${ticket.department} department.`;
      await updateFnbPrintJob(queued.id, propertyId, 'failed', message, null);
      results.push({ ok:false, department:ticket.department, assignmentType:ticket.assignmentType, jobId:queued.id, printerId:null, printerName:null, friendlyError:message });
      continue;
    }

    for (const printer of targets) {
      const thermalText = buildOrderTicketText(order, {
        printer,
        settings,
        center: departmentKey,
        items: ticket.lines,
      });
      const thermalBase64 = bytesToBase64(new TextEncoder().encode(toEscPosPayload(thermalText, getPrinterPrintSettings(printer))));
      results.push({
        ...(await printToPrinter(printer, thermalTextToHtml(thermalText), {
          propertyId,
          jobType,
          assignmentType: ticket.assignmentType,
          payload,
          title,
          thermalText,
          thermalBase64,
        })),
        department: ticket.department,
      });
    }
  }
  return { ok: results.length > 0 && results.every((r) => r.ok), results };
}


function voidTicketHtml(data) {
  const area = String(data.category || '').toLowerCase() === 'drinks' ? 'BAR' : 'KITCHEN';
  const stamp = data.timestamp ? new Date(data.timestamp).toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short' }) : new Date().toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short' });
  const voidFill = getPrintColor('--print-void');
  const voidText = getPrintColor('--print-void-foreground');
  return `<div class="receipt">
    <div style="background:${voidFill};color:${voidText};padding:10px 4px;text-align:center;font-size:18px;font-weight:900;line-height:1.15">!!! VOID / CANCELLATION !!!<br><span style="font-size:13px">${esc(area)}</span></div>
    <div class="divider"></div>
    <div class="bold">Table: ${esc(data.tableNo || '—')} &nbsp;&nbsp; Waiter: ${esc(data.waiterName || '—')}</div>
    <div>Date: ${esc(stamp)}</div>
    <div>Check No: ${esc(data.checkNo || '—')}</div>
    <div class="divider"></div>
    <div class="bold" style="font-size:14px">VOID ITEM:</div>
    <div style="margin-top:6px;font-size:13px;font-weight:800">- ${esc(data.item || 'Item')} x ${esc(data.removedQty)}</div>
    <div style="margin-top:3px">Qty Removed: <b>${esc(data.removedQty)}</b></div>
    <div>Reason: <b>${esc(data.reason || 'Not specified')}</b></div>
    <div>Removed by: <b>${esc(data.removedBy || '—')}</b></div>
    <div>Original: <b>${esc(data.originalQty)}</b> -&gt; Removed: <b>${esc(data.removedQty)}</b> -&gt; Remaining: <b>${esc(data.newQty)}</b></div>
    <div class="divider"></div>
    <div class="center bold" style="font-size:10px">CUSTOMER COPY? NO - ${esc(area)} CONTROL ONLY</div>
    <div class="center bold" style="font-size:10px;margin-top:4px">Cashier Copy - Keep for Audit</div>
    <div class="divider"></div>
    <div class="footer bold">Requires Manager Signature __________________</div>
  </div>`;
}

function refundTicketHtml(data = {}) {
  const money = Number(data.amount || 0).toFixed(2);
  return `<div class="receipt"><div class="copy">REFUND CONTROL COPY</div>
  <div class="center bold">REFUND / REVERSAL</div>
  <div>Check No: ${esc(data.checkNo || data.orderNumber || '—')}</div>
  <div>Original Receipt: ${esc(data.receiptId || '—')}</div>
  <div>Payment Method: ${esc(data.method || '—')}</div>
  <div>Guest / Room: ${esc(data.guest || data.room || 'Walk-in')}</div>
  <div>Amount Refunded: <b>KES ${money}</b></div>
  <div>Reason: ${esc(data.reason || '—')}</div>
  <div>Approved By: ${esc(data.approvedBy || 'Manager')}</div>
  <div>Date: ${esc(new Date(data.createdAt || Date.now()).toLocaleString('en-KE'))}</div>
  <div class="divider"></div><div class="center bold">FINANCIAL REVERSAL — RETAIN WITH CASHIER RECORDS</div></div>`;
}

export async function printRefundSlip(printer, data = {}) {
  if (!printer) return { ok:false, friendlyError:'Refund printer not configured.' };
  return printToPrinter(printer, refundTicketHtml(data), {
    propertyId:data.propertyId, jobType:'refund', copyType:'control', assignmentType:'refund_slips', payload:{receiptId:data.receiptId||null,amount:data.amount||0}, title:'Refund / Reversal'
  });
}

export async function printVoidTicket(printer, data = {}) {
  if (!printer) return { ok:false, friendlyError:'Void printer not configured.' };
  const propertyId = data.propertyId;
  const result = await printToPrinter(
    printer,
    voidTicketHtml(data),
    { propertyId, jobType:'void', copyType:'control', assignmentType:data.category === 'drinks' ? 'void_drinks_orders' : 'void_food_orders', payload:{voidId:data.voidId||null,voidNumber:data.voidNumber||null}, title:`VOID / CANCELLATION - ${String(data.category || 'food').toUpperCase()}` }
  );

  if (data.voidId && propertyId) {
    // The void table has no "uncertain" status, so an unconfirmed slip stays
    // 'pending' rather than being recorded as a failure it may not be.
    const outcome = result.outcome || classifyAgentPrintOutcome(result);
    const patch = {
      status: outcome === 'printed' ? 'printed' : outcome === 'uncertain' ? 'pending' : 'failed',
      printer_id: printer.id || null,
    };
    await supabase.from('pos_void_items').update(patch).eq('id', data.voidId).eq('property_id', propertyId);
    if (result.ok) {
      const { data: audits } = await supabase.from('pos_order_audit').select('id,details').eq('property_id', propertyId).contains('details', { void_id: data.voidId }).order('created_at', { ascending:false }).limit(1);
      const audit = audits?.[0];
      if (audit) {
        await supabase.from('pos_order_audit').update({
          details: { ...(audit.details || {}), printer_id: printer.id || null, void_printed: true }
        }).eq('id', audit.id);
      }
    }
  }
  return result;
}

function receiptHtml(settings, type, data, copyType, printer = {}) {
  const thermalText = type === 'UNSETTLED'
    ? buildUnsettledReceiptText(settings, data, { printer, copyLabel: copyType })
    : buildFinalReceiptText(settings, data, { printer, copyLabel: copyType });
  return thermalTextToHtml(thermalText);
}
function bytesToBase64(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 0x8000, bytes.length)));
  }
  return btoa(binary);
}

async function buildLogoEscPosBase64(logoUrl, printer = {}, text = '', options = {}) {
  const singleBuffer = options.singleBuffer === true;
  const printSettings = getPrinterPrintSettings(printer, options.printSettings || {});
  const fallbackTextBuffer = () => {
    const bytes = new TextEncoder().encode(toEscPosPayload(text, printSettings));
    return bytesToBase64(bytes);
  };
  if (!logoUrl || typeof Image === 'undefined' || typeof document === 'undefined') return fallbackTextBuffer();
  try {
    const image = new Image();
    image.crossOrigin = 'anonymous';
    image.src = logoUrl;
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = () => reject(new Error('Logo could not be loaded for thermal printing.'));
    });
    const paper = String(printer.paper_width || '80mm').toLowerCase();
    const standardWidth = paper === '58mm' ? 360 : 540;
    const maxWidth = singleBuffer ? Number(options.maxLogoDots || Math.floor(standardWidth * 0.6)) : standardWidth;
    const scale = Math.min(1, maxWidth / image.naturalWidth, 180 / image.naturalHeight);
    const width = Math.max(1, Math.floor(image.naturalWidth * scale));
    const height = Math.max(1, Math.floor(image.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return fallbackTextBuffer();
    context.fillStyle = getPrintColor('--print-paper');
    context.fillRect(0, 0, width, height);
    context.drawImage(image, 0, 0, width, height);
    const pixels = context.getImageData(0, 0, width, height).data;
    const rowBytes = Math.ceil(width / 8);
    const raster = new Uint8Array(11 + rowBytes * height);
    raster.set([0x1b,0x61,0x01,0x1d,0x76,0x30,0x00,rowBytes & 0xff,(rowBytes >> 8) & 0xff,height & 0xff,(height >> 8) & 0xff]);
    if (singleBuffer) {
      // Floyd-Steinberg monochrome dithering is specific to the redesigned
      // unsettled bill. Keep the settled-receipt raster path byte-for-byte.
      const gray = new Float32Array(width * height);
      for (let index = 0; index < gray.length; index++) {
        const pixel = index * 4;
        gray[index] = (pixels[pixel] * 299 + pixels[pixel + 1] * 587 + pixels[pixel + 2] * 114) / 1000;
      }
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const index = y * width + x;
          const oldValue = gray[index];
          const newValue = oldValue < 128 ? 0 : 255;
          const error = oldValue - newValue;
          if (newValue === 0) raster[11 + y * rowBytes + (x >> 3)] |= (0x80 >> (x & 7));
          if (x + 1 < width) gray[index + 1] += error * 7 / 16;
          if (y + 1 < height) {
            if (x > 0) gray[index + width - 1] += error * 3 / 16;
            gray[index + width] += error * 5 / 16;
            if (x + 1 < width) gray[index + width + 1] += error / 16;
          }
        }
      }
    } else {
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const index = (y * width + x) * 4;
          const luminance = (pixels[index] * 299 + pixels[index + 1] * 587 + pixels[index + 2] * 114) / 1000;
          if (luminance < 160) raster[11 + y * rowBytes + (x >> 3)] |= (0x80 >> (x & 7));
        }
      }
    }
    const textBytes = new TextEncoder().encode(toEscPosPayload(text, { ...printSettings, initialize: false }));
    const init = new Uint8Array([0x1b,0x40]);
    const combined = new Uint8Array(init.length + raster.length + textBytes.length);
    combined.set(init, 0);
    combined.set(raster, init.length);
    combined.set(textBytes, init.length + raster.length);
    return bytesToBase64(combined);
  } catch (error) {
    console.warn('[printService] thermal logo rendering skipped', error);
    return fallbackTextBuffer();
  }
}

export async function printCutCalibrationTest(printer, propertyId = null, settings = {}) {
  const thermalText = [
    'OliTechs CUT CALIBRATION',
    'Keep all five numbered lines intact',
    '1. CALIBRATION LINE ONE',
    '2. CALIBRATION LINE TWO',
    '3. CALIBRATION LINE THREE',
    '4. CALIBRATION LINE FOUR',
    '5. CALIBRATION LINE FIVE',
  ].join('\n');
  return printToPrinter(printer, thermalTextToHtml(thermalText), {
    propertyId: null,
    jobType: 'cut_calibration_test',
    copyType: 'test',
    assignmentType: 'document',
    title: 'Cut Calibration Test',
    payload: { test: true, template: 'cut_calibration' },
    persistJob: false,
    thermalText,
    printSettings: settings,
  });
}

export async function printTestOrder(printer, assignmentTypes = [], propertyId = null) {
  let settings = {};
  if (propertyId) {
    const { data, error } = await supabase.from('property_settings').select('*').eq('property_id', propertyId).maybeSingle();
    if (error) throw error;
    settings = data || {};
  }
  const isBar = printer?.type === 'bar' || assignmentTypes.includes('drinks_orders') || assignmentTypes.includes('void_drinks_orders');
  const center = isBar ? 'BAR' : 'KITCHEN';
  const order = {
    propertyName: 'OliTechs PMS + POS',
    orderNumber: 'TEST-ORDER-001',
    table: 'TEST-01',
    waiter: 'Print Test',
    diningOption: 'Dine In',
    covers: 2,
    createdAt: new Date().toISOString(),
    items: [{
      qty: 2,
      name: isBar ? 'Thermal Test Drink' : 'Thermal Test Burger',
      modifiers: isBar ? [{ name: 'No Ice' }, { name: 'Lemon' }] : [{ name: 'Extra Cheese' }, { name: 'No Onion' }],
      prepNote: 'TEST ONLY - no kitchen action',
    }],
  };
  const thermalText = buildOrderTicketText(order, { printer, settings, center });
  return printToPrinter(printer, thermalTextToHtml(thermalText), {
    propertyId: null,
    jobType: 'test_order',
    copyType: 'test',
    assignmentType: 'food_orders',
    title: 'Test Print - Order',
    payload: { test: true, template: 'order' },
    persistJob: false,
    thermalText,
  });
}

export async function printTestReceipt(printer, propertyId, { vatMode = 'off', longReceipt = false } = {}) {
  let settings = {};
  if (propertyId) {
    const [{ data, error }, { data: vatSettings, error: vatError }] = await Promise.all([
      supabase.from('property_settings').select('*').eq('property_id', propertyId).maybeSingle(),
      supabase.from('property_unsettled_receipt_settings').select('*').eq('property_id', propertyId).maybeSingle(),
    ]);
    if (error) throw error;
    if (vatError) throw vatError;
    settings = {
      ...(data || {}),
      unsettled_receipt_show_vat: vatMode !== 'off',
      unsettled_receipt_vat_rate: Number(vatSettings?.vat_rate ?? 16),
      unsettled_receipt_vat_mode: vatMode === 'inclusive' ? 'inclusive' : 'exclusive',
      unsettled_receipt_feed_lines: Number(vatSettings?.feed_lines ?? 5),
    };
  } else {
    settings = {
      unsettled_receipt_show_vat: vatMode !== 'off',
      unsettled_receipt_vat_rate: 16,
      unsettled_receipt_vat_mode: vatMode === 'inclusive' ? 'inclusive' : 'exclusive',
      unsettled_receipt_feed_lines: 5,
    };
  }
  const sampleItems = [
    {
      qty: 1,
      name: 'Grilled Ocean Fish with Coconut Sauce and Swahili Spices',
      price: 1250,
      modifiers: [{ name: 'Extra lemon butter' }],
    },
    { qty: 2, name: 'Soda', price: 300 },
  ];
  const items = longReceipt
    ? Array.from({ length: 12 }, (_, index) => ({
        ...sampleItems[index % 2],
        qty: index === 1 ? 2 : 1,
        name: index === 0 ? sampleItems[0].name : (index === 1 ? 'Soda' : 'Sample menu item ' + (index + 1)),
        modifiers: index === 0 ? sampleItems[0].modifiers : [],
      }))
    : sampleItems;
  const data = {
    checkNo: 'ORD-002-USOR1U2',
    table: 'T4',
    waiter: 'Grace Wanjiru',
    diningOption: 'Dine In',
    covers: 5,
    currency: 'KES',
    items,
    createdAt: new Date().toISOString(),
  };
  const now = new Date();
  const thermalText = buildUnsettledReceiptText(settings, data, { printer, copyLabel: 'CUSTOMER COPY', now });
  console.info('[POS] Unsettled receipt plain-text preview\\n' + thermalText);
  const is58mm = String(printer.paper_width || '80mm').toLowerCase() === '58mm';
  const thermalBase64 = await buildLogoEscPosBase64(settings.logo_url, printer, thermalText, {
    singleBuffer: true,
    maxLogoDots: is58mm ? 230 : 345,
    printSettings: getPrinterPrintSettings(printer),
  });
  return printToPrinter(printer, thermalTextToHtml(thermalText), {
    propertyId: null,
    jobType: 'test_receipt',
    copyType: 'test',
    assignmentType: 'unsettled_bills',
    title: 'Test Print - Unsettled Bill',
    payload: { test: true, template: 'unsettled_receipt', vatMode, longReceipt },
    persistJob: false,
    thermalText,
    thermalBase64,
  });
}

const copyKey = (label) => String(label || '').trim().toLowerCase().replaceAll(' ', '_');

/**
 * Which copies of this document the printer already confirmed. A retry then
 * sends only what is missing instead of handing the guest a second customer
 * copy. Lookups are deliberately fail-soft: if the history cannot be read,
 * printing proceeds exactly as before rather than blocking a receipt.
 */
async function confirmedCopies({ propertyId, jobType, orderNumber = null, shiftId = null, printerId = null, withinHours = 12 }) {
  if (!propertyId || !jobType) return [];
  try {
    let query = supabase.from('fnb_print_jobs')
      .select('copy_type,status,payload,created_at,printer_id')
      .eq('property_id', propertyId)
      .eq('job_type', jobType)
      .in('status', ['printed', 'uncertain'])
      .gte('created_at', new Date(Date.now() - withinHours * 3600 * 1000).toISOString());
    if (orderNumber) query = query.eq('payload->>orderNumber', String(orderNumber));
    if (shiftId) query = query.eq('payload->>shiftId', String(shiftId));
    // Copies are tracked per destination printer so a retry only re-sends the
    // copy that actually failed, and never the one already on paper.
    if (printerId) query = query.eq('printer_id', String(printerId));
    const { data, error } = await query;
    if (error) return [];
    return (data || []).map((row) => row.copy_type).filter(Boolean);
  } catch (_) {
    return [];
  }
}

export async function printReceipt(type, data) {
  const propertyId = data.propertyId;
  let settings = data.settings || await (async () => { const { data: row, error } = await supabase.from('property_settings').select('*').eq('property_id', propertyId).maybeSingle(); if(error) throw error; return row; })();
  if (!settings) return { ok:false, friendlyError:'Receipt company details are not configured.' };
  if (type === 'UNSETTLED') {
    const { data: vatSettings, error: vatError } = await supabase.from('property_unsettled_receipt_settings').select('*').eq('property_id', propertyId).maybeSingle();
    if (vatError) throw vatError;
    settings = {
      ...settings,
      unsettled_receipt_show_vat: vatSettings?.show_vat === true,
      unsettled_receipt_vat_rate: Number(vatSettings?.vat_rate ?? 16),
      unsettled_receipt_vat_mode: vatSettings?.vat_mode === 'inclusive' ? 'inclusive' : 'exclusive',
      unsettled_receipt_feed_lines: Number(vatSettings?.feed_lines ?? 5),
      unsettled_receipt_paper_width: vatSettings?.paper_width || '80mm',
    };
  }
  const assignmentType = type === 'UNSETTLED' ? 'unsettled_bills' : 'final_receipts';
  const printers = await getPrinters(propertyId);
  const assignments = await getAssignments(propertyId);
  const targets = assignments.filter((a) => a.assignment_type === assignmentType).map((a) => printers.find((p) => p.id === a.printer_id)).filter(Boolean);
  if (!targets.length) {
    const content = receiptHtml(settings, type, data, 'CUSTOMER COPY', {});
    const queued = await createFnbPrintJob({
      propertyId, printerId:null, assignmentType, jobType:type, copyType:'duplicate',
      title:type === 'UNSETTLED' ? 'Unsettled Bill' : 'Final Receipt',
      contentHtml:content,
      payload:{orderNumber:data.orderNumber||data.checkNo||null,total:data.total||0}
    });
    const message = `No printer assigned to ${assignmentType}.`;
    await updateFnbPrintJob(queued.id, propertyId, 'failed', message, null);
    return { ok:false, outcome:'failed', results:[], jobId:queued.id, assignmentType, friendlyError:message,
      summary:{ total:0, printed:0, uncertain:0, pending:0, failed:0, outcome:'failed', ok:false, needsPaperCheck:false, message } };
  }
  const copyCount = type === 'UNSETTLED' ? Math.max(1, Math.min(2, Number(settings.unsettled_receipt_copy_count || 2))) : 2;
  const copies = data.recoveryCopy
    ? ['RECOVERY COPY']
    : type === 'UNSETTLED'
      ? (copyCount === 1 ? ['CUSTOMER COPY'] : ['CUSTOMER COPY', settings.unsettled_receipt_front_office_copy === false ? 'SECOND COPY' : 'FRONT OFFICE COPY'])
      : ['CUSTOMER COPY', 'CASHIER COPY'];
  // "Print bill" is idempotent: pressing it again after one copy failed must
  // finish the job, not produce a second customer copy. Explicit reprints pass
  // forceReprint (or recoveryCopy) and always print the full set.
  const force = data.forceReprint === true || data.recoveryCopy === true;
  const documentNumber = data.orderNumber || data.checkNo || null;
  // Without a document number the lookup could match another table's copies,
  // so printing proceeds normally instead of skipping anything.
  const alreadyPrinted = force || !documentNumber ? [] : await confirmedCopies({
    propertyId,
    jobType: type,
    orderNumber: documentNumber,
  });
  const pendingCopies = copiesToPrint(copies.map(copyKey), alreadyPrinted);
  if (!pendingCopies.length) {
    return { ok:true, outcome:'printed', results:[], skippedExisting:copies.length,
      summary:{ total:0, printed:0, uncertain:0, pending:0, failed:0, outcome:'printed', ok:true, needsPaperCheck:false,
        message:'Every copy of this document has already printed. Use Reprint to print another set.' },
      friendlyError:null };
  }
  const copiesForRun = copies.filter((copy) => pendingCopies.includes(copyKey(copy)));
  const results = [];
  if (type === 'UNSETTLED') {
    const printedAt = new Date();
    // Each copy is an independently cut ESC/POS job. A combined text buffer
    // only carries one cutter command, leaving the copies attached together.
    for (const printer of targets) {
      for (const copy of copiesForRun) {
        const thermalText = buildUnsettledReceiptText(settings, data, {
          printer,
          copyLabel: copy,
          now: printedAt,
        });
        console.info('[POS] Unsettled receipt plain-text preview\\n' + thermalText);
        const is58mm = String(printer.paper_width || settings.unsettled_receipt_paper_width || '80mm').toLowerCase() === '58mm';
        const thermalBase64 = await buildLogoEscPosBase64(settings.logo_url, printer, thermalText, {
          singleBuffer: true,
          maxLogoDots: is58mm ? 230 : 345,
          printSettings: getPrinterPrintSettings(printer),
        });
        results.push(await printToPrinter(printer, thermalTextToHtml(thermalText), {
          propertyId,
          jobType: type,
          copyType: copy.toLowerCase().replaceAll(' ', '_'),
          assignmentType,
          payload: {
            orderNumber: data.orderNumber || data.checkNo || null,
            total: data.total || 0,
            copy,
            receiptTemplate: 'unsettled-v2',
          },
          title: 'Unsettled Bill - ' + copy,
          thermalText,
          thermalBase64,
        }));
      }
    }
    const summary = summarizePrintOutcomes(results);
    return { ok: summary.ok, outcome: summary.outcome, summary, results };
  }

  for (const printer of targets) {
    // A receipt copy is a complete physical print job with its own feed and
    // cutter sequence. Never concatenate copies into one ESC/POS text stream.
    for (const copy of copiesForRun) {
      const thermalText = buildFinalReceiptText(settings, data, { printer, copyLabel: copy });
      const thermalBase64 = await buildLogoEscPosBase64(settings.logo_url, printer, thermalText, {
        // Keep the receipt clear of the cutter and provide a consistent tear margin.
        printSettings: getPrinterPrintSettings(printer),
      });
      results.push(await printToPrinter(printer, receiptHtml(settings, type, data, copy, printer), {
        propertyId,
        jobType: type,
        copyType: copy.toLowerCase().replaceAll(' ', '_'),
        assignmentType,
        payload: { orderNumber: data.orderNumber || data.checkNo || null, total: data.total || 0, copy },
        title: (data.recoveryCopy ? 'Historical Receipt - ' : 'Final Receipt - ') + copy,
        thermalText,
        thermalBase64,
      }));
    }
  }
  const summary = summarizePrintOutcomes(results);
  return { ok: summary.ok, outcome: summary.outcome, summary, results };
}

function shiftReportHtml(data, copyLabel) {
  const p = data.payments || {};
  const money = (n) => Number(n || 0).toLocaleString('en-KE',{minimumFractionDigits:2});
  const row = (label, key) => `<div style="display:flex;justify-content:space-between;gap:8px"><span>${esc(label)}</span><span>${money(p[key]?.amount)} (${esc(p[key]?.count || 0)} receipts)</span></div>`;
  const grossRow = (label, key) => '<div style="display:flex;justify-content:space-between;gap:8px"><span>'+esc(label)+'</span><span>'+money(data.grossPayments?.[key]?.amount)+'</span></div>';
  const refundRow = (label, key) => '<div style="display:flex;justify-content:space-between;gap:8px"><span>'+esc(label)+'</span><span>- '+money(data.refundsByMethod?.[key])+'</span></div>';
  const stamp = data.shift?.closed_at ? new Date(data.shift.closed_at).toLocaleString('en-KE',{dateStyle:'medium',timeStyle:'short'}) : new Date().toLocaleString('en-KE',{dateStyle:'medium',timeStyle:'short'});
  return `<div class="receipt"><div class="copy">${esc(copyLabel)}</div>${data.settings?.logo_url ? `<img class="logo" src="${esc(data.settings.logo_url)}">` : ''}<div class="center bold">${esc(data.settings?.property_name || data.propertyName || 'OliTechs PMS + POS')}</div><div class="center">${esc(data.settings?.address_line1 || '')}<br>${esc(data.settings?.address_line2 || '')}<br>${esc(data.settings?.phone || '')}</div><div class="divider"></div><div class="center bold" style="font-size:15px">SHIFT CLOSING REPORT</div><div>Shift No: <b>${esc(data.shift?.shift_no)}</b></div><div>Date: ${esc(new Date(data.shift?.date+'T00:00:00').toLocaleDateString('en-GB',{day:'2-digit',month:'short',year:'numeric'}))}</div><div>Opened by: ${esc(data.openedBy || 'Staff')}</div><div>Opened at: ${esc(data.shift?.opened_at ? new Date(data.shift.opened_at).toLocaleTimeString('en-KE',{hour:'2-digit',minute:'2-digit'}) : '—')}</div><div>Closed by: ${esc(data.closedBy || 'Staff')}</div><div>Closed at: ${esc(stamp)}</div><div class="divider"></div><div class="bold">OPENING CASH (Float): KES ${money(data.shift?.opening_cash)}</div><div>NET CASH SALES: KES ${money(p.cash?.amount)}</div><div class="section">SALES</div><div>Sales before discount: KES ${money(data.salesBeforeDiscount)}</div><div>Discounts: - KES ${money(data.discountsTotal)}</div><div>VAT: KES ${money(data.vatTotal)}</div><div>Total sales (incl. VAT): KES ${money(data.totalSales)}</div><div class="section">GROSS TENDERS</div>${grossRow('Cash','cash')}${grossRow('M-Pesa','mpesa')}${grossRow('Card Payment','card')}${grossRow('Bank Transfer','bank')}${grossRow('Room Charge','room_charge')}${grossRow('Other','other')}<div class="section">REFUNDS BY METHOD</div>${refundRow('Cash Refunds','cash')}${refundRow('M-Pesa Refunds','mpesa')}${refundRow('Card Refunds','card')}${refundRow('Bank Refunds','bank')}${refundRow('Room Charge Refunds','room_charge')}${refundRow('Other Refunds','other')}<div class="section">NET SALES BY METHOD</div>${row('Cash','cash')}${row('M-Pesa','mpesa')}${row('Card Payment','card')}${row('Bank Transfer','bank')}${row('Room Charge','room_charge')}${row('Other','other')}<div>GROSS SALES: KES ${money(data.grossSales)}</div><div>REFUNDS: - KES ${money(data.refundsTotal)}</div><div>VOIDED RECEIPTS: ${esc(data.voidedOrders?.length || 0)} · KES ${money(data.voidedValue)}</div><div class="total">NET SALES: KES ${money(data.totalSales)}</div><div>TOTAL RECEIPTS: ${esc(data.totalTransactions || 0)}</div><div>GUESTS DINED / COVERS: ${esc(data.totalCovers || 0)}</div><div>ITEMS SOLD (QTY): ${esc(data.itemsSold || 0)}</div><div class="section">ITEM CATEGORY SUMMARY (GROSS)</div><div style="display:flex;justify-content:space-between"><span>Food (${esc(data.categories?.food?.qty || 0)} items)</span><span>KES ${money(data.categories?.food?.amount)}</span></div><div style="display:flex;justify-content:space-between"><span>Drinks (${esc(data.categories?.drinks?.qty || 0)} items)</span><span>KES ${money(data.categories?.drinks?.amount)}</span></div><div class="divider"></div><div class="bold">NET CASH EXPECTED IN DRAWER: KES ${money(data.expectedCash)}</div><div>Cash Entered: KES ${money(data.countedCash)}</div><div>Variance: KES ${money(data.variance)}</div><div>Room Charges Total: KES ${money(p.room_charge?.amount)}</div><div class="divider"></div><div class="footer">Thank you<br>Shift closed at ${esc(stamp)}<br>Generated by OliTechs PMS + POS</div><div class="right bold" style="font-size:9px">Report ID: ${esc(data.reportId || ('RPT-'+String(data.shift?.id || '').slice(0,8).toUpperCase()))}</div><div class="divider"></div><div style="margin-top:10px">Cashier Signature: __________________</div><div style="margin-top:12px">Manager Signature: __________________</div></div>`;
}

function shiftPreviewHtml(data) {
  const p = data.payments || {};
  const money = (n) => Number(n || 0).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const row = (label, key) => `<div style="display:flex;justify-content:space-between;gap:8px"><span>${esc(label)}</span><span>${money(p[key]?.amount)}</span></div>`;
  const openedAt = data.shift?.opened_at
    ? new Date(data.shift.opened_at).toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short' })
    : '—';
  const businessDate = data.shift?.date
    ? new Date(data.shift.date + 'T00:00:00').toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
    : '—';
  return `<div class="receipt"><div class="copy">PRE-CLOSE · SHIFT STILL OPEN</div>${data.settings?.logo_url ? `<img class="logo" src="${esc(data.settings.logo_url)}">` : ''}<div class="center bold">${esc(data.settings?.property_name || data.propertyName || 'OliTechs PMS + POS')}</div><div class="center">${esc(data.settings?.address_line1 || '')}<br>${esc(data.settings?.address_line2 || '')}<br>${esc(data.settings?.phone || '')}</div><div class="divider"></div><div class="center bold" style="font-size:15px">LIVE SHIFT SUMMARY</div><div>Shift No: <b>${esc(data.shift?.shift_no || '—')}</b></div><div>Business date: ${esc(businessDate)}</div><div>Opened by: ${esc(data.openedBy || 'Staff')}</div><div>Opened at: ${esc(openedAt)}</div><div class="divider"></div><div class="bold">OPENING CASH FLOAT: KES ${money(data.shift?.opening_cash)}</div><div class="section">PAYMENT SUMMARY</div>${row('Cash','cash')}${row('M-Pesa','mpesa')}${row('Card','card')}${row('Bank transfer','bank')}${row('Room charge','room_charge')}${row('Other','other')}<div class="divider"></div><div>GROSS SALES: KES ${money(data.grossSales)}</div><div>REFUNDS: - KES ${money(data.refundsTotal)}</div><div>VOIDED RECEIPTS: ${esc(data.voidedOrders?.length || 0)} · KES ${money(data.voidedValue)}</div><div class="total">NET SALES TO DATE: KES ${money(data.totalSales)}</div><div>TOTAL RECEIPTS: ${esc(data.totalTransactions || 0)}</div><div>GUEST COVERS: ${esc(data.totalCovers || 0)}</div><div>ITEMS SOLD: ${esc(data.itemsSold || 0)}</div><div class="section">ITEM CATEGORY SUMMARY</div><div style="display:flex;justify-content:space-between"><span>Food · ${esc(data.categories?.food?.qty || 0)} items</span><span>KES ${money(data.categories?.food?.amount)}</span></div><div style="display:flex;justify-content:space-between"><span>Drinks · ${esc(data.categories?.drinks?.qty || 0)} items</span><span>KES ${money(data.categories?.drinks?.amount)}</span></div><div class="divider"></div><div class="bold">EXPECTED CASH IN DRAWER: KES ${money(data.expectedCash)}</div><div class="divider"></div><div class="center bold">NOT A CLOSING REPORT</div><div class="footer">This shift remains open. Totals may change as more sales are posted.<br>Printed ${esc(new Date().toLocaleString('en-KE',{dateStyle:'medium',timeStyle:'short'}))}</div></div>`;
}

// A property can assign shift reports to more than one printer (cashier desk,
// accounts office, ...). Every assigned destination must receive the report;
// callers pass the whole assignment list, not just the first printer.
function normalizePrinters(value) {
  const seen = new Set();
  const list = Array.isArray(value) ? value : [value];
  return list.filter((printer) => {
    if (!printer?.id || seen.has(printer.id)) return false;
    seen.add(printer.id);
    return true;
  });
}

const SHIFT_REPORT_COPIES = [
  { copyType: 'cashier', label: 'CASHIER COPY' },
  { copyType: 'manager', label: 'MANAGER / ACCOUNTANT COPY' },
];

export async function printShiftPreview(shiftData, printerOrPrinters) {
  const printers = normalizePrinters(printerOrPrinters);
  if (!printers.length) return { ok: false, friendlyError: 'Shift report printer not configured.' };
  const results = [];
  for (const printer of printers) {
    results.push(await printToPrinter(printer, shiftPreviewHtml(shiftData), {
      propertyId: shiftData.propertyId,
      jobType: 'shift_preview',
      copyType: 'pre_close',
      assignmentType: 'shift_reports',
      payload: { shiftId: shiftData.shift?.id || null, preview: true },
      title: 'Live Shift Summary',
    }));
  }
  const summary = summarizePrintOutcomes(results);
  return { ok: summary.ok, outcome: summary.outcome, summary, results, friendlyError: results.find((result) => !result.ok && result.friendlyError)?.friendlyError };
}

export async function printShiftReport(shiftData, printerOrPrinters) {
  const printers = normalizePrinters(printerOrPrinters);
  if (!printers.length) return {ok:false,friendlyError:'Shift report printer not configured.'};
  const propertyId=shiftData.propertyId;
  const shiftId=shiftData.shift?.id||null;
  // One assigned printer keeps the cashier + manager pair. With more than one
  // destination each printer receives a single copy, alternating the labels so
  // the cashier copy and the manager/accountant copy are still both produced.
  const plan = printers.length === 1
    ? SHIFT_REPORT_COPIES.map((copy) => ({ ...copy, printer: printers[0] }))
    : printers.map((printer, index) => ({ ...SHIFT_REPORT_COPIES[index % SHIFT_REPORT_COPIES.length], printer }));
  const forceReprint = shiftData.forceReprint === true;
  const results=[];
  let skippedExisting=0;
  for (const copy of plan) {
    // The "Retry print" button after a partial failure must not reprint the
    // copy that already reached this printer.
    const done = forceReprint || !shiftId ? [] : await confirmedCopies({propertyId, jobType:'shift_report', shiftId, printerId:copy.printer.id});
    if (done.includes(copy.copyType)) { skippedExisting += 1; continue; }
    results.push(await printToPrinter(copy.printer,shiftReportHtml(shiftData,copy.label),{propertyId,jobType:'shift_report',copyType:copy.copyType,assignmentType:'shift_reports',payload:{shiftId},title:'Shift Closing Report'}));
  }
  if (!results.length) {
    // Nothing was sent because every copy is already on paper. Reporting a
    // failed print here would push staff into reprinting a full set.
    return {ok:true,outcome:'already_printed',summary:summarizePrintOutcomes([]),skippedExisting,results};
  }
  const summary = summarizePrintOutcomes(results);
  return {ok:summary.ok,outcome:summary.outcome,summary,skippedExisting,results,friendlyError:results.find((result) => !result.ok && result.friendlyError)?.friendlyError};
}
export async function listFnbPrintJobs(propertyId,{status=null,statuses=null,limit=50}={}) { if (!propertyId) return []; let q=supabase.from('fnb_print_jobs').select('*').eq('property_id',propertyId).order('created_at',{ascending:false}).limit(Math.min(100,Math.max(1,limit))); if(status) q=q.eq('status',status); else if(Array.isArray(statuses)&&statuses.length) q=q.in('status',statuses); const {data,error}=await q; if(error) throw error; return data||[]; }
// Realtime recovery feed for the kitchen printers page: every insert/update on
// the property's fnb_print_jobs re-triggers the caller's refresh so failed or
// unconfirmed jobs surface without polling. Returns the channel for cleanup.
export function subscribeToFnbPrintRecovery(propertyId,{onChange}={}) {
  if (!propertyId || typeof onChange !== 'function') return null;
  const channel = supabase
    .channel('fnb-print-recovery-' + propertyId)
    .on('postgres_changes', {
      event: '*',
      schema: 'public',
      table: 'fnb_print_jobs',
      filter: 'property_id=eq.' + propertyId,
    }, onChange)
    .subscribe();
  return channel;
}
export function unsubscribeFromFnbPrintRecovery(channel) {
  if (channel) supabase.removeChannel(channel);
}
export async function retryFnbPrintJob(jobId,propertyId) {
  const {data:job,error}=await supabase.from('fnb_print_jobs').select('*').eq('id',jobId).eq('property_id',propertyId).single();
  if(error) throw error;
  const printer = await resolveRetryPrinter(job, propertyId);
  if(!printer) throw new Error(`No available printer is assigned to ${job.assignment_type || 'this print job'}.`);
  // Reuse the ESC/POS bytes that were stored with the job. Re-rendering from
  // HTML loses the logo raster and the single-buffer dithering used by the
  // unsettled bill, so a retry would print a visibly different receipt.
  const storedPayload = typeof job.payload?.escposBase64 === 'string' && job.payload.escposBase64 ? job.payload.escposBase64 : null;
  return printToPrinter(printer,job.content_html,{
    propertyId,jobType:job.job_type,copyType:job.copy_type,assignmentType:job.assignment_type,
    payload:job.payload||{},title:job.title||'OliTechs Print',retryOf:job.id,
    thermalBase64: storedPayload,
  });
}
