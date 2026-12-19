-- Clinic token booking: patients call the clinic, pick a doctor on the keypad and book the next free
-- token. The phone keypad menu (Exotel), WhatsApp (later) and the dashboard (later) all book through
-- these tables, and the unique indexes below are the final guard against double booking.
-- See docs/ARCHITECTURE.md. The CHECK lists mirror src/shared/domain.ts; change both together.
--
-- Dates and times: a token belongs to a clinic day (appt_date, in the business's time zone, which is
-- Asia/Kolkata for every clinic today). starts_at/ends_at are exact instants (timestamptz).

ALTER TABLE businesses
  ADD COLUMN booking_enabled                boolean NOT NULL DEFAULT false,
  -- How many days are offered, counting today: 2 = today and tomorrow.
  ADD COLUMN booking_days                   integer NOT NULL DEFAULT 2 CHECK (booking_days BETWEEN 1 AND 14),
  -- A slot starting sooner than this is not offered.
  ADD COLUMN min_notice_minutes             integer NOT NULL DEFAULT 10 CHECK (min_notice_minutes BETWEEN 0 AND 240),
  ADD COLUMN max_bookings_per_phone_per_day integer NOT NULL DEFAULT 2 CHECK (max_bookings_per_phone_per_day BETWEEN 1 AND 10),
  -- The Exotel number (ExoPhone) the clinic's calls arrive on. Identifies the clinic on every call.
  ADD COLUMN exophone                       text UNIQUE CHECK (exophone ~ '^\+91[0-9]{10}$'),
  -- Where "press 9 for reception" connects.
  ADD COLUMN reception_phone                text CHECK (reception_phone ~ '^\+91[0-9]{10}$'),
  -- True once recorded voice clips exist for this clinic (scripts/voice-clips, later). Until then the
  -- keypad menu speaks English through Exotel's text-to-speech.
  ADD COLUMN voice_clips_ready              boolean NOT NULL DEFAULT false,
  -- Booking can only be switched on once calls can arrive and "press 9" has somewhere to go.
  ADD CONSTRAINT businesses_booking_numbers_check
    CHECK (NOT booking_enabled OR (exophone IS NOT NULL AND reception_phone IS NOT NULL));

-- The doctors a caller chooses between ("for Dr. Ramesh press 1"). Each doctor has their own tokens.
-- Doctors are switched off (active = false), not deleted, once they have appointments.
CREATE TABLE doctors (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
  -- As written in messages and on the dashboard, e.g. "Dr. Ramesh Kumar".
  name         text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  specialty    text CHECK (char_length(specialty) <= 80),
  -- The key callers press for this doctor. 9 is reserved for reception.
  menu_key     smallint NOT NULL CHECK (menu_key BETWEEN 1 AND 8),
  slot_minutes integer NOT NULL DEFAULT 15 CHECK (slot_minutes BETWEEN 5 AND 120),
  active       boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id)
);
CREATE UNIQUE INDEX doctors_menu_key ON doctors (business_id, menu_key) WHERE active;

-- Each doctor's consulting sessions per weekday, e.g. Monday 10:00-13:00 and 17:00-20:00.
-- Tokens are numbered 1, 2, 3… through the doctor's whole day, morning session first.
CREATE TABLE booking_sessions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL,
  doctor_id   uuid NOT NULL,
  weekday     smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6), -- 0 = Sunday, as in extract(dow)
  starts_at   time NOT NULL,
  ends_at     time NOT NULL,
  CHECK (ends_at > starts_at),
  UNIQUE (doctor_id, weekday, starts_at),
  FOREIGN KEY (business_id, doctor_id) REFERENCES doctors (business_id, id) ON DELETE CASCADE
);
CREATE INDEX booking_sessions_business_idx ON booking_sessions (business_id);

-- Holidays and leave: no tokens are offered on these dates. doctor_id NULL closes the whole clinic.
CREATE TABLE booking_closures (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
  doctor_id   uuid,
  closed_on   date NOT NULL,
  reason      text CHECK (char_length(reason) <= 200),
  FOREIGN KEY (business_id, doctor_id) REFERENCES doctors (business_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX booking_closures_day_key
  ON booking_closures (business_id, closed_on, coalesce(doctor_id, '00000000-0000-0000-0000-000000000000'::uuid));

CREATE TABLE appointments (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id             uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
  doctor_id               uuid NOT NULL,
  appt_date               date NOT NULL,
  token                   integer NOT NULL CHECK (token BETWEEN 1 AND 500),
  starts_at               timestamptz NOT NULL,
  ends_at                 timestamptz NOT NULL,
  phone                   text NOT NULL CHECK (char_length(phone) BETWEEN 6 AND 20),
  patient_name            text CHECK (char_length(patient_name) <= 100),
  channel                 text NOT NULL CHECK (channel IN ('phone', 'whatsapp', 'walk_in', 'dashboard')),
  language                text NOT NULL DEFAULT 'en' CHECK (language IN ('en', 'kn', 'hi')),
  status                  text NOT NULL DEFAULT 'booked' CHECK (status IN ('booked', 'arrived', 'done', 'no_show', 'cancelled')),
  notes                   text CHECK (char_length(notes) <= 500),
  -- The Exotel call that made the booking: a retried request must not book twice.
  call_sid                text CHECK (char_length(call_sid) <= 64),
  -- Confirmation messages. Set once when sending starts, so a booking is confirmed at most once.
  confirmation_started_at timestamptz,
  -- accepted: the provider took the message (not proof of delivery); failed: it refused or errored;
  -- skipped: the channel is off, or the number can't receive it (a landline).
  sms_status              text CHECK (sms_status IN ('accepted', 'failed', 'skipped')),
  sms_ref                 text CHECK (char_length(sms_ref) <= 100),
  whatsapp_status         text CHECK (whatsapp_status IN ('accepted', 'failed', 'skipped')),
  whatsapp_ref            text CHECK (char_length(whatsapp_ref) <= 200),
  cancelled_at            timestamptz,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL)),
  UNIQUE (business_id, id),
  -- No ON DELETE: a doctor with appointments is switched off, not deleted. Deleting the business
  -- still removes everything.
  FOREIGN KEY (business_id, doctor_id) REFERENCES doctors (business_id, id)
);
-- The double-booking guard: at most one live booking per token, per doctor, per day.
-- A cancelled token is free again.
CREATE UNIQUE INDEX appointments_live_token_key ON appointments (doctor_id, appt_date, token) WHERE status <> 'cancelled';
CREATE UNIQUE INDEX appointments_call_key ON appointments (business_id, call_sid) WHERE call_sid IS NOT NULL;
CREATE INDEX appointments_day_idx ON appointments (business_id, appt_date);
CREATE INDEX appointments_phone_idx ON appointments (business_id, phone, appt_date);

-- Where each phone call is in the keypad menu. Exotel calls our URLs once per step, keyed by CallSid.
-- Deleted after two days; nothing here outlives the call for long.
CREATE TABLE call_sessions (
  call_sid       text PRIMARY KEY CHECK (char_length(call_sid) BETWEEN 8 AND 64),
  business_id    uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
  caller_phone   text NOT NULL CHECK (char_length(caller_phone) BETWEEN 6 AND 20),
  language       text NOT NULL DEFAULT 'en' CHECK (language IN ('en', 'kn', 'hi')),
  doctor_id      uuid,
  -- The token currently offered to the caller (both NULL before the first offer).
  offer_date     date,
  offer_token    integer,
  -- The last offer was "no free tokens".
  offers_exhausted boolean NOT NULL DEFAULT false,
  -- Why the caller can't book right now (they already have the maximum bookings for that day).
  blocked        text CHECK (blocked IN ('phone_limit')),
  -- The caller pressed 9 at the last menu. Kept here because Exotel only passes the pressed key to
  -- the applet straight after the menu, and the reception check comes one applet later.
  wants_reception boolean NOT NULL DEFAULT false,
  -- Menu steps taken: a caller stuck in a loop is put through to reception.
  steps          integer NOT NULL DEFAULT 0,
  appointment_id uuid,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CHECK ((offer_date IS NULL) = (offer_token IS NULL)),
  FOREIGN KEY (business_id, doctor_id) REFERENCES doctors (business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, appointment_id) REFERENCES appointments (business_id, id) ON DELETE CASCADE
);
CREATE INDEX call_sessions_created_idx ON call_sessions (created_at);
