-- A booking confirmation SMS goes only after the caller's call has ended (the owner's rule, 2 Dec 2026):
-- the caller hears the read-back, the call disconnects, and only then does Kartha send the SMS.
--
-- Exotel has no end-of-call callback for incoming calls that run a call flow (its StatusCallback is only
-- for calls placed through its API), so Kartha asks Exotel's Call Details API
-- (GET /v1/Accounts/<sid>/Calls/<CallSid>) and sends only once Exotel reports the call over. Until then
-- the message waits here, in the new status `waiting`. A scheduled check (netlify/functions/sms-reconcile.mts)
-- keeps asking every minute, so the send never depends on one request staying alive or on another call
-- coming in.
--
-- A confirmation for a booking made on a call names that call (call_sid), and the database itself refuses
-- to let it reach `sending`, or any later status but `failed`, before Kartha recorded that Exotel
-- confirmed the call had ended (call_ended_at).

-- Mirrors SMS_STATUSES in src/shared/domain.ts.
--   waiting: recorded at booking; waits for Exotel to confirm the call has ended (never tried yet).
ALTER TABLE sms_messages DROP CONSTRAINT sms_messages_status_check;
ALTER TABLE sms_messages ADD CONSTRAINT sms_messages_status_check CHECK (status IN ('waiting', 'sending', 'retry', 'accepted', 'delivered', 'failed'));
-- A waiting message has had no attempt (0); one whose call end was never confirmed ends `failed` with 0.
ALTER TABLE sms_messages DROP CONSTRAINT sms_messages_attempts_check;
ALTER TABLE sms_messages ADD CONSTRAINT sms_messages_attempts_check CHECK (attempts BETWEEN 0 AND 10);

ALTER TABLE sms_messages
  -- The call the booking was made on (Exotel's CallSid): the call whose end the SMS waits for.
  ADD COLUMN call_sid text CHECK (char_length(call_sid) BETWEEN 8 AND 64),
  -- When the scheduled check next asks Exotel about the call. Set only while waiting.
  ADD COLUMN next_check_at timestamptz,
  -- How often Kartha asked Exotel's Call Details about the call, when it last did, Exotel's last Status
  -- for it (in-progress, completed…), and why the last question got no answer (http_404, timeout…).
  -- Never a number or a name.
  ADD COLUMN call_checks integer NOT NULL DEFAULT 0 CHECK (call_checks BETWEEN 0 AND 10000),
  ADD COLUMN call_checked_at timestamptz,
  ADD COLUMN call_status text CHECK (char_length(call_status) <= 30),
  ADD COLUMN call_check_error text CHECK (char_length(call_check_error) <= 60),
  -- When the call flow requested the call-end step: an async Passthru just before its Hangup. A sign that
  -- the call is ending, never proof: the SMS still waits for Exotel's Call Details.
  ADD COLUMN call_end_signal_at timestamptz,
  -- When Kartha found the call over in Exotel's Call Details (Kartha's clock), which check found it
  -- (mirrors CALL_END_CHECKS in src/shared/domain.ts), and the call's EndTime exactly as Exotel gave it
  -- (Exotel doesn't document its time zone, so it is kept as text).
  ADD COLUMN call_ended_at timestamptz,
  ADD COLUMN call_end_via text CHECK (call_end_via IN ('read_back', 'call_end', 'scheduled')),
  ADD COLUMN call_end_time text CHECK (char_length(call_end_time) <= 30),
  ADD CONSTRAINT sms_messages_waiting_check CHECK ((status = 'waiting') = (next_check_at IS NOT NULL)),
  ADD CONSTRAINT sms_messages_waiting_call_check CHECK ((status = 'waiting') <= (call_sid IS NOT NULL AND attempts = 0)),
  -- Never sent before the end of its call was confirmed.
  ADD CONSTRAINT sms_messages_after_call_check CHECK (call_sid IS NULL OR status IN ('waiting', 'failed') OR call_ended_at IS NOT NULL),
  ADD CONSTRAINT sms_messages_call_end_check CHECK ((call_ended_at IS NULL) = (call_end_via IS NULL)),
  -- Only a message that waited for its call and never saw it end has had no attempt.
  ADD CONSTRAINT sms_messages_no_attempt_check CHECK (attempts > 0 OR (call_sid IS NOT NULL AND call_ended_at IS NULL AND status IN ('waiting', 'failed')));

-- Messages waiting for their call to end, by when they are next checked.
CREATE INDEX sms_messages_waiting_idx ON sms_messages (next_check_at) WHERE status = 'waiting';
