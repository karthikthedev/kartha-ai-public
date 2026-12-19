-- One row per SMS Kartha asks a provider to send to a patient, and what became of it: the provider's
-- id, whether it was accepted, and the delivery report the provider sends back later (Exotel's
-- StatusCallback). appointments.sms_status stays as it was (accepted / failed / skipped for the booking
-- confirmation); this table keeps the detail behind it.
--
-- A row is written only when an SMS is actually attempted: a booking whose SMS is switched off, or whose
-- number is a landline, gets `skipped` on the appointment and no row here.
--
-- The patient's number is kept as sent (the booking's number can be edited later). The body is not
-- kept: a retry rebuilds it from the booking, and the text is the approved template anyway.
CREATE TABLE sms_messages (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id      uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
  appointment_id   uuid,
  -- Mirrors SMS_KINDS in src/shared/domain.ts. Only booking_confirmation is sent today; the others are
  -- drafts waiting for DLT approval (src/server/notify/sms-templates.ts).
  kind             text NOT NULL CHECK (kind IN ('booking_confirmation', 'booking_reminder', 'booking_cancellation')),
  to_phone         text NOT NULL CHECK (char_length(to_phone) BETWEEN 6 AND 20),
  -- mock: the offline stand-in for local development (BOOKING_SMS_PROVIDER=mock); nothing was sent.
  provider         text NOT NULL CHECK (provider IN ('exotel', 'mock')),
  -- The provider's id for the message (Exotel's SmsSid), once it accepted it.
  provider_ref     text CHECK (char_length(provider_ref) BETWEEN 1 AND 100),
  -- Mirrors SMS_STATUSES in src/shared/domain.ts.
  --   sending:   claimed; the request to the provider is under way (or stopped mid-way: never retried,
  --              because the provider may have accepted it);
  --   retry:     the provider certainly did not accept it (rate limit, throttling, no connection); tried
  --              again from next_attempt_at;
  --   accepted:  the provider took it (not proof of delivery);
  --   delivered: the provider reported it delivered to the handset or the operator;
  --   failed:    refused, timed out, out of retries, or reported failed by the provider.
  status           text NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'retry', 'accepted', 'delivered', 'failed')),
  attempts         integer NOT NULL DEFAULT 1 CHECK (attempts BETWEEN 1 AND 10),
  next_attempt_at  timestamptz,
  -- A short machine code (http_429, timeout, FAILED_DLT_SCRUBBING_ERROR…), never message content.
  error            text CHECK (char_length(error) <= 100),
  -- The provider's last detailed status and numeric code, e.g. DELIVERED_TO_HANDSET / 20005.
  provider_status  text CHECK (char_length(provider_status) <= 60),
  provider_code    integer,
  created_at       timestamptz NOT NULL DEFAULT now(),
  -- When the provider accepted it.
  sent_at          timestamptz,
  -- When the delivery report said delivered (our clock, when the report arrived).
  delivered_at     timestamptz,
  -- When it became failed.
  failed_at        timestamptz,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  CHECK ((status = 'retry') = (next_attempt_at IS NOT NULL)),
  CHECK ((status IN ('accepted', 'delivered')) <= (provider_ref IS NOT NULL)),
  CHECK ((status = 'delivered') = (delivered_at IS NOT NULL)),
  CHECK ((status = 'failed') = (failed_at IS NOT NULL)),
  FOREIGN KEY (business_id, appointment_id) REFERENCES appointments (business_id, id) ON DELETE CASCADE
);
-- At most one SMS of each kind per booking: the database's own guard against a duplicate confirmation
-- (appointments.confirmation_started_at is the first).
CREATE UNIQUE INDEX sms_messages_once_key ON sms_messages (appointment_id, kind) WHERE appointment_id IS NOT NULL;
-- A delivery report finds its message by the provider's id; one id never names two messages.
CREATE UNIQUE INDEX sms_messages_provider_ref_key ON sms_messages (provider, provider_ref) WHERE provider_ref IS NOT NULL;
-- Messages waiting for another attempt.
CREATE INDEX sms_messages_retry_idx ON sms_messages (next_attempt_at) WHERE status = 'retry';
CREATE INDEX sms_messages_business_idx ON sms_messages (business_id, created_at);
