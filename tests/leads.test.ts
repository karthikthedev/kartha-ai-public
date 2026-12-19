import { describe, expect, it } from 'vitest';
import { accumulate, mergeLead, type LeadFields } from '../src/server/ai/tools.ts';

const base: LeadFields = {
  customer_name: 'Priya Raman',
  phone: '+919876543210',
  email: null,
  service: 'Teeth cleaning',
  preferred_time: 'Saturday morning',
  notes: 'Wants a teeth cleaning on Saturday morning.',
  request_type: 'appointment',
  urgency: 'normal',
};

describe('merging a follow-up into an existing lead', () => {
  it('saves a first enquiry as given', () => {
    expect(mergeLead(null, base)).toEqual(base);
  });

  it('keeps the original enquiry when a handover re-saves it as a callback (the live-test regression)', () => {
    const merged = mergeLead(base, {
      customer_name: 'Priya',
      phone: '+919876543210',
      email: null,
      service: 'Teeth cleaning; urgent toothache',
      preferred_time: 'Callback as soon as possible',
      request_type: 'callback',
      urgency: 'high',
      notes: 'Has a bad toothache and wants a call back.',
    });
    expect(merged).toEqual({
      customer_name: 'Priya Raman',
      phone: '+919876543210',
      email: null,
      service: 'Teeth cleaning; urgent toothache',
      preferred_time: 'Saturday morning; Callback as soon as possible',
      notes: 'Wants a teeth cleaning on Saturday morning. Has a bad toothache and wants a call back.',
      request_type: 'appointment',
      urgency: 'high',
    });
  });

  it('treats null as "nothing new" and keeps every field', () => {
    expect(mergeLead(base, { ...base, email: null, service: null, preferred_time: null, notes: null, request_type: 'other', urgency: 'low' })).toEqual(base);
  });

  it('keeps earlier contact details in the notes when they change', () => {
    const merged = mergeLead({ ...base, email: 'priya@example.com' }, { ...base, customer_name: 'Divya Raman', phone: '+919123456789', email: 'divya@example.com', notes: null });
    expect(merged).toMatchObject({ customer_name: 'Divya Raman', phone: '+919123456789', email: 'divya@example.com' });
    expect(merged.notes).toBe(
      'Wants a teeth cleaning on Saturday morning. Earlier name given: Priya Raman. Earlier phone: +919876543210. Earlier email: priya@example.com.',
    );
  });

  it('takes a fuller name, but never a shortened one', () => {
    expect(mergeLead({ ...base, customer_name: 'Om' }, { ...base, customer_name: 'Om Prakash' }).customer_name).toBe('Om Prakash');
    expect(mergeLead(base, { ...base, customer_name: 'priya' }).customer_name).toBe('Priya Raman');
  });

  it('compares names by whole words, so a different short name is a change, not a fuller form', () => {
    const merged = mergeLead({ ...base, customer_name: 'Om', notes: null }, { ...base, customer_name: 'Tom', notes: null });
    expect(merged.customer_name).toBe('Tom');
    expect(merged.notes).toBe('Earlier name given: Om.');
  });

  it('only ever raises the request type and urgency', () => {
    const info: LeadFields = { ...base, request_type: 'information', urgency: 'low' };
    expect(mergeLead(info, { ...info, request_type: 'quote', urgency: 'urgent' })).toMatchObject({ request_type: 'quote', urgency: 'urgent' });
    expect(mergeLead(base, { ...base, request_type: 'callback', urgency: 'low' })).toMatchObject({ request_type: 'appointment', urgency: 'normal' });
  });
});

describe('accumulating text', () => {
  it('skips repeats (ignoring case and trailing punctuation) and appends new parts', () => {
    expect(accumulate('Teeth cleaning', ['teeth cleaning.', 'Whitening'], 200)).toBe('Teeth cleaning; Whitening');
  });

  it('lets a fuller restatement replace the parts it covers', () => {
    expect(accumulate('Cleaning; Whitening', ['Cleaning and whitening package'], 200)).toBe('Cleaning and whitening package');
  });

  it('keeps the original and the newest part when the field is full', () => {
    const merged = accumulate('Original request', ['x'.repeat(90), 'y'.repeat(90), 'Newest request'], 200);
    expect(merged).toBe(`Original request; ${'y'.repeat(90)}; Newest request`);
    expect(merged!.length).toBeLessThanOrEqual(200);
  });

  it('writes notes as sentences', () => {
    expect(accumulate('Wants a callback', ['Prefers evenings'], 1000, 'sentences')).toBe('Wants a callback. Prefers evenings.');
  });

  it('returns null when there is nothing to keep', () => {
    expect(accumulate(null, [null, '  '], 200)).toBeNull();
  });
});
