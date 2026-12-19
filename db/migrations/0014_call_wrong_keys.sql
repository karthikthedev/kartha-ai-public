-- Keys pressed in a row that aren't on the menu (docs/ARCHITECTURE.md, silent callers and
-- wrong keys). The doctor and booking choices count them, and any other answer sets the count back to 0. Once
-- WRONG_KEYS_LIMIT of them come in a row (3, booking/exotel.ts), the next menu tells the caller so and puts them
-- through to their clinic's reception, instead of playing again until the step limit (20 menus). A whole menu with
-- no key puts the caller through the same way, from call_sessions.retry, which needs no new column.
--
-- Calls under way when this runs start at 0, as a new call does. The code that uses it still takes calls on a
-- database without it, where only the step limit bounds keys that aren't on the menu (logged at each menu that would
-- have counted one); apply this before deploying it. The code from before it ignores the column.

ALTER TABLE call_sessions ADD COLUMN wrong_keys smallint NOT NULL DEFAULT 0 CHECK (wrong_keys >= 0);
