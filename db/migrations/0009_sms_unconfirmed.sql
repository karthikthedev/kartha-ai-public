-- An SMS whose outcome Kartha doesn't know (approved by the owner, 3 Dec 2026). Kartha asked Exotel to send
-- it, but Exotel's answer never came, couldn't be read or doesn't show whether it took the SMS: a timeout, an
-- Exotel server error, a 429 or a redirect, a reply with no message id Kartha can read, or a send that
-- Netlify's time limit cut off before its answer was recorded.
-- Exotel may well have accepted it, so it is never sent again; and it is not `failed` either, because the
-- patient may have received it. A delivery report that comes later, naming the message's SmsSid on the
-- message's own signed callback URL, still moves it on to accepted, delivered or failed.
--
-- This changes one rule only: the status list also allows `unconfirmed`. No column is added and no row
-- changes. In production it is applied together with 0006, 0007 and 0008 (docs/INTEGRATIONS.md, step 8.0),
-- while sms_messages is still empty.

-- Mirrors SMS_STATUSES in src/shared/domain.ts.
--   unconfirmed: Exotel was asked, but its answer doesn't show whether it took the SMS; never sent again.
ALTER TABLE sms_messages DROP CONSTRAINT sms_messages_status_check;
ALTER TABLE sms_messages ADD CONSTRAINT sms_messages_status_check CHECK (status IN ('waiting', 'sending', 'retry', 'accepted', 'delivered', 'failed', 'unconfirmed'));
