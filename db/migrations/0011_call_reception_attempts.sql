-- How many times a phone call has been sent to the reception check to be put through (F3,
-- docs/ARCHITECTURE.md). The reception check is an Exotel Passthru: when it fails, Exotel sends the caller
-- back to the start of the doctors or tokens flow, and the 20-step limit, which that same check enforces,
-- can't stop the loop. This count is kept on the call and raised before each attempt by the step that makes
-- it: the doctor or booking choice the first time, then the doctor menu or the token offer, which a working
-- check never comes back to. After 2 attempts the call stops trying the check (booking/exotel.ts).
--
-- It is only ever raised, never lowered, so no key pressed and no return to a menu can reset it. Calls under
-- way when this runs start at 0, as a new call does. Apply it before the code that uses it is deployed: that
-- code still takes calls on a database without it, but counts nothing there, so a failing check isn't
-- bounded. The code from before it ignores the column.

ALTER TABLE call_sessions ADD COLUMN reception_attempts smallint NOT NULL DEFAULT 0 CHECK (reception_attempts >= 0);
