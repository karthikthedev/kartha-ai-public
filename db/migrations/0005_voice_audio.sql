-- Kannada and Hindi on the phone keypad menu. A Programmable Gather answer can only ask Exotel's
-- text-to-speech for English, so for a caller who chose Kannada or Hindi the server has each prompt
-- spoken by Google Cloud Text-to-Speech and answers with the audio's URL (/api/voice/<key>.wav).
-- Each sentence is made once and kept here, so the next caller who hears the same words (the greeting,
-- the doctor menu, "press 1 to book", the same token's offer) needs no new request; whole prompts are
-- kept too, under their own key, because Exotel plays one file per prompt.
--
-- A row holds only what any caller hears: the clinic's and doctors' names, dates, times and token
-- numbers. Never a caller's number or a key they pressed.
--
-- businesses.voice_clips_ready (0003) is no longer read: it was for clips recorded ahead of time, which
-- were never built.
CREATE TABLE voice_audio (
  -- A keyed hash (HMAC with KARTHA_HASH_SECRET) of the clinic, the voice and the words. It can't be
  -- worked out from the words, so a URL can't be guessed, e.g. to find out which token was read back.
  key          text PRIMARY KEY CHECK (key ~ '^[0-9a-f]{64}$'),
  business_id  uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
  -- A WAV file: 8 kHz, 16-bit, mono PCM, the format Exotel documents for the audio it plays (at most
  -- 5 MB, Exotel's limit for an uploaded greeting).
  audio        bytea NOT NULL CHECK (octet_length(audio) BETWEEN 44 AND 5242880),
  created_at   timestamptz NOT NULL DEFAULT now(),
  -- Rows unused for 7 days are deleted: a token's offer is only heard on its day or the day before.
  last_used_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX voice_audio_business_idx ON voice_audio (business_id);
CREATE INDEX voice_audio_last_used_idx ON voice_audio (last_used_at);

-- Why the caller is hearing a menu again: they pressed a key that isn't on it, or none. A Kannada or
-- Hindi menu then starts with "Sorry, …" (an English menu simply plays again, as before). Mirrors
-- CALL_RETRIES in src/shared/domain.ts. Existing calls get NULL: no retry.
ALTER TABLE call_sessions ADD COLUMN retry text CHECK (retry IN ('wrong_key', 'no_key'));
