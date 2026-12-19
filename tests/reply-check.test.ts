import { describe, expect, it } from 'vitest';
import { hasVisibleSelfCorrection, replaceReplyText } from '../src/server/ai/reply-check.ts';

describe('self-correction check', () => {
  it.each([
    // The reply Claude Haiku 5.5 actually gave in the live test.
    "Yes, we're open on Saturdays from 10 am to 8 pm. It's currently 10:47 pm on Saturday, so we're closed for today and will open again tomorrow... actually, Sunday is our closed day, so we'll reopen on Monday at 10 am.",
    'We open at 9 am — wait, 10 am on weekdays.',
    'The consultation is ₹500, sorry, I meant ₹1,200.',
    'Correction: we close at 7 pm on Saturdays.',
    "We're open on Sunday, actually no, we're closed on Sundays.",
    "My mistake, we're closed today.",
    'Wait, I need to check that. We open at 10 am.',
    'Let me correct that: the cleaning costs ₹1,200.',
    'Galti ho gayi, Sunday ko clinic band rehta hai.',
  ])('flags: %s', (reply) => {
    expect(hasVisibleSelfCorrection(reply)).toBe(true);
  });

  it.each([
    "Actually, yes: we're open until 8 pm today.",
    "Actually, no — we're closed on Sundays.",
    "You won't have to wait.",
    'We open at 10 am... see you then!',
    'Sorry to hear that, Priya. The team will call you.',
    "Oh no, I'm sorry you're in pain. I've asked the team to call you.",
    'No problem — the team will call you to confirm.',
    'Is that correct? Please confirm your number.',
    'Sorry, no, we do not offer dental implants.',
    'Haan, hum Saturday ko 10 se 8 baje tak khule hain.',
  ])('leaves alone: %s', (reply) => {
    expect(hasVisibleSelfCorrection(reply)).toBe(false);
  });
});

describe('replacing the reply text', () => {
  const thinking = { type: 'thinking', thinking: '', signature: 'sig' };

  it('keeps every other block in place, so the thinking block stays valid for replay', () => {
    expect(replaceReplyText([thinking, { type: 'text', text: 'draft' }], 'final')).toEqual([thinking, { type: 'text', text: 'final' }]);
  });

  it('collapses several text blocks into one at the first one', () => {
    const content = [thinking, { type: 'text', text: 'a' }, { type: 'fallback' }, { type: 'text', text: 'b' }];
    expect(replaceReplyText(content, 'final')).toEqual([thinking, { type: 'text', text: 'final' }, { type: 'fallback' }]);
  });

  it('adds the text when there was none', () => {
    expect(replaceReplyText([thinking], 'final')).toEqual([thinking, { type: 'text', text: 'final' }]);
  });
});
