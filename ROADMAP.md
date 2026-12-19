# Roadmap

Statuses are about **this code**, not about any deployment. Nothing under "Planned" is built.

## Implemented (code and tests in this repo)

- Clinic accounts, invites, email/password login, password reset, SMS-code email lookup, operator-assisted recovery
- Clinic dashboard: doctors, weekly schedules, closures, calendar, pre-booking, booking, confirm and cancel
- Operator dashboard: create and configure clinics, invite owners, per-clinic SMS switch, activity
- Phone keypad booking flow for Exotel (English, Kannada, Hindi menus), reception hand-off, unanswered-menu and
  wrong-key handling, call state history in `call_sessions`
- Booking confirmation SMS with DLT template checks, after-call sending, signed delivery reports, offline mock
- Web chat receptionist with tool loop, reply check, enquiry capture and human hand-off; Claude, Gemini and mock providers
- Tenant isolation tests, migration upgrade tests, simulated-call tooling

## In progress / needs owner validation

- Real-call and real-SMS verification beyond the simulated tests (depends on provider accounts; not evidenced in this repo)
- Written confirmation of the SMS template category from the DLT operator

## Planned (not built)

- Staff role narrower than owner
- Appointment reminders (SMS)
- Calendar sync, recordings or transcripts (would need a privacy review first)
- Other industries (salons, home services): generalise "doctor" to a bookable resource
- WhatsApp booking: **paused**, no code in this repository
- More languages; load testing; an independent security review
