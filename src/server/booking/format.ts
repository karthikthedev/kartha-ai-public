/**
 * How booking dates and times are written: in English for what the keypad menu speaks (Exotel's
 * text-to-speech) and for the SMS confirmation, and in Kannada and Hindi for the menu's
 * spoken prompts in those languages (Google's voices, see voice.ts).
 */
import type { BookingLanguage } from '../../shared/domain.ts';
import { addDays, weekdayOf } from './slots.ts';

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'] as const;

/** "6:30 PM" in the business's time zone. */
export function timeLabel(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit', hour12: true })
    .format(at)
    .replace(/[  ]/g, ' ');
}

/** "6:30 to 6:45 PM", or "11:45 AM to 12:00 PM" across noon. */
export function slotLabel(startsAt: Date, endsAt: Date, timeZone: string, joiner = ' to '): string {
  const from = timeLabel(startsAt, timeZone);
  const to = timeLabel(endsAt, timeZone);
  const [fromTime, fromHalf] = from.split(' ');
  return fromHalf === to.split(' ')[1] ? `${fromTime}${joiner}${to}` : `${from}${joiner}${to}`;
}

/** "Thursday, 15 October". */
export function dateLabel(date: string): string {
  const [, m, d] = date.split('-').map(Number);
  return `${WEEKDAYS[weekdayOf(date)]}, ${d} ${MONTHS[m - 1]}`;
}

/** "Thu 15 Oct", for SMS (each DLT variable must stay short). */
export function shortDateLabel(date: string): string {
  const [, m, d] = date.split('-').map(Number);
  return `${WEEKDAYS[weekdayOf(date)].slice(0, 3)} ${d} ${MONTHS[m - 1].slice(0, 3)}`;
}

/** Which day a date is, seen from `today`: the word a recorded clip uses. */
export type DayWord = 'today' | 'tomorrow' | Lowercase<(typeof WEEKDAYS)[number]>;
export function dayWord(date: string, today: string): DayWord {
  if (date === today) return 'today';
  if (date === addDays(today, 1)) return 'tomorrow';
  return WEEKDAYS[weekdayOf(date)].toLowerCase() as DayWord;
}

/** "today, Thursday 15 October" / "tomorrow, Friday 16 October" / "on Saturday, 17 October". */
export function spokenDay(date: string, today: string): string {
  const word = dayWord(date, today);
  const [, m, d] = date.split('-').map(Number);
  const full = `${WEEKDAYS[weekdayOf(date)]} ${d} ${MONTHS[m - 1]}`;
  return word === 'today' || word === 'tomorrow' ? `${word}, ${full}` : `on ${full}`;
}

/** "Dr. Ramesh" is read aloud as "Doctor Ramesh". */
export function spokenName(name: string): string {
  return name.replace(/^dr\.?\s+/i, 'Doctor ');
}

// ---------- Kannada and Hindi (spoken prompts only) ----------

/** The languages the menu speaks through Google's voices rather than Exotel's English text-to-speech. */
export type VoicedLanguage = Exclude<BookingLanguage, 'en'>;

/**
 * Day, month and time words. Times use the forms Indian announcements use ("ಸಂಜೆ 6 ಗಂಟೆ 30 ನಿಮಿಷ",
 * "शाम 6 बजकर 30 मिनट"), with digits the voice reads as numbers in its own language. The part of the day
 * comes first, as people say it, instead of AM/PM.
 */
const WORDS: Record<VoicedLanguage, { weekdays: string[]; months: string[]; today: string; tomorrow: string; dayParts: [night: string, morning: string, afternoon: string, evening: string] }> = {
  kn: {
    weekdays: ['ಭಾನುವಾರ', 'ಸೋಮವಾರ', 'ಮಂಗಳವಾರ', 'ಬುಧವಾರ', 'ಗುರುವಾರ', 'ಶುಕ್ರವಾರ', 'ಶನಿವಾರ'],
    months: ['ಜನವರಿ', 'ಫೆಬ್ರವರಿ', 'ಮಾರ್ಚ್', 'ಏಪ್ರಿಲ್', 'ಮೇ', 'ಜೂನ್', 'ಜುಲೈ', 'ಆಗಸ್ಟ್', 'ಸೆಪ್ಟೆಂಬರ್', 'ಅಕ್ಟೋಬರ್', 'ನವೆಂಬರ್', 'ಡಿಸೆಂಬರ್'],
    today: 'ಇಂದು',
    tomorrow: 'ನಾಳೆ',
    dayParts: ['ರಾತ್ರಿ', 'ಬೆಳಿಗ್ಗೆ', 'ಮಧ್ಯಾಹ್ನ', 'ಸಂಜೆ'],
  },
  hi: {
    weekdays: ['रविवार', 'सोमवार', 'मंगलवार', 'बुधवार', 'गुरुवार', 'शुक्रवार', 'शनिवार'],
    months: ['जनवरी', 'फ़रवरी', 'मार्च', 'अप्रैल', 'मई', 'जून', 'जुलाई', 'अगस्त', 'सितंबर', 'अक्टूबर', 'नवंबर', 'दिसंबर'],
    today: 'आज',
    tomorrow: 'कल',
    dayParts: ['रात', 'सुबह', 'दोपहर', 'शाम'],
  },
};

/** "ಇಂದು, ಗುರುವಾರ, ಅಕ್ಟೋಬರ್ 15" / "कल, शुक्रवार, 16 अक्टूबर" / "ಶನಿವಾರ, ಅಕ್ಟೋಬರ್ 17". */
export function spokenDayIn(language: VoicedLanguage, date: string, today: string): string {
  const words = WORDS[language];
  const word = dayWord(date, today);
  const [, m, d] = date.split('-').map(Number);
  const weekday = words.weekdays[weekdayOf(date)];
  const day = language === 'kn' ? `${words.months[m - 1]} ${d}` : `${d} ${words.months[m - 1]}`;
  const lead = word === 'today' ? `${words.today}, ` : word === 'tomorrow' ? `${words.tomorrow}, ` : '';
  return `${lead}${weekday}, ${day}`;
}

/** The hour (1-12), minute and part of the day of an instant, in the business's time zone. */
function clockOf(at: Date, timeZone: string, language: VoicedLanguage) {
  const [hour, minute] = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at).split(':').map(Number);
  // Night until 4, morning until noon, afternoon until 4 PM, evening until 8 PM, then night.
  const part = hour < 4 || hour >= 20 ? 0 : hour < 12 ? 1 : hour < 16 ? 2 : 3;
  return { hour: hour % 12 || 12, minute, part: WORDS[language].dayParts[part] };
}

/**
 * A slot's times, from start to end: "ಸಂಜೆ 6 ಗಂಟೆ 30 ನಿಮಿಷದಿಂದ 6 ಗಂಟೆ 45 ನಿಮಿಷದವರೆಗೆ",
 * "सुबह 11 बजकर 45 मिनट से दोपहर 12 बजे तक". The part of the day is said again only when it changes.
 */
export function slotSpokenIn(language: VoicedLanguage, startsAt: Date, endsAt: Date, timeZone: string): string {
  const from = clockOf(startsAt, timeZone, language);
  const to = clockOf(endsAt, timeZone, language);
  const toPart = to.part === from.part ? '' : `${to.part} `;
  if (language === 'kn') {
    const fromText = from.minute ? `${from.hour} ಗಂಟೆ ${from.minute} ನಿಮಿಷದಿಂದ` : `${from.hour} ಗಂಟೆಯಿಂದ`;
    const toText = to.minute ? `${to.hour} ಗಂಟೆ ${to.minute} ನಿಮಿಷದವರೆಗೆ` : `${to.hour} ಗಂಟೆಯವರೆಗೆ`;
    return `${from.part} ${fromText} ${toPart}${toText}`;
  }
  const clock = (c: { hour: number; minute: number }) => (c.minute ? `${c.hour} बजकर ${c.minute} मिनट` : `${c.hour} बजे`);
  return `${from.part} ${clock(from)} से ${toPart}${clock(to)} तक`;
}

/**
 * Cuts text to `max` characters (DLT variables allow 30), ending with "..." when cut. Plain ASCII on
 * purpose: the text goes into an SMS, and one character outside the GSM set (such as "…") makes the
 * whole SMS Unicode, which Exotel's template guidance warns can break the DLT template match.
 */
export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 3).trimEnd()}...`;
}
