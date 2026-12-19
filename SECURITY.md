# Security

## Reporting a vulnerability

Please do **not** open a public issue for a security problem. Use GitHub's **private vulnerability reporting**
("Security" tab → "Report a vulnerability") on this repository. Include what you found, how to reproduce it and the
commit you tested. This is a small project with no bounty and no guaranteed response time; reports are read and
answered on a best-effort basis.

This repository contains no production systems or data. Findings about someone's live deployment of this code belong
with that deployment's operator.

## Practices implemented in the code

- **Passwords:** scrypt (N=32768, r=8, p=1, 16-byte salt), Unicode-normalised, constant-time comparison; failed lookups
  spend equal time so unknown emails can't be found by timing (`src/server/security.ts`).
- **Sessions:** 256-bit random tokens, stored only as SHA-256; `HttpOnly; Secure; SameSite=Lax` cookie scoped to
  `/api`; "sign out everywhere".
- **Request safety:** state-changing requests must come from the same origin (Origin / Sec-Fetch-Site check); zod
  validates every body and query; uniform error shape without internals.
- **Abuse control:** database-backed rate limits (`rate_limits`) and login throttling keyed by HMAC of IP and email, so
  raw IPs and emails are not stored for this purpose; daily SMS ceiling.
- **Authorization:** the business id always comes from the server (membership, chat key, number called or invite
  token), never from the client; composite `(business_id, id)` foreign keys; isolation and route-walk tests.
- **Operator access:** a `platform_admins` row granted only through a CLI, plus a recent sign-in (12 hours).
- **Webhooks:** Exotel call-flow URLs carry a secret path segment compared in constant time and refuse with a uniform
  404; SMS delivery reports use a per-message HMAC-signed URL.
- **AI safety:** customer messages and model output are untrusted; the booking path uses no AI; a reply check runs
  before a reply is shown; the model is never allowed to book or to state a booking happened.
- **Data protection:** minimal personal data; no call recordings or transcripts; phone-like numbers masked in log lines; error
  logging excludes request bodies.
- **Secrets:** read only from environment variables on the server; `.env` is gitignored; `.env.example` has placeholders
  only; `npm run verify` scans sources and bundles for key patterns and for server-only identifiers in browser bundles.
- **Headers:** `netlify.toml` sets CSP, `X-Frame-Options: DENY`, `nosniff`, HSTS and a strict Referrer-Policy.

## Safe deployment checklist (for your own deployment)

1. Generate `KARTHA_HASH_SECRET` and `EXOTEL_WEBHOOK_SECRET` with `npm run secret`; keep them in your host's secret store.
2. Set `AI_PROVIDER` explicitly; never `mock` in production.
3. Use a separate database for previews and tests; back up before migrating.
4. Give the SMS and email providers their own least-privilege keys; rotate on suspicion.
5. Restrict who can run `npm run admin:grant`.

## Known limitations

- Dependency advisories: 12 moderate findings remain in build/dev tooling chains (Astro's build-time SVG tooling and
  Netlify's local dev tooling) whose only offered fix is a major downgrade. None is in code the API runs at request time.
  Re-check with `npm audit` before you deploy.
- All clinic users are owners; there is no narrower staff role yet.
- Not reviewed by an independent security firm. No penetration test has been run.
