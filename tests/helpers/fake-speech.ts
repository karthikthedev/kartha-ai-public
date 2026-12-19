/**
 * A scripted stand-in for Google Cloud Text-to-Speech, plugged in as the network behind the real
 * adapter (src/server/speech/google.ts), like fake-notify.ts does for Resend and Exotel. It records each
 * request and answers with a real 8 kHz WAV file whose samples spell out the voice and the words, so a
 * test can read back exactly what a caller would hear, in which voice (heardIn). Failures and slow
 * answers are queued on demand. Nothing reaches Google and nothing is paid for.
 */
import { DEFAULT_ENGLISH_SPEECH, DEFAULT_GOOGLE_TTS_NAME_VOICE, DEFAULT_GOOGLE_TTS_VOICES, type VoiceConfig } from '../../src/server/config.ts';
import { GOOGLE_TTS_URL } from '../../src/server/speech/google.ts';
import { readWav, writeWav } from '../../src/server/speech/wav.ts';

export type SpeechRequest = {
  url: string;
  headers: Headers;
  body: {
    input: { text?: string; ssml?: string };
    voice: { languageCode: string; name: string };
    audioConfig: { audioEncoding: string; sampleRateHertz: number; speakingRate?: number; pitch?: number };
  };
};

const urlOf = (input: Parameters<typeof fetch>[0]) => (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);

/** The words in a request: its text, or its SSML without the tags and with the escapes undone. */
export function wordsOf(input: SpeechRequest['body']['input']): string {
  if (input.text !== undefined) return input.text;
  const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  return (input.ssml ?? '').replace(/<[^>]+>/g, '').replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => entities[name]);
}

/** A WAV file whose samples are the bytes of "\u0001voice|text\u0002" (padded to whole samples). */
export function fakeAudio(voice: string, text: string): Uint8Array {
  const bytes = new TextEncoder().encode(`\u0001${voice}|${text}\u0002`);
  const samples = new Uint8Array(bytes.length + (bytes.length % 2));
  samples.set(bytes);
  return writeWav(samples);
}

/** What a fake WAV file says (one made by fakeAudio, or several joined): each sentence and its voice. */
export function heardIn(wav: Uint8Array): { voice: string; text: string }[] {
  const text = new TextDecoder().decode(readWav(wav));
  return [...text.matchAll(/\u0001([^|\u0002]+)\|([^\u0002]*)\u0002/g)].map((m) => ({ voice: m[1], text: m[2] }));
}

export class FakeGoogleTts {
  readonly requests: SpeechRequest[] = [];
  private queued: (Response | 'hang')[] = [];
  private down = false;

  /** Makes the next request fail (by default as Google does when the API is disabled or billing is off). */
  failNext(response = new Response(JSON.stringify({ error: { code: 403, message: 'Cloud Text-to-Speech API has not been used in project 0 before or it is disabled.', status: 'PERMISSION_DENIED' } }), { status: 403 })): this {
    this.queued.push(response);
    return this;
  }

  /** Makes the next request never answer, until the adapter gives up (its timeout). */
  hangNext(): this {
    this.queued.push('hang');
    return this;
  }

  /** Makes every request fail until restore(): Google is down. */
  failAll(): this {
    this.down = true;
    return this;
  }

  restore(): this {
    this.down = false;
    this.queued = [];
    return this;
  }

  /** The sentences sent so far, as "voice: text". */
  get sentences(): string[] {
    return this.requests.map((r) => `${r.body.voice.name}: ${wordsOf(r.body.input)}`);
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = urlOf(input);
    if (url !== GOOGLE_TTS_URL) throw new Error(`Unexpected request to ${url}`);
    const body = JSON.parse(String(init?.body));
    this.requests.push({ url, headers: new Headers(init?.headers), body });
    if (this.down) return new Response(JSON.stringify({ error: { code: 503, message: 'The service is currently unavailable.', status: 'UNAVAILABLE' } }), { status: 503 });
    const next = this.queued.shift();
    if (next === 'hang') {
      return new Promise<Response>((_, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) reject(signal.reason);
        signal?.addEventListener('abort', () => reject(signal.reason));
      });
    }
    if (next) return next;
    return Response.json({ audioContent: Buffer.from(fakeAudio(body.voice.name, wordsOf(body.input))).toString('base64') });
  };
}

/** Google's voices configured, with an obviously fake key. */
export const TEST_VOICE_CONFIG: VoiceConfig = {
  provider: 'google',
  apiKey: 'tts-test',
  voices: DEFAULT_GOOGLE_TTS_VOICES,
  nameVoice: DEFAULT_GOOGLE_TTS_NAME_VOICE,
  english: { ...DEFAULT_ENGLISH_SPEECH },
  publicUrl: 'https://kartha.test',
};
