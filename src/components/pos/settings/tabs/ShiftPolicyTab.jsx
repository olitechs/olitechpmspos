import React, { useEffect, useState } from 'react';
import { Wallet } from 'lucide-react';
import { useAuth } from '@/lib/AuthContext';
import { getPosCashVarianceThreshold } from '@/services/settingsService';
import { DEFAULT_CASH_VARIANCE_THRESHOLD } from '@/lib/posShiftPolicy';

export default function ShiftPolicyTab() {
  const { user } = useAuth();
  const propertyId = user?.property?.id;
  const [legacyThreshold, setLegacyThreshold] = useState(String(DEFAULT_CASH_VARIANCE_THRESHOLD));
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!propertyId) { setLoading(false); return; }
    let active = true;
    setLoading(true);
    getPosCashVarianceThreshold(propertyId)
      .then((value) => { if (active) setLegacyThreshold(String(value)); })
      .catch((e) => { if (active) setError(e.message || 'Unable to load the stored shift policy value.'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [propertyId]);

  if (loading) return <div role="status" className="p-2 text-sm text-[var(--text-muted)]">Loading shift policy…</div>;

  return <section className="max-w-2xl space-y-4 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5">
    <div className="flex items-start gap-3">
      <Wallet size={22} className="mt-0.5 text-[var(--primary)]" aria-hidden="true"/>
      <div>
        <h3 className="font-bold text-[var(--text)]">Cash variance policy</h3>
        <p className="mt-1 text-sm text-[var(--text-muted)]">Closing a shift with a cash variance above KES {DEFAULT_CASH_VARIANCE_THRESHOLD.toLocaleString('en-KE')} requires a manager account. The server enforces this rule; changing the stored legacy value below does not change it.</p>
      </div>
    </div>

    {error && <div role="alert" className="rounded-xl border border-[var(--danger)] bg-[var(--danger-soft)] p-3 text-sm font-semibold text-[var(--danger-text)]">{error}</div>}

    <label htmlFor="pos-cash-variance-threshold" className="block text-sm font-bold text-[var(--text)]">
      Stored legacy threshold (KES — informational only)
      <input
        id="pos-cash-variance-threshold"
        type="number"
        inputMode="decimal"
        min="0"
        step="50"
        value={legacyThreshold}
        readOnly
        className="mt-1 min-h-11 w-full rounded-xl border border-[var(--border)] bg-[var(--canvas)] px-3 text-base font-semibold text-[var(--text)] outline-none"
      />
    </label>
    <p className="text-xs leading-5 text-[var(--text-muted)]">This value is retained for compatibility with historical reports. A variance above KES {DEFAULT_CASH_VARIANCE_THRESHOLD.toLocaleString('en-KE')} is approved by the server based on the signed-in manager role, not by a client-side PIN prompt.</p>
  </section>;
}
