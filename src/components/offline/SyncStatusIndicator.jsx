import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, CloudOff, Loader2, Printer, RefreshCw, Wifi, X } from 'lucide-react';
import { useOffline } from '@/offline/OfflineProvider';
import { CONNECTION_STATES } from '@/offline/connectionMonitor';
import { PRINT_JOB_STATES, describePrintState } from '@/offline/printRecoveryCore';

const STATE_STYLES = {
  [CONNECTION_STATES.ONLINE]: 'border-[var(--success)] bg-[var(--success-soft)] text-[var(--success-text)]',
  [CONNECTION_STATES.OFFLINE]: 'border-[var(--warning)] bg-[var(--warning-soft)] text-[var(--warning-text)]',
  [CONNECTION_STATES.RECONNECTING]: 'border-[var(--primary)] bg-[var(--primary-soft)] text-[var(--primary-text)]',
  [CONNECTION_STATES.SYNCING]: 'border-[var(--primary)] bg-[var(--primary-soft)] text-[var(--primary-text)]',
  [CONNECTION_STATES['SYNC ERROR']]: 'border-[var(--danger)] bg-[var(--danger-soft)] text-[var(--danger-text)]',
};

const STATE_BORDER = {
  [CONNECTION_STATES.ONLINE]: 'border-[var(--success)]',
  [CONNECTION_STATES.OFFLINE]: 'border-[var(--warning)]',
  [CONNECTION_STATES.RECONNECTING]: 'border-[var(--primary)]',
  [CONNECTION_STATES.SYNCING]: 'border-[var(--primary)]',
  [CONNECTION_STATES['SYNC ERROR']]: 'border-[var(--danger)]',
};

function StateIcon({ state, size = 14 }) {
  const cls = state === CONNECTION_STATES.RECONNECTING || state === CONNECTION_STATES.SYNCING ? 'animate-spin motion-reduce:animate-none' : '';
  if (state === CONNECTION_STATES.ONLINE) return <Wifi size={size} aria-hidden="true" />;
  if (state === CONNECTION_STATES.OFFLINE) return <CloudOff size={size} aria-hidden="true" />;
  if (state === CONNECTION_STATES['SYNC ERROR']) return <AlertTriangle size={size} aria-hidden="true" />;
  return <Loader2 size={size} className={cls} aria-hidden="true" />;
}

function formatTime(value) {
  if (!value) return 'Never';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Unknown';
  return date.toLocaleString();
}

function labelForOperation(op) {
  if (op?.lastError?.code === 'PAYMENT_NOT_CONFIRMED') return 'Payment unverified - not paid';
  if (op?.status === 'conflict') return 'Conflict - needs review';
  if (op?.status === 'failed') return 'Failed';
  return op?.status || '';
}

export function SyncStatusIndicator({ compact = false } = {}) {
  const offline = useOffline();
  const { connection, counts, recovery, printCounts, printJobs, printRecovery, refresh, printersSummary } = offline;
  const [open, setOpen] = useState(false);
  const panelRef = useRef(null);
  const buttonRef = useRef(null);

  const state = connection?.state || CONNECTION_STATES.RECONNECTING;
  const pendingCount = Number(connection?.pendingCount ?? counts?.pendingCount ?? 0);
  const attention = (counts?.failed || 0) + (counts?.conflict || 0);
  const printAttention = (printCounts?.pendingCount || 0);
  const visualState = attention > 0 && state === CONNECTION_STATES.ONLINE ? CONNECTION_STATES['SYNC ERROR'] : state;

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event) => {
      if (event.key === 'Escape') setOpen(false);
    };
    const onPointerDown = (event) => {
      if (!panelRef.current || panelRef.current.contains(event.target) || buttonRef.current?.contains(event.target)) return;
      setOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onPointerDown);
    };
  }, [open]);

  const activePrintJobs = useMemo(
    () => (printJobs || []).filter((job) => job.state !== PRINT_JOB_STATES.PRINTED && !job.supersededBy),
    [printJobs],
  );
  const failedOperations = recovery || [];
  const lastSyncLabel = formatTime(connection?.lastSyncedAt);
  const ariaLabel = `Connection status ${state}. ${pendingCount} pending sync items. Last successful sync ${lastSyncLabel}.`;

  return (
    <div className="relative inline-flex">
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={ariaLabel}
        className={`inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-xl border px-2.5 text-[11px] font-bold transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--primary)] ${STATE_STYLES[visualState] || STATE_STYLES[CONNECTION_STATES.RECONNECTING]}`}
      >
        <StateIcon state={visualState} />
        <span className="uppercase tracking-[.06em]">{visualState}</span>
        {pendingCount > 0 && <span className="rounded-full bg-[var(--surface)] px-1.5 text-[var(--text)]">{pendingCount}</span>}
        {printAttention > 0 && !compact && (
          <span className="hidden items-center gap-1 sm:inline-flex" title="Pending print jobs">
            <Printer size={12} aria-hidden="true" />{printAttention}
          </span>
        )}
      </button>

      {open && (
        <div
          ref={panelRef}
          role="dialog"
          aria-label="Connection, sync and printer status"
          className="absolute right-0 top-full z-[80] mt-2 w-[min(400px,calc(100vw-1rem))] max-h-[76vh] overflow-y-auto rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3 text-[var(--text)] shadow-overlay"
        >
          <div className="mb-2 flex items-start justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold">Sync &amp; offline status</h2>
              <p className="text-xs text-[var(--text-muted)]">Cached data is display-only. Financial postings stay online-only.</p>
            </div>
            <button
              type="button"
              onClick={() => setOpen(false)}
              aria-label="Close sync status panel"
              className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-xl text-[var(--text-muted)] hover:bg-[var(--sidebar)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--primary)]"
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>

          <div className={`mb-3 rounded-lg border p-2.5 ${STATE_STYLES[visualState] || STATE_STYLES[CONNECTION_STATES.RECONNECTING]}`} aria-live="polite">
            <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-[.06em]">
              <StateIcon state={visualState} size={15} />
              {visualState}
            </div>
            {connection?.lastError?.message && <p className="mt-1 text-xs">{connection.lastError.message}</p>}
          </div>

          <dl className="mb-3 grid grid-cols-2 gap-2 text-xs">
            <div className="rounded-lg border border-[var(--border)] bg-[var(--canvas)] p-2">
              <dt className="text-[var(--text-muted)]">Pending sync</dt>
              <dd className="text-base font-bold">{counts?.pendingCount ?? pendingCount}</dd>
            </div>
            <div className="rounded-lg border border-[var(--border)] bg-[var(--canvas)] p-2">
              <dt className="text-[var(--text-muted)]">Confirmed synced</dt>
              <dd className="text-base font-bold">{counts?.synced ?? 0}</dd>
            </div>
            <div className="rounded-lg border border-[var(--border)] bg-[var(--canvas)] p-2">
              <dt className="text-[var(--text-muted)]">Failed / conflicts</dt>
              <dd className="text-base font-bold">{(counts?.failed || 0)} / {(counts?.conflict || 0)}</dd>
            </div>
            <div className="rounded-lg border border-[var(--border)] bg-[var(--canvas)] p-2">
              <dt className="text-[var(--text-muted)]">Last successful sync</dt>
              <dd className="font-semibold">{lastSyncLabel}</dd>
            </div>
          </dl>

          {connection?.syncProgress && (
            <p className="mb-2 text-xs text-[var(--text-muted)]" aria-live="polite">
              Syncing {connection.syncProgress.processed || 0} of {connection.syncProgress.total || 0} queued operations...
            </p>
          )}

          <div className="mb-3 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => offline.retrySync?.()}
              disabled={state === CONNECTION_STATES.SYNCING}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-xl border border-[var(--primary)] bg-[var(--primary-soft)] px-3 text-xs font-bold text-[var(--primary)] hover:bg-[var(--sidebar)] disabled:opacity-60"
            >
              <RefreshCw size={14} aria-hidden="true" /> Sync now
            </button>
            <button
              type="button"
              onClick={() => offline.refreshModule?.()}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 text-xs font-bold hover:bg-[var(--sidebar)]"
            >
              <RefreshCw size={14} aria-hidden="true" /> Refresh module
            </button>
            <button
              type="button"
              onClick={() => offline.clearCachedData?.()}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 text-xs font-bold hover:bg-[var(--sidebar)]"
            >
              Clear cached data
            </button>
          </div>

          <p className="mb-2 text-[11px] text-[var(--text-muted)]">
            Module refresh: {refresh?.realtimeConnected ? 'Realtime connected' : 'Polling fallback active'} · Cached views show last synchronized time.
          </p>

          {failedOperations.length > 0 && (
            <section className="mb-3" aria-label="Operations needing attention">
              <h3 className="mb-1.5 text-xs font-bold uppercase tracking-[.06em] text-[var(--text-muted)]">Needs attention</h3>
              <ul className="space-y-2">
                {failedOperations.map((op) => (
                  <li key={op.id} className="rounded-lg border border-[var(--border)] bg-[var(--canvas)] p-2 text-xs">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="truncate font-semibold">{op.label || op.operationType}</div>
                        <div className="text-[var(--text-muted)]">{labelForOperation(op)}</div>
                        {(op.lastError?.message || op.conflict?.message) && (
                          <div className="mt-1 text-[var(--text-muted)]">{op.conflict?.message || op.lastError?.message}</div>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => offline.retryOperation?.(op.id, { includeConflict: op.status === 'conflict' })}
                        className="inline-flex min-h-11 shrink-0 items-center rounded-xl border border-[var(--border)] bg-[var(--surface)] px-2.5 text-xs font-bold hover:bg-[var(--sidebar)]"
                      >
                        {op.status === 'conflict' ? 'Retry reviewed' : 'Retry'}
                      </button>
                    </div>
                    {op.lastError?.code === 'PAYMENT_NOT_CONFIRMED' && (
                      <p className="mt-1 font-semibold text-[var(--warning-text)]">Not paid - verify payment online before confirming the sale.</p>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section aria-label="Print recovery">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <h3 className="text-xs font-bold uppercase tracking-[.06em] text-[var(--text-muted)]">Printers &amp; print queue</h3>
              <button
                type="button"
                onClick={() => offline.recoverPrints?.()}
                className="inline-flex min-h-11 items-center gap-1.5 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-2.5 text-xs font-bold hover:bg-[var(--sidebar)]"
              >
                <Printer size={13} aria-hidden="true" /> Retry pending prints
              </button>
            </div>
            <p className="mb-2 text-xs text-[var(--text-muted)]">
              {printersSummary?.known
                ? `${printersSummary.connected} of ${printersSummary.total} printers connected`
                : 'Printer connectivity not confirmed while offline; LAN agent recovery still runs.'}
              {' · '}
              {printCounts?.pendingCount || 0} pending print job{(printCounts?.pendingCount || 0) === 1 ? '' : 's'}
              {printRecovery?.lastError?.message ? ` · ${printRecovery.lastError.message}` : ''}
            </p>
            {printCounts && (printCounts.failed > 0 || printCounts.uncertain > 0 || printCounts.printing > 0) && (
              <p className="mb-2 text-xs text-[var(--warning-text)]">
                {printCounts.failed || 0} failed · {printCounts.uncertain || 0} uncertain · {printCounts.printing || 0} awaiting confirmation. Uncertain jobs are never auto-reprinted.
              </p>
            )}
            {activePrintJobs.length > 0 ? (
              <ul className="space-y-2">
                {activePrintJobs.slice(0, 12).map((job) => {
                  const jobState = job.state || job.status;
                  const uncertain = jobState === PRINT_JOB_STATES.UNCERTAIN || jobState === PRINT_JOB_STATES.PRINTING;
                  return (
                    <li key={job.id} className="rounded-lg border border-[var(--border)] bg-[var(--canvas)] p-2 text-xs">
                      <div className="font-semibold">{job.title || job.jobType || 'Print job'}</div>
                      <div className="text-[var(--text-muted)]">
                        {describePrintState(jobState)} · attempt {job.attempts || 0}
                        {job.lastError?.message ? ` · ${job.lastError.message}` : ''}
                      </div>
                      <div className="mt-1.5 flex flex-wrap gap-1.5">
                        {uncertain && (
                          <>
                            <button
                              type="button"
                              onClick={() => offline.confirmPrintJob?.(job.id, 'printed')}
                              className="inline-flex min-h-11 items-center gap-1 rounded-xl border border-[var(--success)] bg-[var(--success-soft)] px-2.5 font-bold text-[var(--success-text)]"
                            >
                              <CheckCircle2 size={13} aria-hidden="true" /> Confirm printed
                            </button>
                            <button
                              type="button"
                              onClick={() => offline.confirmPrintJob?.(job.id, 'reprint')}
                              className="inline-flex min-h-11 items-center rounded-xl border border-[var(--danger)] bg-[var(--danger-soft)] px-2.5 font-bold text-[var(--danger-text)]"
                            >
                              Reprint explicitly
                            </button>
                          </>
                        )}
                        {jobState === PRINT_JOB_STATES.FAILED && (
                          <button
                            type="button"
                            onClick={() => offline.retryPrintJob?.(job.id)}
                            className="inline-flex min-h-11 items-center rounded-xl border border-[var(--border)] bg-[var(--surface)] px-2.5 font-bold hover:bg-[var(--sidebar)]"
                          >
                            Retry print
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="text-xs text-[var(--text-muted)]">No pending print jobs.</p>
            )}
          </section>

          <div className={`mt-3 hidden border-t pt-2 text-[11px] text-[var(--text-muted)] ${STATE_BORDER[visualState] || 'border-[var(--border)]'}`}>
            Payloads: pending → synced (confirmed) / failed / conflict. Payment intents stay <strong>unverified - not paid</strong> until the server confirms them.
          </div>
        </div>
      )}
    </div>
  );
}

export default SyncStatusIndicator;
