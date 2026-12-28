# Offline-First Resilience, Sync & Printer Recovery

This document describes the Phase 6 offline-first implementation for the standalone OliTechs PMS + POS app. It covers the offline data architecture, operation support matrix, sync/idempotency semantics, automatic module refresh, printer recovery, deployment/rollback, real-device acceptance tests, explicit unsupported capabilities, and the future LAN Edge Server boundary.

## 1. Architecture at a glance

| Layer | Files | Responsibility |
| --- | --- | --- |
| Offline database | `src/offline/db.js` | Native IndexedDB adapter with a volatile memory adapter fallback. Stores outbox operations, scoped cache entries, and print-job journal records. No operational transaction is stored in `localStorage`. |
| Scope isolation | `src/offline/scope.js` | Builds a stable scope key from `userId` + `propertyId`, validates UUIDs, and creates stable operation/job UUIDs. |
| Operation policy | `src/offline/operationCatalog.js` | Explicit whitelist of offline operations, their module and policy (`draft`, `payment_verification`, `online_only`). No generic "write anything offline" API. |
| Durable outbox | `src/offline/outbox.js` | Ordered per-scope operations, stable UUID idempotency keys, lease claims, exponential backoff + jitter, conflict/failure records, payment confirmation guard, scope clearing. |
| Cache | `src/offline/cacheRepository.js`, `src/offline/offlineActions.js` | Property/user-scoped read caches (POS menu catalogue, guest lookup, report snapshots, etc.) with last-synchronized labels. Caches are never treated as authorization. |
| Sync engine | `src/offline/syncEngine.js` | Verifies context before applying, processes due operations in order, classifies authoritative results, surfaces conflicts/permanent failures, retries transient ones, and never lets one failed operation block unrelated operations. |
| Transport | `src/offline/supabaseTransport.js` | The only offline module that calls Supabase; invokes `fn_offline_context` and `fn_apply_offline_operation`. |
| Connection monitor | `src/offline/connectionMonitor.js` | Real backend probe state machine: `ONLINE`, `OFFLINE`, `RECONNECTING`, `SYNCING`, `SYNC ERROR`. `navigator.onLine` is only a hint. |
| Module refresh | `src/offline/refreshManager.js` | Realtime subscriptions, targeted React Query invalidation, per-module polling fallback, visibility/online refresh, and cleanup. |
| Runtime wiring | `src/offline/OfflineProvider.jsx`, `src/components/offline/SyncStatusIndicator.jsx` | Connects auth scope, outbox, sync, refresh, printer recovery, UI retry controls, and the global status indicator. |
| PWA shell | `public/sw.js`, `src/lib/registerServiceWorker.js` | Caches only static app shell/assets so the SPA can boot offline. Never caches Supabase/API/auth/realtime/RPC traffic and never replays non-GET requests. |
| Print durability | `src/offline/printJournal.js`, `src/offline/printJobRepository.js` | Persists every print job locally before cloud/transport attempts; tracks `pending`, `printing`, `printed`, `failed`, `uncertain`. |
| Printer recovery | `src/offline/printRecoveryCore.js`, `src/offline/printRecoveryService.js` | Detects printer/agent reachability, retries eligible failed jobs, reconciles uncertain jobs against existing records, preserves ticket/job/printer identity, and requires controlled confirmation for uncertain outcomes. |
| Server idempotency | `supabase/migrations/20261223090000_phase6_offline_resilience.sql` | Additive RLS-protected receipt inbox plus `fn_offline_context` and `fn_apply_offline_operation`. |

The global indicator is rendered in `src/components/layout/TopAppNav.jsx` (all workspaces, including POS via the shared shell) and the legacy `src/components/shell/TopBar.jsx`. It shows connection/sync state, pending/failed/conflict counts, last successful sync time, printer connectivity, pending/failed/uncertain print counts, retry controls, and clear cached/pending/confirmed/failed labels. Cached permissions are never authoritative: every sync pass verifies auth, property membership, and entitlement with the backend.

## 2. Offline data flow

1. A user action permitted offline is saved through `offlineActions` / `outbox` into IndexedDB with a stable UUID and local status `pending`. It is visible to the user as a draft/pending record, never as a confirmed financial posting.
2. The connection monitor probes the backend (`fn_offline_context`). When online and the scope matches the active user/property, it invokes the sync engine.
3. The engine claims due operations in sequence order under a lease, re-verifies context between operations, and sends each operation with its stable operation UUID.
4. `fn_apply_offline_operation` records an idempotent receipt keyed by `(property_id, operation_id)`. Replays return the original receipt (`outcome: 'duplicate'`) instead of applying again. Reusing an operation ID for a different user returns `operation_id_reused`; financial/online-only operations are never silently accepted.
5. The engine stores the authoritative result on the local operation:
   - draft/payment/duplicate/applied result → `synced` only where allowed; payment operations require an explicit trusted server confirmation, otherwise they become `failed` with `PAYMENT_NOT_CONFIRMED` (`requiresConfirmation: true`).
   - conflict → `conflict` with server context; never overwritten with last-write-wins.
   - transient error → `pending` with exponential backoff + jitter.
   - permanent rejection → `failed` with structured error.
6. A lease prevents simultaneous workers/tabs from applying the same operation. Expired leases recover after a crash without applying twice.
7. Logout, account change, or property switch clears the previous scope's outbox, cache, and print-job journal. The runtime provider cancels intervals/listeners and rejects stale-scope application.

## 3. Offline support matrix

| Module | Supported offline | Online-only / restricted | Honest UI / server behavior |
| --- | --- | --- | --- |
| Point of Sale | Cached POS menu catalogue (products, categories, composite availability) from the last successful online load; POS order draft, table session draft, local LAN printing, queued payment intent for verification | Completing a sale, taking/settling payment, shift close | Cached menu is display-only and labelled `Cached menu · Last synced …`; staff can take order drafts offline, while payment/settlement remains online-only. Drafts are queued with pending/synced/failed/conflict labels. Offline payments stay `unverified`; they are never reported as paid. |
| Kitchen Display | View last cached queue; record prep status draft | Final ticket void / authoritative sale effects | Cached queue is labelled last synchronized; status updates reconcile via outbox. |
| Housekeeping | Room status update draft, task notes | — | Queued updates show pending/synced/failed/conflict labels. |
| Reservations | Reservation draft, guest lookup from permitted cache | Room allocation, date/rate/status change, check-in/check-out | Allocation conflicts are surfaced; no silent last-write-wins or conflicting room allocation offline. |
| Guests | Lookup from permitted property-scoped cache | Permanent guest merge/edit | Cache is scope-isolated and cleared on logout/account/property change. |
| Inventory | Stock count draft | Stock deductions, adjustments, transfers | Server stock ledger remains authoritative; count drafts never post stock movements or duplicate deductions. |
| Folio | Operational draft notes | Posting charges or payments | No financial folio posting is queued offline. |
| Reports | Last synchronized cached report view / snapshot | Fresh report generation | Reports display a "Last synchronized …" label and never pretend cached data is live. |
| Printers / KDS printing | Durable local print queue, LAN printer dispatch via local agent during internet outage, automatic retry when printer reachable | — | Every job is journaled before transmission; `failed`/`uncertain` states are explicit; uncertain jobs require controlled confirmation/reprint. |

The cashier POS menu (`OrderTaking`) caches the last successful online snapshot of products, categories and composite availability in the property/user-scoped IndexedDB cache. If the live load fails (offline or backend unreachable), the grid falls back to that snapshot with a `Cached menu · Last synced …` banner and a retry button instead of blanking the menu. Cached prices/stock are display-only and taking payment still requires a connection. A device that has never loaded the menu online still shows the retry error because there is nothing safe to display.

## 4. Outbox and sync semantics

- **Statuses:** `pending`, `syncing`, `synced`, `failed`, `conflict`. Synced records are retained as bounded local receipts (up to 200 per scope) and are never replayed.
- **Identity:** each queued operation gets a stable UUID that is reused across retries (`idempotencyKey`). A deliberate reprint/new action gets a new ID; a recovery retry keeps the original ID/key.
- **Ordering:** operations are processed in monotonic sequence order per scope; a transient failure does not block later unrelated operations from being attempted in a later pass.
- **Backoff:** exponential base/max backoff with bounded jitter (`DEFAULT_BACKOFF_BASE_MS = 1000`, `DEFAULT_BACKOFF_MAX_MS = 300000`, jitter up to 25%). Leases default to 30 seconds and expired leases are reclaimable.
- **Context checks:** sync verifies the backend, authenticated user, active property, membership/entitlement, and that the response belongs to the same user/property scope. Mismatches keep operations pending/unapplied and surface context errors.
- **Conflicts:** stored with code/message/server state. Requeueing failed operations does not erase conflict details; a reviewed retry must explicitly include the conflict.
- **Manual controls:** the indicator exposes retry-sync and per-operation retry actions, plus cache clearing and print recovery controls through `OfflineProvider`. Clearing caches never deletes pending outbox mutations silently; scope clearing is the logout/account/property lifecycle path.

## 5. Automatic module refresh

`createModuleRefreshManager` provides:

- Realtime subscriptions via Supabase channels for configured property tables.
- Targeted React Query invalidation per affected module/query key (not broad cache resets).
- Polling fallback when Realtime is disconnected/not configured, using per-module intervals (active module refresh faster; background modules slower).
- Refresh on browser `online`, tab visibility/focus, and reconnect.
- Cleanup of timers, listeners, and Supabase channels on scope change/unmount.
- `olitechs:refresh-module` event dispatch wired additively into the protected PMS/POS stores. Refresh hooks reload module data without replacing unsaved forms, dialogs, tabs, POS table sessions, or local printer connection state. `AppStore` merges refreshed floor/printer config while preserving active local sessions and printer status; `PmsStore` reloads selected modules only.

Manual refresh is available through the indicator; unsaved user input and active POS sessions are preserved by the UI-layer refresh listeners.

## 6. Printer recovery

The existing printing architecture (`src/services/printService.js`, `printerService.js`, `printRetryCore.js`, `tools/print-agent/`, `fnb_print_jobs`, `print_logs`, assignments/routing) is preserved and extended, not replaced.

### Job journaling and states

- Every `printToPrinter` call with a property persists a local print job in IndexedDB **before** cloud job creation or agent/printer transmission (`beginPrintJob`). The journal stores the stable job/idempotency key, ticket/station/order references, printer target, payload/thermal bytes, attempts, last attempt, next retry, printer, and failure reason.
- States: `pending`, `printing`, `printed`, `failed`, `uncertain`.
- Browser reports offline: printService skips cloud calls and still dispatches to the local agent/LAN printer. Cloud persistence failures are caught so a successful LAN print is not reported as failed.
- Printer status is exposed as `uncertain` where delivery may have occurred (e.g., socket accepted bytes/timed out after send); a printed job is terminal and never auto-retransmitted.

### Recovery behavior

- Startup, reconnect, post-sync, and periodic recovery run `recoverOnce`. Jobs interrupted while `printing` become `uncertain` (never blindly resent).
- Eligible failed jobs auto-retry when their printer/agent is reachable, with bounded backoff and jitter. Each retry preserves the original job/ticket/station/order IDs and stable idempotency key so the agent/cloud queue cannot create a second print job.
- Printer selection prefers the correctly assigned, verified-connected printer (original if connected, otherwise another assigned connected printer). It never chooses an arbitrary unassigned printer. If none is known connected, the original/assigned target is retried as a last resort rather than spraying to unrelated printers.
- Uncertain jobs are reconciled against existing server/agent records. They are never auto-reprinted. Controlled confirmation supports:
  - `printed` — mark resolved without reprinting;
  - `not_printed` / discard — mark failed and suppress auto-retry;
  - explicit reprint — creates a new job ID/new idempotency key, marks the original as superseded with auto-retry disabled.
- Manual retry is available for eligible failed jobs; printed jobs are terminal. Print failure never reverses or repeats a completed POS sale.
- The local agent's existing queue idempotency continues to protect against duplicate transmission. Print-agent restart recovery preserves queued/pending jobs; see `docs/PRINT_AGENT_SETUP.md` for agent installation/health endpoints.

## 7. Multi-terminal relationship and future LAN Edge Server boundary

**Current behavior is deliberately honest:** each browser/workstation has its own local IndexedDB scope. Terminals do **not** share offline data without a coordinator. Two terminals operating offline can create independent drafts; server-side operations and idempotency prevent duplicate application, but offline LAN-only sharing is not implemented.

A future LAN Edge Server (optional, on-prem coordinator) must keep the same client contract:

- **Identity/ownership:** Edge server binds to a property and authenticates each terminal/workstation; it must forward or verify the user's server session/RLS context and never widen permissions.
- **Operations:** terminals send the same stable `operationId`/idempotency key and payload to the edge server. The edge server maintains a durable inbox per `(property_id, operation_id, user_id)`, applies the same draft/payment/online-only policy, and returns the same classified result shape as `fn_apply_offline_operation` (including `duplicate`, `conflict`, `unverified`, `requiresConfirmation`).
- **Ordering and conflict resolution:** per-scope sequencing and leases are enforced at the edge; conflicts are surfaced with server state rather than last-write-wins. Financial/stock/reservation allocations remain authoritative online/server operations and must not be accepted optimistically offline.
- **Printing:** edge server may proxy print-agent jobs for LAN printers, preserving job/idempotency IDs and `printed`/`uncertain` semantics; terminals should never auto-retry an uncertain job.
- **Observability:** edge exposes health/queue status, last sync per terminal, and explicit conflict/failed queues. Clock skew is handled by server timestamps and lease ownership, not terminal time.
- **Security:** no service-role credentials on terminals; transport authenticated/encrypted at the LAN edge or tunneled to Supabase; scope clearing on logout/account/property switch remains mandatory.

## 8. Real-device acceptance tests

Run these on actual hardware/browsers before claiming production readiness. Use a staging property with test data and a real print agent/printer.

### A. Internet disconnect (POS order + refresh durability)

1. Open the POS workspace online and confirm the indicator reads `ONLINE` with last sync time.
2. Start a table/order and add items. Disconnect the workstation's internet (disable Wi-Fi/Ethernet or block the backend), leaving the local print agent reachable on localhost/LAN.
3. Verify the indicator transitions to `OFFLINE` (or `SYNC ERROR`/`RECONNECTING` as appropriate), while pending draft count is visible. Add a POS order draft and a table session draft; optionally queue a payment intent.
4. Refresh the browser page, close/reopen the tab, and restart the browser. Confirm the queued drafts and POS session survive, the form/active table state is not silently discarded, and pending counts remain.
5. Attempt an online-only action (complete sale, settle payment, stock adjustment, folio posting, reservation allocation). Confirm it is rejected/conflicted explicitly, not accepted as succeeded.
6. Reconnect internet. Confirm the indicator shows `RECONNECTING`/`SYNCING` then `ONLINE`, drafts sync once, payment intent remains unverified unless explicitly confirmed by the server, and repeated reconnect/refresh does not duplicate operations.
7. Inspect the Sync modal/indicator: retry controls, last sync time, clear-cache action, and per-operation pending/failed/conflict labels behave as described.

### B. LAN printer recovery during internet outage

1. Install/start the OliTechs Print Agent on the POS workstation (`docs/PRINT_AGENT_SETUP.md`), verify `GET http://127.0.0.1:8631/health`, and configure the LAN thermal printer and routing.
2. With internet connected, print a test receipt and confirm a `printed` local journal record plus server job/log evidence.
3. Disconnect internet (keep Wi-Fi/LAN printer reachable). Trigger a POS receipt/KOT print. Confirm the job prints via the local agent, the journal records `printed` (or honest `failed`/`uncertain`), and the sale is not reversed/duplicated.
4. Power off or disconnect the printer, trigger a print, and confirm the job is journaled as `failed` (or `uncertain` if bytes may have reached the device) with failure reason and next retry; no blind retry loop.
5. Restore printer connectivity. Confirm eligible failed jobs auto-retry with bounded backoff, preserve job/ticket/station/order IDs, and do not print twice. Restart the print agent and POS browser mid-queue; confirm pending jobs survive and resume, and interrupted printing jobs reconcile as `uncertain`.
6. For an uncertain job, confirm it is not auto-reprinted. Use controlled confirmation to mark printed, discard/not printed, or explicitly reprint; verify explicit reprint uses a new job ID/key and the original is marked superseded.

### C. Multiple terminals

1. Open two terminals/tabs on the same property and perform offline drafts on both. Confirm each terminal only shows its own local scope until connectivity returns; no fake cross-terminal offline sync is displayed.
2. Reconnect both. Confirm operations from each terminal sync with distinct UUIDs, duplicate replays are suppressed, and conflicting reservation/room allocation changes surface as conflicts rather than overwriting.
3. Log out / switch property or account on one terminal. Confirm its previous scope cache/outbox/print journal is cleared and no previous tenant data leaks into the new scope. Confirm cached permissions cannot authorize sync after logout/account change.
4. If evaluating a future LAN Edge Server, do not enable multi-terminal offline sharing without the contract in Section 7 and server-side idempotency/RLS verification.

### D. Refresh / realtime fallback checks

1. On a screen with an unsaved form/dialog/tab and an active POS table session, trigger realtime/polling/manual refresh. Confirm form inputs, dialog state, active tab, POS session state, and printer connection status are preserved while background module data refreshes.
2. Disconnect realtime (network tab offline or block WebSocket) and verify polling fallback refreshes the active module on its interval, with cleanup when leaving the module/logout. Confirm no duplicate channels/listeners remain after scope changes.

## 9. Deployment and rollback

### Deployment

1. Apply `supabase/migrations/20261223090000_phase6_offline_resilience.sql` using the existing reviewed migration workflow. It is additive only: creates `offline_operation_receipts` with RLS, and creates/replaces `fn_offline_context` and `fn_apply_offline_operation` with grants for `authenticated`/`service_role` (no anon/public execute). It depends on existing membership helpers and `fn_property_entitlement`; do not rename/renumber applied migrations.
2. Verify migration state with the repository migration audit/reconciliation process. The frontend can deploy before the migration, but offline sync calls will error until the RPCs exist; deploy migration first in coordinated releases.
3. Build and deploy the Vite app normally (`npm run build`). Ensure `public/sw.js` is served at the site root with the app. Bump `CACHE_VERSION` in `public/sw.js` for any future shell strategy change so clients fetch the new shell.
4. Confirm HTTPS (required for service worker/secure browser APIs) and that `.env`/secrets are provided through deployment configuration, never committed. No service-role key is used in frontend code.
5. Verify the print agent deployment independently via `docs/PRINT_AGENT_SETUP.md`; no agent protocol breaking change is required for browser recovery.

### Rollback

1. Frontend rollback: redeploy the previous Vite build/commit. Because offline data lives in browser IndexedDB under versioned keys and the service worker only caches the static shell, rolling back the app does not require dropping server data. Existing pending outbox records remain local; an older frontend may not read the new outbox format, so export/clear site data if a clean rollback is required.
2. Service worker rollback: deploy the previous build (and bump `CACHE_VERSION` if needed); the worker's activate handler removes caches other than the current version. No Supabase/API responses are cached by the worker.
3. Database rollback: the migration is additive and no existing table/column/function is dropped or mutated. If a full rollback is explicitly approved after confirming no client uses the RPCs, drop only the new functions (`fn_apply_offline_operation`, `fn_offline_context`) and table (`offline_operation_receipts`) in a reviewed forward migration; do not edit the applied migration file in place.
4. Print recovery rollback: existing print routing and `fnb_print_jobs`/`print_logs` continue to work. Local print journal records can be cleared per browser scope or left intact; no server schema removal is needed.

## 10. Explicit unsupported capabilities

- **No offline financial confirmation:** payments captured offline are intents only; they are never shown as paid/unverified-confirmed until the trusted server confirms them. Cash/card/M-Pesa provider settlement offline is not implemented.
- **No offline stock/financial/folio posting:** stock adjustments/deductions, folio postings, and authoritative reservation allocations are rejected/conflicted offline; stock count and folio drafts do not mutate ledgers.
- **No offline reservation availability guarantee:** reservation drafts do not reserve rooms or guarantee availability; conflicting allocations are surfaced on sync.
- **No cross-terminal offline data sharing:** terminals do not share IndexedDB/outbox/cache data. Multi-terminal offline collaboration requires the future LAN Edge Server (not included in this change).
- **No offline Supabase authentication:** the local cache is not an authority; sync requires a verified backend session/context. Cached permissions cannot authorize operations.
- **No guaranteed physical print confirmation:** a printer/agent acceptance confirms bytes were delivered to the socket/agent, not that paper physically emerged. Uncertain outcomes require operator confirmation.
- **No browser-native raw TCP printing:** LAN printer printing continues to require the local OliTechs Print Agent; browser USB/Bluetooth/serial restrictions and permission behavior still apply.
- **No offline fresh reports/exports requiring live data:** reports show last-synchronized cached snapshots with explicit labels; live generation remains online.
- **No service-worker API caching:** Supabase/API/auth/realtime/RPC traffic is never cached or replayed by the service worker.

## 11. Automated verification

Run in the project environment after applying/installing dependencies:

```powershell
npm run test:offline       # core offline/outbox/sync/refresh/printer recovery + migration/service-worker contracts
npm run typecheck
npm run lint
npm run build
npm run test:architecture  # existing PMS/POS/printer contracts
npm run test:print-agent   # existing print-agent suites
npm run test:reports       # existing report/PDF/Excel suites
```

Automated tests do not replace the real-device acceptance steps above, especially physical printer behavior, OS/browser permissions, and multi-terminal conflict scenarios.
