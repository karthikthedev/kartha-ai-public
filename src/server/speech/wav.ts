/**
 * WAV files in the one format the phone menu uses: 8 kHz, 16-bit, mono PCM, which is what Exotel
 * documents for the audio it plays. Google returns LINEAR16 audio with a WAV header; readWav() checks
 * that header and joinWav() plays several sentences as one file, so a prompt can be built from
 * sentences that are spoken (and kept) one at a time.
 */

export const SAMPLE_RATE = 8000;
/** Silence between two joined sentences, so they don't run into each other (Kannada and Hindi prompts). */
const GAP_SECONDS = 0.15;

/**
 * The samples of a WAV file (16-bit little-endian). Throws a short reason code, never the content,
 * when the file is not 8 kHz, 16-bit, mono PCM.
 */
export function readWav(file: Uint8Array): Uint8Array {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const tag = (at: number) => String.fromCharCode(file[at], file[at + 1], file[at + 2], file[at + 3]);
  if (file.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('not_wav');
  let pcm = false;
  for (let at = 12; at + 8 <= file.length; ) {
    const id = tag(at);
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (id === 'fmt ') {
      if (size < 16 || body + 16 > file.length) throw new Error('bad_wav');
      const [code, channels, rate, bits] = [view.getUint16(body, true), view.getUint16(body + 2, true), view.getUint32(body + 4, true), view.getUint16(body + 14, true)];
      if (code !== 1 || channels !== 1 || rate !== SAMPLE_RATE || bits !== 16) throw new Error('wrong_wav_format');
      pcm = true;
    } else if (id === 'data') {
      if (!pcm) throw new Error('bad_wav');
      // A streaming encoder may leave the size at 0 or past the end: then the samples run to the end.
      let end = size === 0 || body + size > file.length ? file.length : body + size;
      end -= (end - body) % 2;
      return file.subarray(body, end);
    }
    at = body + size + (size % 2);
  }
  throw new Error('bad_wav');
}

/** A WAV file holding `samples` (16-bit little-endian, 8 kHz, mono). */
export function writeWav(samples: Uint8Array): Uint8Array {
  const out = new Uint8Array(44 + samples.length);
  const view = new DataView(out.buffer);
  const tag = (at: number, text: string) => [...text].forEach((c, i) => (out[at + i] = c.charCodeAt(0)));
  tag(0, 'RIFF');
  view.setUint32(4, 36 + samples.length, true);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true); // bytes per second
  view.setUint16(32, 2, true); // bytes per sample
  view.setUint16(34, 16, true);
  tag(36, 'data');
  view.setUint32(40, samples.length, true);
  out.set(samples, 44);
  return out;
}

/** One WAV file that plays each file in turn, with a short silence (`gapSeconds`) between them. */
export function joinWav(files: Uint8Array[], gapSeconds = GAP_SECONDS): Uint8Array {
  const gap = new Uint8Array(Math.round(gapSeconds * SAMPLE_RATE) * 2);
  const parts = files.flatMap((file, i) => (i ? [gap, readWav(file)] : [readWav(file)]));
  const samples = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    samples.set(part, at);
    at += part.length;
  }
  return writeWav(samples);
}
