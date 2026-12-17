import { createClient } from 'npm:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') || '';
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY') || '';
const EMAIL_FROM = Deno.env.get('EMAIL_FROM') || '';
const CRON_SECRET = Deno.env.get('SUBSCRIPTION_REMINDER_CRON_SECRET') || '';
const APP_URL = (Deno.env.get('INVITE_APP_URL') || 'https://app.olitechs.co.ke').replace(/\/+$/, '');
const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

function escapeHtml(value: unknown) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] || c));
}

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  if (!SUPABASE_URL || !SERVICE_ROLE_KEY || !CRON_SECRET) {
    return Response.json({ error: 'Reminder service is not configured.' }, { status: 503 });
  }
  const supplied = req.headers.get('x-cron-secret') || '';
  if (!supplied || supplied !== CRON_SECRET) {
    return Response.json({ error: 'Unauthorized.' }, { status: 401 });
  }
  if (!RESEND_API_KEY || !EMAIL_FROM) {
    return Response.json({ error: 'Email delivery is not configured.' }, { status: 503 });
  }

  const now = Date.now();
  const milestones = [3, 5, 6, 7];
  let sent = 0;
  let skipped = 0;
  const failures: string[] = [];

  for (const day of milestones) {
    // Calendar trial day N spans elapsed time [N-1, N) from trial start.
    // For a seven-day trial, expiry therefore falls [7-N, 8-N) days ahead.
    // Use a half-open 24-hour window so adjacent milestones never overlap.
    const lower = new Date(now + (7 - day) * 86400000).toISOString();
    const upper = new Date(now + (8 - day) * 86400000).toISOString();
    const { data: due, error } = await admin.from('property_subscriptions')
      .select('property_id,trial_ends_at,properties!inner(name,business_name,email,property_users!inner(user_id,role,profiles!inner(email,full_name)))')
      .eq('status', 'trial')
      .gte('trial_ends_at', lower)
      .lt('trial_ends_at', upper);
    if (error) return Response.json({ error: 'Could not load due trial reminders.', detail: error.message }, { status: 500 });

    for (const row of due || []) {
      const property = (row as any).properties;
      const memberships = Array.isArray(property?.property_users) ? property.property_users : [];
      const owner = memberships.find((m: any) => ['owner','admin'].includes(String(m.role || '').toLowerCase()) && m.profiles?.email);
      const email = String(owner?.profiles?.email || property?.email || '').trim().toLowerCase();
      if (!email) { skipped += 1; continue; }

      const claim = await admin.from('property_trial_reminders').insert({
        property_id: row.property_id,
        reminder_day: day,
        trial_ends_at: row.trial_ends_at,
        recipient_email: email,
        status: 'processing',
      }).select('id').maybeSingle();
      let claimId = claim.data?.id || null;
      if (claim.error?.code === '23505') {
        // A previous failed attempt may be retried. The conditional status
        // update lets only one concurrent worker reclaim the reminder.
        const retry = await admin.from('property_trial_reminders').update({
          status: 'processing',
          trial_ends_at: row.trial_ends_at,
          recipient_email: email,
          attempted_at: new Date().toISOString(),
          error_message: null,
        }).eq('property_id', row.property_id)
          .eq('reminder_day', day)
          .eq('status', 'failed')
          .select('id')
          .maybeSingle();
        if (retry.error || !retry.data) { skipped += 1; continue; }
        claimId = retry.data.id;
      } else if (claim.error || !claimId) {
        failures.push(String(row.property_id));
        continue;
      }

      const propertyName = property.business_name || property.name || 'your property';
      const expiry = new Date(row.trial_ends_at).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }) + ' UTC';
      const subject = day === 7
        ? 'Your OliTechs trial ends today'
        : `Your OliTechs trial: day ${day} of 7`;
      const message = day === 7
        ? 'Your seven-day trial reaches its expiry today. Submit a subscription request to continue using the platform without interruption.'
        : `Your seven-day trial is in progress. There are approximately ${7 - day} day(s) remaining. You can request a subscription or plan upgrade from your property account.`;
      try {
        const response = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${RESEND_API_KEY}`,
            'Content-Type': 'application/json',
            'Idempotency-Key': `trial-reminder:${row.property_id}:${day}`,
          },
          body: JSON.stringify({
            from: EMAIL_FROM,
            to: [email],
            subject,
            html: `<!doctype html><html><body style="font-family:Arial,sans-serif;color:navy;padding:24px"><h2>${escapeHtml(subject)}</h2><p>Hello ${escapeHtml(owner?.profiles?.full_name || 'there')},</p><p>${escapeHtml(message)}</p><p><strong>Property:</strong> ${escapeHtml(propertyName)}</p><p><strong>Trial expiry:</strong> ${escapeHtml(expiry)}</p><p>Sign in to your OliTechs account to request your preferred subscription plan.</p><p><a href="${APP_URL}">Open OliTechs</a></p></body></html>`,
          }),
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result?.message || result?.error || `Resend HTTP ${response.status}`);
        await admin.from('property_trial_reminders').update({
          status: 'sent', provider_message_id: String(result?.id || ''), sent_at: new Date().toISOString(), error_message: null,
        }).eq('id', claimId);
        sent += 1;
      } catch (err) {
        const detail = String((err as Error)?.message || err).slice(0, 500);
        await admin.from('property_trial_reminders').update({ status: 'failed', error_message: detail }).eq('id', claimId);
        failures.push(String(row.property_id));
      }
    }
  }
  return Response.json({ ok: failures.length === 0, sent, skipped, failed: failures.length, failed_property_ids: failures });
});
