-- Track one customer reminder per trial milestone. Entitlement expiry remains
-- computed by fn_property_entitlement; this table never grants or extends access.
BEGIN;

CREATE TABLE IF NOT EXISTS public.property_trial_reminders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL REFERENCES public.properties(id) ON DELETE CASCADE,
  reminder_day integer NOT NULL CHECK (reminder_day IN (3,5,6,7)),
  trial_ends_at timestamptz NOT NULL,
  recipient_email text NOT NULL,
  status text NOT NULL DEFAULT 'processing' CHECK (status IN ('processing','sent','failed')),
  provider_message_id text,
  error_message text,
  attempted_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  UNIQUE (property_id, reminder_day)
);

ALTER TABLE public.property_trial_reminders ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.property_trial_reminders FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.property_trial_reminders TO service_role;

CREATE INDEX IF NOT EXISTS property_trial_reminders_status_idx
  ON public.property_trial_reminders(status, attempted_at DESC);

COMMIT;
