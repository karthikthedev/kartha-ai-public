import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Doctor } from '../src/server/booking/book.ts';
import { slotSpokenIn, spokenDayIn } from '../src/server/booking/format.ts';
import {
  bookedPrompt,
  doctorMenuPrompt,
  fullPrompt,
  limitPrompt,
  noMorePrompt,
  offerPrompt,
  promptText,
  retrySentence,
  speechFailedEnglish,
  speechFailedPrompt,
  welcomePrompt,
  type Prompt,
} from '../src/server/booking/prompts.ts';
import { ENGLISH_PAUSE_SECONDS, forgetOldVoiceAudio, speak, speechSegments, VOICE_AUDIO_KEEP_DAYS } from '../src/server/booking/voice.ts';
import { createGoogleSpeech, englishSsml, GOOGLE_TTS_URL, takesStyle } from '../src/server/speech/google.ts';
import { joinWav, readWav, writeWav } from '../src/server/speech/wav.ts';
import { createTestApp, type TestApp } from './helpers/app.ts';
import { createClinic, ist, signInAsAdmin, signInAsOwnerOf } from './helpers/booking.ts';
import { fakeAudio, FakeGoogleTts, heardIn } from './helpers/fake-speech.ts';

/**
 * The phone keypad menu's voices, piece by piece: the words for dates, times and keys, every prompt in
 * all three languages, how a prompt is split between voices, the WAV files, the request to Google (English
 * as SSML at its own speed and pitch), and the audio kept in voice_audio. Whole calls are in exotel.test.ts.
 */
const TZ = 'Asia/Kolkata';
const THURSDAY = '2026-10-15';
const doctor = (menuKey: number, name: string, specialty: string | null = null): Doctor => ({ id: `d${menuKey}`, name, specialty, menuKey, slotMinutes: 15, active: true });
const slot = (date: string, token: number, from: string, to: string) => ({ date, token, startsAt: ist(`${date} ${from}`), endsAt: ist(`${date} ${to}`) });

describe('dates and times in Kannada and Hindi', () => {
  it('names today, tomorrow and later days with the weekday and date', () => {
    expect(spokenDayIn('kn', THURSDAY, THURSDAY)).toBe('ಇಂದು, ಗುರುವಾರ, ಅಕ್ಟೋಬರ್ 15');
    expect(spokenDayIn('kn', '2026-10-16', THURSDAY)).toBe('ನಾಳೆ, ಶುಕ್ರವಾರ, ಅಕ್ಟೋಬರ್ 16');
    expect(spokenDayIn('kn', '2026-10-18', THURSDAY)).toBe('ಭಾನುವಾರ, ಅಕ್ಟೋಬರ್ 18');
    expect(spokenDayIn('hi', THURSDAY, THURSDAY)).toBe('आज, गुरुवार, 15 अक्टूबर');
    expect(spokenDayIn('hi', '2026-10-16', THURSDAY)).toBe('कल, शुक्रवार, 16 अक्टूबर');
    expect(spokenDayIn('hi', '2026-11-02', THURSDAY)).toBe('सोमवार, 2 नवंबर');
    // Across a month and a year end.
    expect(spokenDayIn('kn', '2027-01-01', '2026-12-31')).toBe('ನಾಳೆ, ಶುಕ್ರವಾರ, ಜನವರಿ 1');
  });

  it('says times with the part of the day, whole hours without minutes, and the part again only when it changes', () => {
    const kn = (from: string, to: string) => slotSpokenIn('kn', ist(`${THURSDAY} ${from}`), ist(`${THURSDAY} ${to}`), TZ);
    const hi = (from: string, to: string) => slotSpokenIn('hi', ist(`${THURSDAY} ${from}`), ist(`${THURSDAY} ${to}`), TZ);
    expect(kn('10:00', '10:15')).toBe('ಬೆಳಿಗ್ಗೆ 10 ಗಂಟೆಯಿಂದ 10 ಗಂಟೆ 15 ನಿಮಿಷದವರೆಗೆ');
    expect(kn('11:45', '12:00')).toBe('ಬೆಳಿಗ್ಗೆ 11 ಗಂಟೆ 45 ನಿಮಿಷದಿಂದ ಮಧ್ಯಾಹ್ನ 12 ಗಂಟೆಯವರೆಗೆ');
    expect(kn('13:00', '13:15')).toBe('ಮಧ್ಯಾಹ್ನ 1 ಗಂಟೆಯಿಂದ 1 ಗಂಟೆ 15 ನಿಮಿಷದವರೆಗೆ');
    expect(kn('18:30', '18:45')).toBe('ಸಂಜೆ 6 ಗಂಟೆ 30 ನಿಮಿಷದಿಂದ 6 ಗಂಟೆ 45 ನಿಮಿಷದವರೆಗೆ');
    expect(kn('19:45', '20:00')).toBe('ಸಂಜೆ 7 ಗಂಟೆ 45 ನಿಮಿಷದಿಂದ ರಾತ್ರಿ 8 ಗಂಟೆಯವರೆಗೆ');
    expect(kn('23:45', '23:55')).toBe('ರಾತ್ರಿ 11 ಗಂಟೆ 45 ನಿಮಿಷದಿಂದ 11 ಗಂಟೆ 55 ನಿಮಿಷದವರೆಗೆ');
    expect(hi('10:00', '10:15')).toBe('सुबह 10 बजे से 10 बजकर 15 मिनट तक');
    expect(hi('11:45', '12:00')).toBe('सुबह 11 बजकर 45 मिनट से दोपहर 12 बजे तक');
    expect(hi('15:50', '16:05')).toBe('दोपहर 3 बजकर 50 मिनट से शाम 4 बजकर 5 मिनट तक');
    expect(hi('18:30', '18:45')).toBe('शाम 6 बजकर 30 मिनट से 6 बजकर 45 मिनट तक');
    expect(hi('19:45', '20:00')).toBe('शाम 7 बजकर 45 मिनट से रात 8 बजे तक');
    expect(hi('00:00', '00:15')).toBe('रात 12 बजे से 12 बजकर 15 मिनट तक');
  });
});

describe('the prompts', () => {
  const doctors = [doctor(1, 'Dr. Ananya Rao', 'General Medicine'), doctor(2, 'Dr Rahul Mehta'), doctor(3, 'Priya Shetty', 'ENT')];
  const evening = slot(THURSDAY, 18, '18:15', '18:30');
  const tomorrowMorning = slot('2026-10-16', 1, '10:00', '10:15');

  const ONE = { changeDoctor: false };
  const SEVERAL = { changeDoctor: true };

  it('says every English prompt word for word, naming the doctor in each offer and read-back', () => {
    // Exotel's text-to-speech reads these same texts when Google's English voice can't.
    expect(promptText(welcomePrompt('Kartha Demo Clinic', ['en']))).toBe('Welcome to Kartha Demo Clinic.');
    expect(promptText(doctorMenuPrompt(doctors, 'en'))).toBe(
      'Please choose your doctor. For Doctor Ananya Rao, General Medicine, press 1. For Doctor Rahul Mehta, press 2. For Priya Shetty, ENT, press 3. To talk to the reception, press 9.',
    );
    // The offer names the doctor as the doctor menu did, so the caller knows whose token 1 books.
    expect(promptText(offerPrompt(evening, THURSDAY, TZ, 'en', doctors[0], ONE))).toBe(
      'For Doctor Ananya Rao, General Medicine, the next available token is number 18, today, Thursday 15 October, from 6:15 to 6:30 PM. Press 1 to book this token. Press 2 for the next token. Press 9 to talk to the reception.',
    );
    // With another doctor to choose, key 3 changes the doctor before anything is booked.
    expect(promptText(offerPrompt(evening, THURSDAY, TZ, 'en', doctors[0], SEVERAL))).toBe(
      'For Doctor Ananya Rao, General Medicine, the next available token is number 18, today, Thursday 15 October, from 6:15 to 6:30 PM. Press 1 to book this token. Press 2 for the next token. Press 3 to choose a different doctor. Press 9 to talk to the reception.',
    );
    expect(promptText(offerPrompt(tomorrowMorning, THURSDAY, TZ, 'en', doctors[1], ONE))).toMatch(/^For Doctor Rahul Mehta, the next available token is number 1, tomorrow, Friday 16 October, from 10:00 to 10:15 AM\./);
    const booked = (sms: boolean, doctor = doctors[0]) => promptText(bookedPrompt(evening, THURSDAY, TZ, sms, 'en', doctor));
    expect(booked(false)).toBe(
      'Your token with Doctor Ananya Rao, General Medicine, is booked. Token number 18, today, Thursday 15 October, from 6:15 to 6:30 PM. Once again, your token number is 18. Thank you for calling.',
    );
    expect(booked(false, doctors[1])).toMatch(/^Your token with Doctor Rahul Mehta is booked\. Token number 18,/);
    // Only when the booking's doctor can't be read: the token is still read back, naming no one.
    expect(promptText(bookedPrompt(evening, THURSDAY, TZ, false, 'en', undefined))).toMatch(/^Your token is booked\. Token number 18,/);
    expect(booked(true)).toContain('PM. We will send these details to your phone by SMS. Once again,');
    // SMS is the only message Kartha sends: the read-back never promises WhatsApp.
    expect(booked(true)).not.toMatch(/whatsapp/i);
    expect(promptText(fullPrompt('en', ONE, doctors[1]))).toBe('Sorry, there are no free tokens with Doctor Rahul Mehta right now. Press 9 to talk to the reception.');
    expect(promptText(fullPrompt('en', SEVERAL, doctors[0]))).toBe(
      'Sorry, there are no free tokens with Doctor Ananya Rao, General Medicine, right now. Press 3 to choose a different doctor. Press 9 to talk to the reception.',
    );
    expect(promptText(fullPrompt('en', ONE))).toBe('Sorry, there are no free tokens with this doctor right now. Press 9 to talk to the reception.');
    expect(promptText(noMorePrompt('en', ONE))).toBe('There are no more free tokens after that one. Press 1 to hear the first free token again. Press 9 to talk to the reception.');
    expect(promptText(noMorePrompt('en', SEVERAL))).toBe(
      'There are no more free tokens after that one. Press 1 to hear the first free token again. Press 3 to choose a different doctor. Press 9 to talk to the reception.',
    );
    expect(promptText(limitPrompt('en'))).toBe('This phone number already has the most bookings allowed for that day. Please hold while we connect you to the reception.');
  });

  it('offers the three languages, each in its own language, in the order of the keys', () => {
    expect(welcomePrompt('Harbour Clinic', ['en', 'kn', 'hi']).parts).toEqual(['Welcome to Harbour Clinic.', 'For English, press 1.', 'ಕನ್ನಡಕ್ಕಾಗಿ ಎರಡನ್ನು ಒತ್ತಿರಿ.', 'हिंदी के लिए तीन दबाएँ।']);
  });

  it('has a Kannada version of every prompt', () => {
    expect(doctorMenuPrompt(doctors, 'kn').parts).toEqual([
      'ದಯವಿಟ್ಟು ನಿಮ್ಮ ವೈದ್ಯರನ್ನು ಆಯ್ಕೆ ಮಾಡಿ.',
      'Doctor Ananya Rao, General Medicine.',
      'ಇವರಿಗಾಗಿ ಒಂದನ್ನು ಒತ್ತಿರಿ.',
      'Doctor Rahul Mehta.',
      'ಇವರಿಗಾಗಿ ಎರಡನ್ನು ಒತ್ತಿರಿ.',
      'Priya Shetty, ENT.',
      'ಇವರಿಗಾಗಿ ಮೂರನ್ನು ಒತ್ತಿರಿ.',
      'ರಿಸೆಪ್ಷನ್ ಜೊತೆ ಮಾತನಾಡಲು ಒಂಬತ್ತನ್ನು ಒತ್ತಿರಿ.',
    ]);
    expect(offerPrompt(tomorrowMorning, THURSDAY, TZ, 'kn', doctors[0], ONE).parts).toEqual([
      'Doctor Ananya Rao, General Medicine.',
      'ಮುಂದಿನ ಲಭ್ಯವಿರುವ ಟೋಕನ್ ಸಂಖ್ಯೆ 1.',
      'ನಾಳೆ, ಶುಕ್ರವಾರ, ಅಕ್ಟೋಬರ್ 16, ಬೆಳಿಗ್ಗೆ 10 ಗಂಟೆಯಿಂದ 10 ಗಂಟೆ 15 ನಿಮಿಷದವರೆಗೆ.',
      'ಈ ಟೋಕನ್ ಬುಕ್ ಮಾಡಲು ಒಂದನ್ನು ಒತ್ತಿರಿ.',
      'ಮುಂದಿನ ಟೋಕನ್‌ಗಾಗಿ ಎರಡನ್ನು ಒತ್ತಿರಿ.',
      'ರಿಸೆಪ್ಷನ್ ಜೊತೆ ಮಾತನಾಡಲು ಒಂಬತ್ತನ್ನು ಒತ್ತಿರಿ.',
    ]);
    // Key 3 to change the doctor (new wording: needs the native speaker's check, DESIGN_SYSTEM §8).
    expect(offerPrompt(tomorrowMorning, THURSDAY, TZ, 'kn', doctors[0], SEVERAL).parts.slice(-2)).toEqual([
      'ಬೇರೆ ವೈದ್ಯರನ್ನು ಆಯ್ಕೆ ಮಾಡಲು ಮೂರನ್ನು ಒತ್ತಿರಿ.',
      'ರಿಸೆಪ್ಷನ್ ಜೊತೆ ಮಾತನಾಡಲು ಒಂಬತ್ತನ್ನು ಒತ್ತಿರಿ.',
    ]);
    const message = (sms: boolean) => bookedPrompt(evening, THURSDAY, TZ, sms, 'kn', doctors[0]).parts.find((p) => p.includes('ಕಳುಹಿಸುತ್ತೇವೆ'));
    expect(bookedPrompt(evening, THURSDAY, TZ, false, 'kn', doctors[1]).parts).toEqual([
      'Doctor Rahul Mehta.',
      'ನಿಮ್ಮ ಟೋಕನ್ ಬುಕ್ ಆಗಿದೆ.',
      'ಟೋಕನ್ ಸಂಖ್ಯೆ 18.',
      'ಇಂದು, ಗುರುವಾರ, ಅಕ್ಟೋಬರ್ 15, ಸಂಜೆ 6 ಗಂಟೆ 15 ನಿಮಿಷದಿಂದ 6 ಗಂಟೆ 30 ನಿಮಿಷದವರೆಗೆ.',
      'ಮತ್ತೊಮ್ಮೆ, ನಿಮ್ಮ ಟೋಕನ್ ಸಂಖ್ಯೆ 18.',
      'ಕರೆ ಮಾಡಿದ್ದಕ್ಕಾಗಿ ಧನ್ಯವಾದಗಳು.',
    ]);
    expect(message(true)).toBe('ಈ ವಿವರಗಳನ್ನು ನಿಮ್ಮ ಫೋನ್‌ಗೆ ಎಸ್‌ಎಂಎಸ್ ಮೂಲಕ ಕಳುಹಿಸುತ್ತೇವೆ.');
    expect(bookedPrompt(evening, THURSDAY, TZ, true, 'kn', doctors[0]).parts.join(' ')).not.toContain('ವಾಟ್ಸಾಪ್');
    expect(fullPrompt('kn', ONE).parts).toEqual(['ಕ್ಷಮಿಸಿ, ಈ ವೈದ್ಯರ ಬಳಿ ಈಗ ಯಾವುದೇ ಟೋಕನ್ ಲಭ್ಯವಿಲ್ಲ.', 'ರಿಸೆಪ್ಷನ್ ಜೊತೆ ಮಾತನಾಡಲು ಒಂಬತ್ತನ್ನು ಒತ್ತಿರಿ.']);
    expect(fullPrompt('kn', SEVERAL, doctors[2]).parts).toEqual([
      'Priya Shetty, ENT.',
      'ಕ್ಷಮಿಸಿ, ಈ ವೈದ್ಯರ ಬಳಿ ಈಗ ಯಾವುದೇ ಟೋಕನ್ ಲಭ್ಯವಿಲ್ಲ.',
      'ಬೇರೆ ವೈದ್ಯರನ್ನು ಆಯ್ಕೆ ಮಾಡಲು ಮೂರನ್ನು ಒತ್ತಿರಿ.',
      'ರಿಸೆಪ್ಷನ್ ಜೊತೆ ಮಾತನಾಡಲು ಒಂಬತ್ತನ್ನು ಒತ್ತಿರಿ.',
    ]);
    expect(noMorePrompt('kn', ONE).parts).toEqual(['ಅದರ ನಂತರ ಬೇರೆ ಯಾವುದೇ ಟೋಕನ್ ಲಭ್ಯವಿಲ್ಲ.', 'ಮೊದಲ ಲಭ್ಯ ಟೋಕನ್ ಅನ್ನು ಮತ್ತೆ ಕೇಳಲು ಒಂದನ್ನು ಒತ್ತಿರಿ.', 'ರಿಸೆಪ್ಷನ್ ಜೊತೆ ಮಾತನಾಡಲು ಒಂಬತ್ತನ್ನು ಒತ್ತಿರಿ.']);
    expect(limitPrompt('kn').parts).toEqual(['ಈ ಫೋನ್ ಸಂಖ್ಯೆಗೆ ಆ ದಿನಕ್ಕೆ ಅನುಮತಿಸಲಾದ ಗರಿಷ್ಠ ಬುಕಿಂಗ್‌ಗಳು ಈಗಾಗಲೇ ಆಗಿವೆ.', 'ದಯವಿಟ್ಟು ಲೈನ್‌ನಲ್ಲಿರಿ, ನಿಮ್ಮನ್ನು ರಿಸೆಪ್ಷನ್‌ಗೆ ಸಂಪರ್ಕಿಸುತ್ತಿದ್ದೇವೆ.']);
    expect(speechFailedPrompt('kn').parts).toEqual(['ಕ್ಷಮಿಸಿ, ತಾಂತ್ರಿಕ ತೊಂದರೆಯಿಂದ ಈಗ ಮುಂದುವರಿಸಲು ಸಾಧ್ಯವಾಗುತ್ತಿಲ್ಲ.', 'ದಯವಿಟ್ಟು ಲೈನ್‌ನಲ್ಲಿರಿ, ನಿಮ್ಮನ್ನು ರಿಸೆಪ್ಷನ್‌ಗೆ ಸಂಪರ್ಕಿಸುತ್ತಿದ್ದೇವೆ.']);
  });

  it('has a Hindi version of every prompt', () => {
    expect(doctorMenuPrompt(doctors, 'hi').parts).toEqual([
      'कृपया अपने डॉक्टर चुनें।',
      'Doctor Ananya Rao, General Medicine.',
      'इनके लिए एक दबाएँ।',
      'Doctor Rahul Mehta.',
      'इनके लिए दो दबाएँ।',
      'Priya Shetty, ENT.',
      'इनके लिए तीन दबाएँ।',
      'रिसेप्शन से बात करने के लिए नौ दबाएँ।',
    ]);
    expect(offerPrompt(evening, THURSDAY, TZ, 'hi', doctors[0], SEVERAL).parts).toEqual([
      'Doctor Ananya Rao, General Medicine.',
      'अगला उपलब्ध टोकन नंबर 18 है।',
      'आज, गुरुवार, 15 अक्टूबर, शाम 6 बजकर 15 मिनट से 6 बजकर 30 मिनट तक।',
      'यह टोकन बुक करने के लिए एक दबाएँ।',
      'अगले टोकन के लिए दो दबाएँ।',
      // Key 3 to change the doctor (new wording: needs the native speaker's check, DESIGN_SYSTEM §8).
      'दूसरा डॉक्टर चुनने के लिए तीन दबाएँ।',
      'रिसेप्शन से बात करने के लिए नौ दबाएँ।',
    ]);
    const message = (sms: boolean) => bookedPrompt(evening, THURSDAY, TZ, sms, 'hi', doctors[0]).parts.find((p) => p.includes('भेजेंगे'));
    expect(bookedPrompt(evening, THURSDAY, TZ, false, 'hi', doctors[0]).parts).toEqual([
      'Doctor Ananya Rao, General Medicine.',
      'आपका टोकन बुक हो गया है।',
      'टोकन नंबर 18।',
      'आज, गुरुवार, 15 अक्टूबर, शाम 6 बजकर 15 मिनट से 6 बजकर 30 मिनट तक।',
      'फिर से, आपका टोकन नंबर 18 है।',
      'कॉल करने के लिए धन्यवाद।',
    ]);
    expect(message(true)).toBe('ये जानकारी हम आपके फ़ोन पर एसएमएस से भेजेंगे।');
    expect(bookedPrompt(evening, THURSDAY, TZ, true, 'hi', doctors[0]).parts.join(' ')).not.toContain('व्हाट्सऐप');
    expect(fullPrompt('hi', ONE).parts).toEqual(['माफ़ कीजिए, इस डॉक्टर के पास अभी कोई टोकन उपलब्ध नहीं है।', 'रिसेप्शन से बात करने के लिए नौ दबाएँ।']);
    expect(fullPrompt('hi', ONE, doctors[1]).parts).toEqual(['Doctor Rahul Mehta.', 'माफ़ कीजिए, इस डॉक्टर के पास अभी कोई टोकन उपलब्ध नहीं है।', 'रिसेप्शन से बात करने के लिए नौ दबाएँ।']);
    expect(noMorePrompt('hi', ONE).parts).toEqual(['उसके बाद कोई और टोकन उपलब्ध नहीं है।', 'पहला उपलब्ध टोकन फिर से सुनने के लिए एक दबाएँ।', 'रिसेप्शन से बात करने के लिए नौ दबाएँ।']);
    expect(noMorePrompt('hi', SEVERAL).parts.slice(-2)).toEqual(['दूसरा डॉक्टर चुनने के लिए तीन दबाएँ।', 'रिसेप्शन से बात करने के लिए नौ दबाएँ।']);
    expect(limitPrompt('hi').parts).toEqual(['इस फ़ोन नंबर पर उस दिन की अधिकतम बुकिंग पहले ही हो चुकी हैं।', 'कृपया लाइन पर बने रहें, हम आपको रिसेप्शन से जोड़ रहे हैं।']);
    expect(speechFailedPrompt('hi').parts).toEqual(['माफ़ कीजिए, तकनीकी समस्या के कारण हम अभी आगे नहीं बढ़ पा रहे हैं।', 'कृपया लाइन पर बने रहें, हम आपको रिसेप्शन से जोड़ रहे हैं।']);
  });

  it('says every doctor key from 1 to 8 as a word, and names the language when it has to fall back to English', () => {
    const many = Array.from({ length: 8 }, (_, i) => doctor(i + 1, `Dr. ${String.fromCharCode(65 + i)}`));
    expect(doctorMenuPrompt(many, 'kn').parts.filter((p) => p.startsWith('ಇವರಿಗಾಗಿ'))).toEqual(
      ['ಒಂದನ್ನು', 'ಎರಡನ್ನು', 'ಮೂರನ್ನು', 'ನಾಲ್ಕನ್ನು', 'ಐದನ್ನು', 'ಆರನ್ನು', 'ಏಳನ್ನು', 'ಎಂಟನ್ನು'].map((w) => `ಇವರಿಗಾಗಿ ${w} ಒತ್ತಿರಿ.`),
    );
    expect(doctorMenuPrompt(many, 'hi').parts.filter((p) => p.startsWith('इनके'))).toEqual(['एक', 'दो', 'तीन', 'चार', 'पाँच', 'छह', 'सात', 'आठ'].map((w) => `इनके लिए ${w} दबाएँ।`));
    expect([retrySentence('kn', 'wrong_key'), retrySentence('kn', 'no_key'), retrySentence('hi', 'wrong_key'), retrySentence('hi', 'no_key')]).toEqual([
      'ಕ್ಷಮಿಸಿ, ನೀವು ಒತ್ತಿದ ಸಂಖ್ಯೆ ಸರಿಯಿಲ್ಲ.',
      'ಕ್ಷಮಿಸಿ, ನಿಮ್ಮ ಆಯ್ಕೆ ನಮಗೆ ಸಿಗಲಿಲ್ಲ.',
      'माफ़ कीजिए, आपने जो नंबर दबाया वह सही नहीं है।',
      'माफ़ कीजिए, हमें आपका जवाब नहीं मिला।',
    ]);
    expect(promptText(speechFailedEnglish('kn', 'reception'))).toBe("Sorry, we can't speak Kannada on this call right now. Please hold while we connect you to the reception.");
    expect(promptText(speechFailedEnglish('hi', 'read_back'))).toBe("Sorry, we can't speak Hindi on this call right now.");
  });

  it('says sorry in English too, before a menu heard again after a wrong key or none', () => {
    expect([retrySentence('en', 'wrong_key'), retrySentence('en', 'no_key')]).toEqual(['Sorry, that key is not on the menu.', "Sorry, we didn't get your choice."]);
  });
});

describe('splitting a prompt between voices', () => {
  const segments = (parts: string[], language: 'en' | 'kn' | 'hi' = 'kn') => speechSegments({ parts }, language).map((s) => `${s.language}: ${s.text}`);

  it('speaks each sentence on its own, Latin letters in the English voice and each script in its own', () => {
    expect(segments(['ದಯವಿಟ್ಟು ಆಯ್ಕೆ ಮಾಡಿ.', 'Doctor Ananya Rao, General Medicine.', 'ಇವರಿಗಾಗಿ ಒಂದನ್ನು ಒತ್ತಿರಿ.'])).toEqual([
      'kn: ದಯವಿಟ್ಟು ಆಯ್ಕೆ ಮಾಡಿ.',
      'en: Doctor Ananya Rao, General Medicine.',
      'kn: ಇವರಿಗಾಗಿ ಒಂದನ್ನು ಒತ್ತಿರಿ.',
    ]);
    // A sentence that mixes scripts is split where they change; digits and punctuation stay with the words before them.
    expect(segments(['Welcome to ಶ್ರೀ ಕ್ಲಿನಿಕ್, Jayanagar 4th Block.'], 'en')).toEqual(['en: Welcome to', 'kn: ಶ್ರೀ ಕ್ಲಿನಿಕ್,', 'en: Jayanagar 4th Block.']);
    expect(segments(['हिंदी के लिए तीन दबाएँ।'], 'en')).toEqual(['hi: हिंदी के लिए तीन दबाएँ।']);
    // Joiners inside Kannada words (ZWNJ) stay in the word.
    expect(segments(['ಮುಂದಿನ ಟೋಕನ್‌ಗಾಗಿ ಎರಡನ್ನು ಒತ್ತಿರಿ.'])).toEqual(['kn: ಮುಂದಿನ ಟೋಕನ್‌ಗಾಗಿ ಎರಡನ್ನು ಒತ್ತಿರಿ.']);
    // A sentence with no letters is read in the prompt's language; one with nothing to say is dropped.
    expect(segments(['18.', ' . ', ''], 'hi')).toEqual(['hi: 18.']);
  });
});

describe('WAV files', () => {
  const pcm = (...bytes: number[]) => new Uint8Array(bytes);

  it('reads 8 kHz, 16-bit, mono PCM and joins files with a short silence between them', () => {
    const a = writeWav(pcm(1, 2, 3, 4));
    const b = writeWav(pcm(5, 6));
    expect(readWav(a)).toEqual(pcm(1, 2, 3, 4));
    const joined = joinWav([a, b]);
    const samples = readWav(joined);
    expect(samples.length).toBe(4 + 2400 + 2); // 0.15 s of silence at 8 kHz, 2 bytes a sample
    expect([...samples.slice(0, 4), ...samples.slice(-2)]).toEqual([1, 2, 3, 4, 5, 6]);
    expect(samples.slice(4, -2).every((byte) => byte === 0)).toBe(true);
    expect(heardIn(joinWav([fakeAudio('kn-IN-x', 'ಒಂದು'), fakeAudio('en-IN-x', 'two')]))).toEqual([
      { voice: 'kn-IN-x', text: 'ಒಂದು' },
      { voice: 'en-IN-x', text: 'two' },
    ]);
  });

  it('accepts a streamed header (no data size) and extra chunks, and refuses any other format', () => {
    const streamed = writeWav(pcm(9, 9, 7, 7));
    new DataView(streamed.buffer).setUint32(40, 0xffffffff, true);
    expect(readWav(streamed)).toEqual(pcm(9, 9, 7, 7));
    // A LIST chunk before "data", as some encoders write.
    const plain = writeWav(pcm(1, 1));
    const list = new Uint8Array([...plain.slice(0, 36), ...new TextEncoder().encode('LIST'), 4, 0, 0, 0, 0, 0, 0, 0, ...plain.slice(36)]);
    expect(readWav(list)).toEqual(pcm(1, 1));

    const withFormat = (offset: number, value: number, size: 16 | 32) => {
      const file = writeWav(pcm(0, 0));
      const view = new DataView(file.buffer);
      if (size === 16) view.setUint16(offset, value, true);
      else view.setUint32(offset, value, true);
      return file;
    };
    expect(() => readWav(withFormat(24, 16000, 32))).toThrow('wrong_wav_format'); // 16 kHz
    expect(() => readWav(withFormat(22, 2, 16))).toThrow('wrong_wav_format'); // stereo
    expect(() => readWav(withFormat(34, 8, 16))).toThrow('wrong_wav_format'); // 8-bit
    expect(() => readWav(withFormat(20, 7, 16))).toThrow('wrong_wav_format'); // mu-law
    expect(() => readWav(new TextEncoder().encode('ID3 an mp3 file, not a wav'))).toThrow('not_wav');
  });
});

describe('the request to Google', () => {
  it('sends the key in a header and the voice and format in the body, and returns the WAV file', async () => {
    const google = new FakeGoogleTts();
    const audio = await createGoogleSpeech({ apiKey: 'tts-test' }, google.fetch).synthesize('ನಮಸ್ಕಾರ', 'kn-IN-Wavenet-A');
    expect(heardIn(audio)).toEqual([{ voice: 'kn-IN-Wavenet-A', text: 'ನಮಸ್ಕಾರ' }]);
    const [sent] = google.requests;
    expect(sent.url).toBe(GOOGLE_TTS_URL);
    expect(sent.url).not.toContain('tts-test');
    expect(sent.headers.get('x-goog-api-key')).toBe('tts-test');
    expect(sent.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(sent.body).toEqual({ input: { text: 'ನಮಸ್ಕಾರ' }, voice: { languageCode: 'kn-IN', name: 'kn-IN-Wavenet-A' }, audioConfig: { audioEncoding: 'LINEAR16', sampleRateHertz: 8000 } });
  });

  it('turns each kind of failure into a short reason, never the text or the key', async () => {
    const reasonFor = async (answer: Response | (() => Promise<Response>)) => {
      const speech = createGoogleSpeech({ apiKey: 'tts-test' }, async () => (typeof answer === 'function' ? answer() : answer));
      return speech.synthesize('ನಮಸ್ಕಾರ', 'kn-IN-Chirp3-HD-Kore').then(
        () => 'ok',
        (error: Error) => error.message,
      );
    };
    expect(await reasonFor(new Response('{"error":{"code":403}}', { status: 403 }))).toBe('http_403');
    expect(await reasonFor(new Response('{"error":{"code":429}}', { status: 429 }))).toBe('http_429');
    expect(await reasonFor(Response.json({ nothing: true }))).toBe('bad_response');
    expect(await reasonFor(new Response('not json'))).toBe('bad_response');
    expect(await reasonFor(Response.json({ audioContent: Buffer.from('ID3 mp3 bytes').toString('base64') }))).toBe('not_wav');
    const sixteenKhz = writeWav(new Uint8Array(4));
    new DataView(sixteenKhz.buffer).setUint32(24, 16000, true);
    expect(await reasonFor(Response.json({ audioContent: Buffer.from(sixteenKhz).toString('base64') }))).toBe('wrong_wav_format');
    expect(await reasonFor(() => Promise.reject(new TypeError('fetch failed: getaddrinfo ENOTFOUND')))).toBe('network_error');

    const google = new FakeGoogleTts().hangNext();
    const controller = new AbortController();
    const pending = createGoogleSpeech({ apiKey: 'tts-test' }, google.fetch).synthesize('ನಮಸ್ಕಾರ', 'kn-IN-Chirp3-HD-Kore', controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow('timeout');
  });

  it('sends English as SSML in en-IN-Wavenet-A at its speed and pitch, with names escaped and the date read as an ordinal', async () => {
    const google = new FakeGoogleTts();
    const style = { speakingRate: 0.92, pitch: -1 };
    const sentence = "Token number 18, today, Thursday 15 October, from 6:15 to 6:30 PM, with Doctor D'Souza at A&B <Kids> \"Care\".";
    const audio = await createGoogleSpeech({ apiKey: 'tts-test' }, google.fetch).synthesize(sentence, 'en-IN-Wavenet-A', undefined, style);
    expect(google.requests[0].body).toEqual({
      input: {
        ssml: '<speak>Token number 18, today, Thursday <say-as interpret-as="ordinal">15</say-as> October, from 6:15 to 6:30 PM, with Doctor D&apos;Souza at A&amp;B &lt;Kids&gt; &quot;Care&quot;.</speak>',
      },
      voice: { languageCode: 'en-IN', name: 'en-IN-Wavenet-A' },
      audioConfig: { audioEncoding: 'LINEAR16', sampleRateHertz: 8000, speakingRate: 0.92, pitch: -1 },
    });
    // The audio is the same 8 kHz, 16-bit, mono WAV Exotel plays, and says the words, not the markup.
    expect(heardIn(audio)).toEqual([{ voice: 'en-IN-Wavenet-A', text: sentence }]);
    // "1 to 10" and "2 October" each get the ordinal only where a month follows the day.
    expect(englishSsml('Press 1. On 2 October, 10 to 11 AM.')).toBe('<speak>Press 1. On <say-as interpret-as="ordinal">2</say-as> October, 10 to 11 AM.</speak>');
    // A voice that takes neither SSML nor pitch (Chirp 3: HD) gets plain text and its own defaults.
    await createGoogleSpeech({ apiKey: 'tts-test' }, google.fetch).synthesize('Welcome.', 'en-IN-Chirp3-HD-Kore', undefined, style);
    expect(google.requests[1].body).toEqual({ input: { text: 'Welcome.' }, voice: { languageCode: 'en-IN', name: 'en-IN-Chirp3-HD-Kore' }, audioConfig: { audioEncoding: 'LINEAR16', sampleRateHertz: 8000 } });
    expect([takesStyle('en-IN-Wavenet-A'), takesStyle('en-IN-Neural2-A'), takesStyle('en-IN-Chirp3-HD-Kore'), takesStyle('en-IN-Chirp-HD-D')]).toEqual([true, true, false, false]);
  });
});

describe('the audio kept for each clinic', () => {
  let app: TestApp;
  let clock = ist('2026-10-15 09:00');
  beforeAll(async () => {
    app = await createTestApp({ now: () => clock });
  });
  afterEach(async () => {
    await app.settle();
  });
  afterAll(async () => {
    await app?.stop();
  });
  const prompt: Prompt = { parts: ['ನಮಸ್ಕಾರ.', 'Doctor Ananya Rao.'] };
  const rows = async () => (await app.t.db.query<{ key: string; business_id: string; last_used_at: Date }>(`SELECT key, business_id, last_used_at FROM voice_audio`)).rows;

  it('keeps each sentence and the joined prompt per clinic, and touches them at most once a day', async () => {
    clock = ist('2026-10-15 09:00');
    const one = await createClinic(app.t.db);
    const two = await createClinic(app.t.db);
    const sent = app.tts.requests.length;
    const first = await speak(app.deps, one.businessId, prompt, 'kn');
    expect(first).toMatchObject({ ok: true, cached: false, url: expect.stringMatching(/^https:\/\/kartha\.test\/api\/voice\/[0-9a-f]{64}\.wav$/) });
    expect(await speak(app.deps, one.businessId, prompt, 'kn')).toEqual({ ...first, cached: true });
    expect(app.tts.requests.length).toBe(sent + 2);
    // Another clinic's audio is its own: a different key, made again, deleted with that clinic.
    const second = await speak(app.deps, two.businessId, prompt, 'kn');
    expect(second.ok && first.ok && second.key !== first.key).toBe(true);
    expect(app.tts.requests.length).toBe(sent + 4);
    expect((await rows()).filter((r) => r.business_id === one.businessId)).toHaveLength(3); // two sentences and the prompt
    await app.t.db.query(`DELETE FROM businesses WHERE id = $1`, [two.businessId]);
    expect((await rows()).filter((r) => r.business_id === two.businessId)).toEqual([]);

    // Heard again two days later: last_used_at moves on.
    const key = first.ok ? first.key : '';
    clock = ist('2026-10-17 09:00');
    await speak(app.deps, one.businessId, prompt, 'kn');
    expect((await rows()).find((r) => r.key === key)?.last_used_at).toEqual(ist('2026-10-17 09:00'));
  });

  it('only finds what is ready when asked not to call Google, and never throws', async () => {
    const clinic = await createClinic(app.t.db);
    const sent = app.tts.requests.length;
    expect(await speak(app.deps, clinic.businessId, { parts: ['ಹೊಸ ವಾಕ್ಯ.'] }, 'kn', { cachedOnly: true })).toEqual({ ok: false, reason: 'not_ready' });
    expect(app.tts.requests.length).toBe(sent);
    app.tts.failNext();
    expect(await speak(app.deps, clinic.businessId, { parts: ['ಹೊಸ ವಾಕ್ಯ.'] }, 'kn')).toEqual({ ok: false, reason: 'http_403' });
    expect(await speak({ ...app.deps, speech: null }, clinic.businessId, prompt, 'kn')).toEqual({ ok: false, reason: 'not_configured' });
    expect(await speak(app.deps, clinic.businessId, { parts: ['. . .'] }, 'kn')).toEqual({ ok: false, reason: 'empty' });
  });

  it('speaks English in en-IN-Wavenet-A with its speed and pitch, and Latin names inside Kannada in the name voice, as before', async () => {
    const clinic = await createClinic(app.t.db);
    const sent = app.tts.requests.length;
    await speak(app.deps, clinic.businessId, { parts: ['Your token is booked.', 'ಟೋಕನ್ ಸಂಖ್ಯೆ 18.'] }, 'en');
    await speak(app.deps, clinic.businessId, { parts: ['ನಮಸ್ಕಾರ.', 'Doctor Ananya Rao.'] }, 'kn');
    expect(app.tts.requests.slice(sent).map((r) => [r.body.voice.name, r.body.audioConfig.speakingRate ?? null, r.body.audioConfig.pitch ?? null, Boolean(r.body.input.ssml)])).toEqual([
      ['en-IN-Wavenet-A', 0.92, -1, true],
      ['kn-IN-Chirp3-HD-Kore', null, null, false],
      ['kn-IN-Chirp3-HD-Kore', null, null, false],
      ['en-IN-Chirp3-HD-Kore', null, null, false], // a name in a Kannada prompt: Kore's English, plain, unchanged
    ]);
  });

  it('never serves English audio made with other voice settings, and keeps Kannada and Hindi audio when only English changes', async () => {
    const clinic = await createClinic(app.t.db);
    const english: Prompt = { parts: ['Please choose your doctor.'] };
    const kannada: Prompt = { parts: ['ದಯವಿಟ್ಟು ಆಯ್ಕೆ ಮಾಡಿ.'] };
    const withVoice = (changes: Partial<NonNullable<typeof app.config.booking.voice>>) => ({
      ...app.deps,
      config: { ...app.config, booking: { ...app.config.booking, voice: { ...app.config.booking.voice!, ...changes } } },
    });
    const first = await speak(app.deps, clinic.businessId, english, 'en');
    const kn = await speak(app.deps, clinic.businessId, kannada, 'kn');
    // Another speed, another pitch, another voice: each is a new key and a new request to Google.
    const variants = [
      withVoice({ english: { speakingRate: 1, pitch: -1 } }),
      withVoice({ english: { speakingRate: 0.92, pitch: 0 } }),
      withVoice({ voices: { ...app.config.booking.voice!.voices, en: 'en-IN-Wavenet-D' } }),
    ];
    const sent = app.tts.requests.length;
    const keys = [];
    for (const deps of variants) {
      const spoken = await speak(deps, clinic.businessId, english, 'en');
      expect(spoken).toMatchObject({ ok: true, cached: false });
      keys.push(spoken.ok ? spoken.key : '');
      // The Kannada audio is found as it was: its key holds only its own voice.
      expect(await speak(deps, clinic.businessId, kannada, 'kn')).toEqual({ ...kn, cached: true });
    }
    expect(app.tts.requests.length).toBe(sent + 3);
    expect(new Set([first.ok ? first.key : '', ...keys]).size).toBe(4);
  });

  it('joins an English prompt with a 0.3-second pause between sentences, in the WAV format Exotel plays', async () => {
    const clinic = await createClinic(app.t.db);
    const spoken = await speak(app.deps, clinic.businessId, { parts: ['Press 1 to book this token.', 'Press 2 for the next token.'] }, 'en');
    const res = await app.handler(new Request(`https://kartha.test${new URL(spoken.ok ? spoken.url : '').pathname}`));
    expect([res.status, res.headers.get('content-type')]).toEqual([200, 'audio/wav']);
    const wav = new Uint8Array(await res.arrayBuffer());
    expect(heardIn(wav)).toEqual([
      { voice: 'en-IN-Wavenet-A', text: 'Press 1 to book this token.' },
      { voice: 'en-IN-Wavenet-A', text: 'Press 2 for the next token.' },
    ]);
    const parts = ['Press 1 to book this token.', 'Press 2 for the next token.'].map((text) => readWav(fakeAudio('en-IN-Wavenet-A', text)).length);
    expect(readWav(wav).length).toBe(parts[0] + Math.round(ENGLISH_PAUSE_SECONDS * 8000) * 2 + parts[1]); // 8 kHz, 2 bytes a sample
    expect(ENGLISH_PAUSE_SECONDS).toBeGreaterThanOrEqual(0.25);
    expect(ENGLISH_PAUSE_SECONDS).toBeLessThanOrEqual(0.35);
  });

  it(`deletes audio nobody has heard for ${VOICE_AUDIO_KEEP_DAYS} days`, async () => {
    clock = ist('2026-10-01 09:00');
    const clinic = await createClinic(app.t.db);
    const old = await speak(app.deps, clinic.businessId, { parts: ['ಹಳೆಯದು.'] }, 'kn');
    clock = ist('2026-10-07 09:00');
    const recent = await speak(app.deps, clinic.businessId, { parts: ['ಹೊಸದು.'] }, 'kn');
    clock = ist('2026-10-09 09:00');
    await forgetOldVoiceAudio(app.deps);
    const keys = (await rows()).map((r) => r.key);
    expect(old.ok && keys.includes(old.key)).toBe(false);
    expect(recent.ok && keys.includes(recent.key)).toBe(true);
  });
});

describe('the admin voice check', () => {
  let app: TestApp;
  beforeAll(async () => {
    app = await createTestApp({ now: () => ist('2026-10-15 09:00') });
  });
  afterAll(async () => {
    await app?.stop();
  });

  it('makes the greeting, an English sentence and both apologies for a clinic, for admins only, and says how each went and with which voices', async () => {
    const clinic = await createClinic(app.t.db, { name: 'Kartha Demo Clinic' });
    const admin = await signInAsAdmin(app, 'voice-admin@kartha.example', 'Voice Admin');
    const path = `/api/admin/clinics/${clinic.businessId}/voice-check`;
    const res = await admin.post(path);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      configured: true,
      languages: ['en', 'kn', 'hi'],
      voices: { en: 'en-IN-Wavenet-A', kn: 'kn-IN-Chirp3-HD-Kore', hi: 'hi-IN-Chirp3-HD-Kore' },
      nameVoice: 'en-IN-Chirp3-HD-Kore',
      english: { voice: 'en-IN-Wavenet-A', languageCode: 'en-IN', speakingRate: 0.92, pitch: -1 },
    });
    expect(res.body.results.map((r: { prompt: string; ok: boolean; cached: boolean }) => [r.prompt, r.ok, r.cached])).toEqual([
      ['greeting', true, false],
      ['english_retry', true, false],
      ['speech_failed_kn', true, false],
      ['speech_failed_hi', true, false],
    ]);
    // Each URL serves the audio Exotel would play.
    for (const { url } of res.body.results) {
      const audio = await app.handler(new Request(`http://kartha.test${new URL(url).pathname}`));
      expect([audio.status, audio.headers.get('content-type')]).toEqual([200, 'audio/wav']);
    }
    // A second check finds them ready; a Google failure is reported, not hidden.
    expect((await admin.post(path)).body.results.every((r: { cached: boolean }) => r.cached)).toBe(true);
    const other = await createClinic(app.t.db, { name: 'Other Clinic' });
    app.tts.failAll();
    try {
      const failed = (await admin.post(`/api/admin/clinics/${other.businessId}/voice-check`)).body.results[0];
      expect(failed).toMatchObject({ prompt: 'greeting', ok: false, reason: 'http_503' });
    } finally {
      app.tts.restore();
    }

    // Not configured: says what is missing (names only).
    const off = app.withConfig({ booking: { ...app.config.booking, voice: null, voiceMissing: ['GOOGLE_TTS_API_KEY'] } });
    expect((await admin.use(off).post(path)).body).toEqual({ configured: false, missing: ['GOOGLE_TTS_API_KEY'], languages: ['en'] });
    admin.use(app.handler);

    // A clinic's own owner can't use it (every /api/admin route is also checked in admin.test.ts).
    const owner = await signInAsOwnerOf(app, clinic.businessId, 'voice-owner@clinic.example', 'Clinic Owner');
    expect((await owner.post(path)).status).toBe(403);
  });
});
