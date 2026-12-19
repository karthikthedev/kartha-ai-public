/**
 * India's DLT rules for SMS content templates, as far as Kartha's booking confirmation needs them:
 * reading an approved template's fixed text and tagged variables, each tag's scrubbing rule, and
 * keeping the text Kartha sends plain (GSM) when the template is. Nothing here talks to a network.
 *
 * Official sources (TRAI directions to the operators; docs/INTEGRATIONS.md quotes them):
 * - 16 Feb 2023, 17(f)-(g): two variables, a third in exigency; variables "non-contiguous and not
 *   separated with space, comma and/or any other special characters".
 * - 12 May 2023, 7(a)-(b): more than three variables "in special circumstances and on requisition with
 *   reasons and proper justification from Principal Entity", each pre-tagged, with a "minimum thirty
 *   percent characters in the content template" fixed; contiguous variables of the same type only where
 *   a value can't fit "within the limit of thirty characters".
 * - 18 Nov 2025, Annexure-I: the purpose tags and their validation and scrubbing rules (below).
 * Each operator may validate more strictly on its own portal: that is the operator's to confirm.
 *
 * Exotel keeps its own copy of each template in its SMS settings, with its own placeholders: "%d for numeric
 * and %s for alphanumeric strings and {#var#} for both" (Exotel support, "How to send SMS using Exotel with
 * DLT Template Scrubbing?", modified 7 Mar 2023). The fixed text is the same as on the DLT portal; only the
 * placeholders differ, and the SMS that goes holds values, never placeholders.
 */

/**
 * Variable tags: the purpose tags of TRAI's direction of 18 Nov 2025 (#number# is another name for
 * #numeric#), and the untagged {#var#} of templates registered before it.
 */
export const DLT_TAGS = ['var', 'numeric', 'number', 'alphanumeric', 'url', 'urlott', 'cbn', 'email'] as const;
export type DltTag = (typeof DLT_TAGS)[number];

/** A value's limit: "the limit of thirty characters" (TRAI, 12 May 2023, 7(b)). */
export const DLT_VARIABLE_CHARS = 30;

/**
 * The most characters Kartha puts in a variable, by tag: 30 for every tag. TRAI's Annexure-I would let
 * #alphanumeric# hold more ("Not more than 40 Characters will be allowed in scrubbing"), but Exotel's DLT
 * guidance allows "a replacement of up to 30 characters" in a variable, and the owner set 30 for every
 * variable (3 Dec 2026), so no operator's count can refuse a value for its length.
 */
export const DLT_TAG_MAX_CHARS: Record<DltTag, number> = { var: 30, numeric: 30, number: 30, alphanumeric: 30, url: 30, urlott: 30, cbn: 30, email: 30 };

/** The tags whose values must be registered (whitelisted) first: links, app links and callback numbers, and email. */
export const DLT_WHITELIST_TAGS: readonly DltTag[] = ['url', 'urlott', 'cbn', 'email'];

/** At least this share of a template with more than three variables must be fixed text (TRAI, 12 May 2023, 7(a)(iii)). */
export const DLT_MIN_FIXED_SHARE = 0.3;

/**
 * Whether a value meets its tag's scrubbing rule (Annexure-I) within Kartha's 30 characters: #numeric#
 * "Must be digits only. No alphabets or special chars allowed."; #alphanumeric# "Letters + Numbers allowed,
 * Special chars"; {#var#} anything. Kartha sends no link, callback number or email, so those tags never fit.
 */
export function fitsDltTag(tag: DltTag, value: string): boolean {
  if (value.length > DLT_TAG_MAX_CHARS[tag]) return false;
  if (tag === 'numeric' || tag === 'number') return /^\d+$/.test(value);
  return tag === 'var' || tag === 'alphanumeric';
}

/** A DLT variable ({#tag#}), or one of Exotel's own placeholders (%s, %d). */
const VARIABLE = /\{#([^#{}]*)#\}|%[sd]/g;

/** The tag each of Exotel's own placeholders stands for: %s text (as #alphanumeric#), %d digits (as #numeric#). */
export const EXOTEL_PLACEHOLDER_TAGS = { '%s': 'alphanumeric', '%d': 'numeric' } as const satisfies Record<string, DltTag>;

/** How Exotel's copy writes a variable of each tag ({#var#} stays {#var#}, which Exotel takes for either). */
const EXOTEL_PLACEHOLDERS: Partial<Record<DltTag, string>> = { numeric: '%d', number: '%d', alphanumeric: '%s', var: '{#var#}' };

/** A template's fixed text, split around its variables (one more part than tags), and the tags in order. */
export type DltTemplate = { fixed: string[]; tags: DltTag[] };

/**
 * Reads an approved template, e.g. "Token {#numeric#} is booked. -Kartha", or names the first unknown tag.
 * Exotel's copy reads the same: "Token %d is booked. -Kartha" has the same fixed text and a #numeric# variable.
 */
export function parseDltTemplate(text: string): DltTemplate | { unknownTag: string } {
  const fixed: string[] = [];
  const tags: DltTag[] = [];
  let from = 0;
  for (const match of text.matchAll(VARIABLE)) {
    const tag = match[1] ?? EXOTEL_PLACEHOLDER_TAGS[match[0] as keyof typeof EXOTEL_PLACEHOLDER_TAGS];
    if (!(DLT_TAGS as readonly string[]).includes(tag)) return { unknownTag: tag };
    fixed.push(text.slice(from, match.index));
    tags.push(tag as DltTag);
    from = match.index + match[0].length;
  }
  fixed.push(text.slice(from));
  return { fixed, tags };
}

/** Exotel's placeholder for a variable of this tag, or null for a link, number or email tag. */
export const exotelPlaceholder = (tag: DltTag): string | null => EXOTEL_PLACEHOLDERS[tag] ?? null;

/**
 * The template as Exotel's SMS settings should hold it: the same fixed text, with %s, %d or {#var#} in place
 * of each variable. Null when a tag has no Exotel placeholder Kartha knows (a link, number or email).
 */
export function exotelTemplateText(template: DltTemplate): string | null {
  if (template.tags.some((tag) => exotelPlaceholder(tag) === null)) return null;
  return template.fixed.map((fixed, i) => fixed + (i < template.tags.length ? (exotelPlaceholder(template.tags[i]) ?? '') : '')).join('');
}

/**
 * Why a template text can't be the text the portal approved, though it reads the same on a web page, or
 * null: HTML ("&amp;", "<br />") or a space that isn't a plain one (a non-breaking or zero-width space).
 * Exotel's SMS settings page shows its copy that way ("&" as "&amp;", every space as a non-breaking one, a
 * line break as "<br />"), so text copied from it would make the SMS differ from the approved template.
 */
export function copiedTextProblem(text: string): string | null {
  if (/&(?:[a-z]+|#\d+|#x[0-9a-f]+);/i.test(text)) return 'an HTML entity such as &amp; (put & itself)';
  if (/<\/?[a-z][^>]*>/i.test(text)) return 'an HTML tag such as <br /> (put a line break itself)';
  if (/[\u{a0}\u{2000}-\u{200b}\u{202f}\u{205f}\u{3000}\u{feff}]/u.test(text)) return 'a non-breaking or zero-width space (put a plain space)';
  return null;
}

/**
 * The places where two variables follow each other with no word between them, only spaces or punctuation
 * (as "{#var#}, {#var#}"): index i means variables i+1 and i+2, counting from 1. TRAI's direction of 16 Feb
 * 2023 asks for variables "not separated with space, comma and/or any other special characters"; the
 * operator decides whether to allow them.
 */
export function joinedVariables(template: DltTemplate): number[] {
  return template.fixed.slice(1, -1).flatMap((between, i) => (/[\p{L}\p{N}]/u.test(between) ? [] : [i]));
}

/**
 * Plain SMS text: printable ASCII and line breaks, without the backtick, which GSM 03.38 lacks. Exotel
 * sends such text as plain GSM; anything else goes as Unicode, which doesn't match a plain-text template.
 */
const PLAIN = /^[\n\r\x20-\x5F\x61-\x7E]*$/;
export const isPlainSms = (text: string) => PLAIN.test(text);

/**
 * Makes a value plain where that loses nothing: accented Latin letters lose their accents, and
 * typographic quotes, dashes, spaces and the ellipsis become their ASCII forms. Text in another script
 * stays as it is (and isPlainSms then refuses it).
 */
export function toPlainSms(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[‘’‚‛′]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .replace(/[‐-―−]/g, '-')
    .replace(/[  -   　]/g, ' ')
    .replace(/[­​]/g, '')
    .replace(/…/g, '...');
}

/** GSM characters that take two of a plain SMS's 160 places. */
const GSM_EXTENDED = /[\^{}\\[\]~|]/g;

/** How many SMS parts a text takes: 160 plain characters (153 each when split), or 70 Unicode ones (67). */
export function smsParts(text: string): number {
  if (isPlainSms(text)) {
    const length = text.length + (text.match(GSM_EXTENDED)?.length ?? 0);
    return length <= 160 ? 1 : Math.ceil(length / 153);
  }
  return text.length <= 70 ? 1 : Math.ceil(text.length / 67);
}
