# Kartha AI

> An AI-powered business communication and front-desk automation platform for Indian businesses, starting with clinics.

This repository is a **sanitized, public engineering snapshot** of Kartha's application code. It holds the real
server, database migrations, dashboards and tests. It does **not** hold production configuration, credentials,
customer or patient data, commercial documents or deployment details, and it runs only against local or mock
services unless you supply your own accounts. See [What is real and what is mocked](#what-is-real-and-what-is-mocked).

## The problem

Small Indian clinics take most bookings by phone. The front desk is busy, calls go unanswered, and patients without
smartphones or data can't use an app. Booking by phone also needs the clinic's own doctor schedules, holidays and
daily token limits to be respected, and double bookings avoided.

## The solution

- **Phone keypad booking.** A patient calls the clinic's number, picks a language (English, Kannada or Hindi) and a
  doctor, hears the next free token with its day and time, and presses a key to book it. It works on any phone.
- **Clinic dashboard (`/app`).** Doctors and weekly schedules, closures, a calendar, pre-booking, booking and
  cancelling, and call and SMS status.
- **Operator dashboard (`/admin`).** Kartha staff create and configure clinics, invite owners, switch features per
  clinic and view activity.
- **Web chat receptionist (`/chat`).** An AI assistant answers customers from the business's own information, saves
  enquiries and hands over to a person. Every reply passes a checking step before the customer sees it.
- **Booking confirmation SMS.** Sent through Exotel under India's DLT rules, after the call ends.

**Target market:** local Indian businesses, clinics first (the data model and prompts are clinic-specific today;
see [extending to other industries](docs/ARCHITECTURE.md#extending-to-other-industries)).

## Current status

Early stage and not a finished product. The code is complete enough to run end to end locally with simulated calls.

- Verified by the automated tests in this repository (733 tests, simulated calls and fake Exotel/Resend/AI providers).
- **Not verifiable from this repository:** live Exotel calls, live SMS delivery, any production deployment, any clinic
  using it. The maintainer has described a limited pilot with one clinic; that claim is not evidence in this repo and
  nothing here should be read as customer, revenue or traction data. There is none to show.
- WhatsApp booking was planned, is **not implemented** in this code, and is paused (see [ROADMAP.md](ROADMAP.md)).

## Tech stack

| Layer | Choice |
| --- | --- |
| Frontend | Astro 7 with React 19 islands (dashboards, chat widget) |
| Backend | One serverless handler (Netlify Functions style) in TypeScript; a small router in `src/server/http.ts` |
| Database | PostgreSQL via `pg`; in-memory PGlite for tests and local development |
| Validation | zod at every boundary |
| AI | Anthropic SDK with adapters for Claude (direct or through a compatible gateway) and Gemini; an offline `mock` provider |
| Telephony and SMS | Exotel (call-flow webhooks, SMS with DLT templates) over plain `fetch` |
| Speech | Optional Google Cloud Text-to-Speech for Kannada, Hindi and English prompts |
| Email | Resend over plain `fetch` (account recovery) |
| Tests | Vitest (733 passing, 6 skipped) |

## Repository structure

```
src/server/            API: routing, auth, sessions, clinic and admin routes, chat, AI tool loop
  booking/             booking engine (bookSlot), slots, calendar, Exotel call-flow steps, voice, SMS status
  ai/                  prompt, tool loop, reply check, provider adapters, offline mock
  notify/              Resend and Exotel adapters, DLT template rules, message texts
  account/             recovery, OTP, invites, admin grants, settings
  db/                  pool, migrations runner
src/components/        React islands (app/, admin/, chat/) and Astro components
src/pages/             /, /chat, /app/*, /admin
db/migrations/         14 numbered SQL migrations
tests/                 29 test files, helpers with fake providers
scripts/               local setup, migrate, seed, call simulator, SMS readiness check, checks
netlify/functions/     the /api/* entry point and the SMS reconcile schedule
docs/                  ARCHITECTURE, INTEGRATIONS, TESTING, AUDIT (publication audit)
```

## Core workflows

1. **Phone booking.** Exotel requests one step URL per menu during a call
   (`/api/exotel/<secret>/<step>`: `menu`, `language`, `doctors`, `doctor`, `offer`, `choice`, `reception`,
   `connect`, `booked`, `call-end`). The clinic is found from the number called. The server keeps the call's state in
   `call_sessions`, offers the next free token from the doctor's schedule, and books it with `bookSlot()`. No AI is
   involved in the booking path; a unique index is the final guard against double booking.
2. **Unanswered calls and wrong keys.** Menus that get no key and keys not on the menu are counted; after a limit the
   caller is put through to the clinic's reception number instead of looping.
3. **Booking SMS.** One `sms_messages` row per booking; sent after the call ends (read from Exotel's call details by a
   scheduled function), with signed delivery-report URLs.
4. **Account recovery.** Password reset by email link, forgotten login email by SMS code to a verified number, and an
   operator-assisted manual path.
5. **Chat.** Message → tool loop (save enquiry, request human) → reply check → one final reply.

Details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## What is real and what is mocked

| Area | In this repo | Needs your own account to be live |
| --- | --- | --- |
| Booking logic, schedules, closures, double-booking guard | Real code, tested on PGlite | none |
| Call flow (Exotel steps) | Real handlers, tested with simulated Exotel requests | Exotel account, number, call flow |
| SMS | Real adapter and DLT template checks; **offline mock provider** for local use (`BOOKING_SMS_PROVIDER=mock`) | Exotel account and DLT registration |
| AI chat | Real adapters; **offline `mock` provider** for local use | Anthropic or Gemini key |
| Email | Real Resend adapter, tested with a fake | Resend key and domain |
| Speech | Real Google TTS adapter, tested with a fake | Google Cloud key |
| Database | PGlite locally; PostgreSQL in production | hosted PostgreSQL |

The mock providers send and call nothing. Output from them must never be read as a live result.

## Install and run

Requires Node 22.23+ (see `.nvmrc`).

```bash
npm ci
npm run setup:local      # writes .env with fresh random secrets and AI_PROVIDER=mock
npm run db:local         # terminal 1: local PGlite Postgres server
npm run db:migrate       # terminal 2: apply migrations to it
npm run db:seed          # a fictional demo clinic and owner (password printed once)
npm run dev              # site and API at http://localhost:4321
npm run call:sim         # try the phone keypad menu offline
```

Environment variables are documented in [`.env.example`](.env.example) (placeholders only). `.env` is gitignored.

## Tests and checks

```bash
npm test                 # 733 tests, no credentials, no network, no real provider
npm run check            # astro check (type checking)
npm run build            # production build
npm run verify           # check + tests + build + post-build checks (incl. a secret scan of the sources)
```

What cannot be tested here: live Exotel calls and SMS delivery, DLT approval, real Anthropic/Gemini/Resend/Google
responses, real-PostgreSQL concurrency (a test exists but is skipped unless `KARTHA_REAL_PG_URL` points at a
disposable local server). See [docs/TESTING.md](docs/TESTING.md).

## Security approach

Scrypt password hashing, hashed session tokens, same-origin checks, keyed hashes for IPs and emails, database-backed
rate limits, per-tenant scoping on every query, secret-in-path webhooks compared in constant time, signed SMS
callbacks, zod validation and untrusted-input handling for model output. Details and reporting:
[SECURITY.md](SECURITY.md).

## Limitations

- Clinic-specific data model and prompts; one deployment topology (serverless function plus hosted PostgreSQL).
- Every clinic user is an owner; a narrower staff role is not built.
- English, Kannada and Hindi only. Kannada and Hindi voice prompts need Google Text-to-Speech.
- No WhatsApp, no reminders, no call recordings or transcripts, no external calendar sync.
- Security of the production deployment is outside this repository.

## Roadmap

See [ROADMAP.md](ROADMAP.md). Contributions: [CONTRIBUTING.md](CONTRIBUTING.md).

## License

No license has been chosen yet, so by default all rights are reserved; the code is published for review and
evaluation. The maintainer should choose a license before inviting reuse.
