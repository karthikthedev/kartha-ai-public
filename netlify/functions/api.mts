import type { Config, Context } from '@netlify/functions';
import { handleApiRequest } from '../../src/server/main.ts';

/** The Kartha API: every /api/* request (see src/server/app.ts for the routes). */
export default (req: Request, context: Context) =>
  handleApiRequest(req, { clientIp: context.ip, waitUntil: (promise) => context.waitUntil(promise) });

export const config: Config = { path: '/api/*' };
