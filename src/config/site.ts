/**
 * Site-wide settings. These are neutral placeholders for the public repository: set your own values
 * (or read them from the environment) when you deploy a copy.
 */

export const site = {
  name: 'Kartha',
  /** The product's public name. */
  productName: 'Kartha AI',
  url: 'https://kartha.example',
  domain: 'kartha.example',
  email: 'support@kartha.example',
  tagline: 'Business communication and front-desk automation for Indian businesses, starting with clinics.',
  description:
    'Kartha AI automates calls, appointments and bookings, starting with clinics: keypad phone booking and a clinic dashboard.',
  locale: 'en_IN',
  themeColor: '#fbf8f3',
  ogImage: '/icon-512.png',
  ogImageAlt: 'Kartha AI logo.',
} as const;

export type NavItem = { label: string; href: string };

/** The clinic dashboard. "Clinic Login" always points here and never to /admin (the operator dashboard). */
export const clinicLogin = { label: 'Clinic Login', href: '/app' } as const;

export const primaryNav: NavItem[] = [
  { label: 'Chat demo', href: '/chat' },
];

export const cta = {
  primary: { label: 'Chat demo', href: '/chat' },
} as const;

export const footerNav: { title: string; links: NavItem[] }[] = [
  {
    title: 'Project',
    links: [
      { label: clinicLogin.label, href: clinicLogin.href },
      { label: 'Chat demo', href: '/chat' },
    ],
  },
];
