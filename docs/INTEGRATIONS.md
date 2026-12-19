# Integrations

All adapters use plain `fetch` (or the Anthropic SDK) behind small interfaces in `src/server/notify`,
`src/server/booking`, `src/server/ai/providers` and `src/server/speech`, and every one has a scripted fake in
`tests/helpers`. The tests prove the exact requests the code makes and how it classifies answers. They do **not**
prove that a live provider account behaves the same way.

## Exotel (voice)

- A clinic has one Exotel virtual number (ExoPhone), stored in `businesses.exophone`; the clinic's own number
  forwards to it. The clinic is identified by the number called (`To`, else `CallTo`).
- Exotel call flows call `GET /api/exotel/<EXOTEL_WEBHOOK_SECRET>/<step>`. The secret is a path segment compared in
  constant time; a wrong secret, an unconfigured secret and every other refusal return the same 404.
- Gather steps answer JSON (what to say, how many keys); Passthru steps answer a status code (200 or 302) that selects
  the flow's branch.
- Real call flows are configured in the Exotel dashboard and are **not** in this repo.

## Exotel (SMS) and DLT

India requires sender IDs and message templates to be registered on the DLT portal, and the text sent must match the
approved template. `src/server/notify/dlt.ts` and `sms-templates.ts` encode the variable-tag rules; `sms-readiness.ts`
(`npm run sms:check`, which sends nothing) reports problems with a configured template before any SMS goes out.

- Booking SMS is off unless `BOOKING_SMS_ENABLED` is true and every DLT setting is valid; it is enabled per clinic by an
  operator.
- A confirmation is sent only after the call ends, as Exotel's Call Details reports it (scheduled function every minute).
- Delivery reports use a signed URL per message: `/api/sms/status/<id>/<HMAC signature>`.
- `BOOKING_SMS_PROVIDER=mock` is an offline provider for local development: it sends nothing, masks numbers in logs, and
  the app refuses it on Netlify and when `APP_URL` is an https site.

The reasoning behind each template shape (variable counts, fixed-text share, category) is in the header comment of
`src/server/notify/sms-templates.ts` and in the messages `npm run sms:check` prints. Approval of any template is the
DLT operator's decision, not something this code can grant.

## AI providers

`AI_PROVIDER` selects `mock` (offline canned replies), `anthropic`, `kie` (a Claude-compatible gateway) or `gemini`.
Keys are read only on the server. `npm run ai:check` validates the selection (a live request only with `--live`).
With `AI_PROVIDER` unset the code falls back to `anthropic`, so a production deployment must set it explicitly.

## Resend (email) and Google TTS

Resend sends recovery and security-notice emails; there is intentionally no mock for email or verification-code SMS.
Google Cloud Text-to-Speech speaks the menu prompts (English, Kannada, Hindi); audio is cached in `voice_audio` and
fetched by Exotel from `/api/voice/<key>.wav`.

## Webhook examples (public-safe)

```
GET  https://<your-host>/api/exotel/<webhook-secret>/menu?CallSid=...&To=%2B91XXXXXXXXXX&From=%2B91YYYYYYYYYY
POST https://<your-host>/api/sms/status/<message-id>/<signature>
```

Use `npm run secret` to generate secrets. Never reuse a value from a test file.
