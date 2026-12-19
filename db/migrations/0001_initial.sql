-- Kartha AI receptionist: initial schema.
--
-- Tenant isolation: every row that belongs to a business carries business_id. Child tables
-- reference their parent through (business_id, id) composite foreign keys, so the database itself
-- rejects a message or lead that points at another business's conversation. The API additionally
-- scopes every query by the business of the signed-in owner (or of the public chat link).
--
-- Personal data kept to the minimum the product needs: no raw IP addresses are stored (only keyed
-- hashes in rate-limit and login-throttle tables), and session tokens are stored only as hashes.
-- The CHECK lists mirror src/shared/domain.ts; change both together.

CREATE TABLE businesses (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name            text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  category        text NOT NULL CHECK (category IN ('clinic', 'salon', 'home_services', 'other')),
  city            text CHECK (char_length(city) <= 80),
  timezone        text NOT NULL DEFAULT 'Asia/Kolkata' CHECK (char_length(timezone) <= 64),
  -- Identifies the business in its public chat link. Not a secret, but random so links can't be guessed.
  public_key      text NOT NULL UNIQUE CHECK (public_key ~ '^[A-Za-z0-9_-]{16,64}$'),
  greeting        text CHECK (char_length(greeting) <= 300),
  -- Owner-approved text the assistant shares when it hands a conversation to the team.
  handoff_message text CHECK (char_length(handoff_message) <= 300),
  -- The public chat link only works once the owner switches it on.
  chat_enabled    boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL CHECK (email = lower(email) AND char_length(email) BETWEEN 3 AND 254),
  password_hash text NOT NULL,
  name          text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz
);
CREATE UNIQUE INDEX users_email_key ON users (email);

-- Which business a user manages. The MVP allows one business per user (UNIQUE user_id).
CREATE TABLE memberships (
  business_id uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role        text NOT NULL DEFAULT 'owner' CHECK (role IN ('owner')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, user_id),
  UNIQUE (user_id)
);

CREATE TABLE sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  -- SHA-256 of the cookie token. The token itself is never stored.
  token_hash   text NOT NULL UNIQUE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user_idx ON sessions (user_id);

-- Login throttling. Keyed hashes only, never raw emails or IP addresses.
CREATE TABLE auth_attempts (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email_hash text NOT NULL,
  ip_hash    text NOT NULL,
  succeeded  boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_attempts_email_idx ON auth_attempts (email_hash, created_at);
CREATE INDEX auth_attempts_ip_idx ON auth_attempts (ip_hash, created_at);

-- Fixed-window counters for rate limits (public chat, signups, daily AI budget per business).
CREATE TABLE rate_limits (
  bucket       text NOT NULL,
  window_start timestamptz NOT NULL,
  hits         integer NOT NULL,
  PRIMARY KEY (bucket, window_start)
);
CREATE INDEX rate_limits_window_idx ON rate_limits (window_start);

-- Business information the assistant may use. Only `approved` items reach the AI.
CREATE TABLE knowledge_items (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('hours', 'services', 'prices', 'location', 'contact', 'policies', 'faq', 'other')),
  title       text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  content     text NOT NULL CHECK (char_length(content) BETWEEN 1 AND 4000),
  status      text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved')),
  approved_at timestamptz,
  approved_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'approved') = (approved_at IS NOT NULL))
);
CREATE INDEX knowledge_items_business_idx ON knowledge_items (business_id, kind, created_at);

CREATE TABLE conversations (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id            uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
  channel                text NOT NULL DEFAULT 'web_chat' CHECK (channel IN ('web_chat')),
  -- Started by the owner from the dashboard's test chat, so it can be filtered out of real activity.
  is_test                boolean NOT NULL DEFAULT false,
  -- SHA-256 of the secret the customer's browser holds to continue this conversation.
  visitor_token_hash     text NOT NULL,
  ai_mode                text NOT NULL CHECK (ai_mode IN ('claude', 'mock')),
  needs_human            boolean NOT NULL DEFAULT false,
  handoff_reason         text CHECK (handoff_reason IN ('customer_asked', 'urgent', 'complaint', 'sensitive', 'unanswered', 'other')),
  handoff_urgency        text CHECK (handoff_urgency IN ('low', 'normal', 'high', 'urgent')),
  handoff_summary        text CHECK (char_length(handoff_summary) <= 1000),
  handoff_requested_at   timestamptz,
  handoff_resolved_at    timestamptz,
  customer_message_count integer NOT NULL DEFAULT 0,
  -- Short lease taken while the assistant is replying, so two messages can't be processed at once.
  turn_lock_until        timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  last_message_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id)
);
CREATE INDEX conversations_business_recent_idx ON conversations (business_id, last_message_at DESC);

-- The conversation exactly as exchanged with the Claude Messages API, one row per API message.
-- `content` is `json`, not `jsonb`: json keeps the exact text (including key order), which the API
-- needs to accept replayed thinking blocks. `display_text` is what transcripts show.
CREATE TABLE messages (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id     uuid NOT NULL,
  conversation_id uuid NOT NULL,
  seq             integer NOT NULL CHECK (seq >= 1),
  role            text NOT NULL CHECK (role IN ('user', 'assistant')),
  -- customer: the customer's message; assistant: a reply from the AI; tool_results: results of the
  -- assistant's tool calls; notice: a fixed reply Kartha sent itself (for example after an AI error).
  kind            text NOT NULL CHECK (kind IN ('customer', 'assistant', 'tool_results', 'notice')),
  content         json NOT NULL,
  display_text    text,
  model           text,
  stop_reason     text,
  usage           jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (conversation_id, seq),
  FOREIGN KEY (business_id, conversation_id) REFERENCES conversations (business_id, id) ON DELETE CASCADE
);
CREATE INDEX messages_business_idx ON messages (business_id, created_at);

-- One enquiry per conversation, updated as the customer adds details.
CREATE TABLE leads (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id     uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL UNIQUE,
  customer_name   text NOT NULL CHECK (char_length(customer_name) BETWEEN 1 AND 100),
  phone           text NOT NULL CHECK (char_length(phone) BETWEEN 6 AND 20),
  email           text CHECK (char_length(email) <= 254),
  service         text CHECK (char_length(service) <= 200),
  preferred_time  text CHECK (char_length(preferred_time) <= 200),
  notes           text CHECK (char_length(notes) <= 1000),
  request_type    text NOT NULL CHECK (request_type IN ('appointment', 'callback', 'quote', 'information', 'other')),
  urgency         text NOT NULL CHECK (urgency IN ('low', 'normal', 'high', 'urgent')),
  status          text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'contacted', 'booked', 'not_interested', 'spam')),
  owner_notes     text CHECK (char_length(owner_notes) <= 2000),
  is_test         boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, conversation_id) REFERENCES conversations (business_id, id) ON DELETE CASCADE
);
CREATE INDEX leads_business_recent_idx ON leads (business_id, created_at DESC);
