-- A booking confirmation may go only within 25 minutes of its booking, however late it was recorded (the
-- owner's rule, 2 Dec 2026; TRAI counts a transactional SMS as one sent within 30 minutes of the
-- transaction). A confirmation that the call's own requests couldn't record, and that the scheduled check
-- (netlify/functions/sms-reconcile.mts) records later, gets no fresh 25 minutes.
--
-- send_by is that limit, set once when the message is recorded and never moved: for a booking
-- confirmation, 25 minutes after the booking (appointments.created_at); for any other message, 25 minutes
-- after it was recorded. No attempt starts after it, and a message still waiting for its call then ends
-- `failed` (call_end_unverified). A booking already past it by the time its confirmation would be recorded
-- gets no row at all: its sms_status is `failed`, and it keeps its token.

ALTER TABLE sms_messages ADD COLUMN send_by timestamptz;

-- Messages from before 0008 keep the limit they had: 25 minutes after they were recorded.
UPDATE sms_messages SET send_by = created_at + interval '25 minutes';

ALTER TABLE sms_messages
  ALTER COLUMN send_by SET NOT NULL,
  -- Never recorded after the time it may last be sent.
  ADD CONSTRAINT sms_messages_send_by_check CHECK (send_by >= created_at);
