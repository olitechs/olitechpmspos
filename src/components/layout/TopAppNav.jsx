import React from 'react';
import { ExternalLink, LockKeyhole } from 'lucide-react';
import { MAIN_NAV } from '@/data/modules/navArchitecture';
import { useAuth } from '@/lib/AuthContext';
import { canUseApp, getSessionStaff } from '@/services/authService';
import SyncStatusIndicator from '@/components/offline/SyncStatusIndicator';

const STAFF_SESSION_KEY = 'olitech_active_staff_v2';

function openWorkspaceTab(workspace) {
  // No popup dimensions or window features: open a normal tab in this browser window.
  const tab = window.open(`${window.location.origin}${workspace.path}`, '_blank');
  if (!tab) return;

  // Same-origin window.open initially copies sessionStorage into the new tab.
  // Explicitly refresh the staff PIN identity in case it changed in this tab.
  try {
    const staffSession = sessionStorage.getItem(STAFF_SESSION_KEY);
    if (staffSession) tab.sessionStorage.setItem(STAFF_SESSION_KEY, staffSession);
    else tab.sessionStorage.removeItem(STAFF_SESSION_KEY);
  } catch {
    // The destination's normal PIN gate handles an unavailable handoff.
  }

  try {
    tab.opener = null;
    tab.focus();
  } catch {
    // Browser policies may prevent focus changes; the tab is already opening.
  }
}

export default function TopAppNav({ workspace = 'backoffice' }) {
  const { user } = useAuth();
  // Keep the package-authorised workspace switcher available from every workspace.
  // Standard subscribers do not have Back Office, so Front Office and POS must
  // provide the same route to one another without requiring a hidden Back Office shell.
  const workspaces = MAIN_NAV.filter((a) => canUseApp(user, a.id));
  const s = getSessionStaff();
  const propertyRole = String(user?.propertyRole || '').toLowerCase();
  const isPropertyAdmin = !!user?.isPlatformOwner || ['owner', 'admin'].includes(propertyRole);
  const showLock = !!user && !isPropertyAdmin && !!s;
  const lockWorkspace = () => {
    // The active staff identity is server-side too, so RouteGuard clears both
    // browser access and the server session before returning to the PIN wall.
    window.dispatchEvent(new CustomEvent('olitech:lock-workspace', { detail: { module: 'all' } }));
  };

  return (
    <header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface)] px-2 shadow-[var(--shadow)]">
      <nav className="flex h-full min-w-0 flex-1 items-stretch gap-1" aria-label="Workspaces">
        {workspaces.map((a) => {
          const I = a.icon;
          const isCurrent = window.location.pathname === a.path
            || (a.id !== 'pos' && window.location.pathname.startsWith(a.path + '/'));
          return (
            <button key={a.id} type="button" onClick={() => openWorkspaceTab(a)}
              aria-label={`Open ${a.label} in a new tab`}
              title={`Open ${a.label} in a new tab`}
              className={[
                'flex min-w-0 flex-1 items-center justify-center gap-1 rounded-md px-1 text-[11px] font-semibold transition-colors sm:min-w-[142px] sm:flex-none sm:gap-2 sm:px-5 sm:text-[13px]',
                isCurrent ? 'bg-[var(--bg)] text-[var(--text)] shadow-[inset_0_-3px_0_var(--brand-primary)]' : 'text-[var(--text-muted)] hover:bg-[var(--bg)] hover:text-[var(--text)]',
              ].join(' ')}>
              <I size={17} className="hidden shrink-0 sm:block"/><span className="min-w-0 truncate">{a.label}</span><ExternalLink size={13} className="hidden shrink-0 text-[var(--text-muted)] sm:block" aria-hidden="true"/>
            </button>
          );
        })}
      </nav>
      <div className="flex shrink-0 items-center gap-1.5">
        <SyncStatusIndicator compact />
        {showLock && (
          <button type="button" onClick={lockWorkspace}
            className="flex h-9 shrink-0 items-center gap-2 rounded-lg border border-[var(--border)] px-3 text-xs font-bold text-[var(--text)] transition hover:bg-[var(--bg)] focus:outline-none focus:ring-2 focus:ring-[var(--focus)]"
            aria-label="Lock workspace and return to PIN login" title="Lock workspace">
            <LockKeyhole size={15}/><span className="hidden sm:inline">Lock</span>
          </button>
        )}
      </div>
    </header>
  );
}
