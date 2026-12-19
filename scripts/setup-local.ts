/**
 * Creates a local .env for development from .env.example, with fresh random secrets and the offline
 * AI mock switched on (so no API key or real data is needed). Refuses to overwrite an existing .env.
 *
 *   npm run setup:local
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

if (existsSync('.env')) {
  console.error('.env already exists; leaving it unchanged. Delete it first to regenerate.');
  process.exit(1);
}

const secret = () => randomBytes(32).toString('base64url');
const env = readFileSync('.env.example', 'utf8')
  .replace(/^KARTHA_HASH_SECRET=.*$/m, `KARTHA_HASH_SECRET=${secret()}`)
  .replace(/^OWNER_SIGNUP_CODE=.*$/m, `OWNER_SIGNUP_CODE=${secret().slice(0, 20)}`)
  .replace(/^AI_PROVIDER=.*$/m, 'AI_PROVIDER=mock');
writeFileSync('.env', env, { flag: 'wx' });

console.log('Created .env for local development (offline AI mock on, local PGlite database).');
console.log('Next: npm run db:local (keep it running), then npm run db:migrate, npm run db:seed and npm run dev.');
console.log('For real AI replies, set AI_PROVIDER (gemini, kie or anthropic) and that provider’s key in .env, then run npm run ai:check.');
