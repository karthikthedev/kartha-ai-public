/**
 * What the keypad menu says at each step, in the caller's language. A prompt is a list of sentences,
 * spoken by Google's voices (voice.ts) one sentence at a time, so a sentence many prompts share ("press 9
 * for the reception") is made once:
 * - English by en-IN-Wavenet-A; when Google isn't set up or can't answer in time, the same sentences
 *   joined into one text are read by Exotel's text-to-speech (promptText);
 * - Kannada and Hindi by Kore. A name written in Latin letters (most clinic, doctor and specialty names)
 *   is its own sentence there, read by Kore's English voice.
 * Keys are spoken as words ("ಎರಡನ್ನು ಒತ್ತಿರಿ", "दो दबाएँ"); tokens, dates and times as digits, which each
 * voice reads as numbers in its own language. Everything a caller hears comes from the database: nothing
 * here invents a token, time or promise. The Kannada and Hindi wording needs a native speaker's check
 * (docs/ARCHITECTURE.md §8).
 */
import { BOOKING_LANGUAGES, type BookingLanguage, type CallRetry } from '../../shared/domain.ts';
import type { Doctor } from './book.ts';
import { slotLabel, slotSpokenIn, spokenDay, spokenDayIn, spokenName, type VoicedLanguage } from './format.ts';

export type Prompt = { parts: string[] };

/** The text Exotel's text-to-speech reads (English's fallback): every sentence, in order. */
export const promptText = (prompt: Prompt) => prompt.parts.join(' ');

/** How each language names itself on the greeting's menu. */
export const LANGUAGE_NAMES: Record<BookingLanguage, string> = { en: 'English', kn: 'Kannada', hi: 'Hindi' };

/** "Press <key>" with the key as a word: Kannada takes the object form ("ಎರಡನ್ನು"), Hindi the number. */
const KEY_WORDS: Record<VoicedLanguage, string[]> = {
  kn: ['ಸೊನ್ನೆಯನ್ನು', 'ಒಂದನ್ನು', 'ಎರಡನ್ನು', 'ಮೂರನ್ನು', 'ನಾಲ್ಕನ್ನು', 'ಐದನ್ನು', 'ಆರನ್ನು', 'ಏಳನ್ನು', 'ಎಂಟನ್ನು', 'ಒಂಬತ್ತನ್ನು'],
  hi: ['शून्य', 'एक', 'दो', 'तीन', 'चार', 'पाँच', 'छह', 'सात', 'आठ', 'नौ'],
};
const press = (language: VoicedLanguage, key: number) => (language === 'kn' ? `${KEY_WORDS.kn[key]} ಒತ್ತಿರಿ` : `${KEY_WORDS.hi[key]} दबाएँ`);

const RECEPTION: Record<BookingLanguage, string> = {
  en: 'Press 9 to talk to the reception.',
  kn: `ರಿಸೆಪ್ಷನ್ ಜೊತೆ ಮಾತನಾಡಲು ${press('kn', 9)}.`,
  hi: `रिसेप्शन से बात करने के लिए ${press('hi', 9)}।`,
};

const CONNECTING: Record<BookingLanguage, string> = {
  en: 'Please hold while we connect you to the reception.',
  kn: 'ದಯವಿಟ್ಟು ಲೈನ್‌ನಲ್ಲಿರಿ, ನಿಮ್ಮನ್ನು ರಿಸೆಪ್ಷನ್‌ಗೆ ಸಂಪರ್ಕಿಸುತ್ತಿದ್ದೇವೆ.',
  hi: 'कृपया लाइन पर बने रहें, हम आपको रिसेप्शन से जोड़ रहे हैं।',
};

/**
 * "Sorry, because of a technical problem we can't continue right now." Kannada's and Hindi's are the voice
 * apology's own sentence (speechFailedPrompt), which the language step keeps ready.
 */
const TECHNICAL_PROBLEM: Record<BookingLanguage, string> = {
  en: "Sorry, because of a technical problem we can't continue right now.",
  kn: 'ಕ್ಷಮಿಸಿ, ತಾಂತ್ರಿಕ ತೊಂದರೆಯಿಂದ ಈಗ ಮುಂದುವರಿಸಲು ಸಾಧ್ಯವಾಗುತ್ತಿಲ್ಲ.',
  hi: 'माफ़ कीजिए, तकनीकी समस्या के कारण हम अभी आगे नहीं बढ़ पा रहे हैं।',
};

/**
 * The key that asks for the doctor menu again at the token offer (only when the clinic has another doctor to
 * choose): "Press 3 to choose a different doctor." Not a key the offer uses for anything else (1 books, 2 moves
 * on, 9 asks for the reception). The Kannada and Hindi sentences need a native speaker's check (DESIGN_SYSTEM §8).
 */
export const CHANGE_DOCTOR_KEY = 3;

const CHANGE_DOCTOR: Record<BookingLanguage, string> = {
  en: `Press ${CHANGE_DOCTOR_KEY} to choose a different doctor.`,
  kn: `ಬೇರೆ ವೈದ್ಯರನ್ನು ಆಯ್ಕೆ ಮಾಡಲು ${press('kn', CHANGE_DOCTOR_KEY)}.`,
  hi: `दूसरा डॉक्टर चुनने के लिए ${press('hi', CHANGE_DOCTOR_KEY)}।`,
};

/** A name read as its own sentence (by the English voice when it is written in Latin letters). */
const nameSentence = (text: string) => `${text.replace(/[\s.]+$/, '')}.`;

/** What a doctor is called on the phone: "Doctor Ramesh Kumar, General physician", the same in every prompt that names them. */
export type DoctorLabel = Pick<Doctor, 'name' | 'specialty'>;
const doctorLabel = (d: DoctorLabel) => `${spokenName(d.name)}${d.specialty ? `, ${d.specialty}` : ''}`;
/** The same, inside an English sentence that goes on after it: the specialty is set off by commas on both sides. */
const doctorWithin = (d: DoctorLabel) => `${spokenName(d.name)}${d.specialty ? `, ${d.specialty},` : ''}`;

/**
 * What a menu about one doctor's tokens offers besides its own keys. `changeDoctor`: whether "Press 3 to choose a
 * different doctor" is offered, true only when the clinic has another active doctor and the call can change its
 * doctor at the offer (booking/exotel.ts).
 */
export type DoctorMenu = { changeDoctor: boolean };
const changeDoctorSentence = (language: BookingLanguage, menu: DoctorMenu) => (menu.changeDoctor ? [CHANGE_DOCTOR[language]] : []);

/**
 * The first thing a caller hears: the clinic's name, then the language menu, its keys in the order of
 * BOOKING_LANGUAGES (1 English, 2 Kannada, 3 Hindi). Each language is offered in that language, so the
 * menu is only spoken when Google's voices are set up (`languages` is then all three). With English
 * only, the greeting is just the welcome.
 */
export function welcomePrompt(clinicName: string, languages: readonly BookingLanguage[]): Prompt {
  const welcome = `Welcome to ${clinicName}.`;
  if (languages.length < 2) return { parts: [welcome] };
  const offer: Record<BookingLanguage, (key: number) => string> = {
    en: (key) => `For English, press ${key}.`,
    kn: (key) => `ಕನ್ನಡಕ್ಕಾಗಿ ${press('kn', key)}.`,
    hi: (key) => `हिंदी के लिए ${press('hi', key)}।`,
  };
  return { parts: [welcome, ...languages.map((language) => offer[language](BOOKING_LANGUAGES.indexOf(language) + 1))] };
}

/**
 * The doctor menu: each active doctor by name (and specialty) with their key, then the reception. Played after
 * the language menu, and again at the token offer when the caller presses 3 to change their doctor.
 */
export function doctorMenuPrompt(doctors: Doctor[], language: BookingLanguage): Prompt {
  if (language === 'en') {
    return {
      parts: ['Please choose your doctor.', ...doctors.map((d) => `For ${doctorLabel(d)}, press ${d.menuKey}.`), 'To talk to the reception, press 9.'],
    };
  }
  const intro = language === 'kn' ? 'ದಯವಿಟ್ಟು ನಿಮ್ಮ ವೈದ್ಯರನ್ನು ಆಯ್ಕೆ ಮಾಡಿ.' : 'कृपया अपने डॉक्टर चुनें।';
  const choose = (key: number) => (language === 'kn' ? `ಇವರಿಗಾಗಿ ${press('kn', key)}.` : `इनके लिए ${press('hi', key)}।`);
  return { parts: [intro, ...doctors.flatMap((d) => [nameSentence(doctorLabel(d)), choose(d.menuKey)]), RECEPTION[language]] };
}

type SlotLike = { date: string; token: number; startsAt: Date; endsAt: Date };

/**
 * A token offer. It names the doctor first, as the doctor menu named them, so the caller knows whose token 1
 * books: "For Doctor Priya Rao, Children's doctor, the next available token is number 18, …". In Kannada and Hindi
 * the name is its own sentence (read by the English voice when written in Latin letters), followed by the same
 * sentences as before.
 */
export function offerPrompt(offer: SlotLike, today: string, timeZone: string, language: BookingLanguage, doctor: DoctorLabel, menu: DoctorMenu): Prompt {
  const change = changeDoctorSentence(language, menu);
  if (language === 'en') {
    return {
      parts: [
        `For ${doctorLabel(doctor)}, the next available token is number ${offer.token}, ${spokenDay(offer.date, today)}, from ${slotLabel(offer.startsAt, offer.endsAt, timeZone)}.`,
        'Press 1 to book this token.',
        'Press 2 for the next token.',
        ...change,
        RECEPTION.en,
      ],
    };
  }
  const when = `${spokenDayIn(language, offer.date, today)}, ${slotSpokenIn(language, offer.startsAt, offer.endsAt, timeZone)}`;
  const name = nameSentence(doctorLabel(doctor));
  return language === 'kn'
    ? { parts: [name, `ಮುಂದಿನ ಲಭ್ಯವಿರುವ ಟೋಕನ್ ಸಂಖ್ಯೆ ${offer.token}.`, `${when}.`, `ಈ ಟೋಕನ್ ಬುಕ್ ಮಾಡಲು ${press('kn', 1)}.`, `ಮುಂದಿನ ಟೋಕನ್‌ಗಾಗಿ ${press('kn', 2)}.`, ...change, RECEPTION.kn] }
    : { parts: [name, `अगला उपलब्ध टोकन नंबर ${offer.token} है।`, `${when}।`, `यह टोकन बुक करने के लिए ${press('hi', 1)}।`, `अगले टोकन के लिए ${press('hi', 2)}।`, ...change, RECEPTION.hi] };
}

/**
 * Read back after booking. Names the booking's doctor, then says the token twice: for a landline caller this is the
 * only confirmation. `sms` says whether a confirmation SMS follows (sendsConfirmationSms); the SMS is the only message
 * promised. `doctor` is left out only when the booking's doctor can't be read, and the read-back then names no one.
 */
export function bookedPrompt(booking: SlotLike, today: string, timeZone: string, sms: boolean, language: BookingLanguage, doctor?: DoctorLabel): Prompt {
  if (language === 'en') {
    return {
      parts: [
        doctor ? `Your token with ${doctorWithin(doctor)} is booked.` : 'Your token is booked.',
        `Token number ${booking.token}, ${spokenDay(booking.date, today)}, from ${slotLabel(booking.startsAt, booking.endsAt, timeZone)}.`,
        ...(sms ? ['We will send these details to your phone by SMS.'] : []),
        `Once again, your token number is ${booking.token}.`,
        'Thank you for calling.',
      ],
    };
  }
  const when = `${spokenDayIn(language, booking.date, today)}, ${slotSpokenIn(language, booking.startsAt, booking.endsAt, timeZone)}`;
  const name = doctor ? [nameSentence(doctorLabel(doctor))] : [];
  if (language === 'kn') {
    return {
      parts: [
        ...name,
        'ನಿಮ್ಮ ಟೋಕನ್ ಬುಕ್ ಆಗಿದೆ.',
        `ಟೋಕನ್ ಸಂಖ್ಯೆ ${booking.token}.`,
        `${when}.`,
        ...(sms ? ['ಈ ವಿವರಗಳನ್ನು ನಿಮ್ಮ ಫೋನ್‌ಗೆ ಎಸ್‌ಎಂಎಸ್ ಮೂಲಕ ಕಳುಹಿಸುತ್ತೇವೆ.'] : []),
        `ಮತ್ತೊಮ್ಮೆ, ನಿಮ್ಮ ಟೋಕನ್ ಸಂಖ್ಯೆ ${booking.token}.`,
        'ಕರೆ ಮಾಡಿದ್ದಕ್ಕಾಗಿ ಧನ್ಯವಾದಗಳು.',
      ],
    };
  }
  return {
    parts: [
      ...name,
      'आपका टोकन बुक हो गया है।',
      `टोकन नंबर ${booking.token}।`,
      `${when}।`,
      ...(sms ? ['ये जानकारी हम आपके फ़ोन पर एसएमएस से भेजेंगे।'] : []),
      `फिर से, आपका टोकन नंबर ${booking.token} है।`,
      'कॉल करने के लिए धन्यवाद।',
    ],
  };
}

/**
 * Nothing free with this doctor anywhere in the booking window, or the doctor was switched off during the call.
 * Names the doctor when there is one (the session's, even if no longer active), as the offer does; `doctor` is left
 * out only when the call has no doctor at all (a clinic without an active one).
 */
export function fullPrompt(language: BookingLanguage, menu: DoctorMenu, doctor?: DoctorLabel): Prompt {
  if (language === 'en') {
    const sorry = doctor ? `Sorry, there are no free tokens with ${doctorWithin(doctor)} right now.` : 'Sorry, there are no free tokens with this doctor right now.';
    return { parts: [sorry, ...changeDoctorSentence('en', menu), RECEPTION.en] };
  }
  const sorry = { kn: 'ಕ್ಷಮಿಸಿ, ಈ ವೈದ್ಯರ ಬಳಿ ಈಗ ಯಾವುದೇ ಟೋಕನ್ ಲಭ್ಯವಿಲ್ಲ.', hi: 'माफ़ कीजिए, इस डॉक्टर के पास अभी कोई टोकन उपलब्ध नहीं है।' };
  return { parts: [...(doctor ? [nameSentence(doctorLabel(doctor))] : []), sorry[language], ...changeDoctorSentence(language, menu), RECEPTION[language]] };
}

/** "Next token" was pressed on the last free one. */
export function noMorePrompt(language: BookingLanguage, menu: DoctorMenu): Prompt {
  const parts: Record<BookingLanguage, string[]> = {
    en: ['There are no more free tokens after that one.', 'Press 1 to hear the first free token again.'],
    kn: ['ಅದರ ನಂತರ ಬೇರೆ ಯಾವುದೇ ಟೋಕನ್ ಲಭ್ಯವಿಲ್ಲ.', `ಮೊದಲ ಲಭ್ಯ ಟೋಕನ್ ಅನ್ನು ಮತ್ತೆ ಕೇಳಲು ${press('kn', 1)}.`],
    hi: ['उसके बाद कोई और टोकन उपलब्ध नहीं है।', `पहला उपलब्ध टोकन फिर से सुनने के लिए ${press('hi', 1)}।`],
  };
  return { parts: [...parts[language], ...changeDoctorSentence(language, menu), RECEPTION[language]] };
}

/** The caller's number already has the clinic's maximum bookings for that day; they go to reception. */
export function limitPrompt(language: BookingLanguage): Prompt {
  const limit = {
    en: 'This phone number already has the most bookings allowed for that day.',
    kn: 'ಈ ಫೋನ್ ಸಂಖ್ಯೆಗೆ ಆ ದಿನಕ್ಕೆ ಅನುಮತಿಸಲಾದ ಗರಿಷ್ಠ ಬುಕಿಂಗ್‌ಗಳು ಈಗಾಗಲೇ ಆಗಿವೆ.',
    hi: 'इस फ़ोन नंबर पर उस दिन की अधिकतम बुकिंग पहले ही हो चुकी हैं।',
  };
  return { parts: [limit[language], CONNECTING[language]] };
}

/**
 * Said before a menu that plays again: after a key that isn't on it (`wrong_key`), or when no key came
 * (`no_key`, also the opening of the menu's own repeats). In every language.
 */
export function retrySentence(language: BookingLanguage, reason: CallRetry): string {
  const sentences: Record<BookingLanguage, Record<CallRetry, string>> = {
    en: { wrong_key: 'Sorry, that key is not on the menu.', no_key: "Sorry, we didn't get your choice." },
    kn: { wrong_key: 'ಕ್ಷಮಿಸಿ, ನೀವು ಒತ್ತಿದ ಸಂಖ್ಯೆ ಸರಿಯಿಲ್ಲ.', no_key: 'ಕ್ಷಮಿಸಿ, ನಿಮ್ಮ ಆಯ್ಕೆ ನಮಗೆ ಸಿಗಲಿಲ್ಲ.' },
    hi: { wrong_key: 'माफ़ कीजिए, आपने जो नंबर दबाया वह सही नहीं है।', no_key: 'माफ़ कीजिए, हमें आपका जवाब नहीं मिला।' },
  };
  return sentences[language][reason];
}

/**
 * The token offer was reached with no doctor chosen while the clinic has several, so no token can be offered:
 * the language step's choice didn't come through, and Exotel went to the tokens instead of the doctor menu.
 * The caller is told so and put through to the reception: "Sorry, we didn't get your choice. Please hold while
 * we connect you to the reception.", in each language given, in order. Both sentences are ones the menu
 * already says, so no new wording needs checking.
 */
export function noChoicePrompt(languages: readonly BookingLanguage[]): Prompt {
  return { parts: languages.flatMap((language) => missedMenuPrompt(language, 'no_key').parts) };
}

/**
 * Played instead of a menu the caller isn't answering (booking/exotel.ts, missedMenu): "Sorry, we didn't get your
 * choice." after a whole menu, repeats included, went by with no key, or "Sorry, that key is not on the menu." after
 * too many keys in a row that weren't on it; then "Please hold while we connect you to the reception." Sentences the
 * menu already says, so no new wording needs checking.
 */
export function missedMenuPrompt(language: BookingLanguage, reason: CallRetry): Prompt {
  return { parts: [retrySentence(language, reason), CONNECTING[language]] };
}

/**
 * The reception check the caller was sent to didn't put them through, and the next attempt is about to be
 * made (F3, docs/ARCHITECTURE.md): "Please hold while we connect you to the reception." A sentence the
 * menu already says, so no new wording needs checking.
 */
export function receptionHoldPrompt(language: BookingLanguage): Prompt {
  return { parts: [CONNECTING[language]] };
}

/**
 * The reception attempts are used up (F3): "Sorry, because of a technical problem we can't continue right
 * now." It promises nothing more: depending on how the Exotel flows are built, the call is then put through
 * to the clinic's reception without the failing check, or it ends. Kannada's and Hindi's sentence is the
 * voice apology's own, so no new wording in those languages needs checking.
 */
export function receptionUnreachablePrompt(language: BookingLanguage): Prompt {
  return { parts: [TECHNICAL_PROBLEM[language]] };
}

/**
 * The caller chose Kannada or Hindi but this prompt couldn't be spoken (Google failed or was too slow):
 * they are told so and put through to the reception, in their language. It is made ahead of time (the
 * language step keeps it ready), so it can still play while Google is failing.
 */
export function speechFailedPrompt(language: VoicedLanguage): Prompt {
  return { parts: [TECHNICAL_PROBLEM[language], CONNECTING[language]] };
}

/**
 * Said in English only when not even the prepared apology above can play: the caller is told plainly
 * that their language isn't available, never served English prompts as if nothing happened. `then` is what
 * follows: the reception (said here), or the read-back or the F3 apology (said after this, in English).
 */
export function speechFailedEnglish(language: VoicedLanguage, then: 'reception' | 'read_back' | 'apology'): Prompt {
  const sorry = `Sorry, we can't speak ${LANGUAGE_NAMES[language]} on this call right now.`;
  return { parts: then === 'reception' ? [sorry, CONNECTING.en] : [sorry] };
}
