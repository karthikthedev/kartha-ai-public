-- Menus that no doctor or booking choice answered (F5, docs/ARCHITECTURE.md). The doctor choice and the
-- booking choice are Exotel Passthrus: when one fails (an error, a wrong URL in the flow), Exotel takes the
-- same branch as a deliberate 302, to the reception check, which then sends the caller back to the menu. A
-- step that keeps failing records nothing, so before this the caller went round until they hung up.
--
-- Every answer the doctor or booking choice records adds 1 to call_sessions.steps. So a menu after which
-- steps hasn't moved went unanswered:
-- - menu_steps: steps when the doctor menu or the token offer was last played (NULL before the first menu),
--   or 1000 more than that once the reception check has counted that menu as unanswered (MENU_COUNTED in
--   booking/exotel.ts: steps never passes 20, and the step stays known after the check);
-- - unanswered_menus: how many menus in a row went unanswered, in halves. 2 for a menu the reception check
--   found unanswered; 1 for a menu requested again with no answer and no reception check in between, which
--   may be a second request for the same menu (Exotel's Fallback URL). Back to 0 once an answer is recorded.
--
-- New calls, and calls under way when this runs, start with NULL and 0, as before their first menu. The code
-- that uses these columns still takes calls on a database without them, but counts nothing there; apply this
-- before deploying it. The code from before it ignores them.

ALTER TABLE call_sessions
  ADD COLUMN menu_steps integer CHECK (menu_steps >= 0),
  ADD COLUMN unanswered_menus smallint NOT NULL DEFAULT 0 CHECK (unanswered_menus >= 0);
