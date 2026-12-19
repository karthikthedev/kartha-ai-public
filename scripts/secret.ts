/** Prints a random secret suitable for KARTHA_HASH_SECRET or OWNER_SIGNUP_CODE. */
import { randomBytes } from 'node:crypto';

console.log(randomBytes(32).toString('base64url'));
