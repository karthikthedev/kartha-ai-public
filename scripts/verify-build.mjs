#!/usr/bin/env node
/**
 * Post-build verification for the static site in dist/.
 *
 *   npm run verify        → astro check + astro build + these checks
 *   npm run verify:build  → these checks only (after a build)
 *
 * Checks: page metadata, canonical/noindex rules, internal links and anchors, ARIA/label references,
 * duplicate ids, sitemap/robots, required public assets,
 * accidental secrets, placeholder leaks and asset sizes. Exits non-zero on any failure.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

const root = resolve(import.meta.dirname, '..');
const dist = join(root, 'dist');
const SITE = 'https://kartha.example';

const failures = [];
const warnings = [];
const fail = (msg) => failures.push(msg);
const warn = (msg) => warnings.push(msg);

if (!existsSync(dist)) {
  console.error('dist/ not found. Run `npm run build` first.');
  process.exit(1);
}

function walk(dir, skip = new Set()) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    if (skip.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full, skip));
    else out.push(full);
  }
  return out;
}

const distFiles = walk(dist);
const toRoute = (file) => {
  const rel = relative(dist, file).replace(/\\/g, '/');
  return rel === 'index.html' ? '/' : `/${rel.replace(/\.html$/, '')}`;
};

/** @type {Map<string, {html: string, ids: string[]}>} */
const pages = new Map();
for (const file of distFiles.filter((f) => f.endsWith('.html'))) {
  const html = readFileSync(file, 'utf8');
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  pages.set(toRoute(file), { html, ids });
}

const appPages = ['/chat', '/app', '/app/login', '/app/signup', '/app/accept-invite', '/admin'];
const expectedPages = ['/', '/404', ...appPages];
const indexable = ['/'];
const alwaysNoindex = ['/404', ...appPages];
for (const route of expectedPages) if (!pages.has(route)) fail(`Missing page: ${route}`);

const netlifyToml = readFileSync(join(root, 'netlify.toml'), 'utf8');
const redirectSources = new Set([...netlifyToml.matchAll(/from\s*=\s*"([^"]+)"/g)].map((m) => m[1]));

// ---------- Per-page checks ----------
for (const [route, { html, ids }] of pages) {
  const first = (re) => html.match(re)?.[1];

  const title = first(/<title>([^<]*)<\/title>/);
  if (!title) fail(`${route}: missing <title>`);
  else if (title.length > 75) warn(`${route}: long title (${title.length} chars)`);

  const description = first(/<meta name="description" content="([^"]*)"/);
  if (!description) fail(`${route}: missing meta description`);
  else if (description.length > 175) warn(`${route}: long meta description (${description.length} chars)`);

  if (!/<html lang="en-IN"/.test(html)) fail(`${route}: <html> is missing lang="en-IN"`);
  if (!/<meta name="viewport"/.test(html)) fail(`${route}: missing viewport meta`);
  if (!/<main id="main"/.test(html)) fail(`${route}: missing <main id="main">`);
  if (!/class="skip-link" href="#main"/.test(html)) fail(`${route}: missing skip link`);

  const h1Count = (html.match(/<h1[\s>]/g) ?? []).length;
  if (h1Count !== 1) fail(`${route}: expected exactly one <h1>, found ${h1Count}`);

  for (const key of ['og:title', 'og:description', 'og:image', 'twitter:card']) {
    if (!html.includes(`"${key}"`)) fail(`${route}: missing ${key}`);
  }

  const canonical = first(/<link rel="canonical" href="([^"]*)"/);
  if (route === '/404') {
    if (canonical) fail('/404 must not declare a canonical URL');
  } else {
    const expected = route === '/' ? `${SITE}/` : `${SITE}${route}`;
    if (canonical !== expected) fail(`${route}: canonical is "${canonical}", expected "${expected}"`);
  }

  const noindex = /<meta name="robots" content="noindex/.test(html);
  if (alwaysNoindex.includes(route) && !noindex) fail(`${route}: should be noindex`);
  if (indexable.includes(route) && noindex) fail(`${route}: should be indexable`);

  // JSON-LD must be valid JSON
  for (const m of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    try {
      JSON.parse(m[1]);
    } catch {
      fail(`${route}: invalid JSON-LD`);
    }
  }

  // Duplicate ids
  const seen = new Set();
  for (const id of ids) {
    if (seen.has(id)) fail(`${route}: duplicate id "${id}"`);
    seen.add(id);
  }

  // ARIA and label references must resolve within the page
  for (const m of html.matchAll(/\s(aria-labelledby|aria-describedby|aria-controls)="([^"]+)"/g)) {
    for (const ref of m[2].split(/\s+/)) if (!seen.has(ref)) fail(`${route}: ${m[1]} references missing id "${ref}"`);
  }
  for (const m of html.matchAll(/<label[^>]*\sfor="([^"]+)"/g)) {
    if (!seen.has(m[1])) fail(`${route}: <label for="${m[1]}"> has no matching control`);
  }

  // Images need alt text
  for (const m of html.matchAll(/<img\b[^>]*>/g)) if (!/\salt="/.test(m[0])) fail(`${route}: <img> without alt`);

  // Internal links and anchors
  for (const m of html.matchAll(/\shref="([^"]+)"/g)) {
    const href = m[1].replace(/&amp;/g, '&');
    if (/^(mailto:|tel:)/.test(href)) continue;
    if (/^https?:/.test(href)) {
      if (href.startsWith('http://')) fail(`${route}: insecure link ${href}`);
      continue;
    }
    const [pathPart, hash] = href.split('#');
    const target = pathPart === '' ? route : pathPart.replace(/\/$/, '') || '/';
    if (extname(target)) {
      if (!existsSync(join(dist, target))) fail(`${route}: broken asset link ${href}`);
      continue;
    }
    if (redirectSources.has(target)) continue;
    const page = pages.get(target);
    if (!page) {
      fail(`${route}: broken link ${href}`);
      continue;
    }
    if (hash && !page.ids.includes(hash)) fail(`${route}: link ${href} points to a missing anchor`);
  }

  // Script/asset references
  for (const m of html.matchAll(/\s(?:src|component-url|renderer-url)="(\/[^"]+)"/g)) {
    if (!existsSync(join(dist, m[1]))) fail(`${route}: missing asset ${m[1]}`);
  }

  // Clinic Login must open the clinic dashboard (/app), and the marketing site must never link to Kartha's
  // admin dashboard. Every <a> whose text says "Clinic Login" or that carries data-clinic-login is checked.
  if (!route.startsWith('/app') && !route.startsWith('/admin')) {
    for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)) {
      const href = m[1].match(/\shref="([^"]*)"/)?.[1] ?? '';
      const text = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      const isLogin = /\sdata-clinic-login\b/.test(m[1]) || /clinic login/i.test(text);
      if (isLogin && href !== '/app') fail(`${route}: Clinic Login link points to "${href}", expected "/app"`);
      if (/^(https:\/\/kartha\.example)?\/admin(\/|$|#|\?)/.test(href)) fail(`${route}: links to the admin dashboard (${href})`);
    }
  }
  if (/localhost|127\.0\.0\.1/.test(html)) fail(`${route}: references localhost`);
}

// ---------- Sitemap, robots and public assets ----------
const sitemapPath = join(dist, 'sitemap-0.xml');
if (!existsSync(join(dist, 'sitemap-index.xml')) || !existsSync(sitemapPath)) {
  fail('Sitemap files are missing');
} else {
  const sitemap = readFileSync(sitemapPath, 'utf8');
  const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  for (const route of indexable) {
    const url = route === '/' ? `${SITE}/` : `${SITE}${route}`;
    if (!locs.includes(url)) fail(`Sitemap is missing ${url}`);
  }
  for (const loc of locs) {
    if (/404|\/chat$|\/(app|admin)(\/|$)/.test(loc)) fail(`Sitemap should not include ${loc}`);
  }
}

const robots = existsSync(join(dist, 'robots.txt')) ? readFileSync(join(dist, 'robots.txt'), 'utf8') : '';
if (!robots.includes(`Sitemap: ${SITE}/sitemap-index.xml`)) fail('robots.txt is missing or does not reference the sitemap');
if (/Disallow:\s*\/\s*$/m.test(robots)) fail('robots.txt blocks the whole site');

for (const asset of ['favicon.ico', 'favicon.svg', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png', 'site.webmanifest']) {
  if (!existsSync(join(dist, asset))) fail(`Missing public asset: ${asset}`);
}

// ---------- Secrets ----------
const secretPatterns = [
  ['AWS access key', /AKIA[0-9A-Z]{16}/],
  ['Private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['Stripe live key', /sk_live_[0-9a-zA-Z]{10,}/],
  ['Anthropic key', /sk-ant-[A-Za-z0-9_-]{20,}/],
  ['OpenAI-style key', /\bsk-[A-Za-z0-9]{32,}\b/],
  ['GitHub token', /\b(ghp|gho|ghs|ghu)_[A-Za-z0-9]{30,}\b|github_pat_[A-Za-z0-9_]{20,}/],
  ['Slack token', /xox[abprs]-[A-Za-z0-9-]{10,}/],
  ['Netlify token', /\bnfp_[A-Za-z0-9]{20,}\b/],
  ['Google API key', /AIza[0-9A-Za-z_-]{35}/],
  ['Hard-coded credential', /(api[_-]?key|secret|password|auth[_-]?token)\s*[:=]\s*["'][^"'\s]{12,}["']/i],
];
const textExt = new Set(['.html', '.js', '.mjs', '.ts', '.tsx', '.astro', '.css', '.json', '.xml', '.txt', '.toml', '.md', '.webmanifest', '.svg']);
const scanFiles = [
  ...distFiles,
  ...walk(join(root, 'src')),
  ...walk(join(root, 'scripts')),
  ...walk(join(root, 'public')),
  ...walk(join(root, 'netlify')),
  ...walk(join(root, 'db')),
  ...['netlify.toml', 'astro.config.mjs', 'package.json', 'README.md', '.env.example'].map((f) => join(root, f)).filter(existsSync),
].filter((f) => textExt.has(extname(f)) || f.endsWith('.env.example') || f.endsWith('.mts') || f.endsWith('.sql'));
for (const file of scanFiles) {
  const content = readFileSync(file, 'utf8');
  for (const [label, re] of secretPatterns) {
    if (re.test(content)) fail(`Possible secret (${label}) in ${relative(root, file)}`);
  }
}

// Server-only code must never reach browser bundles (an island importing src/server by mistake).
const serverOnly = [/DATABASE_URL/, /ANTHROPIC_API_KEY/, /KARTHA_HASH_SECRET/, /pg-protocol/, /api\.anthropic\.com/];
for (const file of distFiles.filter((f) => f.endsWith('.js'))) {
  const content = readFileSync(file, 'utf8');
  for (const re of serverOnly) if (re.test(content)) fail(`Server-only code (${re.source}) found in browser bundle ${relative(root, file)}`);
}
for (const entry of readdirSync(root)) {
  if (/^\.env(\..+)?$/.test(entry) && entry !== '.env.example') warn(`Local env file present: ${entry} (make sure it is gitignored)`);
}

// ---------- Size report ----------
const sizeOf = (files) =>
  files.reduce(
    (acc, f) => {
      const buf = readFileSync(f);
      return { raw: acc.raw + buf.length, gz: acc.gz + gzipSync(buf).length };
    },
    { raw: 0, gz: 0 },
  );
const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
const js = sizeOf(distFiles.filter((f) => f.endsWith('.js')));
const css = sizeOf(distFiles.filter((f) => f.endsWith('.css')));
console.log('\nAsset sizes (raw / gzip)');
console.log(`  JavaScript: ${kb(js.raw)} / ${kb(js.gz)}`);
console.log(`  CSS:        ${kb(css.raw)} / ${kb(css.gz)}`);
for (const [route, { html }] of pages) {
  console.log(`  ${route.padEnd(13)} HTML ${kb(Buffer.byteLength(html))} / ${kb(gzipSync(html).length)}`);
}

// ---------- Result ----------
console.log(`\nChecked ${pages.size} pages and ${scanFiles.length} files for secrets.`);
if (warnings.length) {
  console.log(`\n${warnings.length} warning(s):`);
  for (const w of warnings) console.log(`  ⚠ ${w}`);
}
if (failures.length) {
  console.error(`\n${failures.length} failure(s):`);
  for (const f of failures) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log('\n✓ All build checks passed.');
