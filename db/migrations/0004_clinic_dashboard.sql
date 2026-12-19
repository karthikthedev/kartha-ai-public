-- Clinic and admin dashboards (docs/ARCHITECTURE.md, step A7, extended): doctor calendars in which a
-- clinic pre-books, books and cancels tokens, and Kartha's owner-only admin dashboard (/admin).
-- Both dashboards and the phone keypad menu book through the same appointments table and the same
-- bookSlot() function, and appointments_live_token_key stays the final guard against double booking.
-- Nothing here deletes or rewrites existing rows. The CHECK lists mirror src/shared/domain.ts.

-- ---------- Clinics ----------

ALTER TABLE businesses
  -- The clinic's own phone number and email, for Kartha to reach the clinic (not an owner's login).
  ADD COLUMN contact_phone       text CHECK (contact_phone ~ '^\+[1-9][0-9]{7,14}$'),
  ADD COLUMN contact_email       text CHECK (contact_email = lower(contact_email) AND char_length(contact_email) BETWEEN 3 AND 254),
  -- Set by a Kartha admin to pause a clinic: its users can no longer use the dashboard or its APIs
  -- (their sessions stay, but every request is refused), new phone calls and chats are not served, and
  -- nothing is deleted. Reactivating clears both. Not to be confused with a cancelled booking.
  ADD COLUMN deactivated_at      timestamptz,
  ADD COLUMN deactivation_reason text CHECK (char_length(deactivation_reason) <= 300),
  ADD CONSTRAINT businesses_deactivation_check CHECK (deactivated_at IS NOT NULL OR deactivation_reason IS NULL);

-- Kartha staff who may use the admin dashboard. Rows are added and removed only by
-- `npm run admin:grant`, which needs direct database access: no sign-up, invitation or API request
-- can create one, so a clinic user can never make themselves an admin.
CREATE TABLE platform_admins (
  user_id    uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  -- The operator who granted it, for the record.
  granted_by text NOT NULL CHECK (char_length(granted_by) BETWEEN 1 AND 100),
  granted_at timestamptz NOT NULL DEFAULT now()
);

-- Granting and removing admin access is part of the account's security history.
ALTER TABLE account_events DROP CONSTRAINT account_events_event_check;
ALTER TABLE account_events ADD CONSTRAINT account_events_event_check CHECK (event IN (
  'password_reset_requested', 'password_reset', 'password_changed', 'sessions_revoked',
  'phone_verified', 'phone_removed', 'email_looked_up',
  'recovery_started', 'recovery_cancelled', 'recovery_completed',
  'admin_granted', 'admin_revoked'));

-- Invitations a Kartha admin creates for a clinic's owner: a single-use link with which they choose
-- their own password, so nobody else ever knows or stores it.
CREATE TABLE clinic_invites (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
  -- The login email the new account gets.
  email       text NOT NULL CHECK (email = lower(email) AND char_length(email) BETWEEN 3 AND 254),
  -- SHA-256 of the token in the link. The token itself is never stored.
  token_hash  text NOT NULL UNIQUE,
  created_by  uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  accepted_at timestamptz,
  accepted_by uuid REFERENCES users (id) ON DELETE SET NULL,
  revoked_at  timestamptz,
  CHECK (expires_at > created_at),
  CHECK (accepted_at IS NULL OR revoked_at IS NULL)
);
-- At most one usable invitation per clinic and email: a new one replaces the old one.
CREATE UNIQUE INDEX clinic_invites_open_key ON clinic_invites (business_id, email) WHERE accepted_at IS NULL AND revoked_at IS NULL;

-- ---------- Appointments ----------

-- prebooked: the clinic is holding the token for a patient. It counts as taken, exactly like a
-- booking (the phone menu never offers it), until the clinic confirms or cancels it. It never expires.
ALTER TABLE appointments DROP CONSTRAINT appointments_status_check;
ALTER TABLE appointments ADD CONSTRAINT appointments_status_check
  CHECK (status IN ('prebooked', 'booked', 'arrived', 'done', 'no_show', 'cancelled'));
-- admin: added by Kartha from the admin dashboard.
ALTER TABLE appointments DROP CONSTRAINT appointments_channel_check;
ALTER TABLE appointments ADD CONSTRAINT appointments_channel_check
  CHECK (channel IN ('phone', 'whatsapp', 'walk_in', 'dashboard', 'admin'));
-- A clinic can hold a token before it knows the patient's number. A booking made by phone or
-- WhatsApp always has the number it came from.
ALTER TABLE appointments ALTER COLUMN phone DROP NOT NULL;
ALTER TABLE appointments
  ADD CONSTRAINT appointments_phone_required_check CHECK (phone IS NOT NULL OR channel IN ('walk_in', 'dashboard', 'admin')),
  -- Who made and who cancelled a booking from a dashboard (NULL for phone bookings).
  ADD COLUMN created_by    uuid REFERENCES users (id) ON DELETE SET NULL,
  ADD COLUMN cancelled_by  uuid REFERENCES users (id) ON DELETE SET NULL,
  ADD COLUMN cancel_reason text CHECK (char_length(cancel_reason) <= 200),
  -- A cancellation is never undone (booking the token again makes a new row), so these belong to it.
  ADD CONSTRAINT appointments_cancellation_check CHECK (status = 'cancelled' OR (cancelled_by IS NULL AND cancel_reason IS NULL));

-- Each booking's history: who created, confirmed, changed or cancelled it, and when.
CREATE TABLE appointment_events (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id    uuid NOT NULL,
  appointment_id uuid NOT NULL,
  event          text NOT NULL CHECK (event IN ('created', 'confirmed', 'updated', 'cancelled')),
  -- caller: the phone keypad menu; clinic: a user of the clinic's dashboard; admin: a Kartha admin.
  actor          text NOT NULL CHECK (actor IN ('caller', 'clinic', 'admin')),
  actor_user_id  uuid REFERENCES users (id) ON DELETE SET NULL,
  -- The status a booking started with, or the names of the fields that changed. Never the patient's
  -- details themselves.
  details        jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (business_id, appointment_id) REFERENCES appointments (business_id, id) ON DELETE CASCADE
);
CREATE INDEX appointment_events_appointment_idx ON appointment_events (business_id, appointment_id, id);
CREATE INDEX appointment_events_recent_idx ON appointment_events (business_id, created_at);

-- ---------- Unavailable periods ----------

-- A closure covers the whole day (both times NULL), or only starts_at to ends_at: a blocked period,
-- such as a doctor's meeting. Slots overlapping it are neither offered nor bookable, and token numbers
-- don't change, so existing bookings keep theirs.
ALTER TABLE booking_closures
  ADD COLUMN starts_at  time,
  ADD COLUMN ends_at    time,
  ADD COLUMN created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(),
  ADD CONSTRAINT booking_closures_period_check CHECK ((starts_at IS NULL) = (ends_at IS NULL) AND (ends_at IS NULL OR ends_at > starts_at));
-- Still one whole-day closure per clinic, and one per doctor, each day; blocked periods can be several.
DROP INDEX booking_closures_day_key;
CREATE UNIQUE INDEX booking_closures_day_key
  ON booking_closures (business_id, closed_on, coalesce(doctor_id, '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE starts_at IS NULL;

-- ---------- Audit ----------

-- Changes to a clinic and its setup made from either dashboard, for support and disputes: who did
-- what, and when. Bookings have their own history (appointment_events).
CREATE TABLE audit_events (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id   uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
  actor         text NOT NULL CHECK (actor IN ('clinic', 'admin')),
  actor_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  action        text NOT NULL CHECK (action IN (
                  'clinic_created', 'clinic_updated', 'clinic_deactivated', 'clinic_reactivated',
                  'booking_settings_changed', 'invite_created', 'invite_revoked', 'invite_accepted',
                  'doctor_added', 'doctor_updated', 'schedule_changed', 'closure_added', 'closure_removed')),
  -- What changed: field names, ids, dates. Never passwords, tokens or patient details.
  details       jsonb,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_events_business_idx ON audit_events (business_id, created_at);
