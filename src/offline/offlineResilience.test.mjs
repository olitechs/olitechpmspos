import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createMemoryAdapter, createOfflineDatabase } from './db.js';
import { createScopeId, isUuid } from './scope.js';
import { createOutboxRepository, OUTBOX_STATUSES, computeBackoffMs } from './outbox.js';
import { createCacheRepository } from './cacheRepository.js';
import { createSyncEngine } from './syncEngine.js';
import { createConnectionMonitor, CONNECTION_STATES } from './connectionMonitor.js';
import { createModuleRefreshManager, DEFAULT_MODULE_INTERVALS } from './refreshManager.js';
import { buildOfflineScopeContext, cachePosMenuSnapshot, readCachedPosMenu } from './offlineActions.js';

const SCOPE_A = createScopeId({ userId: 'user-a', propertyId: 'property-a' });
const SCOPE_B = createScopeId({ userId: 'user-b', propertyId: 'property-b' });

function setup(initial) {
  const adapter = createMemoryAdapter(initial);
  const db = createOfflineDatabase(adapter);
  return { adapter, db };
}

function makeTransport(overrides = {}) {
  const calls = { verify: [], apply: [] };
  const transport = {
    async verifyContext(context) {
      calls.verify.push(context);
      return overrides.verifyContext ? overrides.verifyContext(context) : { ok: true, user_id: context.userId, property_id: context.propertyId, allowed: true };
    },
    async applyOperation(request) {
      calls.apply.push(request);
      return overrides.applyOperation ? overrides.applyOperation(request) : { ok: true, outcome: 'synced', operation_id: request.idempotencyKey };
    },
  };
  return { transport, calls };
}

test('1. offline POS order draft is queued durably with a stable UUID and draft status', async () => {
  const { db } = setup();
  const outbox = createOutboxRepository({ db });
  const cache = createCacheRepository({ db });
  const actions = buildOfflineScopeContext({ user: { property: { id: 'property-a' } }, scopeId: SCOPE_A, outbox, cache });
  const draft = await actions.queuePosOrderDraft({ tableKey: 'T1', lines: [{ sku: 'A', qty: 2 }], total: 500 });
  assert.ok(isUuid(draft.id));
  assert.equal(draft.status, OUTBOX_STATUSES.PENDING);
  assert.equal(draft.module, 'pos');
  assert.equal(draft.operationType, 'pos.order.draft');
  assert.equal(draft.payload.draft, true);
  assert.equal(draft.payload.status, 'draft_awaiting_online_completion');
  assert.equal(draft.payload.paid, undefined);
  assert.equal(draft.payload.propertyId, 'property-a');
  const pending = await outbox.listOperations(SCOPE_A, { statuses: [OUTBOX_STATUSES.PENDING] });
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, draft.id);
  const session = await actions.queuePosTableSessionDraft({ tableKey: 'T1', guests: 2 });
  assert.equal(session.operationType, 'pos.table.session.draft');
  assert.equal(session.payload.status, 'draft');
});

test('2. queued operations and caches survive a refresh/restart (new repository over the same storage)', async () => {
  const { adapter, db } = setup();
  const outbox1 = createOutboxRepository({ db });
  const cache1 = createCacheRepository({ db });
  const actions = buildOfflineScopeContext({ user: { property: { id: 'property-a' } }, scopeId: SCOPE_A, outbox: outbox1, cache: cache1 });
  const queued = await outbox1.addOperation(SCOPE_A, { module: 'housekeeping', operationType: 'housekeeping.room.status', payload: { roomId: 'r1', status: 'clean' } });
  await actions.cacheGuestLookup('Ada', [{ id: 'g1', name: 'Ada' }]);
  await actions.cacheReportSnapshot('daily', { rows: [1, 2] });

  // Simulate a browser refresh: brand-new repositories over the same stored data.
  const db2 = createOfflineDatabase(adapter);
  const outbox2 = createOutboxRepository({ db: db2 });
  const cache2 = createCacheRepository({ db: db2 });
  const recovered = await outbox2.listOperations(SCOPE_A, { includeSynced: true });
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].id, queued.id);
  assert.equal(recovered[0].payload.status, 'clean');
  const guest = await cache2.get(SCOPE_A, 'guests', 'ada');
  assert.equal(guest.data.rows[0].name, 'Ada');
  assert.equal(guest.authority, 'display-only');
  assert.ok(guest.syncedAt);
  const report = await cache2.get(SCOPE_A, 'reports', 'daily');
  assert.deepEqual(report.data, { rows: [1, 2] });
});

test('3. exactly-once sync: transient retry reuses the same operation id, duplicate replay is not re-applied', async () => {
  const { db } = setup();
  let clock = 1_000_000;
  const outbox = createOutboxRepository({ db, now: () => clock, random: () => 0 });
  const op = await outbox.addOperation(SCOPE_A, { module: 'pos', operationType: 'pos.order.draft', payload: { order: { id: 'o1' } } });
  let attempts = 0;
  const seenIds = [];
  const { transport } = makeTransport({
    applyOperation: async (request) => {
      attempts += 1;
      seenIds.push(request.operation.id);
      assert.equal(request.operation.id, request.idempotencyKey);
      if (attempts === 1) return { ok: false, outcome: 'transient', code: 'NETWORK' };
      if (attempts === 2) return { ok: true, outcome: 'synced', applied: false, recorded: true };
      return { ok: true, outcome: 'duplicate', duplicate: true };
    },
  });
  const engine = createSyncEngine({ outbox, transport, now: () => clock, random: () => 0 });
  const first = await engine.syncNow({ scopeId: SCOPE_A, userId: 'user-a', propertyId: 'property-a' });
  assert.equal(first.ok, true);
  assert.equal(first.retried, 1);
  let stored = await outbox.getOperation(SCOPE_A, op.id);
  assert.equal(stored.status, OUTBOX_STATUSES.PENDING);
  assert.equal(stored.attempts, 1);
  assert.ok(stored.nextAttemptAt > clock);

  clock = stored.nextAttemptAt + 1;
  const second = await engine.syncNow({ scopeId: SCOPE_A, userId: 'user-a', propertyId: 'property-a' });
  assert.equal(second.synced, 1);
  stored = await outbox.getOperation(SCOPE_A, op.id);
  assert.equal(stored.status, OUTBOX_STATUSES.SYNCED);
  assert.equal(stored.attempts, 2);

  // A third pass must not send the already-synced operation again.
  const third = await engine.syncNow({ scopeId: SCOPE_A, userId: 'user-a', propertyId: 'property-a' });
  assert.equal(third.processed, 0);
  assert.equal(attempts, 2);
  assert.deepEqual(seenIds, [op.id, op.id]);
  const counts = await outbox.counts(SCOPE_A);
  assert.equal(counts.synced, 1);
  assert.equal(counts.pendingCount, 0);
});

test('4. repeated reconnect/sync passes never duplicate a sale or payment request', async () => {
  const { db } = setup();
  let clock = 5_000;
  const outbox = createOutboxRepository({ db, now: () => clock });
  await outbox.addOperation(SCOPE_A, { module: 'pos', operationType: 'pos.order.draft', payload: { order: { id: 'sale-1' } } });
  const { transport, calls } = makeTransport();
  const engine = createSyncEngine({ outbox, transport, now: () => clock });

  let syncRuns = 0;
  const monitor = createConnectionMonitor({
    probe: async () => ({ ok: true, counts: await outbox.counts(SCOPE_A) }),
    sync: async ({ onProgress }) => {
      syncRuns += 1;
      const result = await engine.syncNow({ scopeId: SCOPE_A, userId: 'user-a', propertyId: 'property-a' });
      return { ...result, counts: await outbox.counts(SCOPE_A) };
    },
    getBrowserOnline: () => true,
    now: () => clock,
    scheduleInterval: () => 1,
    cancelInterval: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    addVisibilityListener: () => {},
    removeVisibilityListener: () => {},
  });
  await monitor.retryNow('reconnect-1');
  await monitor.retryNow('reconnect-2');
  await monitor.retryNow('reconnect-3');
  assert.ok(syncRuns >= 3);
  assert.equal(calls.apply.length, 1);
  assert.equal(calls.apply[0].operation.payload.order.id, 'sale-1');
  const counts = await outbox.counts(SCOPE_A);
  assert.equal(counts.synced, 1);
  assert.equal(counts.pendingCount, 0);
  assert.equal(monitor.getSnapshot().state, CONNECTION_STATES.ONLINE);
});

test('5. reservation conflict is surfaced, never overwritten, and does not block unrelated operations', async () => {
  const { db } = setup();
  let clock = 10_000;
  const outbox = createOutboxRepository({ db, now: () => clock });
  const conflictOp = await outbox.addOperation(SCOPE_A, { module: 'reservations', operationType: 'reservation.draft', payload: { roomId: 'r1', arrival: '2026-12-24' } });
  const unrelatedOp = await outbox.addOperation(SCOPE_A, { module: 'pos', operationType: 'pos.order.draft', payload: { order: { id: 'o2' } } });
  let conflictRetried = false;
  const { transport } = makeTransport({
    applyOperation: async (request) => {
      if (request.operation.id === conflictOp.id && !conflictRetried) {
        return { ok: false, outcome: 'conflict', code: 'ROOM_CONFLICT', message: 'Room already allocated.', server_state: { roomId: 'r1', status: 'occupied' } };
      }
      return { ok: true, outcome: 'synced' };
    },
  });
  const engine = createSyncEngine({ outbox, transport, now: () => clock });
  const result = await engine.syncNow({ scopeId: SCOPE_A, userId: 'user-a', propertyId: 'property-a' });
  assert.equal(result.conflicts, 1);
  assert.equal(result.synced, 1);
  const conflicted = await outbox.getOperation(SCOPE_A, conflictOp.id);
  assert.equal(conflicted.status, OUTBOX_STATUSES.CONFLICT);
  assert.equal(conflicted.conflict.code, 'ROOM_CONFLICT');
  assert.deepEqual(conflicted.conflict.serverState, { roomId: 'r1', status: 'occupied' });
  assert.equal((await outbox.getOperation(SCOPE_A, unrelatedOp.id)).status, OUTBOX_STATUSES.SYNCED);
  const summary = await outbox.recoverySummary(SCOPE_A);
  assert.equal(summary.length, 1);
  assert.equal(summary[0].status, OUTBOX_STATUSES.CONFLICT);

  // A normal requeue does not erase conflict details; explicit reviewed retry does.
  assert.equal((await outbox.requeueFailed(SCOPE_A, conflictOp.id)).status, OUTBOX_STATUSES.CONFLICT);
  conflictRetried = true;
  const requeued = await outbox.requeueFailed(SCOPE_A, conflictOp.id, { includeConflict: true });
  assert.equal(requeued.status, OUTBOX_STATUSES.PENDING);
  assert.equal(requeued.conflict, null);
  clock += 1;
  await engine.syncNow({ scopeId: SCOPE_A, userId: 'user-a', propertyId: 'property-a' });
  assert.equal((await outbox.getOperation(SCOPE_A, conflictOp.id)).status, OUTBOX_STATUSES.SYNCED);
});

test('6. offline payment intents are never reported as paid without server confirmation', async () => {
  const { db } = setup();
  let clock = 20_000;
  const outbox = createOutboxRepository({ db, now: () => clock });
  const cache = createCacheRepository({ db });
  const actions = buildOfflineScopeContext({ user: { property: { id: 'property-a' } }, scopeId: SCOPE_A, outbox, cache });
  const unverified = await actions.queuePaymentIntent({ amount: 100, method: 'cash', orderId: 'o1' });
  assert.equal(unverified.requiresVerification, true);
  assert.equal(unverified.payload.paymentStatus, 'unverified');

  const { transport } = makeTransport({
    applyOperation: async () => ({ ok: false, outcome: 'unverified', payment_status: 'unverified', requires_confirmation: true, code: 'PAYMENT_NOT_CONFIRMED', message: 'Not confirmed.' }),
  });
  const engine = createSyncEngine({ outbox, transport, now: () => clock });
  const result = await engine.syncNow({ scopeId: SCOPE_A, userId: 'user-a', propertyId: 'property-a' });
  assert.equal(result.synced, 0);
  assert.equal(result.paymentUnverified, 1);
  let stored = await outbox.getOperation(SCOPE_A, unverified.id);
  assert.equal(stored.status, OUTBOX_STATUSES.FAILED);
  assert.equal(stored.lastError.code, 'PAYMENT_NOT_CONFIRMED');
  assert.equal(stored.lastError.requiresConfirmation, true);

  // Even a buggy transport that says "synced" cannot mark a payment paid
  // unless the trusted result explicitly confirms payment.
  const second = await outbox.addOperation(SCOPE_A, { module: 'pos', operationType: 'pos.payment.intent', payload: { amount: 50 } });
  const fakeSuccess = createSyncEngine({
    outbox,
    transport: makeTransport({ applyOperation: async () => ({ ok: true, outcome: 'synced' }) }).transport,
    now: () => clock,
  });
  await fakeSuccess.syncNow({ scopeId: SCOPE_A, userId: 'user-a', propertyId: 'property-a' });
  stored = await outbox.getOperation(SCOPE_A, second.id);
  assert.equal(stored.status, OUTBOX_STATUSES.FAILED);
  assert.equal(stored.lastError.code, 'PAYMENT_NOT_CONFIRMED');
  assert.equal((await outbox.counts(SCOPE_A)).synced, 0);

  // Only explicit server confirmation marks it synced.
  const third = await outbox.addOperation(SCOPE_A, { module: 'pos', operationType: 'pos.payment.intent', payload: { amount: 75 } });
  const confirmed = createSyncEngine({
    outbox,
    transport: makeTransport({ applyOperation: async () => ({ ok: true, outcome: 'synced', payment_status: 'confirmed' }) }).transport,
    now: () => clock,
  });
  await confirmed.syncNow({ scopeId: SCOPE_A, userId: 'user-a', propertyId: 'property-a' });
  assert.equal((await outbox.getOperation(SCOPE_A, third.id)).status, OUTBOX_STATUSES.SYNCED);
});

test('7. stock/financial postings are rejected offline; count drafts never duplicate stock movements', async () => {
  const { db } = setup();
  const outbox = createOutboxRepository({ db, now: () => 30_000 });
  const cache = createCacheRepository({ db });
  const actions = buildOfflineScopeContext({ user: { property: { id: 'property-a' } }, scopeId: SCOPE_A, outbox, cache });
  for (const type of ['inventory.adjustment', 'folio.posting', 'reservation.change']) {
    await assert.rejects(
      () => actions.enqueue(type, { quantity: 5 }),
      (error) => error.code === 'OFFLINE_OPERATION_NOT_PERMITTED',
    );
  }
  assert.equal((await outbox.listOperations(SCOPE_A, { includeSynced: true })).length, 0);

  const draft = await actions.queueInventoryCountDraft({ countId: 'c1', locationId: 'l1', lines: [{ sku: 'A', counted: 4 }] });
  assert.equal(draft.operationType, 'inventory.count.draft');
  assert.equal(draft.payload.appliesStockMovement, false);
  const { transport, calls } = makeTransport({
    applyOperation: async () => ({ ok: true, outcome: 'duplicate', applied: false, recorded: true, operation_id: draft.id }),
  });
  const engine = createSyncEngine({ outbox, transport, now: () => 30_000 });
  await engine.syncNow({ scopeId: SCOPE_A, userId: 'user-a', propertyId: 'property-a' });
  await engine.syncNow({ scopeId: SCOPE_A, userId: 'user-a', propertyId: 'property-a' });
  assert.equal(calls.apply.length, 1);
  const stored = await outbox.getOperation(SCOPE_A, draft.id);
  assert.equal(stored.status, OUTBOX_STATUSES.SYNCED);
  assert.equal(stored.payload.appliesStockMovement, false);
  assert.equal(stored.serverResult.outcome, 'duplicate');
  assert.equal(stored.serverResult.recorded, true);
});

test('8. property/user cache and outbox scopes are isolated and clearing one never leaks another', async () => {
  const { db } = setup();
  const outbox = createOutboxRepository({ db });
  const cache = createCacheRepository({ db });
  const actionsA = buildOfflineScopeContext({ user: { property: { id: 'property-a' } }, scopeId: SCOPE_A, outbox, cache });
  const actionsB = buildOfflineScopeContext({ user: { property: { id: 'property-b' } }, scopeId: SCOPE_B, outbox, cache });
  await actionsA.cacheGuestLookup('guest', [{ id: 'g-a', name: 'Property A guest' }]);
  await actionsB.cacheGuestLookup('guest', [{ id: 'g-b', name: 'Property B guest' }]);
  const opA = await actionsA.queueReservationDraft({ guestName: 'A' });
  const opB = await actionsB.queueReservationDraft({ guestName: 'B' });

  assert.equal((await actionsB.getCachedGuestLookup('guest')).data.rows[0].id, 'g-b');
  assert.equal(await cache.get(createScopeId({ userId: 'user-a', propertyId: 'property-b' }), 'guests', 'guest'), null);
  assert.equal((await outbox.listOperations(SCOPE_B)).some((op) => op.id === opA.id), false);

  await outbox.clearScope(SCOPE_A);
  await cache.clearScope(SCOPE_A);
  assert.equal((await outbox.listOperations(SCOPE_A, { includeSynced: true })).length, 0);
  assert.equal(await cache.get(SCOPE_A, 'guests', 'guest'), null);
  assert.equal((await outbox.listOperations(SCOPE_B))[0].id, opB.id);
  assert.equal((await actionsB.getCachedGuestLookup('guest')).data.rows[0].id, 'g-b');
  const report = await actionsB.cacheReportSnapshot('daily', { total: 1 });
  assert.match(report.label, /Last synchronized/);
});

test('9. realtime subscriptions fall back to per-module polling and cleanup all listeners/channels', async () => {
  const invalidations = [];
  const queryClient = {
    invalidateQueries(args) { invalidations.push(args); },
  };
  const timers = new Map();
  let timerId = 0;
  const listeners = new Map();
  const visibilityListeners = new Set();
  let clock = 1_000;
  let channelCallback = null;
  let removedChannel = null;
  const fakeChannel = {
    on() { return this; },
    subscribe(cb) { channelCallback = cb; return this; },
  };
  const supabase = {
    channel(name) { fakeChannel.name = name; return fakeChannel; },
    removeChannel(channel) { removedChannel = channel; },
  };
  const manager = createModuleRefreshManager({
    supabase,
    queryClient,
    propertyId: 'property-a',
    now: () => clock,
    intervals: { pos: 10_000, kds: 10_000, dashboard: 10_000 },
    pollingIntervals: { pos: 500, kds: 5_000, dashboard: 5_000 },
    queryKeysByModule: { pos: [['pos'], ['floor']], kds: [['kds']], dashboard: [['dashboard']] },
    realtimeTables: ['pos_floor_layouts', 'pos_kitchen_orders'],
    tableToModules: { pos_floor_layouts: ['pos'], pos_kitchen_orders: ['kds'] },
    scheduleInterval: (fn, ms) => { timerId += 1; timers.set(timerId, { fn, ms }); return timerId; },
    cancelInterval: (id) => { timers.delete(id); },
    addEventListener: (event, fn) => { listeners.set(event, fn); },
    removeEventListener: (event) => { listeners.delete(event); },
    addVisibilityListener: (fn) => { visibilityListeners.add(fn); },
    removeVisibilityListener: (fn) => { visibilityListeners.delete(fn); },
    getVisibility: () => 'visible',
  });
  manager.start();
  assert.equal(typeof channelCallback, 'function');
  assert.equal(timers.size, 1);
  assert.equal(listeners.has('online'), true);
  assert.equal(visibilityListeners.size, 1);
  assert.equal(manager.getSnapshot().pollingFallback, true);

  clock += 600;
  manager.runDue(clock);
  // Polling fallback uses the shorter 500ms interval for POS only.
  const invalidatedKeys = invalidations.map((call) => call.queryKey[0]);
  assert.ok(invalidatedKeys.includes('pos'));
  assert.ok(!invalidatedKeys.includes('kds'));
  assert.ok(!invalidatedKeys.includes('dashboard'));

  invalidations.length = 0;
  manager.handleRealtimeStatus('CHANNEL_ERROR');
  assert.equal(manager.getSnapshot().realtimeConnected, false);
  manager.handleRealtimeStatus('SUBSCRIBED');
  assert.equal(manager.getSnapshot().realtimeConnected, true);
  // Reconnect catch-up refreshes realtime tables, and table events stay targeted.
  invalidations.length = 0;
  manager.refreshTables(['pos_kitchen_orders'], 'realtime');
  assert.deepEqual(invalidations.map((call) => call.queryKey), [['kds']]);

  const detail = manager.refreshModule('pos', 'manual');
  assert.equal(detail.preserveUiState, true);
  assert.deepEqual(detail.invalidatedQueryKeys, [['pos'], ['floor']]);
  assert.equal(manager.setActiveModule('kds'), 'kds');
  assert.equal(manager.getSnapshot().activeModule, 'kds');

  manager.stop();
  assert.equal(removedChannel, fakeChannel);
  assert.equal(timers.size, 0);
  assert.equal(listeners.size, 0);
  assert.equal(visibilityListeners.size, 0);
});

test('10. module refresh preserves forms, dialogs, tabs, POS sessions and uses targeted reload hooks', async () => {
  const pmsStore = await readFile(new URL('../data/PmsStore.jsx', import.meta.url), 'utf8');
  const appStore = await readFile(new URL('../data/AppStore.jsx', import.meta.url), 'utf8');
  const managerSource = await readFile(new URL('./refreshManager.js', import.meta.url), 'utf8');
  const indicator = await readFile(new URL('../components/offline/SyncStatusIndicator.jsx', import.meta.url), 'utf8');

  assert.match(pmsStore, /addEventListener\('olitechs:refresh-module'/);
  assert.match(pmsStore, /reload\(\)\.catch/);
  assert.match(appStore, /addEventListener\('olitechs:refresh-module'/);
  assert.match(appStore, /const next = \{ \.\.\.prev \}/);
  assert.match(appStore, /existing\.total \?\? hydrated\.total/);
  assert.match(appStore, /local-only sessions missing from the snapshot stay/);
  assert.match(managerSource, /preserveUiState: true/);
  assert.doesNotMatch(managerSource, /window\.location\.reload|location\.reload\(/);
  assert.doesNotMatch(appStore, /location\.reload\(/);
  assert.doesNotMatch(pmsStore, /location\.reload\(/);
  assert.ok(DEFAULT_MODULE_INTERVALS.pos > 0);
  assert.match(indicator, /ONLINE|SYNC ERROR/);
});

test('11. sync lease, backoff+jitter and locked workers prevent concurrent duplicate processing', async () => {
  const { db } = setup();
  let clock = 100_000;
  const outbox = createOutboxRepository({ db, now: () => clock, random: () => 0.5 });
  const op = await outbox.addOperation(SCOPE_A, { module: 'pos', operationType: 'pos.order.draft', payload: { order: { id: 'lease-1' } } });
  const firstClaim = await outbox.claimDue({ scopeId: SCOPE_A, workerId: 'worker-a', leaseMs: 5_000, timestamp: clock });
  assert.equal(firstClaim.length, 1);
  assert.equal(firstClaim[0].status, OUTBOX_STATUSES.SYNCING);
  const secondClaim = await outbox.claimDue({ scopeId: SCOPE_A, workerId: 'worker-b', leaseMs: 5_000, timestamp: clock + 100 });
  assert.equal(secondClaim.length, 0);
  const afterExpiry = await outbox.claimDue({ scopeId: SCOPE_A, workerId: 'worker-b', leaseMs: 5_000, timestamp: clock + 6_000 });
  assert.equal(afterExpiry.length, 1);
  await outbox.releaseLease(SCOPE_A, op.id);

  const d1 = computeBackoffMs(1, { baseMs: 1_000, maxMs: 60_000, random: () => 0 });
  const d2 = computeBackoffMs(2, { baseMs: 1_000, maxMs: 60_000, random: () => 0 });
  const jittered = computeBackoffMs(1, { baseMs: 1_000, maxMs: 60_000, random: () => 1 });
  assert.equal(d1, 1_000);
  assert.equal(d2, 2_000);
  assert.equal(jittered, 1_250);
  assert.equal(computeBackoffMs(20, { baseMs: 1_000, maxMs: 60_000, random: () => 1 }), 60_000);

  // Two concurrent sync workers on the same scope serialize through the lock.
  let active = 0;
  let maxActive = 0;
  const seen = [];
  const transport = makeTransport({
    applyOperation: async (request) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      seen.push(request.operation.id);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return { ok: true, outcome: 'synced' };
    },
  }).transport;
  transport.verifyContext = async (context) => ({ ok: true, user_id: context.userId, property_id: context.propertyId, allowed: true });
  const engine = createSyncEngine({ outbox, transport, now: () => clock });
  await Promise.all([
    engine.syncNow({ scopeId: SCOPE_A, userId: 'user-a', propertyId: 'property-a' }),
    engine.syncNow({ scopeId: SCOPE_A, userId: 'user-a', propertyId: 'property-a' }),
  ]);
  assert.equal(maxActive, 1);
  assert.deepEqual(seen, [op.id]);
});

test('12. sync verifies backend/auth/property context and monitor reports offline/syncing/online honestly', async () => {
  const { db } = setup();
  let clock = 200_000;
  const outbox = createOutboxRepository({ db, now: () => clock });
  const op = await outbox.addOperation(SCOPE_A, { module: 'pos', operationType: 'pos.order.draft', payload: {} });
  let contextResult = { ok: false, code: 'AUTH_REQUIRED', message: 'No session', transient: false };
  const { transport, calls } = makeTransport({ verifyContext: () => contextResult });
  const engine = createSyncEngine({ outbox, transport, now: () => clock });
  const rejected = await engine.syncNow({ scopeId: SCOPE_A, userId: 'user-a', propertyId: 'property-a' });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.contextError, true);
  assert.equal(calls.apply.length, 0);
  assert.equal((await outbox.getOperation(SCOPE_A, op.id)).status, OUTBOX_STATUSES.PENDING);

  contextResult = { ok: true, user_id: 'user-a', property_id: 'property-a', allowed: true };
  const states = [];
  let clockOnline = true;
  const monitor = createConnectionMonitor({
    probe: async () => {
      const context = await engine.verifyContext({ scopeId: SCOPE_A, userId: 'user-a', propertyId: 'property-a' });
      return context.ok ? { ok: true, counts: await outbox.counts(SCOPE_A) } : { ok: false, error: context.error };
    },
    sync: async () => {
      const result = await engine.syncNow({ scopeId: SCOPE_A, userId: 'user-a', propertyId: 'property-a' });
      return { ...result, counts: await outbox.counts(SCOPE_A) };
    },
    getBrowserOnline: () => clockOnline,
    now: () => clock,
    onChange: (snapshot) => states.push(snapshot.state),
    scheduleInterval: () => 1,
    cancelInterval: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    addVisibilityListener: () => {},
    removeVisibilityListener: () => {},
  });
  clockOnline = false;
  const offline = await monitor.retryNow('offline-probe');
  assert.equal(offline.offline, true);
  assert.equal(monitor.getSnapshot().state, CONNECTION_STATES.OFFLINE);
  assert.equal((await outbox.getOperation(SCOPE_A, op.id)).status, OUTBOX_STATUSES.PENDING);

  clockOnline = true;
  const online = await monitor.retryNow('reconnect');
  assert.equal(online.ok, true);
  assert.equal(monitor.getSnapshot().state, CONNECTION_STATES.ONLINE);
  assert.ok(states.includes(CONNECTION_STATES.SYNCING));
  assert.ok(monitor.getSnapshot().lastSyncedAt);
  assert.equal((await outbox.getOperation(SCOPE_A, op.id)).status, OUTBOX_STATUSES.SYNCED);
});

test('13. expired sync lease recovers after a crashed worker without applying twice', async () => {
  const { db } = setup();
  let clock = 300_000;
  const outbox = createOutboxRepository({ db, now: () => clock });
  const op = await outbox.addOperation(SCOPE_A, { module: 'housekeeping', operationType: 'housekeeping.room.status', payload: { roomId: 'r1', status: 'dirty' } });
  const claimed = await outbox.claimDue({ scopeId: SCOPE_A, workerId: 'crashed-worker', leaseMs: 1_000, timestamp: clock });
  assert.equal(claimed.length, 1);
  // Worker crashed before result. A new worker can only claim after lease expiry.
  assert.equal((await outbox.claimDue({ scopeId: SCOPE_A, workerId: 'new-worker', leaseMs: 1_000, timestamp: clock + 500 })).length, 0);
  clock += 1_500;
  const { transport, calls } = makeTransport();
  const engine = createSyncEngine({ outbox, transport, now: () => clock });
  const result = await engine.syncNow({ scopeId: SCOPE_A, userId: 'user-a', propertyId: 'property-a' });
  assert.equal(result.synced, 1);
  assert.equal(calls.apply.length, 1);
  assert.equal(calls.apply[0].operation.id, op.id);
  assert.equal((await outbox.getOperation(SCOPE_A, op.id)).status, OUTBOX_STATUSES.SYNCED);
});

test('14. cached permissions and caches are never treated as authoritative for sync context', async () => {
  const { db } = setup();
  const outbox = createOutboxRepository({ db });
  const cache = createCacheRepository({ db });
  await cache.set(SCOPE_A, 'permissions', 'user-a', { role: 'admin', allowed: true });
  const op = await outbox.addOperation(SCOPE_A, { module: 'folio', operationType: 'folio.draft', payload: { note: 'draft' } });
  const { transport, calls } = makeTransport({
    verifyContext: async () => ({ ok: false, code: 'FORBIDDEN', message: 'Property access revoked.', transient: false }),
  });
  const engine = createSyncEngine({ outbox, transport, now: () => 400_000 });
  const result = await engine.syncNow({ scopeId: SCOPE_A, userId: 'user-a', propertyId: 'property-a' });
  assert.equal(result.ok, false);
  assert.equal(calls.apply.length, 0);
  assert.equal((await outbox.getOperation(SCOPE_A, op.id)).status, OUTBOX_STATUSES.PENDING);
  assert.equal((await cache.get(SCOPE_A, 'permissions', 'user-a')).authority, 'display-only');
});

test('15. sync ignores responses bound to another user/property and keeps operation pending', async () => {
  const { db } = setup();
  const outbox = createOutboxRepository({ db });
  const op = await outbox.addOperation(SCOPE_A, { module: 'pos', operationType: 'pos.order.draft', payload: {} });
  const { transport, calls } = makeTransport({
    verifyContext: async () => ({ ok: true, user_id: 'other-user', property_id: 'other-property', allowed: true }),
  });
  const engine = createSyncEngine({ outbox, transport, now: () => 500_000 });
  const result = await engine.syncNow({ scopeId: SCOPE_A, userId: 'user-a', propertyId: 'property-a' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'PROPERTY_MISMATCH');
  assert.equal(calls.apply.length, 0);
  assert.equal((await outbox.getOperation(SCOPE_A, op.id)).status, OUTBOX_STATUSES.PENDING);
});

test('16. retry controls re-queue failed operations; permanent failures stay surfaced with details', async () => {
  const { db } = setup();
  let clock = 600_000;
  const outbox = createOutboxRepository({ db, now: () => clock });
  const op = await outbox.addOperation(SCOPE_A, { module: 'inventory', operationType: 'inventory.count.draft', payload: { countId: 'c1' } });
  let shouldFail = true;
  const { transport, calls } = makeTransport({
    applyOperation: async () => (shouldFail
      ? { ok: false, outcome: 'failed', code: 'INVALID_COUNT', message: 'Count payload rejected.' }
      : { ok: true, outcome: 'synced' }),
  });
  const engine = createSyncEngine({ outbox, transport, now: () => clock });
  await engine.syncNow({ scopeId: SCOPE_A, userId: 'user-a', propertyId: 'property-a' });
  let stored = await outbox.getOperation(SCOPE_A, op.id);
  assert.equal(stored.status, OUTBOX_STATUSES.FAILED);
  assert.equal(stored.lastError.code, 'INVALID_COUNT');
  assert.equal(stored.lastError.permanent, true);
  assert.equal((await engine.syncNow({ scopeId: SCOPE_A, userId: 'user-a', propertyId: 'property-a' })).processed, 0);

  shouldFail = false;
  const requeued = await outbox.requeueFailed(SCOPE_A, op.id);
  assert.equal(requeued.status, OUTBOX_STATUSES.PENDING);
  clock += 1;
  await engine.syncNow({ scopeId: SCOPE_A, userId: 'user-a', propertyId: 'property-a' });
  stored = await outbox.getOperation(SCOPE_A, op.id);
  assert.equal(stored.status, OUTBOX_STATUSES.SYNCED);
  assert.equal(calls.apply.length, 2);
});

test('17. POS menu cache is scoped, display-only, timestamped and survives reload', async () => {
  const { adapter, db } = setup();
  const rows = [{ id: 'p1', name: 'Ugali', selling_price: 100, category: 'Food' }];
  const categories = [{ id: 'c1', name: 'Food', active: true, tile_color: 'var(--primary)' }];
  const availability = [{ menu_product_id: 'p1', max_sellable_qty: 4 }];
  const cache = createCacheRepository({ db });
  const saved = await cachePosMenuSnapshot({
    cache,
    scopeId: SCOPE_A,
    rows,
    categories,
    availability,
    now: () => 700_000,
  });
  assert.equal(saved.syncedAt, new Date(700_000).toISOString());
  assert.equal(saved.productCount, 1);
  assert.equal(saved.categoryCount, 1);

  // Simulate a browser refresh by reading through new repositories over the same storage.
  const db2 = createOfflineDatabase(adapter);
  const cache2 = createCacheRepository({ db: db2 });
  const cached = await readCachedPosMenu({ cache: cache2, scopeId: SCOPE_A });
  assert.equal(cached.cacheOnly, true);
  assert.equal(cached.authority, 'display-only');
  assert.equal(cached.syncedAt, new Date(700_000).toISOString());
  assert.deepEqual(cached.rows, rows);
  assert.deepEqual(cached.categories, categories);
  assert.deepEqual(cached.availability, availability);

  // A different user or property scope can never read the cached menu.
  assert.equal(await readCachedPosMenu({ cache: cache2, scopeId: SCOPE_B }), null);
  assert.equal(
    await readCachedPosMenu({ cache: cache2, scopeId: createScopeId({ userId: 'user-a', propertyId: 'property-b' }) }),
    null,
  );

  // The workflow context helper writes the same scoped bucket and timestamp.
  const context = buildOfflineScopeContext({
    user: { property: { id: 'property-a' } },
    scopeId: SCOPE_A,
    outbox: createOutboxRepository({ db }),
    cache: createCacheRepository({ db }),
    now: () => 800_000,
  });
  const latest = await context.cachePosMenu({ rows: [{ id: 'p2', name: 'Chapati' }], categories: [], availability: [] });
  assert.equal(latest.syncedAt, new Date(800_000).toISOString());
  assert.equal((await context.getCachedPosMenu()).rows[0].id, 'p2');
  assert.equal((await context.getCachedPosMenu()).authority, 'display-only');
});

test('18. POS order taking falls back to the cached scoped menu offline and labels last sync', async () => {
  const orderTaking = await readFile(new URL('../components/pos/OrderTaking.jsx', import.meta.url), 'utf8');
  const docs = await readFile(new URL('../../docs/OFFLINE_FIRST_RESILIENCE.md', import.meta.url), 'utf8');
  assert.match(orderTaking, /useOffline\(\)/);
  assert.match(orderTaking, /cachePosMenuSnapshot/);
  assert.match(orderTaking, /readCachedPosMenu/);
  assert.match(orderTaking, /Cached menu · Last synced/);
  assert.match(orderTaking, /taking payment still requires a connection/);
  assert.match(orderTaking, /Retry live menu/);
  // The cached fallback is used after a live load failure and before the blank error state.
  const cacheIndex = orderTaking.indexOf('readCachedPosMenu({ cache, scopeId })');
  const errorIndex = orderTaking.indexOf("setMenuError('The menu could not be loaded. Check the connection and retry.')");
  assert.ok(cacheIndex > 0 && errorIndex > cacheIndex);
  assert.match(docs, /POS menu catalogue/);
});
