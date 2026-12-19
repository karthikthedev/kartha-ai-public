/** Phone number helpers shared by the AI tools (customer numbers) and owner accounts. */

/**
 * Normalises a phone number. Indian numbers become E.164 (+91XXXXXXXXXX): 10-digit mobiles,
 * 0-prefixed STD numbers and 91-prefixed numbers. Other international numbers need a leading +,
 * then a country code, which never starts with 0 (E.164; the businesses.contact_phone CHECK too).
 */
export function normalisePhone(raw: string): string | null {
  const trimmed = raw.trim();
  const plus = trimmed.startsWith('+');
  const digits = trimmed.replace(/[\s\-().]/g, '').replace(/^\+/, '');
  if (!/^\d+$/.test(digits)) return null;
  if (plus) return digits.length >= 8 && digits.length <= 15 && digits[0] !== '0' ? `+${digits}` : null;
  if (/^[6-9]\d{9}$/.test(digits)) return `+91${digits}`;
  if (/^0\d{10}$/.test(digits)) return `+91${digits.slice(1)}`;
  if (/^91\d{10}$/.test(digits)) return `+${digits}`;
  return null;
}

/** An Indian mobile number in E.164 form: the only kind Kartha can text a code to (Exotel, DLT rules). */
export const INDIAN_MOBILE = /^\+91[6-9]\d{9}$/;

/** The number as an Indian mobile in E.164 form, or null if it is anything else (landline, foreign, invalid). */
export function normaliseIndianMobile(raw: string): string | null {
  const phone = normalisePhone(raw);
  return phone && INDIAN_MOBILE.test(phone) ? phone : null;
}

/** "+919845012345" → "+91 ••••••2345", for messages that must not show the whole number. */
export function maskPhone(phone: string): string {
  return `${phone.slice(0, 3)} ••••••${phone.slice(-4)}`;
}
