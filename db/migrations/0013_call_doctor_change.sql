-- Changing doctor at the token offer (docs/ARCHITECTURE.md, doctor identity). Every
-- offer names its doctor, and at a clinic with another active doctor it also offers "Press 3 to choose a different
-- doctor". The tokens flow has no way back to the doctors flow, so the token offer itself plays the doctor menu:
-- this flag says it should. The booking choice sets it on 3 (and clears the offer, so no key can book it), reads
-- the next key as a doctor's, never as a booking, and clears it once a doctor is chosen; the offer that follows
-- names that doctor. The messages that send a call to the reception clear it too.
--
-- Calls under way when this runs start with false, as a new call does. The code that uses it still takes calls on a
-- database without it, but offers no 3 there (logged on each offer that would have); apply this before deploying
-- it. The code from before it ignores the column.

ALTER TABLE call_sessions ADD COLUMN choosing_doctor boolean NOT NULL DEFAULT false;
