import { Fragment, useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2, Inbox, Mail, RefreshCw } from 'lucide-react';
import { platformService } from '@/services/platformService';

function statusClass(value) {
  const status = String(value || '').toLowerCase();
  if (status === 'sent') return 'bg-[var(--success-soft)] text-[var(--success-text)]';
  if (status === 'failed') return 'bg-[var(--danger-soft)] text-[var(--danger-text)]';
  return 'bg-[var(--warning-soft)] text-[var(--warning-text)]';
}

function daysRemaining(value) {
  if (!value) return null;
  const end = new Date(value).getTime();
  if (!Number.isFinite(end)) return null;
  return Math.max(0, Math.ceil((end - Date.now()) / 86400000));
}

function formatDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : '—';
}

export default function AdminSubscriptionRequests() {
  const [view, setView] = useState('subscription');
  const [requests, setRequests] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [actionMessage, setActionMessage] = useState('');
  const [expandedRequestId, setExpandedRequestId] = useState(null);
  const [savingRequestId, setSavingRequestId] = useState('');
  const isDemoView = view === 'demo';

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setRequests(isDemoView
        ? await platformService.listDemoRequests()
        : await platformService.listSubscriptionRequests());
    } catch (err) {
      setError(err?.message || (isDemoView
        ? 'Unable to load demo requests.'
        : 'Unable to load subscription requests.'));
    } finally {
      setLoading(false);
    }
  }, [isDemoView]);

  const updateDemoStatus = async (request, status) => {
    setSavingRequestId(request.id);
    setError('');
    setActionMessage('');
    try {
      await platformService.updateDemoRequestStatus(request.id, status);
      setRequests((current) => current.map((item) => item.id === request.id
        ? { ...item, status, resolved_at: status === 'closed' ? new Date().toISOString() : null }
        : item));
      setActionMessage(`“${request.property_name || request.requester_name}” marked ${status.replaceAll('_', ' ')}.`);
    } catch (err) {
      setError(err?.message || 'Unable to update this demo request.');
    } finally {
      setSavingRequestId('');
    }
  };

  const activateDemoTrial = async (request) => {
    setSavingRequestId(request.id);
    setError('');
    setActionMessage('');
    try {
      const result = await platformService.activateDemoTrial(request.id, request.invited_user_id || null);
      setRequests((current) => current.map((item) => item.id === request.id
        ? {
            ...item,
            property_id: result.property_id,
            invited_user_id: result.owner_user_id,
            trial_started_at: result.trial_started_at,
            trial_ends_at: result.trial_ends_at,
            provisioning_status: 'provisioned',
            provisioning_error: null,
            status: 'contacted',
          }
        : item));
      setActionMessage(result.already_provisioned
        ? `The seven-day trial for “${request.property_name || request.requester_name}” is already activated.`
        : `The seven-day free trial for “${request.property_name || request.requester_name}” is now active.`);
    } catch (err) {
      setError(err?.message || 'Unable to activate the seven-day free trial. Check that the visitor has an OliTechs account with this email.');
    } finally {
      setSavingRequestId('');
    }
  };

  useEffect(() => { load(); }, [load]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-foreground">{isDemoView ? 'Demo Requests' : 'Subscription Requests'}</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {isDemoView
              ? 'Public demo enquiries submitted from the OliTechs homepage.'
              : 'Subscribe, upgrade and renewal requests sent by property owners and administrators.'}
          </p>
        </div>
        <button
          type="button"
          onClick={load}
          className="inline-flex items-center gap-2 rounded-xl border border-border bg-card px-3 py-2 text-sm font-bold text-foreground hover:bg-muted"
        >
          <RefreshCw className="h-4 w-4" aria-hidden="true" />
          Refresh
        </button>
      </div>

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => setView('subscription')}
          aria-pressed={!isDemoView}
          className={`rounded-xl px-4 py-2 text-sm font-bold ${!isDemoView ? 'bg-[var(--primary)] text-[var(--white)]' : 'border border-border bg-card text-foreground hover:bg-muted'}`}
        >
          Subscription requests
        </button>
        <button
          type="button"
          onClick={() => setView('demo')}
          aria-pressed={isDemoView}
          className={`rounded-xl px-4 py-2 text-sm font-bold ${isDemoView ? 'bg-[var(--primary)] text-[var(--white)]' : 'border border-border bg-card text-foreground hover:bg-muted'}`}
        >
          Demo requests
        </button>
      </div>

      {error && <div role="alert" className="rounded-xl border border-[var(--danger)] bg-[var(--danger-soft)] p-4 text-sm text-[var(--danger-text)]">{error}</div>}
      {actionMessage && <div role="status" className="rounded-xl border border-[var(--success)] bg-[var(--success-soft)] p-3 text-sm text-[var(--success-text)]">{actionMessage}</div>}

      <div className="overflow-x-auto rounded-2xl border border-border bg-card">
        <table className="w-full min-w-[900px] border-collapse text-sm">
          <thead>
            <tr className="border-b border-border text-left text-xs uppercase tracking-wide text-muted-foreground">
              <th className="px-4 py-3">Requested</th>
              <th className="px-4 py-3">Property</th>
              <th className="px-4 py-3">{isDemoView ? 'Visitor' : 'Request'}</th>
              <th className="px-4 py-3">{isDemoView ? 'Interest' : 'Contact'}</th>
              <th className="px-4 py-3">Message</th>
              <th className="px-4 py-3">Delivery</th>
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr><td colSpan={6} className="px-4 py-8 text-center text-muted-foreground">Loading requests…</td></tr>
            )}
            {!loading && requests.length === 0 && (
              <tr><td colSpan={6} className="px-4 py-10 text-center text-muted-foreground"><Inbox className="mx-auto h-6 w-6" aria-hidden="true" /><span className="mt-2 block">No {isDemoView ? 'demo' : 'subscription'} requests yet.</span></td></tr>
            )}
            {!loading && requests.map((request) => (
              <Fragment key={request.id}>
              <tr className="border-b border-border last:border-b-0 align-top">
                <td className="px-4 py-3 text-xs text-muted-foreground">{formatDate(request.requested_at)}</td>
                {isDemoView ? (
                  <>
                    <td className="px-4 py-3">
                      <div className="font-bold text-foreground">{request.property_name || 'Unnamed property'}</div>
                      <div className="mt-1 text-xs text-muted-foreground capitalize">Source: {String(request.source || 'homepage').replaceAll('_', ' ')}</div>
                      {request.provisioning_status === 'provisioned' && (
                        <div className="mt-2 space-y-1 text-xs">
                          <div className="font-semibold text-[var(--success-text)]">7-day trial active / provisioned</div>
                          <div className="text-muted-foreground">Started: {formatDate(request.trial_started_at)}</div>
                          <div className="text-muted-foreground">Expires: {formatDate(request.trial_ends_at)}</div>
                          <div className={daysRemaining(request.trial_ends_at) > 0 ? 'font-bold text-[var(--success-text)]' : 'font-bold text-[var(--danger-text)]'}>
                            {daysRemaining(request.trial_ends_at) > 0 ? `${daysRemaining(request.trial_ends_at)} day(s) remaining` : 'Trial expired'}
                          </div>
                          {request.property_id && <Link className="inline-block font-bold text-[var(--primary)] hover:underline" to={`/admin/properties/${request.property_id}`}>Open property</Link>}
                        </div>
                      )}
                      {request.provisioning_status === 'failed' && (
                        <div className="mt-2 text-xs font-semibold text-[var(--danger-text)]">Trial setup failed: {request.provisioning_error || 'Needs review'}</div>
                      )}
                      {request.provisioning_status !== 'provisioned' && (
                        <div className="mt-3 space-y-1">
                          <button
                            type="button"
                            disabled={savingRequestId === request.id}
                            onClick={() => activateDemoTrial(request)}
                            className="rounded-lg bg-[var(--primary)] px-3 py-2 text-xs font-bold text-[var(--white)] disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            {savingRequestId === request.id
                              ? 'Activating…'
                              : request.provisioning_status === 'failed'
                                ? 'Retry 7-day trial'
                                : 'Activate 7-day free trial'}
                          </button>
                          <div className="max-w-[190px] text-[11px] text-muted-foreground">
                            Requires an OliTechs account matching the visitor’s email.
                          </div>
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <div className="font-semibold text-foreground">{request.requester_name || '—'}</div>
                      <div className="mt-1 flex items-center gap-1 text-xs text-muted-foreground"><Mail className="h-3 w-3" aria-hidden="true" />{request.requester_email || '—'}</div>
                      {request.contact_phone && <div className="text-xs text-muted-foreground">{request.contact_phone}</div>}
                      {request.requester_email && <a className="mt-2 inline-block text-xs font-semibold text-[var(--primary)] hover:underline" href={`mailto:${encodeURIComponent(request.requester_email)}?subject=${encodeURIComponent('Your OliTechs PMS + POS demo')}`}>Email customer</a>}
                    </td>
                    <td className="px-4 py-3">
                      <div className="font-bold capitalize text-foreground">{request.requested_package || 'Not sure yet'}</div>
                      <div className="mt-1 text-xs text-muted-foreground capitalize">{request.billing_cycle || 'Cycle not recorded'}</div>
                    </td>
                  </>
                ) : (
                  <>
                    <td className="px-4 py-3">
                      <Link className="font-bold text-foreground hover:underline" to={`/admin/properties/${request.property_id}`}>
                        {request.property_name || 'Unnamed property'}
                      </Link>
                      <div className="mt-1 text-xs text-muted-foreground">Current: {String(request.subscription_status || '—').replaceAll('_', ' ')}</div>
                    </td>
                    <td className="px-4 py-3">
                      <div className="font-bold capitalize text-foreground">{String(request.request_kind || 'renewal').replaceAll('_', ' ')}</div>
                      <div className="mt-1 text-xs text-muted-foreground capitalize">{request.requested_package || 'Package not recorded'}</div>
                      <div className="text-xs text-muted-foreground capitalize">{request.billing_cycle || '—'} billing</div>
                    </td>
                    <td className="px-4 py-3">
                      <div className="font-semibold text-foreground">{request.requester_name || '—'}</div>
                      <div className="mt-1 flex items-center gap-1 text-xs text-muted-foreground"><Mail className="h-3 w-3" aria-hidden="true" />{request.requester_email || '—'}</div>
                      {request.contact_phone && <div className="text-xs text-muted-foreground">{request.contact_phone}</div>}
                    </td>
                  </>
                )}
                <td className="px-4 py-3 text-xs text-muted-foreground">{request.request_notes || '—'}</td>
                <td className="px-4 py-3">
                  <span className={`inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs font-bold capitalize ${statusClass(request.notification_status)}`}>
                    {request.notification_status === 'sent' && <CheckCircle2 className="h-3 w-3" aria-hidden="true" />}
                    {request.notification_status || 'pending'}
                  </span>
                  <div className="mt-1 text-xs font-semibold capitalize text-foreground">{request.status || 'pending'}</div>
                  {request.notification_error && <div className="mt-1 text-xs text-[var(--danger-text)]">{request.notification_error}</div>}
                  {isDemoView && (
                    <div className="mt-3 flex min-w-[150px] flex-col items-start gap-2">
                      <button
                        type="button"
                        onClick={() => setExpandedRequestId(expandedRequestId === request.id ? null : request.id)}
                        className="text-xs font-bold text-[var(--primary)] underline-offset-2 hover:underline"
                        aria-expanded={expandedRequestId === request.id}
                      >
                        {expandedRequestId === request.id ? 'Hide details' : 'View details'}
                      </button>
                      {request.status === 'pending' && (
                        <button type="button" disabled={savingRequestId === request.id} onClick={() => updateDemoStatus(request, 'contacted')} className="rounded-lg bg-[var(--primary)] px-3 py-2 text-xs font-bold text-[var(--white)] disabled:opacity-50">
                          {savingRequestId === request.id ? 'Saving…' : 'Mark contacted'}
                        </button>
                      )}
                      {request.status === 'contacted' && (
                        <button type="button" disabled={savingRequestId === request.id} onClick={() => updateDemoStatus(request, 'closed')} className="rounded-lg border border-border px-3 py-2 text-xs font-bold text-foreground hover:bg-muted disabled:opacity-50">
                          {savingRequestId === request.id ? 'Saving…' : 'Close request'}
                        </button>
                      )}
                      {request.status === 'closed' && (
                        <button type="button" disabled={savingRequestId === request.id} onClick={() => updateDemoStatus(request, 'pending')} className="rounded-lg border border-border px-3 py-2 text-xs font-bold text-foreground hover:bg-muted disabled:opacity-50">
                          {savingRequestId === request.id ? 'Saving…' : 'Reopen request'}
                        </button>
                      )}
                    </div>
                  )}
                </td>
              </tr>
              {isDemoView && expandedRequestId === request.id && (
                <tr className="border-b border-border bg-muted/30">
                  <td colSpan={6} className="px-4 py-4">
                    <div className="grid gap-4 text-sm md:grid-cols-3">
                      <div>
                        <div className="text-xs font-bold uppercase tracking-wide text-muted-foreground">Visitor</div>
                        <div className="mt-1 font-semibold text-foreground">{request.requester_name || '—'}</div>
                        <a className="mt-1 inline-block text-[var(--primary)] hover:underline" href={`mailto:${encodeURIComponent(request.requester_email || '')}?subject=${encodeURIComponent('Your OliTechs PMS + POS demo')}`}>{request.requester_email || '—'}</a>
                        <div className="mt-1 text-muted-foreground">{request.contact_phone || 'No phone number provided'}</div>
                      </div>
                      <div>
                        <div className="text-xs font-bold uppercase tracking-wide text-muted-foreground">Request</div>
                        <div className="mt-1 text-foreground">{request.property_name || 'Unnamed property'}</div>
                        <div className="mt-1 capitalize text-muted-foreground">{request.requested_package || 'Package not specified'} · {request.billing_cycle || 'Billing cycle not specified'}</div>
                        <div className="mt-1 text-muted-foreground">Source: {String(request.source || 'homepage').replaceAll('_', ' ')}</div>
                        <div className="mt-1 text-muted-foreground">Received: {formatDate(request.requested_at)}</div>
                      </div>
                      <div>
                        <div className="text-xs font-bold uppercase tracking-wide text-muted-foreground">Message</div>
                        <p className="mt-1 whitespace-pre-wrap text-foreground">{request.request_notes || 'No message provided.'}</p>
                        {request.notification_error && <p className="mt-2 text-xs text-[var(--danger-text)]">Delivery error: {request.notification_error}</p>}
                      </div>
                    </div>
                  </td>
                </tr>
              )}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
