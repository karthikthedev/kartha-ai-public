// @ts-check
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import react from '@astrojs/react';
import sitemap from '@astrojs/sitemap';
import netlify from '@netlify/vite-plugin';

// Local development only: load .env into process.env so the Netlify Functions served by
// `astro dev` can read DATABASE_URL and friends. Variables already set in the shell win.
// Netlify injects environment variables itself in production (there is no .env there).
const envFile = fileURLToPath(new URL('./.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

// `npm run dev` serves the API from a warm local process (scripts/dev-api.ts) and proxies /api to it.
// `npm run dev:netlify` (plain `astro dev`) leaves KARTHA_DEV_API unset and uses the Netlify function
// emulation below instead: identical behaviour, but every API call cold-starts the function.
const devApi = process.env.KARTHA_DEV_API;

// Pages that should never appear in the sitemap.
// /app (clinic dashboard), /admin (Kartha's admin dashboard) and /chat (customer chat) are application
// pages, not marketing pages.
const SITEMAP_EXCLUDE = ['/404', '/chat'];
const SITEMAP_EXCLUDE_PREFIXES = ['/app', '/admin'];

export default defineConfig({
  site: 'https://kartha.example',
  // Clean URLs: /chat is served from chat.html (Netlify serves extensionless paths).
  trailingSlash: 'never',
  build: {
    format: 'file',
  },
  // Astro 7 defaults to 'jsx' whitespace rules; `true` keeps normal HTML spacing between inline elements.
  compressHTML: true,
  vite: {
    server: devApi ? { proxy: { '/api': { target: devApi } } } : {},
    plugins: [
      // Serves netlify/functions (the /api/* routes) plus netlify.toml redirects and headers
      // inside `astro dev`. Dev-only: it does nothing during `astro build`.
      // Unused platform features are switched off on purpose. In particular, environment
      // variables are NOT pulled from the linked Netlify site (which also keeps Netlify AI
      // Gateway credentials out), so local dev can never pick up production DATABASE_URL or
      // ANTHROPIC_API_KEY values; use a local .env instead.
      netlify({
        functions: { enabled: !devApi },
        environmentVariables: { enabled: false },
        database: { enabled: false },
        blobs: { enabled: false },
        edgeFunctions: { enabled: false },
        images: { enabled: false },
      }),
    ],
  },
  integrations: [
    react(),
    sitemap({
      filter: (page) => {
        const path = new URL(page).pathname.replace(/\/$/, '');
        if (SITEMAP_EXCLUDE_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))) return false;
        return !SITEMAP_EXCLUDE.includes(path);
      },
    }),
  ],
});
