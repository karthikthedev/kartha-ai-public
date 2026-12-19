/**
 * The booking SMS readiness check behind `npm run sms:check`: whether every setting booking SMS needs is
 * present and valid, whether the text Kartha sends follows the approved DLT template, and what the DLT
 * rules say about that template, keeping TRAI's official rules apart from the operator's (Jio's) own. It
 * reads only the settings it is given: no network request, no database, nothing sent. It shows the sender
 * ID and the DLT ids and texts (none of them secret), and never the Exotel account SID, API key or token.
 *
 * The rules and their sources are in docs/INTEGRATIONS.md.
 */
import {
  alignBookingSms,
  APPROVED_BOOKING_SMS_MESSAGE,
  BOOKING_SMS_CATEGORIES,
  builtInBookingText,
  DEFAULT_BOOKING_SMS_MESSAGE,
  loadBookingSmsSettings,
  loadNotifyConfig,
  taggedBookingTemplate,
  THREE_VARIABLE_BOOKING_SMS_MESSAGE,
  type BookingSmsCategory,
  type BookingSmsField,
  type EnvGetter,
} from '../config.ts';
import {
  DLT_MIN_FIXED_SHARE,
  DLT_TAG_MAX_CHARS,
  exotelPlaceholder,
  exotelTemplateText,
  fitsDltTag,
  isPlainSms,
  joinedVariables,
  parseDltTemplate,
  smsParts,
  type DltTemplate,
} from '../notify/dlt.ts';
import { bookingSmsParts, type BookingSmsValues } from './confirm.ts';
import { shortDateLabel, slotLabel } from './format.ts';
import { MAX_TOKEN, zonedInstant } from './slots.ts';

export type ReadinessLine = { section: string; level: 'ok' | 'warn' | 'error' | 'info'; text: string };
export type BookingSmsReadiness = {
  /** Every booking SMS setting is present and valid, switched on or not. */
  ready: boolean;
  /** BOOKING_SMS_ENABLED is true. */
  enabled: boolean;
  lines: ReadinessLine[];
};

const IST = 'Asia/Kolkata';
const at = (date: string, time: string) => zonedInstant(date, Number(time.slice(0, 2)) * 60 + Number(time.slice(3)), IST);

/** Two bookings to fill the template with: an everyday one, and the longest values Kartha can send. */
const SAMPLES: { label: string; values: BookingSmsValues }[] = [
  {
    label: 'A typical booking',
    values: { token: '18', doctor: 'Dr. Ramesh Kumar', clinic: 'Lakeview Clinic', date: shortDateLabel('2026-10-15'), time: slotLabel(at('2026-10-15', '18:15'), at('2026-10-15', '18:30'), IST, '-') },
  },
  {
    label: 'The longest values',
    values: {
      token: String(MAX_TOKEN),
      doctor: 'Dr. Venkatasubramanian Ramachandran',
      clinic: 'Sri Lakshmi Venkateshwara Multispeciality Clinic',
      date: shortDateLabel('2026-09-30'),
      time: slotLabel(at('2026-09-30', '11:45'), at('2026-09-30', '12:00'), IST, '-'),
    },
  },
];

const percent = (share: number) => `${Math.round(share * 100)}%`;
const CATEGORY_NAMES: Record<BookingSmsCategory, string> = { transactional: 'Transactional', service_implicit: 'Service Implicit', service_explicit: 'Service Explicit' };
/** A text as the check shows it: quoted, with a line break written \n, so it can be compared with the portal's. */
const quoted = (text: string) => JSON.stringify(text);
const BUILT_IN_NAMES = new Map<string, string>([
  [APPROVED_BOOKING_SMS_MESSAGE, 'the approved KARTHA AI confirmation, built in'],
  [DEFAULT_BOOKING_SMS_MESSAGE, 'the five-variable built-in text'],
  [THREE_VARIABLE_BOOKING_SMS_MESSAGE, 'the three-variable built-in text'],
]);
/** What each field puts in a variable. */
const FIELD_NAMES: Record<BookingSmsField, string> = {
  clinic: "the clinic's name",
  doctor: "the doctor's name",
  token: 'the token number (digits only)',
  date: 'the date',
  time: 'the time',
  date_time: 'the date and time',
  doctor_clinic: 'the doctor and the clinic ("<doctor> at <clinic>")',
};
const listed = (items: string[]) => (items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}` : (items[0] ?? ''));

export function bookingSmsReadiness(env: EnvGetter): BookingSmsReadiness {
  const settings = loadBookingSmsSettings(env);
  const lines: ReadinessLine[] = [];
  let section = '';
  const add = (level: ReadinessLine['level'], text: string) => lines.push({ section, level, text });

  section = 'Switch';
  const switchValue = env('BOOKING_SMS_ENABLED');
  if (settings.enabled) add('info', 'BOOKING_SMS_ENABLED is true: booking SMS goes out once every setting below is right.');
  else if (switchValue === undefined) add('info', 'BOOKING_SMS_ENABLED is not set, so booking SMS is off (the default).');
  else if (switchValue.toLowerCase() === 'false') add('info', 'BOOKING_SMS_ENABLED is false, so booking SMS is off.');
  add('info', "Keep it off until the entity, header, template and category are approved, the category is confirmed in writing, and Exotel's telemarketer link is in place.");

  section = 'Settings';
  for (const name of settings.missing) add('error', `${name} is not set.`);
  for (const problem of settings.problems) add('error', problem);
  const present = (name: string) => env(name) !== undefined;
  for (const name of ['EXOTEL_ACCOUNT_SID', 'EXOTEL_API_KEY', 'EXOTEL_API_TOKEN']) {
    if (present(name) && !settings.problems.some((p) => p.startsWith(`${name} `))) add('ok', `${name} is set (not shown).`);
  }
  add('info', `Exotel host: ${env('EXOTEL_SUBDOMAIN') ?? 'api.exotel.com (the default)'}.`);
  const from = env('EXOTEL_SMS_FROM');
  if (from && /^[A-Za-z0-9]{1,11}$/.test(from)) {
    if (/^[A-Z]{6}$/.test(from)) add('ok', `Sender ID (EXOTEL_SMS_FROM): ${from}, sent to Exotel exactly as set.`);
    else add('warn', `Sender ID (EXOTEL_SMS_FROM): ${from}. Exotel describes transactional headers as 6 capital letters; check it is exactly the header the portal approved.`);
  }
  for (const [name, what] of [
    ['EXOTEL_DLT_ENTITY_ID', 'DLT entity (PE) ID'],
    ['EXOTEL_DLT_BOOKING_TEMPLATE_ID', 'DLT template ID'],
  ] as const) {
    const id = env(name);
    if (!id || !/^\d+$/.test(id)) continue;
    if (id.length === 19) add('ok', `${what} (${name}): ${id}.`);
    else add('warn', `${what} (${name}): ${id} has ${id.length} digits; DLT ids usually have 19 (Exotel's example does). Check it on the portal.`);
  }
  const category = env('EXOTEL_DLT_BOOKING_TEMPLATE_CATEGORY')?.toLowerCase();
  if (category && Object.hasOwn(BOOKING_SMS_CATEGORIES, category)) {
    const approved = category as BookingSmsCategory;
    add('ok', `Category (EXOTEL_DLT_BOOKING_TEMPLATE_CATEGORY): ${CATEGORY_NAMES[approved]}, sent to Exotel as SmsType=${BOOKING_SMS_CATEGORIES[approved]}.`);
    if (approved === 'service_explicit') {
      add('warn', "Service Explicit messages need each patient's explicit consent, recorded with the operator. Kartha doesn't collect it, so these SMS would be blocked: confirm with Jio before switching on.");
    }
  } else if (!category) {
    add('info', 'The category stays unset until Jio and Exotel confirm it in writing (Transactional, Service Implicit or Service Explicit); booking SMS stays off until then.');
  }

  section = 'Template';
  const message = settings.message;
  const custom = env('EXOTEL_BOOKING_SMS_MESSAGE');
  const mismatch = settings.problems.some((p) => p.startsWith('EXOTEL_DLT_BOOKING_TEMPLATE_TEXT') || p.startsWith('EXOTEL_BOOKING_SMS_MESSAGE'));
  const builtIn = BUILT_IN_NAMES.get(builtInBookingText(message) ?? '') ?? 'EXOTEL_BOOKING_SMS_MESSAGE';
  // With a template problem and no text of the owner's, no text is chosen: the default isn't what would go.
  if (mismatch && !custom) add('info', 'Text Kartha sends: none until the template problem above is fixed.');
  else add('info', `Text Kartha sends (${custom ? 'EXOTEL_BOOKING_SMS_MESSAGE' : builtIn}): ${quoted(message)}`);
  const approvedText = env('EXOTEL_DLT_BOOKING_TEMPLATE_TEXT');
  const parsedApproved = approvedText ? parseDltTemplate(approvedText) : null;
  const approved = parsedApproved && !('unknownTag' in parsedApproved) ? parsedApproved : null;
  if (approvedText) add('info', `Approved template (EXOTEL_DLT_BOOKING_TEMPLATE_TEXT): ${quoted(approvedText)}`);
  else {
    add(
      'info',
      `Not set. The approved booking template (four variables), with any line break the DLT portal's text has: "${taggedBookingTemplate(APPROVED_BOOKING_SMS_MESSAGE)}"`,
    );
    add(
      'info',
      `Kartha's earlier proposals, still supported: five variables, "${taggedBookingTemplate(DEFAULT_BOOKING_SMS_MESSAGE)}", and three, "${taggedBookingTemplate(THREE_VARIABLE_BOOKING_SMS_MESSAGE)}". All three are in docs/INTEGRATIONS.md.`,
    );
  }
  if (approved && !mismatch) add('ok', 'The text Kartha sends follows the approved template: the same fixed text, and a field for each variable.');

  // The rules are checked on the approved template when there is one, otherwise on the proposal for this text.
  const templateText = approved && approvedText ? approvedText : taggedBookingTemplate(message);
  const template = (approved ?? parseDltTemplate(templateText)) as DltTemplate;
  const sms = { message, template: templateText };
  const filled = SAMPLES.map((sample) => ({ ...sample, parts: mismatch ? null : bookingSmsParts(sms, sample.values) }));

  // What goes in each variable, in order, and how Exotel's own copy of the template must read.
  const aligned = approved && !mismatch ? alignBookingSms(message, templateText) : null;
  if (approved && aligned?.ok) {
    for (const [i, variable] of aligned.variables.entries()) {
      const placeholder = exotelPlaceholder(variable.tag);
      const longest = filled[1].parts?.variables[i]?.value.length;
      add(
        'info',
        `Variable ${i + 1}: {#${variable.tag}#}${placeholder ? ` (${placeholder} in Exotel's copy)` : ''} holds ${listed(variable.fields.map((field) => FIELD_NAMES[field]))}: at most ${variable.maxChars} characters${longest === undefined ? '' : ` (the longest sample has ${longest})`}.`,
      );
    }
    const exotelCopy = exotelTemplateText(approved);
    if (exotelCopy) {
      add(
        'info',
        `Exotel's SMS settings must hold the same template, with Exotel's placeholders in place of the tags: ${quoted(exotelCopy)}. Its settings page shows "&" as "&amp;" and a line break as "<br />": compare the words, signs and line breaks, not those marks.`,
      );
    }
    const lineBreak = approved.fixed.find((fixed) => /[\r\n]/.test(fixed));
    if (lineBreak !== undefined) {
      add('info', `The approved template has a line break (${quoted(lineBreak)}), and the SMS keeps it: the DLT portal's text must have the same line break there, not a space.`);
    }
  }

  section = "TRAI's rules";
  const count = template.tags.length;
  if (count > 3) {
    add(
      'warn',
      `${count} variables. More than three are allowed only "in special circumstances and on requisition with reasons and proper justification from Principal Entity", recorded by the operator (TRAI direction of 12 May 2023, 7(a)): approval is the operator's decision. The justification is in docs/INTEGRATIONS.md; if it is refused, use the three-variable fallback.`,
    );
  } else add('ok', `${count} variable${count === 1 ? '' : 's'}: within three, so no exception is needed.`);
  if (template.tags.includes('var')) {
    add('warn', 'Uses {#var#}. Since TRAI\'s direction of 18 Nov 2025 every variable must carry a purpose tag from its Annexure-I ({#numeric#}, {#alphanumeric#}, …); messages that fail tag validation are rejected.');
  } else add('ok', "Every variable has a purpose tag from TRAI's direction of 18 Nov 2025 (Annexure-I).");
  const fixedShare = (parts: { fixed: string[]; variables: { value: string }[] }) => {
    const fixed = parts.fixed.join('').length;
    return fixed / (fixed + parts.variables.reduce((sum, v) => sum + v.value.length, 0));
  };
  const [typical, longest] = filled.map((sample) => (sample.parts ? fixedShare(sample.parts) : null));
  if (typical !== null && longest !== null) {
    const shares = `Fixed text is ${percent(typical)} of a typical booking SMS and ${percent(longest)} of the longest Kartha can send`;
    if (count <= 3) add('info', `${shares}.`);
    else if (Math.min(typical, longest) >= DLT_MIN_FIXED_SHARE) add('ok', `${shares}: above the minimum of 30% fixed content for more than three variables (12 May 2023, 7(a)(iii)).`);
    else add('warn', `${shares}: TRAI asks for at least 30% fixed content when there are more than three variables (12 May 2023, 7(a)(iii)).`);
    const maxima = template.fixed.join('').length / (template.fixed.join('').length + template.tags.reduce((sum, tag) => sum + DLT_TAG_MAX_CHARS[tag], 0));
    add('info', `How the operator counts it is its own: with every variable at its tag's limit, fixed text would be ${percent(maxima)}.`);
  }
  for (const i of joinedVariables(template)) {
    add(
      'warn',
      `Variables ${i + 1} and ${i + 2} are separated only by "${template.fixed[i + 1]}". TRAI's direction of 16 Feb 2023 (17(g)) asks for variables "non-contiguous and not separated with space, comma and/or any other special characters", and the 12 May 2023 one (7(b)) allows contiguous variables only where a value can't fit in 30 characters. Expect the operator to ask for a word between them (e.g. "{date} at {time}" in EXOTEL_BOOKING_SMS_MESSAGE) or one variable, as in the three-variable fallback.`,
    );
  }
  add('ok', 'No link, app link, callback number or email in the text, so nothing needs whitelisting.');

  section = "Jio's own rules (operator, not TRAI)";
  if (/kartha/i.test(template.fixed.join(' '))) add('ok', "The fixed text names the brand (Kartha), as Jio's Code of Practice v1.6 (III.3.B(a)(iv)) asks.");
  else add('warn', "The fixed text doesn't name Kartha; Jio's Code of Practice v1.6 (III.3.B(a)(iv)) asks every template to carry the brand or entity name.");
  const typicalParts = filled[0].parts;
  if (typicalParts) {
    const variableShare = 1 - fixedShare(typicalParts);
    add(
      'info',
      `Jio's Code of Practice v1.6 (III.3.B(b)(i)) also expects the variable part of a typical message to be at most 30%, with no more than 3 variables (2 in a row), and approves exceptions on merit. That is Jio's own threshold, not TRAI's minimum fixed content: here the variable part is ${percent(variableShare)}${variableShare > 0.3 ? '; if Jio applies its 30%, ask for that exception on merit too' : ''}.`,
    );
  }
  add(
    'info',
    "UNVERIFIED: how the operator's portal checks each tag's characters (TRAI's Annexure-I lets #alphanumeric# hold letters, numbers and special characters). Kartha keeps every value to 30 characters, the limit Exotel's DLT guidance gives (TRAI's Annexure-I allows #alphanumeric# up to 40).",
  );

  section = 'Sample messages';
  for (const sample of filled) {
    if (!sample.parts) continue;
    const text = sample.parts.fixed.map((fixed, i) => fixed + (sample.parts!.variables[i]?.value ?? '')).join('');
    const plain = isPlainSms(text);
    const parts = smsParts(text);
    add('info', `${sample.label}: ${quoted(text)} (${text.length} characters, ${plain ? 'plain text' : 'Unicode'}, ${parts} SMS part${parts === 1 ? '' : 's'}).`);
    if (!plain && isPlainSms(message)) add('error', 'This sample is not plain text, so it would not match a plain-text template.');
    const misfits = sample.parts.variables.flatMap((v, i) => (fitsDltTag(v.tag, v.value) ? [] : [`variable ${i + 1} ({#${v.tag}#})`]));
    if (misfits.length) add('error', `Doesn't meet its tags' scrubbing rules: ${misfits.join(', ')}.`);
    else {
      const lengths = listed(sample.parts.variables.map((v) => String(v.value.length)));
      add('ok', `Every value meets its tag's rule (${[...new Set(sample.parts.variables.map((v) => `{#${v.tag}#} at most ${DLT_TAG_MAX_CHARS[v.tag]}`))].join(', ')}): ${lengths} characters.`);
    }
  }

  section = 'After the call';
  add(
    'info',
    "Each confirmation goes only after the caller's call has ended, as Exotel's Call Details reports it (a final status and an EndTime): asked after the read-back, at the call-end step and every minute by the scheduled check (netlify/functions/sms-reconcile.mts). One whose call Exotel doesn't report over within 25 minutes of the booking is never sent.",
  );
  add('info', "The same Exotel API key must be allowed to read Call Details (GET Calls) as well as send SMS: a live test call checks both (docs/INTEGRATIONS.md).");
  if (settings.config?.provider === 'mock') {
    add('info', settings.config.callStatus === 'exotel' ? "BOOKING_SMS_CALL_STATUS=exotel: the mock asks Exotel's real Call Details (read-only) and still sends nothing." : 'BOOKING_SMS_CALL_STATUS=mock: the mock counts a call as over at its call-end step, without asking Exotel.');
  }

  section = 'Owner verification codes';
  const otp = loadNotifyConfig(env, []);
  add(
    'info',
    `Account recovery codes use the same Exotel account and sender ID with their own template: ${otp.sms ? 'set up' : `missing ${otp.missing.sms.join(', ')}`}. BOOKING_SMS_ENABLED doesn't affect them.`,
  );

  section = 'Result';
  const ready = Boolean(settings.config) && !lines.some((line) => line.level === 'error');
  if (ready && settings.enabled) add('ok', 'Ready and switched on: the app sends booking SMS with these settings.');
  else if (ready) add('ok', 'Ready to switch on with BOOKING_SMS_ENABLED=true (after the checks in docs/INTEGRATIONS.md).');
  else add('error', 'Not ready: booking SMS stays off until every error above is fixed.');
  add('info', 'Nothing was sent, and no network request was made.');
  return { ready, enabled: settings.enabled, lines };
}
