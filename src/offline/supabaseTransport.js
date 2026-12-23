// Supabase transport for the offline sync engine.
//
// Every call is scoped by the active property and requires a real Supabase
// session. The server RPC is authoritative: it validates the user's property
// membership/entitlement, records an idempotent receipt keyed by the operation
// UUID, and never confirms a payment it cannot verify.

export function createSupabaseTransport({ client, rpcTimeoutMs = 12_000 } = {}) {
  let supabase = client;
  const resolveClient = async () => {
    if (supabase) return supabase;
    const mod = await import('@/lib/supabaseClient');
    supabase = mod.supabase;
    return supabase;
  };

  async function withTimeout(promise, label) {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error(`${label} timed out.`);
            error.code = 'TIMEOUT';
            error.transient = true;
            reject(error);
          }, rpcTimeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function verifyContext({ userId, propertyId } = {}) {
    if (!propertyId || !userId) return { ok: false, code: 'CONTEXT_INVALID', message: 'Missing user or property context.' };
    const db = await resolveClient();
    const { data: sessionData, error: sessionError } = await withTimeout(db.auth.getSession(), 'Session check');
    if (sessionError) throw sessionError;
    const sessionUserId = sessionData?.session?.user?.id;
    if (!sessionUserId) {
      return { ok: false, code: 'AUTH_REQUIRED', message: 'No authenticated session is available.', transient: false };
    }
    if (sessionUserId !== userId) {
      return { ok: false, code: 'SCOPE_MISMATCH', message: 'The signed-in account changed since this work was queued.', transient: false };
    }
    const { data, error } = await withTimeout(
      db.rpc('fn_offline_context', { p_property_id: propertyId }),
      'Context verification',
    );
    if (error) throw error;
    if (!data || data.ok !== true) {
      return {
        ok: false,
        code: data?.code || 'FORBIDDEN',
        message: data?.message || 'The server denied access to this property.',
        transient: data?.transient === true,
      };
    }
    return data;
  }

  async function applyOperation({ propertyId, operation, idempotencyKey } = {}) {
    if (!operation?.id) throw new Error('Operation id is required.');
    if (idempotencyKey && idempotencyKey !== operation.id) throw new Error('Idempotency key must equal the stable operation UUID.');
    const db = await resolveClient();
    const { data, error } = await withTimeout(
      db.rpc('fn_apply_offline_operation', {
        p_property_id: propertyId,
        p_operation_id: operation.id,
        p_module: operation.module,
        p_operation_type: operation.operationType,
        p_payload: operation.payload || {},
        p_client_created_at: operation.clientCreatedAt || operation.createdAt || null,
      }),
      'Operation sync',
    );
    if (error) {
      const code = error.code || 'SYNC_RPC_ERROR';
      const transient = !['42501', '22023', 'PGRST301', '42P01', 'PGRST202'].includes(code);
      const wrapped = new Error(error.message || 'Offline sync request failed.');
      wrapped.code = code;
      wrapped.transient = transient;
      wrapped.details = error.details || null;
      throw wrapped;
    }
    return data || { ok: false, outcome: 'failed', code: 'EMPTY_RESPONSE', message: 'The server returned no sync result.' };
  }

  return { verifyContext, applyOperation };
}
