/**
 * Adds a fictional demo business with approved information and an owner account, for local testing
 * without real customer data. Prints the generated password once. Safe to re-run (skips if present).
 *
 *   npm run db:seed
 *   npm run db:seed -- --reset-password   new random password for the demo owner
 *
 * Refuses to run against anything but a local database unless --allow-remote is given.
 */
import { existsSync } from 'node:fs';
import { createDatabase, one } from '../src/server/db/client.ts';
import { databaseHost, isLocalHost, readDatabaseUrl, UNREADABLE_DATABASE_URL } from '../src/server/db/target.ts';
import { hashPassword, randomToken } from '../src/server/security.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set. Run `npm run setup:local` first.');
  process.exit(1);
}
const target = readDatabaseUrl(url);
if (!target) {
  console.error(`${UNREADABLE_DATABASE_URL} Nothing was changed.`);
  process.exit(1);
}
const host = databaseHost(target);
if (!isLocalHost(host) && !process.argv.includes('--allow-remote')) {
  console.error(`DATABASE_URL points at ${host}, not a local database. Seeding demo data there needs --allow-remote.`);
  process.exit(1);
}

const OWNER_EMAIL = 'demo-owner@example.com';
const knowledge: [kind: string, title: string, content: string][] = [
  ['hours', 'Clinic timings', 'Monday to Saturday: 10 am to 8 pm.\nSunday: closed.\nOpen on most public holidays from 10 am to 2 pm; call ahead.'],
  ['services', 'Treatments', 'General check-ups, teeth cleaning, fillings, root canal treatment, crowns, teeth whitening and braces consultations. We do not offer dental implants.'],
  ['prices', 'Consultation and cleaning', 'Consultation: ₹500 (waived if you go ahead with treatment the same day).\nTeeth cleaning and polishing: ₹1,200.\nTeeth whitening: from ₹6,000. Exact prices for other treatments are given after a check-up.'],
  ['location', 'Address and parking', '2nd floor, 14 Example Road, Indiranagar, Bengaluru (fictional demo address).\nFree customer parking in the basement.'],
  ['contact', 'Phone and WhatsApp', 'Call or WhatsApp the clinic on 080 0000 0000 (demo number).'],
  ['policies', 'Appointments and cancellations', 'Appointments are confirmed by the clinic team by phone. Please give 24 hours notice to cancel or reschedule.'],
  ['faq', 'Insurance', 'We accept cashless claims from selected insurers. Bring your insurance card and photo ID; the front desk will check your policy.'],
];

const db = createDatabase(url);
try {
  const existing = await db.query(`SELECT 1 FROM users WHERE email = $1`, [OWNER_EMAIL]);
  if (existing.rowCount && process.argv.includes('--reset-password')) {
    const password = randomToken(12);
    await db.query(`UPDATE users SET password_hash = $2 WHERE email = $1`, [OWNER_EMAIL, await hashPassword(password)]);
    await db.query(`DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE email = $1)`, [OWNER_EMAIL]);
    console.log(`✓ New password for ${OWNER_EMAIL}: ${password}   (shown once; local test account)`);
  } else if (existing.rowCount) {
    console.log(`Demo data already present (owner ${OWNER_EMAIL}). Nothing to do. Use --reset-password for a new password.`);
  } else {
    const password = randomToken(12);
    const publicKey = await db.transaction(async (tx) => {
      const userId = one(
        await tx.query<{ id: string }>(`INSERT INTO users (email, password_hash, name) VALUES ($1, $2, 'Demo Owner') RETURNING id`, [OWNER_EMAIL, await hashPassword(password)]),
      ).id;
      const business = one(
        await tx.query<{ id: string; public_key: string }>(
          `INSERT INTO businesses (name, category, city, public_key, greeting, handoff_message, chat_enabled)
           VALUES ('Harbour Dental Care (demo)', 'clinic', 'Bengaluru', $1,
                   'Namaste! I''m the clinic''s virtual assistant. How can I help?',
                   'For dental pain or an emergency, call the clinic on 080 0000 0000 (demo number).', true)
           RETURNING id, public_key`,
          [randomToken(18)],
        ),
      );
      await tx.query(`INSERT INTO memberships (business_id, user_id) VALUES ($1, $2)`, [business.id, userId]);
      for (const [kind, title, content] of knowledge) {
        await tx.query(
          `INSERT INTO knowledge_items (business_id, kind, title, content, status, approved_at, approved_by) VALUES ($1, $2, $3, $4, 'approved', now(), $5)`,
          [business.id, kind, title, content, userId],
        );
      }
      return business.public_key;
    });
    console.log('✓ Created the fictional demo business "Harbour Dental Care (demo)".');
    console.log(`  Owner sign-in:  ${OWNER_EMAIL} / ${password}   (shown once; local test account)`);
    console.log(`  Customer chat:  /chat?b=${publicKey}`);
  }
} finally {
  await db.close();
}
