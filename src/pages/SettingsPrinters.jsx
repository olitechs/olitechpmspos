import React, { useEffect, useMemo, useState } from 'react';
import { Plus, Pencil, Trash2, Printer, Wifi, Play, X, RefreshCw, CheckCircle2, AlertCircle, CircleOff, Network, ChevronRight, FileDown, KeyRound } from 'lucide-react';
import { useAuth } from '@/lib/AuthContext';
import { getPrinters, getAssignments, testPrint, connectPrinter, printTestOrder, printTestReceipt, printCutCalibrationTest } from '@/services/printService';
import PrinterSetupWizard from '@/components/settings/PrinterSetupWizard';
import { fetchPrintHealth, retryPrintJob } from '@/services/printerHealthCore';
import { fetchPrinterHistory } from '@/services/printerHistory';
import { jobStatusLabel, jobTone, recentPrinterJobs, summarizeAllPrinters, tidyError } from '@/services/printerHistoryCore';
import { printerSetupService } from '@/services/printerSetupService';
import { isWorkstationPaired } from '@/services/printerAgentPairing';
import { workstationPresence } from '@/services/printerAgentCredentialsCore';
import { exportPrintDiagnostics } from '@/services/printerDiagnostics';
import { getPrinterPrintSettings, savePrinterPrintSettings } from '@/services/printerPrintSettings';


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

const TYPES = [
  ['receipt_80mm','Receipt Printer'],
  ['kitchen','Kitchen Printer'],
  ['bar','Bar Printer'],
  ['label','Label Printer'],
];

const ASSIGNMENTS = [
  ['food_orders','Food Orders','Kitchen'],
  ['drinks_orders','Drinks Orders','Bar'],
  ['void_food_orders','Food Void Slips','Kitchen'],
  ['void_drinks_orders','Drinks Void Slips','Bar'],
  ['unsettled_bills','Unsettled Bills','Front Office'],
  ['final_receipts','Final Receipts','Front Office'],
  ['reports','Reports','Back Office'],
  ['shift_reports','Shift Closing Reports','Back Office'],
];

const blank = {
  name:'',
  type:'receipt_80mm',
  department:'',
  connection_type:'network_ip',
  ip_address:'',
  port:9100,
  windows_printer_name:'',
  agent_url:'http://127.0.0.1:8631',
  baud_rate:9600,
  device_name:'',
  device_address:'',
  paper_width:'80mm',
  character_width:null,
  feedLinesBeforeCut:2,
  feedDotsBeforeCut:100,
  cutCommand:'gs_v_66',
  extraFeedAfterCut:0,
  is_online:false,
  is_default:false,
  last_status:'disconnected',
  open_drawer_after_sale:false,
};

const statusMeta = printer => {
  if (printer?.is_online && printer?.last_status === 'connected') {
    return {label:'Connected', Icon:CheckCircle2, cls:'bg-[var(--success-soft)] text-[var(--success-text)] border-[var(--success)]', dot:'bg-[var(--success)]'};
  }
  if (printer?.last_status === 'testing') {
    return {label:'Testing…', Icon:RefreshCw, cls:'bg-[var(--warning-soft)] text-[var(--warning-text)] border-[var(--warning)]', dot:'bg-[var(--warning)]'};
  }
  if (printer?.last_status === 'failed' || printer?.last_status === 'offline') {
    return {label:'Offline', Icon:AlertCircle, cls:'bg-[var(--danger-soft)] text-[var(--danger-text)] border-[var(--danger)]', dot:'bg-[var(--danger)]'};
  }
  return {label:'Not verified', Icon:CircleOff, cls:'bg-secondary text-muted-foreground border-border', dot:'bg-[var(--text-muted)]'};
};

export default function SettingsPrinters() {
  const { user } = useAuth();
  const propertyId = user?.property?.id;
  const [printers,setPrinters] = useState([]);
  const [assignments,setAssignments] = useState([]);
  const [editing,setEditing] = useState(null);
  const [error,setError] = useState('');
  const [notice,setNotice] = useState('');
  const [testingId,setTestingId] = useState(null);
  const [loading,setLoading] = useState(true);
  const [discovering,setDiscovering] = useState(false);
  const [discovered,setDiscovered] = useState([]);
  const [agentError,setAgentError] = useState('');
  const [windowsPrinters,setWindowsPrinters] = useState([]);
  const [templateTests,setTemplateTests] = useState({});
  const [wizardOpen,setWizardOpen] = useState(false);
  const [health,setHealth] = useState(null);
  const [healthLoading,setHealthLoading] = useState(false);
  const [healthNotice,setHealthNotice] = useState('');
  const [pairing,setPairing] = useState({ loading:false, message:'' });
  const [workstations,setWorkstations] = useState({ loading:true, rows:[], message:'' });
  const [pairingCode,setPairingCode] = useState({ loading:false, code:'', credentialId:null, expiresAt:null, agentName:'POS computer', error:'', connected:false });
  const [diagnostics,setDiagnostics] = useState({ loading:false, message:'' });
  const [history,setHistory] = useState(null);
  const [historyLoading,setHistoryLoading] = useState(false);
  const [historyOpen,setHistoryOpen] = useState(null);

  const load = async (silent=false) => {
    if (!propertyId) return;
    if (!silent) setLoading(true);
    try {
      const [p,a] = await Promise.all([getPrinters(propertyId),getAssignments(propertyId)]);
      setPrinters(p);
      setAssignments(a);
      setError('');
    } catch (e) {
      setError(e.message || 'Unable to load printer settings.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(()=>{ load(); },[propertyId]);

  // The agent runs on this computer, so its health is checked from here rather
  // than the cloud: that is the only place the answer is true.
  const agentUrl = printers.find(p=>p.agent_url)?.agent_url || 'http://127.0.0.1:8631';

  const refreshHealth = async () => {
    setHealthLoading(true);
    try {
      setHealth(await fetchPrintHealth(agentUrl));
    } catch (error) {
      const browserOrigin = typeof window === 'undefined' ? '' : window.location.origin;
      const detail = error?.message === 'Failed to fetch' && browserOrigin
        ? `The browser request was blocked. If http://127.0.0.1:8631/health works in a tab, this app is open from ${browserOrigin} and the agent does not trust that address yet. Send it to OliTechs support.`
        : (error?.message || 'Start the OliTechs Print Agent, then check again.');
      setHealth({ reachable:false, tone:'danger', headline:'The print agent is not reachable on this computer.', detail, counts:null, attention:[] });
    } finally {
      setHealthLoading(false);
    }
  };

  useEffect(()=>{ refreshHealth(); },[propertyId]);

  // History is cloud-side, so it also covers jobs printed by a paired
  // workstation while this browser was closed.
  useEffect(()=>{ refreshHistory(); },[propertyId, printers.length]);

  const pairThisComputer = async () => {
    setPairing({ loading:true, message:'' });
    try {
      const result = await printerSetupService.pairWorkstation({ propertyId, agentUrl, agentName: 'POS computer' });
      setPairing({
        loading:false,
        message: result.ok
          ? `This computer is paired as ${result.agentName}. It will now print queued jobs even when no browser is open.`
          : (result.message || 'Pairing failed. Ask a manager for a new code.'),
      });
      await refreshHealth();
    } catch (error) {
      setPairing({ loading:false, message: error?.message || 'Pairing failed. Ask a manager for a new code.' });
    }
  };

  // Cross-machine pairing: a manager reads this code in their browser and types
  // it into the installer dialog on the other computer. It is generated in the
  // cloud, so it does not need the agent on this browser's computer.
  const showPairingCode = async () => {
    setPairingCode((current)=>({ ...current, loading:true, error:'', code:'', credentialId:null, connected:false }));
    try {
      const result = await printerSetupService.createPairingCode({
        propertyId,
        agentName: String(pairingCode.agentName || '').trim() || 'POS computer',
      });
      setPairingCode((current)=>({ ...current, loading:false, code:result.code, credentialId:result.credentialId, expiresAt:result.expiresAt, error:'', connected:false }));
    } catch (error) {
      setPairingCode((current)=>({ ...current, loading:false, code:'', credentialId:null, expiresAt:null, connected:false,
        error: error?.message || 'Could not create a pairing code.' }));
    }
  };

  // A lost or replaced POS computer must be revocable from the cloud, so the
  // list comes from the database, not from the agent on this computer.
  const refreshWorkstations = async () => {
    if (!propertyId) return;
    setWorkstations((current)=>({ ...current, loading:true }));
    try {
      const rows = await printerSetupService.listPairedWorkstations({ propertyId });
      setWorkstations({ loading:false, rows, message:'' });
    } catch (error) {
      setWorkstations({ loading:false, rows:[], message: error?.message || 'Could not load paired workstations.' });
    }
  };

  useEffect(()=>{ refreshWorkstations(); },[propertyId]);

  // The code is entered in the Windows pairing window, not in this browser, so
  // only the cloud credential can tell us it succeeded. Watch that one row and
  // hide the code as soon as it is redeemed.
  useEffect(()=>{
    if (!propertyId || !pairingCode.code || !pairingCode.credentialId || pairingCode.connected) return undefined;
    let active = true;
    const check = async () => {
      try {
        const rows = await printerSetupService.listPairedWorkstations({ propertyId });
        if (!active) return;
        const paired = rows.find((row)=>isWorkstationPaired([row], pairingCode.credentialId));
        if (paired) {
          setPairingCode((current)=>({ ...current, connected:true }));
          setWorkstations({ loading:false, rows, message:`${paired.name || 'That computer'} is paired and ready to print.` });
        }
      } catch (_) {
        // A transient cloud error must not clear a valid code; keep polling.
      }
    };
    void check();
    const timer = setInterval(()=>void check(), 3000);
    return ()=>{ active=false; clearInterval(timer); };
  },[propertyId, pairingCode.code, pairingCode.credentialId, pairingCode.connected]);

  const revokeWorkstation = async (row) => {
    if (!window.confirm(`Revoke "${row.name}"? That computer stops printing immediately and must be paired again.`)) return;
    setWorkstations((current)=>({ ...current, message:'' }));
    try {
      await printerSetupService.revokePairedWorkstation({ propertyId, credentialId: row.id });
      await Promise.all([refreshWorkstations(), refreshHealth()]);
      setWorkstations((current)=>({ ...current, message:`${row.name} can no longer print. Its unfinished jobs are marked for checking.` }));
    } catch (error) {
      setWorkstations((current)=>({ ...current, message: error?.message || 'Could not revoke that workstation.' }));
    }
  };

  const saveDiagnostics = async () => {
    setDiagnostics({ loading:true, message:'' });
    try {
      const result = await exportPrintDiagnostics({ agentUrl });
      setDiagnostics({
        loading:false,
        message: result.ok
          ? `Saved ${result.fileName}. Attach it to your support request.`
          : (result.message || 'The diagnostics file could not be saved.'),
      });
    } catch (error) {
      setDiagnostics({ loading:false, message: error?.message || 'The diagnostics file could not be saved.' });
    }
  };

  const refreshHistory = async () => {
    if (!propertyId) return;
    setHistoryLoading(true);
    try {
      const result = await fetchPrinterHistory({ propertyId, printerIds: printers.map(p=>p.id) });
      setHistory(result);
    } catch (error) {
      setHistory({ jobs:[], byPrinter:{}, error: error?.message || 'Print history could not be loaded.' });
    } finally {
      setHistoryLoading(false);
    }
  };

  const reprintJob = async job => {
    setHealthNotice('');
    try {
      const result = await retryPrintJob(agentUrl, job.id);
      setHealthNotice(result.ok ? 'Reprint sent to the printer.' : (result.message || 'The printer did not accept the reprint.'));
    } catch (error) {
      setHealthNotice(error?.message || 'The reprint could not be sent.');
    }
    await refreshHealth();
  };

  const refreshLocalDevices = async (agentUrl='http://127.0.0.1:8631') => {
    setAgentError('');
    try {
      const base=normalizeAgentUrl(agentUrl);
      const paths=['/health','/api/health','/print-agent/health'];
      let healthy=false;
      for (const path of paths) {
        try {
          const response=await fetch(base+path,{cache:'no-store'});
          const data=await response.json().catch(()=>({}));
          if(response.ok && data.ok){ healthy=true; break; }
        } catch (_) {}
      }
      if(!healthy){
        setWindowsPrinters([]);
        setAgentError('OliTechs Print Agent is not installed or running on this computer. Download and install the Print Agent, then return here and select Check agent.');
        return;
      }
      const response=await fetch(base+'/windows-printers');
      const data=await response.json().catch(()=>({}));
      if (response.ok && data.ok) setWindowsPrinters(data.printers || []);
      else {
        // An empty list here reads as "no printers installed", which sends staff
        // off reinstalling drivers when the agent simply refused the request.
        setWindowsPrinters([]);
        setAgentError(data.message || `The print agent could not list Windows printers (HTTP ${response.status}).`);
      }
    } catch (_) {
      setWindowsPrinters([]);
      setAgentError('OliTechs Print Agent is not reachable on this POS computer.');
    }
  };

  const discoverNetwork = async () => {
    setDiscovering(true); setAgentError(''); setError('');
    try {
      const base=normalizeAgentUrl(editing?.agent_url);
      const response=await fetch(`${base}/discover`);
      const data=await response.json().catch(()=>({}));
      if (!response.ok || !data.ok) throw new Error(data.message || 'Network discovery failed.');
      setDiscovered(data.printers || []);
      if (!(data.printers || []).length) setNotice('No raw ESC/POS printer ports were found on this workstation LAN. You can still add the printer manually.');
    } catch (e) {
      setAgentError(e?.message || 'Start the OliTechs Print Agent to discover local printers.');
    } finally { setDiscovering(false); }
  };

  const openNew = () => {
    setError(''); setNotice('');
    setEditing({...blank,assignmentTypes:[]});
    setDiscovered([]);
    refreshLocalDevices();
  };

  const openEdit = printer => {
    setError(''); setNotice('');
    const printSettings = getPrinterPrintSettings(printer);
    setEditing({
      ...printer,
      feedLinesBeforeCut:printSettings.feedLinesBeforeCut,
      feedDotsBeforeCut:printSettings.feedDotsBeforeCut,
      cutCommand:printSettings.cutCommand,
      extraFeedAfterCut:printSettings.extraFeedAfterCut,
      connection_type:printer.connection_type || 'network_ip',
      port:printer.port || 9100,
      windows_printer_name:printer.windows_printer_name || '',
      agent_url:printer.agent_url || 'http://127.0.0.1:8631',
      baud_rate:printer.baud_rate || 9600,
      device_name:printer.device_name || '',
      device_address:printer.device_address || '',
      character_width:printer.character_width ?? null,
      assignmentTypes:assignments.filter(a=>a.printer_id===printer.id).map(a=>a.assignment_type),
    });
  };

  const save = async () => {
    if (!editing?.name?.trim()) return setError('Printer name is required.');
    const type = editing.connection_type || 'network_ip';
    const port = Number(editing.port || 9100);
    if (type === 'network_ip') {
      if (!editing.ip_address?.trim()) return setError('Enter the printer IPv4 address.');
      if (!Number.isInteger(port) || ![9100,9101,9102].includes(port)) return setError('Use TCP port 9100, 9101 or 9102.');
    }
    if (type === 'windows_printer' && !editing.windows_printer_name?.trim()) return setError('Enter the Windows installed printer name.');
    if (type === 'serial' && ![9600,19200,38400,57600,115200].includes(Number(editing.baud_rate || 9600))) return setError('Select a supported serial baud rate.');
    const characterWidth = editing.character_width === '' || editing.character_width == null ? null : Number(editing.character_width);
    if (!Number.isInteger(Number(editing.feedLinesBeforeCut ?? 2)) || Number(editing.feedLinesBeforeCut ?? 2) < 2 || Number(editing.feedLinesBeforeCut ?? 2) > 255) return setError('Feed lines before cut must be between 2 and 255.');
    if (!Number.isInteger(Number(editing.feedDotsBeforeCut ?? 100)) || Number(editing.feedDotsBeforeCut ?? 100) < 0 || Number(editing.feedDotsBeforeCut ?? 100) > 255) return setError('Feed dots before cut must be between 0 and 255.');
    if (!Number.isInteger(Number(editing.extraFeedAfterCut ?? 0)) || Number(editing.extraFeedAfterCut ?? 0) < 0 || Number(editing.extraFeedAfterCut ?? 0) > 255) return setError('Extra feed after cut must be between 0 and 255.');
    if (characterWidth != null && (!Number.isInteger(characterWidth) || characterWidth < 24 || characterWidth > 64)) return setError('Character override must be a whole number from 24 to 64.');

    setError(''); setNotice('');
    const {assignmentTypes=[],feedLinesBeforeCut=2,feedDotsBeforeCut=100,cutCommand='gs_v_66',extraFeedAfterCut=0,...printerFields} = editing;
    const endpoint = type === 'network_ip'
      ? normalizeNetworkEndpoint(printerFields.ip_address, port)
      : { host: printerFields.ip_address || '', port };
    if (type === 'network_ip' && !endpoint.host) return setError('Enter the printer IPv4 address.');
    const payload = {
      ...printerFields,
      character_width: characterWidth,
      ip_address: endpoint.host,
      property_id:propertyId,
      connection_type:type,
      port:endpoint.port,
      is_online:false,
      last_status:'testing',
      last_error:null,
    };

    let saved;
    try {
      saved = await printerSetupService.savePrinter({ propertyId, payload, id: editing.id || null });
    } catch (saveError) {
      return setError(saveError.message);
    }

    const printerId = saved.id;
    savePrinterPrintSettings(printerId, { feedLinesBeforeCut:Number(feedLinesBeforeCut), feedDotsBeforeCut:Number(feedDotsBeforeCut), cutCommand, extraFeedAfterCut:Number(extraFeedAfterCut), paperWidth:saved.paper_width || editing.paper_width || '80mm' });
    // The printer row is already saved at this point. Keep its id so a retry
    // updates it instead of adding a duplicate printer, and record the failure
    // so the card does not stay stuck on "Testing…" forever.
    const routingFailed = async (message) => {
      setEditing(current=>current?{...current,id:printerId}:current);
      await printerSetupService.markPrinterFailed(printerId, propertyId, message).catch(()=>{});
      await load(true).catch((refreshError)=>console.warn('[Printers] list refresh after a failed routing save did not complete', refreshError));
      setError(`Printer saved, but its routing could not be updated: ${message}`);
    };
    try {
      await printerSetupService.clearPrinterAssignments(printerId, propertyId);
      if (assignmentTypes.length) await printerSetupService.addPrinterAssignments(propertyId, printerId, assignmentTypes);
    } catch (routingError) {
      await routingFailed(routingError.message);
      return;
    }

    setEditing(null);
    await load(true);
    await verify(printerId, saved);
  };

  const runCutCalibration = async () => {
    if (!editing) return;
    setError(''); setNotice('');
    const result = await printCutCalibrationTest(editing, null, editing);
    if (result?.ok) setNotice('Calibration ticket sent. Check all five numbered lines, adjust feed dots, then save the printer settings.');
    else setError(result?.friendlyError || 'Cut calibration test failed.');
  };

  const verify = async (id, printerOverride=null) => {
    const printer=printerOverride || printers.find(p=>p.id===id);
    if (!printer) return;

    setError('');
    setNotice('');
    setTestingId(id);

    // Never leave the card/button stuck in "Testing…" if a transport,
    // Supabase request, browser fetch, or unexpected exception fails.
    const timeout = new Promise((_, reject) => {
      window.setTimeout(() => reject(new Error('Printer verification timed out. Check the local OliTechs Print Agent and printer network connection.')), 12000);
    });

    try {
      let result;
      if (['usb','bluetooth','serial','windows_printer'].includes(printer.connection_type)) {
        result = await connectPrinter(printer, propertyId);
        if (result?.ok) result = await testPrint(printer, propertyId);
      } else {
        result = await Promise.race([testPrint(printer, propertyId), timeout]);
      }

      if (result?.ok) {
        setNotice(`Connection verified. Test ticket sent directly to ${printer.name}.`);
      } else {
        setError(result?.friendlyError || 'The printer is offline or unreachable.');
      }
    } catch (e) {
      setError(e?.message || 'Printer verification failed.');
    } finally {
      setTestingId(null);
      // Always refresh the persisted status after the test, including failures.
      await load(true).catch((refreshError)=>console.warn('[Printers] status refresh after a connection test failed', refreshError));
      await refreshHistory().catch((refreshError)=>console.warn('[Printers] print history refresh after a connection test failed', refreshError));
    }
  };

  const runTemplateTest = async (printer, kind, options = {}) => {
    const key = printer.id + ':' + kind;
    setTemplateTests(prev => ({ ...prev, [key]: { pending: true, text: 'Sending test print…' } }));
    try {
      const result = kind === 'order'
        ? await printTestOrder(printer, assignments.filter(item => item.printer_id === printer.id).map(item => item.assignment_type), propertyId)
        : await printTestReceipt(printer, propertyId, options);
      setTemplateTests(prev => ({
        ...prev,
        [key]: {
          pending: false,
          ok: !!result?.ok,
          text: result?.ok ? 'Test template sent to printer.' : (result?.friendlyError || 'Test print failed.'),
        },
      }));
    } catch (error) {
      setTemplateTests(prev => ({ ...prev, [key]: { pending: false, ok: false, text: error?.message || 'Test print failed.' } }));
    }
  };

  const remove = async id => {
    if (!window.confirm('Delete this printer and its routing assignments?')) return;
    try {
      await printerSetupService.deletePrinter(id, propertyId);
      setNotice('Printer removed.');
    } catch (e) {
      setError(e.message);
    }
    await load(true);
  };

  const removeAssignment = async assignment => {
    try {
      await printerSetupService.deleteAssignment(assignment.id, propertyId);
    } catch (e) {
      setError(e.message);
    }
    await load(true);
  };

  const addAssignment = async (printerId,type) => {
    if (!printerId) return;
    const exists=assignments.some(a=>a.printer_id===printerId && a.assignment_type===type);
    if (exists) return;
    try {
      await printerSetupService.createAssignment({ propertyId, printerId, assignmentType:type });
      setNotice('Printer routing updated.');
    } catch (e) {
      setError(e.message);
    }
    await load(true);
  };

  const connectedCount=printers.filter(p=>p.is_online && p.last_status==='connected').length;
  const assignedCount=assignments.length;

  const grouped=useMemo(()=>ASSIGNMENTS.reduce((acc,row)=>{
    const group=row[2];
    (acc[group] ||= []).push(row);
    return acc;
  },{}),[]);

  const historyView=useMemo(()=>summarizeAllPrinters(printers, history?.jobs || []),[printers, history]);

  return (
    <div className="min-h-full bg-[var(--canvas)]">
      <div className="border-b border-border bg-surface">
        <div className="mx-auto max-w-7xl px-5 py-5 lg:px-7">
          <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
            <div>
              <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-[0.14em] text-muted-foreground">
                <Network size={14}/> Property Operations / Printing
              </div>
              <h1 className="mt-1 text-2xl font-black tracking-tight text-foreground">Printer Management</h1>
              <p className="mt-1 max-w-2xl text-sm text-muted-foreground">Manage physical thermal printers from OliTechs. Use automatic LAN discovery, Windows-installed drivers, USB, Bluetooth, or serial/COM devices. Every connection must pass a real hardware test before it is marked Connected.</p>
            </div>
            <div className="flex gap-2">
              <button onClick={discoverNetwork} disabled={discovering} className="inline-flex items-center gap-2 rounded-xl border border-border bg-surface px-3.5 py-2.5 text-sm font-bold text-foreground hover:bg-secondary disabled:opacity-50"><Network size={15}/>{discovering?'Scanning LAN…':'Find network printers'}</button>
              <button onClick={()=>load()} className="inline-flex items-center gap-2 rounded-xl border border-border bg-surface px-3.5 py-2.5 text-sm font-bold text-foreground hover:bg-secondary"><RefreshCw size={15}/>Refresh</button>
              <button onClick={openNew} className="inline-flex items-center gap-2 rounded-xl border border-border bg-surface px-3.5 py-2.5 text-sm font-bold text-foreground hover:bg-secondary"><Plus size={15}/>Advanced</button>
              <button onClick={()=>setWizardOpen(true)} className="inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-2.5 text-sm font-black text-primary-foreground shadow-sm hover:bg-[var(--primary-hover)]"><Plus size={16}/>Set up a printer</button>
            </div>
          </div>

          <div className="mt-5 grid grid-cols-2 gap-3 md:grid-cols-4">
            <Stat label="Configured" value={printers.length} icon={Printer}/>
            <Stat label="Connected" value={connectedCount} icon={Wifi}/>
            <Stat label="Routing rules" value={assignedCount} icon={ChevronRight} className="hidden md:flex"/>
            <Stat label="Needs attention" value={historyView.attention} icon={AlertCircle} className="hidden md:flex"/>
          </div>
        </div>
      </div>

      <div className="mx-auto max-w-7xl space-y-6 px-5 py-6 lg:px-7">
        {error && <Alert type="error" text={error}/>}
{agentError && <Alert type="error" text={agentError}/>}
        <PrintHealthStrip health={health} loading={healthLoading} notice={healthNotice} pairing={pairing} diagnostics={diagnostics} onRefresh={refreshHealth} onReprint={reprintJob} onPair={pairThisComputer} onDiagnostics={saveDiagnostics}/>
        <PairAnotherComputer state={pairingCode} onChangeName={(name)=>setPairingCode((current)=>({ ...current, agentName:name }))} onGenerate={showPairingCode} onClose={()=>setPairingCode((current)=>({ ...current, code:'', credentialId:null, expiresAt:null, error:'', connected:false }))}/>
        <PairedWorkstations data={workstations} onRefresh={refreshWorkstations} onRevoke={revokeWorkstation}/>
{!!discovered.length && <div className="rounded-2xl border border-[var(--primary)] bg-primary-soft p-4"><div className="text-xs font-black uppercase tracking-wide text-primary-text">Network printers discovered</div><div className="mt-2 flex flex-wrap gap-2">{discovered.map(d=><button key={`${d.host}:${d.port}`} onClick={()=>{setEditing({...blank,connection_type:'network_ip',ip_address:d.host,port:d.port,assignmentTypes:[]});setDiscovered([]);}} className="rounded-xl border border-[var(--primary)] bg-surface px-3 py-2 text-xs font-bold text-primary-text hover:bg-primary-soft">{d.label}</button>)}</div></div>}
        {notice && <Alert type="success" text={notice}/>}
        {loading ? <div className="rounded-2xl border border-border bg-surface p-10 text-center text-sm text-muted-foreground">Loading printer configuration…</div> :
          <>
          <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(420px,0.9fr)]">
            <section>
              <div className="mb-3 flex items-end justify-between">
                <div><h2 className="text-sm font-black uppercase tracking-wide text-foreground">Physical Printers</h2><p className="mt-1 text-xs text-muted-foreground">Only a verified connection is shown as Connected.</p></div>
              </div>
              <div className="space-y-3">
                {printers.map(p=><PrinterCard key={p.id} printer={p} assignments={assignments.filter(a=>a.printer_id===p.id)} testing={testingId===p.id} historySummary={historyView.summaries[p.id]} onTest={()=>verify(p.id)} onTestOrder={()=>runTemplateTest(p,'order')} onTestReceipt={(vatMode,longReceipt)=>runTemplateTest(p,'receipt',{vatMode,longReceipt})} orderTest={templateTests[p.id+':order']} receiptTest={templateTests[p.id+':receipt']} onEdit={()=>openEdit(p)} onDelete={()=>remove(p.id)} onRemoveAssignment={removeAssignment}/>)}
                {!printers.length && <Empty onAdd={()=>setWizardOpen(true)} onAdvanced={openNew}/>}
              </div>
            </section>

            <section className="rounded-2xl border border-border bg-surface shadow-sm">
              <div className="border-b border-border p-5">
                <h2 className="font-black text-foreground">Print Routing</h2>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">Choose where each operational job goes. One job can be routed to multiple physical printers.</p>
              </div>
              <div className="divide-y divide-border">
                {Object.entries(grouped).map(([group,rows])=><div key={group} className="p-5">
                  <div className="mb-3 text-[11px] font-black uppercase tracking-wider text-muted-foreground">{group}</div>
                  <div className="space-y-3">
                    {rows.map(([type,label])=>{
                      const current=assignments.filter(a=>a.assignment_type===type);
                      return <div key={type} className="rounded-xl border border-border bg-secondary/70 p-3">
                        <div className="flex items-start justify-between gap-3">
                          <div><div className="text-sm font-bold text-foreground">{label}</div><div className="mt-0.5 text-[11px] text-muted-foreground">{current.length ? `${current.length} printer${current.length===1?'':'s'} assigned` : 'No printer assigned'}</div></div>
                          <select value="" onChange={e=>addAssignment(e.target.value,type)} className="max-w-[150px] rounded-lg border border-border bg-surface px-2 py-1.5 text-xs font-semibold text-muted-foreground">
                            <option value="">Add printer</option>
                            {printers.filter(p=>!current.some(a=>a.printer_id===p.id)).map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
                          </select>
                        </div>
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {current.map(a=>{const p=printers.find(x=>x.id===a.printer_id); return <span key={a.id} className="inline-flex items-center gap-1 rounded-lg bg-surface px-2 py-1 text-xs font-semibold text-muted-foreground shadow-sm ring-1 ring-border">{p?.name || 'Unknown printer'}<button onClick={()=>removeAssignment(a)} className="rounded p-0.5 text-muted-foreground hover:bg-[var(--danger-soft)] hover:text-[var(--danger-text)]" title="Remove routing"><X size={12}/></button></span>})}
                        </div>
                      </div>;
                    })}
                  </div>
                </div>)}
              </div>
            </section>
          </div>
          <PrintHistoryPanel printers={printers} view={historyView} loading={historyLoading} error={history?.error} openId={historyOpen} onToggle={id=>setHistoryOpen(current=>current===id?null:id)}/>
          </>}
      </div>

      {editing && <PrinterModal form={editing} setForm={setEditing} onClose={()=>setEditing(null)} onSave={save} onCalibration={runCutCalibration} windowsPrinters={windowsPrinters} refreshLocalDevices={refreshLocalDevices}/>}
      {wizardOpen && <PrinterSetupWizard open propertyId={propertyId} onClose={()=>setWizardOpen(false)} onSaved={()=>load(true).catch((refreshError)=>console.warn('[Printers] list refresh after the setup wizard did not complete', refreshError))}/>} 
    </div>
  );
}

function PairAnotherComputer({state,onChangeName,onGenerate,onClose}) {
  const [now,setNow] = useState(()=>Date.now());
  const [copied,setCopied] = useState(false);

  // The code expires server-side after ten minutes; show the same clock so a
  // manager never reads out a code that has already lapsed.
  useEffect(()=>{
    if (!state?.code || state?.connected) return undefined;
    setNow(Date.now());
    const timer = setInterval(()=>setNow(Date.now()), 1000);
    return ()=>clearInterval(timer);
  },[state?.code, state?.expiresAt]);

  const expiresAt = state?.expiresAt ? new Date(state.expiresAt).getTime() : null;
  const remaining = Number.isFinite(expiresAt) ? Math.max(0, expiresAt - now) : null;
  const minutes = remaining == null ? null : Math.floor(remaining / 60000);
  const seconds = remaining == null ? null : Math.floor((remaining % 60000) / 1000);
  const expired = remaining === 0;

  const copy = async () => {
    if (!state?.code) return;
    try {
      await navigator.clipboard.writeText(state.code);
      setCopied(true);
      setTimeout(()=>setCopied(false), 2000);
    } catch (_) {
      // Clipboard permission can be denied; the code is on screen to read.
    }
  };

  return <section className="rounded-2xl border border-border bg-surface p-4">
    <div className="flex items-center gap-2 text-[11px] font-black uppercase tracking-wide text-foreground"><KeyRound size={14}/> Pair another computer</div>
    <p className="mt-1 max-w-2xl text-xs leading-5 text-muted-foreground">Generate a temporary code, then type it into the OliTechs Print Agent pairing window on the other computer. The code is single use and expires after 10 minutes. It is safe to read over the phone to a trusted colleague.</p>

    {!state?.code && <div className="mt-3 flex flex-wrap items-end gap-2">
      <label className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Computer name (optional)
        <input value={state?.agentName || ''} onChange={(e)=>onChangeName(e.target.value)} maxLength={100} placeholder="Reception PC" className="mt-1 block w-56 rounded-xl border border-border px-3 py-2 text-sm font-normal normal-case tracking-normal text-foreground"/>
      </label>
      <button type="button" onClick={onGenerate} disabled={state?.loading} className="inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-2 text-xs font-black text-primary-foreground hover:bg-[var(--primary-hover)] disabled:opacity-50"><KeyRound size={14}/>{state?.loading ? 'Creating code…' : 'Show pairing code'}</button>
    </div>}

    {state?.error && <div role="alert" className="mt-3 rounded-lg bg-[var(--danger-soft)] p-3 text-xs font-bold text-[var(--danger-text)]">{state.error}</div>}

    {state?.connected ? <div role="status" className="mt-3 rounded-xl border border-[var(--success)] bg-[var(--success-soft)] p-4">
      <div className="flex items-center gap-2 text-sm font-bold text-[var(--success-text)]"><CheckCircle2 size={16}/> Agent connected</div>
      <p className="mt-1 text-xs text-muted-foreground">{state.agentName || 'That computer'} is paired. The code has been used and is no longer shown. It can print queued jobs even when no browser is open.</p>
      <button type="button" onClick={onClose} className="mt-2 rounded-lg border border-border bg-surface px-3 py-1.5 text-[11px] font-bold text-muted-foreground hover:bg-secondary">Done</button>
    </div> : state?.code && <div className="mt-3 rounded-xl border border-[var(--primary)] bg-primary-soft p-4">
      <div className="text-[11px] font-black uppercase tracking-wide text-primary-text">Pairing code for {state.agentName || 'POS computer'}</div>
      <div className="mt-1 flex flex-wrap items-center gap-3">
        <span className={`select-all font-mono text-3xl font-black tracking-[0.25em] ${expired ? 'text-muted-foreground line-through' : 'text-foreground'}`}>{state.code}</span>
        <button type="button" onClick={copy} disabled={expired} className="rounded-lg border border-border bg-surface px-3 py-1.5 text-[11px] font-bold text-foreground hover:bg-secondary disabled:opacity-50">{copied ? 'Copied' : 'Copy code'}</button>
        <button type="button" onClick={onClose} className="rounded-lg border border-border bg-surface px-3 py-1.5 text-[11px] font-bold text-muted-foreground hover:bg-secondary">Hide</button>
      </div>
      <p className={`mt-2 text-xs font-semibold ${expired ? 'text-[var(--danger-text)]' : 'text-muted-foreground'}`}>
        {expired
          ? 'This code has expired. Generate a new one.'
          : `Expires in ${minutes}:${String(seconds).padStart(2,'0')}. It can be used once.`}
      </p>
      <p className="mt-1 text-[11px] text-muted-foreground">On that computer: Start menu → OliTechs Print Agent → Pair this computer (or the pairing step at the end of the installer), then enter this code. This panel updates to "Agent connected" as soon as the code is accepted.</p>
    </div>}
  </section>;
}

function PairedWorkstations({data,onRefresh,onRevoke}) {
  const rows = Array.isArray(data?.rows) ? data.rows : [];
  return <section className="rounded-2xl border border-border bg-surface p-4">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <div className="flex items-center gap-2 text-[11px] font-black uppercase tracking-wide text-foreground"><Network size={14}/> Paired workstations</div>
        <div className="mt-1 max-w-2xl text-xs leading-5 text-muted-foreground">Every computer allowed to print for this property. Revoke one when a device is lost, replaced, or moved out of the building — it stops printing at once and must be paired again with a new code.</div>
      </div>
      <button onClick={onRefresh} disabled={data?.loading} className="inline-flex items-center gap-2 rounded-xl border border-border bg-surface px-3 py-2 text-xs font-bold text-foreground hover:bg-secondary disabled:opacity-50"><RefreshCw size={14}/>{data?.loading ? 'Checking…' : 'Refresh list'}</button>
    </div>
    {data?.message && <div className="mt-3 rounded-lg bg-secondary px-3 py-2 text-xs font-bold text-foreground">{data.message}</div>}
    <div className="mt-3 space-y-2">
      {data?.loading && !rows.length && <p className="text-xs text-muted-foreground">Loading paired workstations…</p>}
      {!data?.loading && !rows.length && !data?.message && <p className="text-xs text-muted-foreground">No computer has been paired for this property yet. Pair one from Settings → Printers on that computer.</p>}
      {rows.map((row)=>{
        const presence = workstationPresence(row);
        const tone = presence.tone === 'success' ? 'text-[var(--success-text)]' : presence.tone === 'warning' ? 'text-[var(--warning-text)]' : 'text-muted-foreground';
        return <div key={row.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-[var(--canvas)] p-3 ring-1 ring-border">
          <div className="min-w-0">
            <div className="text-sm font-bold text-foreground">{row.name || 'POS computer'}</div>
            <div className={`mt-0.5 text-[11px] font-semibold ${tone}`}>{presence.label}</div>
          </div>
          {row.revoked_at
            ? <span className="inline-flex items-center gap-1.5 rounded-lg bg-secondary px-2 py-1 text-[11px] font-bold text-muted-foreground"><CircleOff size={12}/> Revoked</span>
            : <button onClick={()=>onRevoke(row)} className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-[11px] font-bold text-[var(--danger-text)] hover:bg-[var(--danger-soft)]"><Trash2 size={12}/> Revoke</button>}
        </div>;
      })}
    </div>
  </section>;
}

function PrintHealthStrip({health,loading,notice,pairing,diagnostics,onRefresh,onReprint,onPair,onDiagnostics}) {
  const tone = health?.tone || 'ok';
  const cls = tone==='danger'
    ? 'border-[var(--danger)] bg-[var(--danger-soft)]'
    : tone==='warning'
      ? 'border-[var(--warning)] bg-[var(--warning-soft)]'
      : 'border-border bg-surface';
  const counts = health?.counts;
  return <section className={`rounded-2xl border p-4 ${cls}`}>
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0">
        <div className="flex items-center gap-2 text-[11px] font-black uppercase tracking-wide text-foreground">
          {tone==='ok' ? <CheckCircle2 size={14}/> : <AlertCircle size={14}/>} Print agent on this computer
        </div>
        <div className="mt-1 text-sm font-semibold text-foreground">{loading ? 'Checking the print agent…' : (health?.headline || 'Checking the print agent…')}</div>
        {health?.detail && <div className="mt-1 max-w-2xl text-xs text-muted-foreground">{health.detail}</div>}
        <div className="mt-2 max-w-2xl text-[11px] leading-5 text-muted-foreground">First time here? Download the signed Windows installer from OliTechs support, double-click it, approve the Windows prompt, then return and choose Check agent. No terminal or commands are needed. Windows shows OliTechs as the publisher.</div>
        {notice && <div className="mt-1 text-xs font-bold text-foreground">{notice}</div>}
        {health?.paired?.paired
          ? <div className="mt-1 text-[11px] font-semibold text-muted-foreground">Paired as {health.paired.agentName}. Queued jobs print even when no browser is open.</div>
          : (health?.reachable && <div className="mt-2">
              <button onClick={onPair} disabled={pairing?.loading} className="inline-flex items-center gap-2 rounded-xl border border-border bg-surface px-3 py-2 text-xs font-bold text-foreground hover:bg-secondary disabled:opacity-50"><Network size={14}/>{pairing?.loading ? 'Pairing…' : 'Pair this computer'}</button>
              <div className="mt-1 text-[11px] text-muted-foreground">Pairs this PC so it can print jobs queued while it was switched off.</div>
            </div>)}
        {pairing?.message && <div className="mt-1 text-xs font-bold text-foreground">{pairing.message}</div>}
        {diagnostics?.message && <div className="mt-1 text-xs font-bold text-foreground">{diagnostics.message}</div>}
        {!!counts && <div className="mt-2 flex flex-wrap gap-1.5 text-[11px] font-bold text-muted-foreground">
          <span className="rounded-lg bg-surface px-2 py-1 ring-1 ring-border">Waiting {counts.queued || 0}</span>
          <span className="rounded-lg bg-surface px-2 py-1 ring-1 ring-border">Printed {counts.printed || 0}</span>
          <span className="rounded-lg bg-surface px-2 py-1 ring-1 ring-border">Did not print {counts.failed || 0}</span>
          <span className="rounded-lg bg-surface px-2 py-1 ring-1 ring-border">Needs checking {counts.uncertain || 0}</span>
        </div>}
      </div>
      <div className="flex flex-wrap gap-2">
        <span className="inline-flex items-center gap-2 rounded-xl border border-[var(--success)] bg-[var(--success-soft)] px-3 py-2 text-xs font-bold text-[var(--success-text)]" title="Ask OliTechs support for the signed Windows installer.">Signed installer available</span>
        <button onClick={onRefresh} disabled={loading} className="inline-flex items-center gap-2 rounded-xl border border-border bg-surface px-3 py-2 text-xs font-bold text-foreground hover:bg-secondary disabled:opacity-50"><RefreshCw size={14}/>{loading?'Checking…':'Check agent'}</button>
        <button onClick={onDiagnostics} disabled={diagnostics?.loading || !health?.reachable} className="inline-flex items-center gap-2 rounded-xl border border-border bg-surface px-3 py-2 text-xs font-bold text-foreground hover:bg-secondary disabled:opacity-50"><FileDown size={14}/>{diagnostics?.loading?'Preparing…':'Save diagnostics file'}</button>
      </div>
    </div>
    {!!health?.attention?.length && <div className="mt-3 space-y-2">
      {health.attention.map(job=><div key={job.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-surface p-2.5 ring-1 ring-border">
        <div className="min-w-0 text-xs">
          <div className="font-bold text-foreground">{job.title || 'Print job'} <span className="font-mono text-[10px] font-normal text-muted-foreground">{job.status}</span></div>
          <div className="text-muted-foreground">{job.error?.message || 'Check the printer before reprinting this job.'}</div>
        </div>
        <button onClick={()=>onReprint(job)} className="rounded-lg border border-border bg-surface px-2.5 py-1.5 text-[11px] font-bold text-foreground hover:bg-secondary">Reprint</button>
      </div>)}
    </div>}
  </section>;
}

const historyToneClass = tone => tone==='danger'
  ? 'border-[var(--danger)] bg-[var(--danger-soft)] text-[var(--danger-text)]'
  : tone==='warning'
    ? 'border-[var(--warning)] bg-[var(--warning-soft)] text-[var(--warning-text)]'
    : tone==='ok'
      ? 'border-[var(--success)] bg-[var(--success-soft)] text-[var(--success-text)]'
      : 'border-border bg-secondary text-muted-foreground';

const historyDotClass = tone => tone==='danger'?'bg-[var(--danger)]':tone==='warning'?'bg-[var(--warning)]':tone==='ok'?'bg-[var(--success)]':'bg-[var(--text-muted)]';

function PrintHistoryPanel({printers,view,loading,error,openId,onToggle}) {
  return <section className="mt-6 rounded-2xl border border-border bg-surface shadow-sm">
    <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border p-5">
      <div>
        <h2 className="font-black text-foreground">Print history</h2>
        <p className="mt-1 max-w-2xl text-xs leading-5 text-muted-foreground">Every ticket sent to these printers in the last 7 days, including jobs printed by a paired workstation while this browser was closed. Open a printer to see its last five jobs and why one failed.</p>
      </div>
      <div className="flex flex-wrap gap-1.5 text-[11px] font-bold">
        <span className="rounded-lg bg-[var(--success-soft)] px-2 py-1 text-[var(--success-text)]">{view.totals.ok} healthy</span>
        <span className="rounded-lg bg-[var(--warning-soft)] px-2 py-1 text-[var(--warning-text)]">{view.totals.warning} to watch</span>
        <span className="rounded-lg bg-[var(--danger-soft)] px-2 py-1 text-[var(--danger-text)]">{view.totals.danger} failing</span>
      </div>
    </div>
    {loading && <div className="p-5 text-sm text-muted-foreground">Loading print history…</div>}
    {!loading && error && <div className="p-5 text-sm font-semibold text-[var(--danger-text)]">{error}</div>}
    {!loading && !error && <div className="divide-y divide-border">
      {printers.map(p=>{
        const summary=view.summaries[p.id];
        const open=openId===p.id;
        const jobs=recentPrinterJobs(view.byPrinter[p.id] || [], 5);
        return <div key={p.id}>
          <button onClick={()=>onToggle(p.id)} className="flex w-full flex-wrap items-center justify-between gap-3 p-4 text-left hover:bg-secondary">
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-sm font-bold text-foreground"><span className={`h-2 w-2 shrink-0 rounded-full ${historyDotClass(summary?.tone)}`}/>{p.name}</div>
              <div className="mt-0.5 text-[11px] font-semibold text-muted-foreground">{summary?.headline || 'No print jobs in the last 7 days.'}</div>
            </div>
            <div className="flex items-center gap-3 text-[11px] font-semibold text-muted-foreground">
              <span>{summary?.counts.printed || 0} printed</span>
              <span>{summary?.counts.failed || 0} failed</span>
              <ChevronRight size={15} className={open?'rotate-90 transition-transform':'transition-transform'}/>
            </div>
          </button>
          {open && <div className="border-t border-border bg-secondary/40 p-4">
            {!jobs.length
              ? <div className="text-xs text-muted-foreground">No jobs were sent to this printer in the last 7 days.</div>
              : <ul className="space-y-2">{jobs.map(job=><li key={job.id} className="flex flex-wrap items-start justify-between gap-2 rounded-xl bg-surface p-2.5 ring-1 ring-border">
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-foreground">{job.title || job.assignment_type || 'Print job'}</div>
                    <div className="text-[11px] text-muted-foreground">{new Date(job.created_at).toLocaleString('en-KE')}{job.copy_type?` · ${job.copy_type}`:''}</div>
                    {job.error_message && <div className="mt-0.5 text-[11px] font-semibold text-[var(--danger-text)]">{tidyError(job.error_message,120)}</div>}
                  </div>
                  <span className={`rounded-full border px-2 py-0.5 text-[10px] font-black ${historyToneClass(jobTone(job.status))}`}>{jobStatusLabel(job.status)}</span>
                </li>)}</ul>}
          </div>}
        </div>;
      })}
      {!printers.length && <div className="p-5 text-sm text-muted-foreground">Add a printer to see its print history.</div>}
    </div>}
  </section>;
}

function Stat({label,value,icon:Icon,className=''}) {
  return <div className={`flex items-center gap-3 rounded-xl border border-border bg-surface p-3.5 ${className}`}><div className="rounded-lg bg-secondary p-2 text-foreground"><Icon size={15}/></div><div><div className="text-lg font-black text-foreground">{value}</div><div className="text-[11px] font-semibold text-muted-foreground">{label}</div></div></div>;
}

function Alert({type,text}) {
  return <div className={`flex items-start gap-2 rounded-xl border p-3 text-sm font-semibold ${type==='error'?'border-[var(--danger)] bg-[var(--danger-soft)] text-[var(--danger-text)]':'border-[var(--success)] bg-[var(--success-soft)] text-[var(--success-text)]'}`}>{type==='error'?<AlertCircle size={17}/>:<CheckCircle2 size={17}/>}<span>{text}</span></div>;
}

function PrinterCard({printer,assignments,testing,historySummary,onTest,onTestOrder,onTestReceipt,orderTest,receiptTest,onEdit,onDelete,onRemoveAssignment}) {
  const [receiptVatMode, setReceiptVatMode] = useState('off');
  const [longReceipt, setLongReceipt] = useState(false);
  const meta=statusMeta(printer);
  const Icon=meta.Icon;
  return <article className="rounded-2xl border border-border bg-surface p-5 shadow-sm">
    <div className="flex items-start justify-between gap-4">
      <div className="flex min-w-0 gap-3">
        <div className="rounded-xl bg-primary p-3 text-primary-foreground"><Printer size={19}/></div>
        <div className="min-w-0">
          <h3 className="truncate font-black text-foreground">{printer.name}</h3>
          <div className="mt-1 text-xs font-semibold text-muted-foreground">{TYPES.find(x=>x[0]===printer.type)?.[1] || printer.type}</div>
        </div>
      </div>
      <span className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-black ${meta.cls}`}><span className={`h-1.5 w-1.5 rounded-full ${meta.dot}`}/><Icon size={12}/>{meta.label}</span>
    </div>

    <div className="mt-4 grid grid-cols-2 gap-2">
      {printer.connection_type === 'network_ip' && <>
        <div className="rounded-xl bg-secondary p-3"><div className="text-[10px] font-bold uppercase tracking-wide text-muted-foreground">Network</div><div className="mt-1 font-mono text-xs font-bold text-foreground">{printer.ip_address || 'IP not set'}</div></div>
        <div className="rounded-xl bg-secondary p-3"><div className="text-[10px] font-bold uppercase tracking-wide text-muted-foreground">TCP Port</div><div className="mt-1 font-mono text-xs font-bold text-foreground">{printer.port || 9100}</div></div>
      </>}
      {printer.connection_type === 'windows_printer' && <>
        <div className="col-span-2 rounded-xl bg-secondary p-3"><div className="text-[10px] font-bold uppercase tracking-wide text-muted-foreground">Windows printer</div><div className="mt-1 text-xs font-bold text-foreground">{printer.windows_printer_name || 'Printer not selected'}</div></div>
      </>}
      {printer.connection_type === 'usb' && <div className="col-span-2 rounded-xl bg-secondary p-3"><div className="text-[10px] font-bold uppercase tracking-wide text-muted-foreground">Transport</div><div className="mt-1 text-xs font-bold text-foreground">Direct USB / WebUSB</div></div>}
      {printer.connection_type === 'bluetooth' && <div className="col-span-2 rounded-xl bg-secondary p-3"><div className="text-[10px] font-bold uppercase tracking-wide text-muted-foreground">Transport</div><div className="mt-1 text-xs font-bold text-foreground">Bluetooth / Web Bluetooth</div></div>}
      {printer.connection_type === 'serial' && <div className="col-span-2 rounded-xl bg-secondary p-3"><div className="text-[10px] font-bold uppercase tracking-wide text-muted-foreground">Serial</div><div className="mt-1 text-xs font-bold text-foreground">{printer.baud_rate || 9600} baud</div></div>}
    </div>

    {printer.last_error && <div className="mt-3 rounded-xl border border-[var(--danger)] bg-[var(--danger-soft)] p-3 text-xs font-semibold leading-5 text-[var(--danger-text)]">{printer.last_error}</div>}

    {historySummary && <div className={`mt-3 rounded-xl border p-3 ${historyToneClass(historySummary.tone)}`}>
      <div className="text-xs font-black">{historySummary.headline}</div>
      {historySummary.detail && <div className="mt-0.5 text-[11px] leading-4 opacity-90">{historySummary.detail}</div>}
      {historySummary.successRate != null && <div className="mt-1 text-[10px] font-bold uppercase tracking-wide opacity-75">Last {historySummary.windowDays} days: {historySummary.counts.printed} printed · {historySummary.counts.failed} failed · {historySummary.successRate}% success</div>}
    </div>}

    <div className="mt-3 flex flex-wrap gap-1.5">
      {assignments.length ? assignments.map(a=><span key={a.id} className="rounded-md bg-secondary px-2 py-1 text-[10px] font-bold text-muted-foreground">{ASSIGNMENTS.find(x=>x[0]===a.assignment_type)?.[1] || a.assignment_type}</span>) : <span className="text-[11px] text-muted-foreground">No routing assigned</span>}
    </div>

    <div className="mt-4 flex flex-wrap gap-2 border-t border-border pt-4">
      <button disabled={testing} onClick={onTest} className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-xs font-black text-primary-foreground disabled:opacity-50"><Play size={13}/>{testing?'Testing…':'Test Connection'}</button>
      <button disabled={orderTest?.pending} onClick={onTestOrder} className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-3 py-2 text-xs font-bold text-foreground disabled:opacity-50"><Printer size={13}/>{orderTest?.pending?'Printing…':'Test Print – Order'}</button>
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-secondary/60 p-2">
        <select aria-label="Receipt VAT test mode" value={receiptVatMode} onChange={e=>setReceiptVatMode(e.target.value)} className="rounded-md border border-border bg-surface px-2 py-1.5 text-[11px] font-bold text-foreground">
          <option value="off">VAT off</option><option value="exclusive">VAT on - exclusive</option><option value="inclusive">VAT on - inclusive</option>
        </select>
        <label className="flex items-center gap-1.5 text-[11px] font-semibold text-foreground"><input type="checkbox" checked={longReceipt} onChange={e=>setLongReceipt(e.target.checked)} className="h-3.5 w-3.5"/>12-item sample</label>
      </div>
      <button disabled={receiptTest?.pending} onClick={()=>onTestReceipt(receiptVatMode,longReceipt)} className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-3 py-2 text-xs font-bold text-foreground disabled:opacity-50"><Printer size={13}/>{receiptTest?.pending?'Printing…' :'Test Print – Receipt'}</button>
      <button onClick={onEdit} className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-xs font-bold text-foreground hover:bg-secondary"><Pencil size={13}/>Edit</button>
      <button onClick={onDelete} className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--danger)] px-3 py-2 text-xs font-bold text-[var(--danger-text)] hover:bg-[var(--danger-soft)]"><Trash2 size={13}/>Delete</button>
      {printer.last_tested_at && <span className="ml-auto self-center text-[10px] text-muted-foreground">Tested {new Date(printer.last_tested_at).toLocaleString('en-KE')}</span>}
    </div>
    {(orderTest && !orderTest.pending || receiptTest && !receiptTest.pending) && <div className="mt-3 space-y-1 text-[11px] font-semibold">
      {orderTest && !orderTest.pending && <div className={orderTest.ok?'text-[var(--success-text)]':'text-[var(--danger-text)]'}>Order test: {orderTest.text}</div>}
      {receiptTest && !receiptTest.pending && <div className={receiptTest.ok?'text-[var(--success-text)]':'text-[var(--danger-text)]'}>Receipt test: {receiptTest.text}</div>}
    </div>}
  </article>;
}

function Empty({onAdd,onAdvanced}) {
  return <div className="rounded-2xl border border-dashed border-border bg-surface p-10 text-center"><div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-secondary"><Printer size={20} className="text-muted-foreground"/></div><h3 className="mt-3 font-black text-foreground">No printers configured</h3><p className="mx-auto mt-1 max-w-sm text-sm text-muted-foreground">The setup wizard finds the printers this computer can reach, asks what the printer is used for, and prints a test page. It takes about a minute.</p><button onClick={onAdd} className="mt-4 rounded-xl bg-primary px-4 py-2.5 text-sm font-black text-primary-foreground">Set up your first printer</button><button onClick={onAdvanced} className="ml-2 mt-4 rounded-xl border border-border px-4 py-2.5 text-sm font-bold text-foreground">Add manually</button></div>;
}

function PrinterModal({form,setForm,onClose,onSave,onCalibration,windowsPrinters=[],refreshLocalDevices=()=>{}}) {
  const selected=form.assignmentTypes||[];
  const toggle=type=>setForm({...form,assignmentTypes:selected.includes(type)?selected.filter(x=>x!==type):[...selected,type]});
  return <div className="fixed inset-0 z-[80] overflow-y-auto bg-foreground/55 p-4 backdrop-blur-sm">
    <div className="mx-auto my-6 w-full max-w-2xl overflow-hidden rounded-3xl bg-surface shadow-2xl">
      <div className="flex items-start justify-between border-b border-border p-5">
        <div><div className="flex items-center gap-2"><div className="rounded-lg bg-primary p-2 text-primary-foreground"><Printer size={16}/></div><h3 className="text-lg font-black text-foreground">{form.id?'Edit printer':'Add printer'}</h3></div><p className="mt-2 text-xs leading-5 text-muted-foreground">LAN and Windows-driver printers use the OliTechs Local Print Agent. USB, Bluetooth and serial printers use browser device APIs. Every connection is tested before it is marked Connected.</p></div>
        <button type="button" onClick={onClose} aria-label="Close printer dialog" className="rounded-lg p-2 text-muted-foreground hover:bg-secondary hover:text-foreground"><X size={18}/></button>
      </div>
      <div className="grid gap-5 p-5 md:grid-cols-2">
        <div className="space-y-3">
          <label className="block text-xs font-black uppercase tracking-wide text-muted-foreground">Printer name<input value={form.name} onChange={e=>setForm({...form,name:e.target.value})} placeholder="Kitchen Epson 01" className="mt-1.5 w-full rounded-xl border border-border px-3 py-2.5 text-sm outline-none focus:border-[var(--primary)]"/></label>
          <label className="block text-xs font-black uppercase tracking-wide text-muted-foreground">Printer type<select value={form.type} onChange={e=>setForm({...form,type:e.target.value})} className="mt-1.5 w-full rounded-xl border border-border bg-surface px-3 py-2.5 text-sm">{TYPES.map(x=><option key={x[0]} value={x[0]}>{x[1]}</option>)}</select></label>
          <label className="block text-xs font-black uppercase tracking-wide text-muted-foreground">Department (production centre)
            <input value={form.department||''} onChange={e=>setForm({...form,department:e.target.value})} placeholder="Kitchen, Bar, Grill, Pastry…" className="mt-1.5 w-full rounded-xl border border-border px-3 py-2.5 text-sm outline-none focus:border-[var(--primary)]"/>
            <span className="mt-1 block text-[11px] font-normal normal-case tracking-normal text-muted-foreground">Tickets print here when an item's category production centre (or printer group) matches. Leave blank to keep the food/drinks assignment.</span>
          </label>
          <label className="block text-xs font-black uppercase tracking-wide text-muted-foreground">Connection type
            <select value={form.connection_type || 'network_ip'} onChange={e=>setForm({...form,connection_type:e.target.value})} className="mt-1.5 w-full rounded-xl border border-border bg-surface px-3 py-2.5 text-sm">
              <option value="network_ip">LAN / Network IP</option>
              <option value="windows_printer">Windows installed printer (USB / Bluetooth driver)</option>
              <option value="usb">USB direct (WebUSB)</option>
              <option value="bluetooth">Bluetooth direct (Web Bluetooth)</option>
              <option value="serial">USB / Bluetooth Serial (COM)</option>
            </select>
          </label>
          <div className="rounded-xl border border-border bg-secondary p-3"><div className="text-[10px] font-black uppercase tracking-wide text-muted-foreground">Transport</div><p className="mt-1 text-[11px] leading-5 text-muted-foreground">LAN and Windows-driver printers use the OliTechs Print Agent. USB, Bluetooth and serial printers use the browser's native device connection.</p></div>
          {form.connection_type === 'network_ip' && <>
            <label className="block text-xs font-black uppercase tracking-wide text-muted-foreground">Printer IP address<input value={form.ip_address||''} onChange={e=>setForm({...form,ip_address:e.target.value})} placeholder="192.168.1.50" className="mt-1.5 w-full rounded-xl border border-border px-3 py-2.5 font-mono text-sm outline-none focus:border-[var(--primary)]"/></label>
            <label className="block text-xs font-black uppercase tracking-wide text-muted-foreground">TCP port<input type="number" value={form.port||9100} onChange={e=>setForm({...form,port:e.target.value})} className="mt-1.5 w-full rounded-xl border border-border px-3 py-2.5 font-mono text-sm"/><span className="mt-1 block text-[11px] font-normal normal-case tracking-normal text-muted-foreground">9100 is the standard raw ESC/POS port for many network thermal printers.</span></label>
          </>}
          {form.connection_type === 'windows_printer' && <div className="space-y-2"><label className="block text-xs font-black uppercase tracking-wide text-muted-foreground">Windows installed printer<select value={form.windows_printer_name||''} onChange={e=>setForm({...form,windows_printer_name:e.target.value})} onFocus={()=>refreshLocalDevices(form.agent_url)} className="mt-1.5 w-full rounded-xl border border-border bg-surface px-3 py-2.5 text-sm"><option value="">Select installed printer</option>{windowsPrinters.map(p=><option key={p.Name} value={p.Name}>{p.Name}{p.DriverName ? ` — ${p.DriverName}` : ''}</option>)}</select></label><p className="text-[11px] text-muted-foreground">The printer must first be installed and visible in Windows Printers & scanners. OliTechs sends the thermal data through the local print agent.</p></div>}
          {form.connection_type === 'serial' && <label className="block text-xs font-black uppercase tracking-wide text-muted-foreground">Baud rate<select value={form.baud_rate||9600} onChange={e=>setForm({...form,baud_rate:Number(e.target.value)})} className="mt-1.5 w-full rounded-xl border border-border bg-surface px-3 py-2.5 text-sm">{[9600,19200,38400,57600,115200].map(rate=><option key={rate} value={rate}>{rate} baud</option>)}</select></label>}
          <label className="block text-xs font-black uppercase tracking-wide text-muted-foreground">Paper width<select value={form.paper_width||'80mm'} onChange={e=>setForm({...form,paper_width:e.target.value})} className="mt-1.5 w-full rounded-xl border border-border bg-surface px-3 py-2.5 text-sm"><option>80mm</option><option>58mm</option></select></label>
          <div className="space-y-3 rounded-xl border border-border p-3">
            <div className="text-[10px] font-black uppercase tracking-wide text-muted-foreground">Thermal feed and cut</div>
            <label className="block text-xs font-black uppercase tracking-wide text-muted-foreground">Blank lines before cut
              <input type="number" min="2" max="255" value={form.feedLinesBeforeCut ?? 2} onChange={e=>setForm({...form,feedLinesBeforeCut:Number(e.target.value)})} className="mt-1.5 w-full rounded-xl border border-border bg-surface px-3 py-2.5 text-sm"/>
            </label>
            <label className="block text-xs font-black uppercase tracking-wide text-muted-foreground">Precise feed before cut (dots)
              <input type="number" min="0" max="255" value={form.feedDotsBeforeCut ?? 100} onChange={e=>setForm({...form,feedDotsBeforeCut:Number(e.target.value)})} className="mt-1.5 w-full rounded-xl border border-border bg-surface px-3 py-2.5 text-sm"/>
            </label>
            <label className="block text-xs font-black uppercase tracking-wide text-muted-foreground">Cut command
              <select value={form.cutCommand || 'gs_v_66'} onChange={e=>setForm({...form,cutCommand:e.target.value})} className="mt-1.5 w-full rounded-xl border border-border bg-surface px-3 py-2.5 text-sm">
                <option value="gs_v_66">GS V 66 n — feed and partial cut</option>
                <option value="gs_v_1">GS V 1 — partial cut</option>
                <option value="gs_v_0">GS V 0 — full cut</option>
                <option value="esc_i">ESC i — older Xprinter full cut</option>
                <option value="esc_m">ESC m — older Xprinter partial cut</option>
                <option value="none">None — disable cutter</option>
              </select>
            </label>
            <label className="block text-xs font-black uppercase tracking-wide text-muted-foreground">Extra feed after cut (dots)
              <input type="number" min="0" max="255" value={form.extraFeedAfterCut ?? 0} onChange={e=>setForm({...form,extraFeedAfterCut:Number(e.target.value)})} className="mt-1.5 w-full rounded-xl border border-border bg-surface px-3 py-2.5 text-sm"/>
            </label>
            <button type="button" onClick={onCalibration} className="w-full rounded-xl border border-border bg-secondary px-4 py-2.5 text-xs font-black text-foreground">Cut Calibration Test</button>
            <p className="text-[10px] leading-4 text-muted-foreground">Settings are saved per printer on this POS workstation. Start at 100 dots and calibrate with the five numbered lines.</p>
          </div>
          <label className="block text-xs font-black uppercase tracking-wide text-muted-foreground">Characters per line (optional)<input type="number" min="24" max="64" step="1" value={form.character_width ?? ''} onChange={e=>setForm({...form,character_width:e.target.value===''?null:Number(e.target.value)})} placeholder={form.paper_width==='58mm'?'Auto: 32':'Auto: 48'} className="mt-1.5 w-full rounded-xl border border-border bg-surface px-3 py-2.5 text-sm"/><span className="mt-1 block text-[10px] font-normal normal-case tracking-normal text-muted-foreground">Leave blank to use the paper-width default. Set 24–64 to override.</span></label>
          {form.connection_type === 'network_ip' && <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-border bg-secondary/60 p-3">
            <input type="checkbox" checked={!!form.open_drawer_after_sale} onChange={e=>setForm({...form,open_drawer_after_sale:e.target.checked})} className="mt-0.5 h-4 w-4"/>
            <span><span className="block text-xs font-black uppercase tracking-wide text-foreground">Open cash drawer after cash sale</span><span className="mt-1 block text-[11px] font-normal normal-case leading-5 tracking-normal text-muted-foreground">Sends an ESC/POS drawer pulse after a completed Cash or cash-containing Split Payment. Requires a drawer connected to this printer's kick port. Disabled by default.</span></span>
          </label>}
        </div>
        <div>
          <div className="mb-2 text-xs font-black uppercase tracking-wide text-muted-foreground">Print routing</div>
          <p className="mb-3 text-xs leading-5 text-muted-foreground">Select every job this physical printer should receive. You can also change routing later without editing the printer.</p>
          <div className="space-y-2">
            {ASSIGNMENTS.map(([type,label,group])=><label key={type} className="flex cursor-pointer items-start gap-3 rounded-xl border border-border p-3 hover:bg-secondary"><input type="checkbox" checked={selected.includes(type)} onChange={()=>toggle(type)} className="mt-0.5 h-4 w-4"/><span><span className="block text-sm font-bold text-foreground">{label}</span><span className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{group}</span></span></label>)}
          </div>
        </div>
      </div>
      <div className="flex flex-col-reverse gap-2 border-t border-border bg-secondary p-5 sm:flex-row sm:justify-end">
        <button onClick={onClose} className="rounded-xl border border-border bg-surface px-4 py-2.5 text-sm font-bold text-foreground">Cancel</button>
        <button onClick={onSave} className="rounded-xl bg-primary px-5 py-2.5 text-sm font-black text-primary-foreground">Save & verify connection</button>
      </div>
    </div>
  </div>;
}
