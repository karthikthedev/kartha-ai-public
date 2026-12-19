-- Booking SMS for each clinic separately (the owner's request, 4 Dec 2026). A booking confirmation SMS goes
-- only to the patients of a clinic that a Kartha admin has switched it on for, and only while Kartha's own
-- switch (BOOKING_SMS_ENABLED, with every booking SMS setting valid) is on too. That one stays the
-- emergency switch for every clinic at once.
--
-- booking_sms_enabled starts off for every clinic, the existing ones included: nothing changes for any
-- clinic until an admin switches it on in Kartha's admin dashboard. The app reads it only while booking
-- SMS itself is on, so a database without this migration keeps working while booking SMS is off.

ALTER TABLE businesses ADD COLUMN booking_sms_enabled boolean NOT NULL DEFAULT false;

-- Mirrors AUDIT_ACTIONS in src/shared/domain.ts. New: a Kartha admin switching a clinic's booking SMS on
-- or off (booking_sms_switched_on, booking_sms_switched_off). Every existing row already fits the list.
ALTER TABLE audit_events DROP CONSTRAINT audit_events_action_check;
ALTER TABLE audit_events ADD CONSTRAINT audit_events_action_check CHECK (action IN (
  'clinic_created', 'clinic_updated', 'clinic_deactivated', 'clinic_reactivated',
  'booking_settings_changed', 'invite_created', 'invite_revoked', 'invite_accepted',
  'doctor_added', 'doctor_updated', 'schedule_changed', 'closure_added', 'closure_removed',
  'booking_sms_switched_on', 'booking_sms_switched_off'));
