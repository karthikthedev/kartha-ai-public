import { site } from '../../config/site.ts';

/**
 * The account emails. Plain text only: no tracking, and nothing to render or escape. None of them
 * claims that anything was delivered; they only describe what happened to the account.
 */

const footer = `\n\n— Kartha (${site.domain})\nThis is an automatic security email about your Kartha owner account. Questions: ${site.email}`;

/** A date and time in India, e.g. "16 Oct 2026, 9:30 pm IST". */
export const istDateTime = (date: Date) =>
  `${new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' }).format(date)} IST`;

export const accountEmails = {
  passwordReset: (link: string, minutes: number) => ({
    subject: 'Reset your Kartha password',
    text: `Someone asked to reset the password for the Kartha account that uses this email address.\n\nTo choose a new password, open this link within ${minutes} minutes. It works once:\n${link}\n\nIf you didn't ask for this, ignore this email. Your password stays the same.${footer}`,
  }),

  passwordChanged: (otherDevicesOnly: boolean) => ({
    subject: 'Your Kartha password was changed',
    text: `The password for your Kartha account was just changed, and ${otherDevicesOnly ? 'every other device was' : 'every device was'} signed out.\n\nIf you didn't do this, contact us straight away at ${site.email}.${footer}`,
  }),

  phoneVerified: (maskedPhone: string) => ({
    subject: 'A mobile number was added to your Kartha account',
    text: `The mobile number ${maskedPhone} was verified on your Kartha account. It can now be used to look up this login email address if you forget it.\n\nIf you didn't do this, sign in, remove the number in Settings and change your password, or contact ${site.email}.${footer}`,
  }),

  emailLookedUp: (maskedPhone: string) => ({
    subject: 'Your Kartha login email was looked up',
    text: `Someone used the mobile number ${maskedPhone}, verified on your Kartha account, to look up the email address you sign in with. Your password and account were not changed.\n\nIf that wasn't you, contact ${site.email}.${footer}`,
  }),

  recoveryStarted: (notBefore: Date) => ({
    subject: 'Request to move your Kartha account to a new email address',
    text: `We received a request to move the Kartha account that uses this email address to a different email address, from someone who says they can no longer reach this inbox or their phone.\n\nIf that was you, there's nothing to do. The change takes effect after ${istDateTime(notBefore)}.\n\nIf it wasn't you, reply to this email or contact ${site.email} before then and we'll stop it.${footer}`,
  }),

  recoveryCompleted: (link: string, hours: number) => ({
    subject: 'Set a new password for your Kartha account',
    text: `Your Kartha account now uses this email address. To finish recovering it, choose a new password within ${hours} hours. The link works once:\n${link}\n\nYour business, settings, enquiries and conversations are unchanged. If you didn't ask us to recover a Kartha account, contact ${site.email}.${footer}`,
  }),

  clinicInvite: (clinicName: string, link: string, expiresAt: Date) => ({
    subject: `Set up your Kartha account for ${clinicName}`,
    text: `Kartha has set up ${clinicName} for you. To manage its doctors, calendars and bookings, open this link and choose your password. It works once, until ${istDateTime(expiresAt)}:\n${link}\n\nIf you weren't expecting this, ignore this email or contact ${site.email}.${footer}`,
  }),
};
