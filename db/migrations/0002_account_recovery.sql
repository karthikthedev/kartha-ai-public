-- Owner account recovery: password reset links, owner mobile numbers verified with an SMS code,
-- operator-assisted recovery, and an audit trail of account changes.
--
-- Recovery never creates a new user. It changes the existing users row, so the owner's membership,
-- business, settings, conversations, leads and every other tenant row stay attached to it.
-- Secrets are never stored: reset tokens only as SHA-256 hashes, SMS codes only as keyed hashes.
-- The CHECK lists mirror src/shared/domain.ts; change both together.

-- The owner's own mobile number. It is set only once it has been verified with an SMS code, so a
-- number here is always a verified one. Indian mobiles only: codes are sent by SMS through Exotel
-- under India's DLT rules.
ALTER TABLE users
  ADD COLUMN phone             text CHECK (phone ~ '^\+91[6-9][0-9]{9}$'),
  ADD COLUMN phone_verified_at timestamptz,
  ADD CONSTRAINT users_phone_verified_check CHECK ((phone IS NULL) = (phone_verified_at IS NULL));
-- Forgot-email lookups. Not unique: one person may own several businesses, each with its own login.
CREATE INDEX users_phone_idx ON users (phone) WHERE phone IS NOT NULL;

-- Single-use password reset links.
CREATE TABLE password_reset_tokens (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  -- SHA-256 of the token in the emailed link. The token itself is never stored.
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  CHECK (expires_at > created_at)
);
CREATE INDEX password_reset_tokens_user_idx ON password_reset_tokens (user_id);

-- SMS verification codes.
CREATE TABLE otp_challenges (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- verify_phone: a signed-in owner proving a number is theirs.
  -- recover_email: someone looking up the login email registered to a verified number.
  purpose      text NOT NULL CHECK (purpose IN ('verify_phone', 'recover_email')),
  phone        text NOT NULL CHECK (phone ~ '^\+91[6-9][0-9]{9}$'),
  user_id      uuid REFERENCES users (id) ON DELETE CASCADE,
  -- Keyed hash (KARTHA_HASH_SECRET) of the challenge id and the code. The code itself is never stored.
  code_hash    text NOT NULL,
  attempts     integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  consumed_at  timestamptz,
  -- Exotel's id for the SMS it accepted. Acceptance is not proof of delivery.
  provider_ref text CHECK (char_length(provider_ref) <= 100),
  CHECK (expires_at > created_at),
  CHECK ((purpose = 'verify_phone') = (user_id IS NOT NULL))
);
CREATE INDEX otp_challenges_phone_idx ON otp_challenges (phone, purpose, created_at);
CREATE INDEX otp_challenges_user_idx ON otp_challenges (user_id, created_at) WHERE user_id IS NOT NULL;

-- Operator-assisted recovery for an owner who has lost both their email and their phone. The new
-- email takes effect only after a waiting period, so a false request can be noticed and cancelled.
CREATE TABLE account_recoveries (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  new_email      text NOT NULL CHECK (new_email = lower(new_email) AND char_length(new_email) BETWEEN 3 AND 254),
  -- How identity was checked (documents seen, call made). A description only, never copies of documents.
  evidence       text NOT NULL CHECK (char_length(evidence) BETWEEN 10 AND 2000),
  operator       text NOT NULL CHECK (char_length(operator) BETWEEN 1 AND 100),
  created_at     timestamptz NOT NULL DEFAULT now(),
  not_before     timestamptz NOT NULL,
  completed_at   timestamptz,
  cancelled_at   timestamptz,
  -- The email the account used before the recovery, kept in case of a dispute about who held it.
  previous_email text,
  CHECK (not_before > created_at),
  CHECK (completed_at IS NULL OR cancelled_at IS NULL),
  CHECK ((completed_at IS NULL) = (previous_email IS NULL))
);
-- At most one open recovery per account.
CREATE UNIQUE INDEX account_recoveries_open_key ON account_recoveries (user_id) WHERE completed_at IS NULL AND cancelled_at IS NULL;

-- Security events on an account, for support and disputes. Never secrets, codes or tokens.
CREATE TABLE account_events (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  event      text NOT NULL CHECK (event IN (
               'password_reset_requested', 'password_reset', 'password_changed', 'sessions_revoked',
               'phone_verified', 'phone_removed', 'email_looked_up',
               'recovery_started', 'recovery_cancelled', 'recovery_completed')),
  -- owner: the signed-in owner; public: someone using a public recovery form; operator: Kartha staff.
  actor      text NOT NULL CHECK (actor IN ('owner', 'public', 'operator')),
  -- Keyed hash of the requester's IP address, when there was a request.
  ip_hash    text,
  details    jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX account_events_user_idx ON account_events (user_id, created_at);
