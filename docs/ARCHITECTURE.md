# Architecture

Everything below was checked against the source in this repository. Where something cannot be shown here
(production topology, live provider behaviour) it is marked as such.

## System overview

```mermaid
flowchart LR
  P[Patient phone] -- keypad call --> X[Exotel]
  X -- HTTPS webhook per menu step --> API
  C[Web visitor] --> W[Chat widget /chat]
  O[Clinic owner] --> D[Dashboard /app]
  A[Kartha operator] --> M[Admin /admin]
  W & D & M -- JSON over HTTPS --> API[(Single API handler /api/*)]
  API --> DB[(PostgreSQL)]
  API -- tool loop --> AI[Claude or Gemini adapter]
  API -- SMS, call details --> X
  API -- recovery email --> R[Resend]
  API -- Kannada/Hindi prompts --> G[Google TTS]
  S[Scheduled function, every minute] --> API
```

## Frontend

Astro builds static pages; React islands provide the interactive parts: `src/components/app` (clinic dashboard and
account pages), `src/components/admin` (operator dashboard), `src/components/chat` (customer chat). There is no
client-side secret: the browser only holds an HTTP-only session cookie.

## Backend

One handler (`src/server/main.ts` → `createApp` in `src/server/app.ts`) serves every `/api/*` request. A small
router (`src/server/http.ts`) maps method and path to handlers; every request gets a request id, a same-origin check
and a uniform error shape (`HttpError`). Dependencies (database, config, AI client, notifiers, speech, clock) are
passed in (`AppDeps`), which is why tests can run the whole app with fakes.

Tenant routes are written once (`CLINIC_ROUTES` in `src/server/clinic.ts`) and mounted twice: at `/api/…` for a
signed-in clinic (`forClinic`) and at `/api/admin/clinics/:businessId/…` for an operator (`forAdmin`). Both wrap the
same handler, so both get the same checks.

## Database

PostgreSQL, 14 numbered migrations in `db/migrations`, applied by `npm run db:migrate`. Main tables:

| Area | Tables |
| --- | --- |
| Accounts | `users`, `businesses`, `memberships`, `sessions`, `platform_admins`, `clinic_invites` |
| Recovery and abuse control | `password_reset_tokens`, `otp_challenges`, `account_recoveries`, `account_events`, `auth_attempts`, `rate_limits` |
| Clinic scheduling | `doctors`, `booking_sessions` (weekly schedules), `booking_closures`, `appointments`, `appointment_events` |
| Calls and SMS | `call_sessions`, `sms_messages`, `voice_audio` |
| Chat | `knowledge_items`, `conversations`, `messages`, `leads` |
| Audit | `audit_events` |

Conventions: child tables use composite `(business_id, id)` foreign keys so a row can never point at another clinic's
parent; CHECK constraints mirror `src/shared/domain.ts`; a partial unique index on appointments is the final guard
against double booking. Migrations are never edited once applied; later ones are written so that code can run on a
database that lacks them (checked by `tests/schema.test.ts`).

## API

Routes are registered in `createRouter()` (`src/server/app.ts`). Groups:

- `/api/health`: database check and configuration status (names only, never values).
- `/api/auth/*`, `/api/account/*`: signup (invite code), login, logout, recovery, password and phone settings.
- `/api/business`, `/api/knowledge`, `/api/leads`, `/api/conversations`: the owner's business and chat data.
- `/api/overview`, `/doctors`, `/closures`, `/appointments`…: the clinic routes (`CLINIC_ROUTES`).
- `/api/admin/*`: operator routes; every one requires an admin session.
- `/api/public/*`: the customer chat (keyed by the business's chat key).
- `/api/exotel/:secret/:step`, `/api/sms/status/:id/:signature`, `/api/voice/:file`: provider-facing.

## Communication integrations

See [INTEGRATIONS.md](INTEGRATIONS.md).

## Authentication and authorization

- Owners sign in with email and password (scrypt); a random session token is stored only as its SHA-256 hash and
  sent in an `HttpOnly; Secure; SameSite=Lax` cookie scoped to `/api`.
- The business id for a clinic user comes from their own membership on the server (`requireBusinessOwner`), never
  from the request. Operators need a `platform_admins` row (granted only by `npm run admin:grant`) and a session
  signed in within the last 12 hours.
- Public chat is scoped by its chat key; a phone call by the number called; an invitation by its token.
- Every id a client sends (doctor, appointment, closure) is looked up together with the scoped business id, so another
  clinic's id behaves like an unknown one (404). `tests/isolation.test.ts` and `tests/admin.test.ts` enforce this,
  including a test that tries every `/api/admin` route as a visitor and as a clinic user.

## Booking workflow

```mermaid
sequenceDiagram
  participant P as Patient
  participant X as Exotel
  participant S as Kartha API
  participant D as PostgreSQL
  P->>X: dials clinic number (forwarded to the ExoPhone)
  X->>S: GET /api/exotel/<secret>/menu
  S->>D: find clinic by number called, create call_sessions row
  S-->>X: greeting + language menu (Gather 1 key)
  X->>S: .../language, .../doctors, .../doctor
  S-->>X: next free token for the chosen doctor
  X->>S: .../choice (1 = book, 2 = next)
  S->>D: bookSlot() in a transaction; unique index decides races
  S-->>X: confirmation, then hang up
  X->>S: .../call-end (call finished)
  S->>D: sms_messages row queued
  Note over S,X: scheduled function sends the SMS once Exotel reports the call over
```

Bounds and fallbacks: at most 20 menu steps per call; a menu that gets no key and keys not on the menu are counted
(`unanswered_menus`, `wrong_keys`); past the limits, or when a doctor has no tokens, the caller is put through to the
clinic's reception number. If a step fails on purpose (HTTP 404/302) Exotel's failure branch takes over. The booking
path never calls an AI model.

## Chat workflow and error handling

Chat: message → provider adapter with tools (`save enquiry`, `request human`) → **reply check** (`reply-check.ts`
revises a reply that corrects itself or breaks rules) → one final reply. If the provider is down or unconfigured the
chat says the assistant is unavailable and the rest of the app keeps working. Errors are `HttpError`s with a code;
unexpected errors are logged through `loggableError` (no request bodies, no personal data) and answered with a generic
500. Email and SMS sends return a typed result (`ok`, `retryable` when the request never reached the provider, `uncertain`
when it may have), so the app retries only what certainly did not go out and never reports a message that did not happen.

## Scalability

Honest limits: the design targets small deployments. Each request opens a short-lived pooled connection
(`DATABASE_POOL_MAX=1` per function instance), rate limits and call state live in PostgreSQL (so they work across
instances), and the SMS queue is drained by a once-a-minute scheduled function working from the database alone. No load
testing has been done in this repository, and no throughput numbers are claimed.

## Extending to other industries

What is clinic-specific today: the `doctors` / schedule / token model, the prompts in `src/server/booking/prompts.ts`,
the chat system prompt and the `clinic` business category. What is generic: tenant scoping, accounts and recovery,
call sessions, the Exotel step framework, SMS with DLT templates, rate limiting, audit events and the reply check.
A salon or home-service version would replace "doctor" with a generic resource (stylist, technician), keep the slot and
double-booking engine, and swap the prompt set. This is a design direction, not built.
