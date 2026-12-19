/**
 * Google Cloud Text-to-Speech (REST v1, text:synthesize): speaks every prompt of the phone keypad menu,
 * in English, Kannada and Hindi. One request per sentence. The API key goes in the X-Goog-Api-Key header,
 * never in the URL. The answer is LINEAR16 audio at 8 kHz, which Google returns with a WAV header: the
 * format Exotel plays.
 *
 * English goes with a style (speakingRate and pitch) and as SSML: the words are escaped (clinic and
 * doctor names come from the database), and a day before a month is read as an ordinal ("15th October").
 * Voices that take neither SSML nor pitch (Chirp 3: HD, which reads Kannada and Hindi) get plain text and
 * their own defaults, as before.
 */
import { z } from 'zod';
import type { VoiceConfig } from '../config.ts';
import { readWav, SAMPLE_RATE } from './wav.ts';

export const GOOGLE_TTS_URL = 'https://texttospeech.googleapis.com/v1/text:synthesize';

/** How a sentence is spoken: Google's speakingRate (1 is normal speed) and pitch (in semitones). */
export type SpeechStyle = { speakingRate: number; pitch: number };

/**
 * Speaks `text` with `voice` (a Google voice name such as en-IN-Wavenet-A) and returns a WAV file; with a
 * `style` (and a voice that takes it) as SSML, at that speed and pitch. A failure rejects with a short
 * reason code (timeout, http_403…), never the text or the key.
 */
export type Synthesizer = { synthesize(text: string, voice: string, signal?: AbortSignal, style?: SpeechStyle): Promise<Uint8Array> };

/**
 * Part of every styled sentence's audio key (voice.ts): change it whenever englishSsml() or the English
 * pause changes, so audio made the old way is never served again.
 */
export const SSML_VERSION = 'ssml-1';

/** Chirp 3: HD and Journey voices take no SSML input and no pitch (Google's voice types documentation). */
export const takesStyle = (voice: string) => !/Chirp|Journey/i.test(voice);

const XML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
const MONTHS = 'January|February|March|April|May|June|July|August|September|October|November|December';
const DAY_BEFORE_MONTH = new RegExp(`\\b(\\d{1,2}) (${MONTHS})\\b`, 'g');

/**
 * The SSML for one English sentence: XML's special characters escaped, so a name such as "A&B <Kids>"
 * stays words, and "15 October" read as "15th October". Tokens, times and keys need nothing: Google
 * reads "number 18", "6:15 to 6:30 PM" and "press 1" as they are written.
 */
export function englishSsml(text: string): string {
  const escaped = text.replace(/[&<>"']/g, (char) => XML_ESCAPES[char]);
  return `<speak>${escaped.replace(DAY_BEFORE_MONTH, '<say-as interpret-as="ordinal">$1</say-as> $2')}</speak>`;
}

const answerSchema = z.object({ audioContent: z.string().min(1) });

/** `send` replaces the network (tests only). */
export function createGoogleSpeech(config: Pick<VoiceConfig, 'apiKey'>, send: typeof fetch = globalThis.fetch): Synthesizer {
  return {
    async synthesize(text, voice, signal, style) {
      const styled = style && takesStyle(voice) ? style : null;
      let res: Response;
      try {
        res = await send(GOOGLE_TTS_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'X-Goog-Api-Key': config.apiKey },
          body: JSON.stringify({
            input: styled ? { ssml: englishSsml(text) } : { text },
            // The language is the voice name's first part: en-IN for en-IN-Wavenet-A.
            voice: { languageCode: voice.slice(0, 5), name: voice },
            audioConfig: {
              audioEncoding: 'LINEAR16',
              sampleRateHertz: SAMPLE_RATE,
              ...(styled ? { speakingRate: styled.speakingRate, pitch: styled.pitch } : {}),
            },
          }),
          signal,
        });
      } catch {
        throw new Error(signal?.aborted ? 'timeout' : 'network_error');
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        throw new Error(`http_${res.status}`);
      }
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        throw new Error(signal?.aborted ? 'timeout' : 'bad_response');
      }
      const parsed = answerSchema.safeParse(body);
      if (!parsed.success) throw new Error('bad_response');
      const wav = new Uint8Array(Buffer.from(parsed.data.audioContent, 'base64'));
      readWav(wav); // throws unless it is 8 kHz, 16-bit, mono PCM
      return wav;
    },
  };
}
