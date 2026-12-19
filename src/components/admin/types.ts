import type { BookingSettings } from '../app/api';

/** Response shapes of the admin API (/api/admin/…). */

export type AdminClinic = {
  id: string;
  name: string;
  category: string;
  city: string | null;
  timezone: string;
  contactPhone: string | null;
  contactEmail: string | null;
  createdAt: string;
  deactivatedAt: string | null;
  deactivationReason: string | null;
  booking: BookingSettings;
  chatEnabled: boolean;
  /** This clinic's own booking SMS switch; SMS goes only while Kartha's own switch is on too (bookingSmsService). */
  bookingSmsEnabled: boolean;
  doctors: { active: number; total: number };
  owners: number;
  upcomingBookings: number;
  pendingInvites: number;
};

export type Invite = { id: string; email: string; status: 'pending' | 'accepted' | 'revoked' | 'expired'; createdAt: string; expiresAt: string; acceptedAt: string | null; revokedAt: string | null };

export type ClinicDetail = {
  clinic: AdminClinic;
  owners: { name: string; email: string; createdAt: string; lastLoginAt: string | null }[];
  invites: Invite[];
  /** Kartha's own booking SMS switch: off, the local mock (nothing is sent) or Exotel (real SMS). */
  bookingSmsService: 'off' | 'mock' | 'exotel';
};

export type ActivityEvent = { kind: 'setup' | 'booking'; action: string; actor: 'caller' | 'clinic' | 'admin'; by: string; at: string; details: Record<string, unknown> | null };
