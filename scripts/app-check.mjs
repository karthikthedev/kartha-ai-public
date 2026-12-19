#!/usr/bin/env node
/**
 * End-to-end check of the clinic dashboard (and, optionally, the admin dashboard) in headless Chrome
 * (DevTools Protocol, no extra deps).
 *
 *   npm run db:local      (keep running)       npm run dev   (keep running, with KARTHA_AI_MODE=mock)
 *   npm run test:app      (or: node scripts/app-check.mjs --screenshots)
 *
 * An owner signs up and onboards, sees that no chat screens remain, adds a doctor with weekly hours,
 * then pre-books a slot in the doctor's calendar, confirms it, backs out of cancelling it ("Go Back")
 * and then cancels it ("Confirm Cancellation"), checking the slot's status after each step; then the
 * account settings and recovery pages. With ADMIN_EMAIL and ADMIN_PASSWORD (an account granted with
 * `npm run admin:grant`), it also checks that the clinic owner is kept out of /admin, and that the
 * admin finds the clinic, sees the same booking, and deactivates and reactivates it. Also checks
 * console errors, failed requests, unlabeled form controls and horizontal overflow on phones.
 *
 * Options: BASE_URL (default http://127.0.0.1:4321), CHROME_PATH. Needs OWNER_SIGNUP_CODE (env or .env).
 * Creates a uniquely named test account and business on each run, so it refuses a non-local BASE_URL
 * unless --allow-remote is passed.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
if (existsSync(join(root, '.env'))) process.loadEnvFile(join(root, '.env'));
const BASE = (process.env.BASE_URL ?? 'http://127.0.0.1:4321').replace(/\/$/, '');
const SIGNUP_CODE = process.env.OWNER_SIGNUP_CODE;
const SCREENSHOTS = process.argv.includes('--screenshots');
const OUT = join(root, 'qa');
if (!SIGNUP_CODE) {
  console.error('OWNER_SIGNUP_CODE is not set (run `npm run setup:local`).');
  process.exit(1);
}
// This check creates accounts, businesses and leads, so never point it at a real deployment by accident.
if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(BASE).hostname) && !process.argv.includes('--allow-remote')) {
  console.error(`BASE_URL is ${BASE}. This check writes test data, so it only runs against a local server unless you pass --allow-remote.`);
  process.exit(1);
}

const chrome = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
]
  .filter(Boolean)
  .find((p) => existsSync(p));
if (!chrome) {
  console.error('Chrome not found. Set CHROME_PATH.');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
/** Every page opened, so a run that stops early can still report their errors. */
const openedPages = [];
let lastTimeout = '';
const check = (cond, name, detail = '') => {
  results.push({ ok: Boolean(cond), name, detail: cond ? '' : detail || lastTimeout });
  lastTimeout = '';
};

// ---------- Chrome and DevTools sessions ----------
const userDataDir = mkdtempSync(join(tmpdir(), 'kartha-app-qa-'));
const port = 9400 + Math.floor(Math.random() * 500);
const proc = spawn(chrome, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars', 'about:blank'], {
  stdio: 'ignore',
});

async function devtoolsJson(path) {
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}${path}`);
      if (res.ok) return await res.json();
    } catch {
      /* not ready yet */
    }
    await sleep(100);
  }
  throw new Error('Chrome DevTools endpoint did not start');
}

function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map();
  const listeners = new Set();
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const { ok, fail } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? fail(new Error(msg.error.message)) : ok(msg.result);
    } else if (msg.method) for (const l of listeners) l(msg);
  };
  const ready = new Promise((ok, fail) => {
    ws.onopen = ok;
    ws.onerror = fail;
  });
  const send = (method, params = {}, sessionId) =>
    new Promise((ok, fail) => {
      const msgId = ++id;
      pending.set(msgId, { ok, fail });
      ws.send(JSON.stringify({ id: msgId, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  return { ready, send, listeners, close: () => ws.close() };
}

/** A page in its own browser context (own cookies and storage). */
async function openPage(browser, label) {
  const { browserContextId } = await browser.send('Target.createBrowserContext', { disposeOnDetach: true });
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => browser.send(method, params, sessionId);
  const page = { label, problems: [], allow: new Set() };
  openedPages.push(page);
  browser.listeners.add((msg) => {
    if (msg.sessionId !== sessionId) return;
    const p = msg.params;
    if (msg.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(p.type)) page.problems.push(`console.${p.type}: ${p.args.map((a) => a.value ?? a.description).join(' ')}`);
    else if (msg.method === 'Runtime.exceptionThrown') page.problems.push(`exception: ${p.exceptionDetails.exception?.description ?? p.exceptionDetails.text}`);
    else if (msg.method === 'Network.responseReceived' && p.response.status >= 400) {
      const path = new URL(p.response.url).pathname;
      if (!page.allow.has(`${p.response.status} ${path}`)) page.problems.push(`HTTP ${p.response.status} ${path}`);
    } else if (msg.method === 'Network.loadingFailed' && !p.canceled) page.problems.push(`request failed: ${p.errorText}`);
    else if (msg.method === 'Log.entryAdded' && p.entry.level === 'error' && !/status of 40[139]/.test(p.entry.text)) page.problems.push(`log: ${p.entry.text}`);
    else if (msg.method === 'Page.loadEventFired') page.loaded?.();
  });
  for (const domain of ['Page', 'Runtime', 'Log', 'Network']) await send(`${domain}.enable`);
  // Both pages act as if focused, so typing works in whichever one is in the background.
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });

  page.evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
    return res.result.value;
  };
  page.waitFor = async (expression, timeout = 10000) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (await page.evaluate(`Boolean(${expression})`).catch(() => false)) return true;
      await sleep(100);
    }
    // What the page (or its open dialog) showed when the wait gave up.
    const shown = await page.evaluate(`(document.querySelector('dialog[open]') ?? document.body).innerText`).catch(() => '');
    lastTimeout = `${page.label} at ${await page.evaluate('location.pathname + location.hash').catch(() => '?')}: "${shown.replace(/\s+/g, ' ').slice(0, 240)}"`;
    return false;
  };
  page.goto = async (path, viewport = { width: 1280, height: 900, mobile: false }) => {
    await send('Emulation.setDeviceMetricsOverride', { ...viewport, deviceScaleFactor: 1 });
    const loaded = new Promise((ok) => (page.loaded = ok));
    await send('Page.navigate', { url: `${BASE}${path}` });
    await Promise.race([loaded, sleep(15000)]);
    await sleep(300);
  };
  page.viewport = (viewport) => send('Emulation.setDeviceMetricsOverride', { ...viewport, deviceScaleFactor: 1 });
  /** Types into the control labelled `label` (real key input, so React sees it). */
  page.type = async (label, text) => {
    const found = await page.evaluate(`(() => {
      const l = [...document.querySelectorAll('label')].find((x) => x.textContent.trim() === ${JSON.stringify(label)});
      const el = l?.control; if (!el) return false; el.focus(); el.select?.(); return true; })()`);
    if (!found) throw new Error(`${page.label}: no field labelled "${label}"`);
    await send('Input.insertText', { text });
  };
  page.select = async (label, value) => {
    const ok = await page.evaluate(`(() => {
      const l = [...document.querySelectorAll('label')].find((x) => x.textContent.trim() === ${JSON.stringify(label)});
      const el = l?.control; if (!el) return false;
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    if (!ok) throw new Error(`${page.label}: no select labelled "${label}"`);
  };
  page.click = async (text, selector = 'button, a, summary') => {
    const ok = await page.evaluate(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((x) => x.textContent.trim() === ${JSON.stringify(text)} && !x.disabled);
      if (!el) return false; el.click(); return true; })()`);
    if (!ok) throw new Error(`${page.label}: nothing clickable named "${text}"`);
  };
  /** Sets an input (such as a date) the way a person would, so React's onChange sees it. */
  page.setValue = async (label, value) => {
    const ok = await page.evaluate(`(() => {
      const l = [...document.querySelectorAll('label')].find((x) => x.textContent.trim() === ${JSON.stringify(label)});
      const el = l?.control; if (!el) return false;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    if (!ok) throw new Error(`${page.label}: no input labelled "${label}"`);
  };
  /** The open dialog's text, or '' when none is open. */
  page.dialogText = () => page.evaluate(`document.querySelector('dialog[open]')?.innerText ?? ''`);
  page.closeDialog = async () => {
    await page.evaluate(`document.querySelector('dialog[open] .kdialog__close')?.click()`);
    await page.waitFor(`!document.querySelector('dialog[open]')`);
  };
  page.pressEnter = async () => {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  };
  page.text = () => page.evaluate('document.body.innerText');
  page.screenshot = async (name) => {
    if (!SCREENSHOTS) return;
    mkdirSync(OUT, { recursive: true });
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(OUT, `${name}.png`), Buffer.from(data, 'base64'));
  };
  page.unlabeled = () =>
    page.evaluate(`[...document.querySelectorAll('input:not([type=hidden]), select, textarea')]
      .filter((el) => !(el.labels && el.labels.length) && !el.getAttribute('aria-label') && !el.closest('label'))
      .map((el) => el.outerHTML.slice(0, 80))`);
  page.overflow = () => page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth');
  return page;
}

const phone = { width: 390, height: 844, mobile: true };
const desktop = { width: 1280, height: 900, mobile: false };
const run = Date.now().toString(36);
const email = `e2e-${run}@example.com`;
const businessName = `E2E Test Clinic ${run}`;
const doctorName = `Dr. E2E ${run}`;
const ADMIN_EMAIL = process.env.ADMIN_EMAIL;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const CANCEL_QUESTION = 'Are you sure you want to cancel this booking?';

/** The next working day (Monday to Saturday) after today in India, so all of its slots are still ahead. */
function nextWorkingDay() {
  const date = new Date(`${new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date())}T00:00:00Z`);
  do date.setUTCDate(date.getUTCDate() + 1);
  while (date.getUTCDay() === 0);
  return date.toISOString().slice(0, 10);
}
const workingDay = nextWorkingDay();
const firstChip = `document.querySelector('.kslots .kslot .kchip')?.textContent`;
const openFirstSlot = (page) => page.evaluate(`document.querySelector('.kslots .kslot').click()`);
const inDialog = (text) => `(document.querySelector('dialog[open]')?.innerText ?? '').includes(${JSON.stringify(text)})`;

try {
  const { webSocketDebuggerUrl } = await devtoolsJson('/json/version');
  const browser = connect(webSocketDebuggerUrl);
  await browser.ready;
  const owner = await openPage(browser, 'owner');

  // Warm-up: on a freshly started dev server, Vite optimises dependencies on the first page loads and
  // then reloads the page, which would interrupt the real flow. Load each app page once first.
  const warmup = await openPage(browser, 'warm-up');
  for (const path of ['/app/signup', '/app', '/admin']) {
    warmup.allow.add('401 /api/auth/me').add('401 /api/admin/session');
    await warmup.goto(path);
    await sleep(1500);
  }

  // ---------- Owner: sign-up and onboarding ----------
  owner.allow.add('401 /api/auth/me');
  await owner.goto('/app');
  check(await owner.waitFor(`location.pathname === '/app/login'`), 'Signed-out visitors are sent from /app to the sign-in page');

  await owner.goto('/app/signup');
  await owner.waitFor(`document.querySelector('form.kauth')`);
  await owner.type('Your name', 'E2E Owner');
  await owner.type('Email', email);
  await owner.type('Password', 'e2e-password-long-enough');
  await owner.type('Invite code', SIGNUP_CODE);
  check((await owner.unlabeled()).length === 0, 'Sign-up form controls all have labels', JSON.stringify(await owner.unlabeled()));
  await owner.click('Create account');
  check(await owner.waitFor(`location.pathname === '/app' && document.body.innerText.includes('Tell us about your business')`), 'Sign-up leads to onboarding');

  await owner.type('Business name', businessName);
  await owner.select('Type of business', 'clinic');
  await owner.type('City (optional)', 'Bengaluru');
  await owner.click('Continue');
  check(await owner.waitFor(`document.body.innerText.includes('Start by adding your doctors')`), 'Onboarding opens the clinic dashboard, which starts with adding doctors');
  await owner.screenshot('dashboard-new-desktop');

  // ---------- The old text chat is gone from the dashboard ----------
  const navLabels = await owner.evaluate(`[...document.querySelectorAll('.kapp__nav a')].map((a) => a.textContent.trim())`);
  check(JSON.stringify(navLabels) === JSON.stringify(['Overview', 'Calendar', 'Bookings', 'Doctors', 'Settings']), 'The dashboard offers only Overview, Calendar, Bookings, Doctors and Settings', JSON.stringify(navLabels));
  for (const old of ['#leads', '#conversations', '#knowledge', '#test']) {
    await owner.goto(`/app${old}`);
    await owner.waitFor(`document.querySelector('.koverview')`);
    const text = await owner.text();
    const chat = await owner.evaluate(`Boolean(document.querySelector('.kchat, textarea[aria-label="Your message"]'))`);
    check(!chat && !/Enquiries|Conversations|Business information|Test chat|Public chat/.test(text), `The old ${old} screen can't be opened: the overview shows instead`, text.slice(0, 160));
  }
  await owner.goto('/app#settings');
  await owner.waitFor(`document.body.innerText.includes('Clinic details')`);
  check(!/Public chat|Greeting|handing over/i.test(await owner.text()), 'Settings has no chat link, greeting or hand-over message');

  // ---------- Owner: a doctor and their weekly hours ----------
  await owner.goto('/app#doctors');
  await owner.waitFor(`document.body.innerText.includes('No doctors yet')`);
  await owner.click('Add a doctor');
  await owner.waitFor(`document.querySelector('dialog[open]')`);
  await owner.type('Name, as callers hear it', doctorName);
  await owner.type('Speciality (optional)', 'General physician');
  check((await owner.unlabeled()).length === 0, 'The doctor form controls all have labels', JSON.stringify(await owner.unlabeled()));
  await owner.click('Add doctor');
  check(await owner.waitFor(`document.body.innerText.includes(${JSON.stringify(`${doctorName} added`)})`), 'A doctor can be added');
  await owner.click(`Working hours for ${doctorName}`);
  await owner.waitFor(`document.querySelector('dialog[open] .khours')`);
  await owner.click('Add session on Monday');
  await owner.click('Copy Monday to Tuesday–Saturday');
  check((await owner.unlabeled()).length === 0, 'The working hours controls all have labels', JSON.stringify(await owner.unlabeled()));
  await owner.click('Check the change');
  check(await owner.waitFor(inDialog('No upcoming booking would move')), 'Checking new hours shows their effect before saving');
  await owner.click('Save hours');
  check(await owner.waitFor(inDialog('Working hours saved')), 'Weekly working hours can be saved');
  await owner.closeDialog();
  check(await owner.waitFor(`document.body.innerText.includes('Mon–Sat 10:00 AM–1:00 PM')`), 'The doctor shows the saved hours');
  check((await owner.unlabeled()).length === 0, 'The closures form controls all have labels', JSON.stringify(await owner.unlabeled()));
  await owner.screenshot('doctors-desktop');

  // ---------- Owner: the doctor's calendar; pre-book, confirm and cancel ----------
  await owner.goto('/app#calendar');
  await owner.waitFor(`document.querySelector('.kcal__toolbar')`);
  await owner.click('Day');
  await owner.setValue('Go to date', workingDay);
  check(await owner.waitFor(`document.querySelectorAll('.kslots .kslot').length === 12`), `The doctor's day (${workingDay}) shows the 12 slots of the saved hours`);
  check(await owner.waitFor(`[...document.querySelectorAll('.kslots .kchip')].every((c) => c.textContent === 'Available')`), 'Every slot of a new working day is available');
  check((await owner.unlabeled()).length === 0, 'Calendar controls all have labels', JSON.stringify(await owner.unlabeled()));

  await openFirstSlot(owner);
  await owner.waitFor(inDialog('Pre-book Slot'));
  await owner.type('Patient name (optional)', 'E2E Patient');
  await owner.type('Phone number (optional)', '98450 12345');
  await owner.click('Pre-book Slot');
  check(await owner.waitFor(inDialog('Slot pre-booked')), 'An available slot can be pre-booked');
  check(await owner.waitFor(`document.querySelector('dialog[open] .kchip')?.textContent === 'Pre-booked'`), 'The new booking is pre-booked');
  await owner.screenshot('booking-dialog-desktop');
  await owner.closeDialog();
  check(await owner.waitFor(`${firstChip} === 'Pre-booked'`), 'The slot changes from Available to Pre-booked');

  await openFirstSlot(owner);
  check(await owner.waitFor(inDialog('Confirm booking')), 'Opening the pre-booked slot shows the booking and what can be done');
  check(await owner.waitFor(inDialog('+91 98450 12345')), "The booking shows the patient's phone number");
  await owner.click('Confirm booking');
  check(await owner.waitFor(inDialog('Pre-booking confirmed')), 'A pre-booking can be confirmed');
  await owner.closeDialog();
  check(await owner.waitFor(`${firstChip} === 'Booked'`), 'The slot now shows Booked');

  await openFirstSlot(owner);
  check(await owner.waitFor(inDialog('Cancel booking')), 'Opening the booked slot shows the booking and what can be done');
  await owner.click('Cancel booking');
  check(
    await owner.waitFor(`document.querySelector('dialog[open] .kconfirm__question')?.textContent === ${JSON.stringify(CANCEL_QUESTION)}`),
    `Cancelling asks exactly "${CANCEL_QUESTION}"`,
  );
  const choices = await owner.evaluate(`[...document.querySelectorAll('dialog[open] .kconfirm button')].map((b) => b.textContent.trim())`);
  check(JSON.stringify(choices) === JSON.stringify(['Confirm Cancellation', 'Go Back']), 'The question offers Confirm Cancellation and Go Back', JSON.stringify(choices));
  await owner.screenshot('cancel-question-desktop');
  await owner.click('Go Back');
  check(await owner.waitFor(`!document.querySelector('dialog[open] .kconfirm') && document.querySelector('dialog[open] .kchip')?.textContent === 'Booked'`), 'Go Back leaves the booking unchanged');
  await owner.closeDialog();
  check(await owner.waitFor(`${firstChip} === 'Booked'`), 'After Go Back the slot is still Booked');

  await openFirstSlot(owner);
  check(await owner.waitFor(inDialog('Cancel booking')), 'Opening the booked slot shows the booking and what can be done');
  await owner.click('Cancel booking');
  await owner.waitFor(`document.querySelector('dialog[open] .kconfirm')`);
  await owner.click('Confirm Cancellation');
  check(await owner.waitFor(inDialog('Booking cancelled')), 'Confirm Cancellation cancels the booking');
  check(await owner.waitFor(`${inDialog('History')} && ${inDialog('Cancelled by E2E Owner')}`), "The booking's history shows who cancelled it");
  await owner.closeDialog();
  check(await owner.waitFor(`${firstChip} === 'Cancelled'`), 'The slot shows Cancelled, free to book again');
  await owner.viewport(phone);
  await sleep(400);
  check((await owner.overflow()) <= 0, 'The day view has no horizontal overflow on a phone');
  await owner.screenshot('calendar-day-phone');
  await owner.viewport(desktop);

  await owner.click('Week');
  check(await owner.waitFor(`document.querySelectorAll('.kweek__day').length === 7`), 'The week view shows seven days');
  await owner.click('Month');
  check(await owner.waitFor(`document.querySelectorAll('.kmonth__day').length === 42`), 'The month view shows six weeks');
  check(await owner.waitFor(`document.querySelector('.kmonth__day--day_off')?.innerText.includes('Day off')`), "The month view tells the doctor's day off from a working day");
  await owner.screenshot('calendar-month-desktop');
  await owner.viewport(phone);
  await sleep(400);
  check((await owner.overflow()) <= 0, 'The month view has no horizontal overflow on a phone');
  await owner.screenshot('calendar-month-phone');
  await owner.viewport(desktop);

  await owner.goto('/app#bookings');
  await owner.waitFor(`document.querySelector('.kfilters')`);
  await owner.select('Show', 'all');
  check(
    await owner.waitFor(`document.querySelector('.kbookrow')?.innerText.includes('E2E Patient') && document.querySelector('.kbookrow .kchip')?.textContent === 'Cancelled'`),
    'The bookings list keeps the cancelled booking',
  );
  await owner.goto('/app#overview');
  check(await owner.waitFor(`document.querySelector('.kdoctorday__card')?.innerText.includes(${JSON.stringify(doctorName)})`), "The overview shows today's slots for each doctor");

  // ---------- Owner: own account (Settings) and account recovery pages ----------
  const options = await owner.evaluate(`fetch('/api/auth/recovery').then((r) => r.json())`);
  await owner.goto('/app#settings');
  check(await owner.waitFor(`document.body.innerText.includes('Your account')`), 'Settings shows the account section');
  check((await owner.unlabeled()).length === 0, 'Account form controls all have labels', JSON.stringify(await owner.unlabeled()));
  check(
    options.emailLookup ? (await owner.text()).includes('Add a mobile number') : (await owner.text()).includes('Adding a mobile number isn’t available yet'),
    'The mobile number option matches whether SMS is configured',
    JSON.stringify(options),
  );
  await owner.type('Current password', 'e2e-password-long-enough');
  await owner.type('New password', 'e2e-password-changed-1');
  await owner.click('Change password');
  check(await owner.waitFor(`document.body.innerText.includes('Password changed. Every other device was signed out.')`), 'The owner can change their password');
  await owner.click('Sign out everywhere');
  await owner.click('Yes, sign out everywhere');
  check(await owner.waitFor(`location.pathname === '/app/login'`), 'Signing out everywhere returns to the sign-in page');
  check(await owner.waitFor(`document.body.innerText.includes('Forgot your password?')`), 'The sign-in page links to password recovery');
  // The form is server-rendered; typing before React hydrates it would submit it as a plain page reload.
  await owner.waitFor(`document.querySelector('astro-island') && !document.querySelector('astro-island[ssr]')`);
  await owner.type('Email', email);
  await owner.type('Password', 'e2e-password-changed-1');
  await owner.click('Sign in');
  check(await owner.waitFor(`location.pathname === '/app' && document.body.innerText.includes('Clinic dashboard')`), 'The new password signs in to the same business');

  const anonymous = await openPage(browser, 'recovery');
  for (const [path, available, what] of [
    ['/app/forgot-password', options.passwordReset, 'Email me a reset link'],
    ['/app/forgot-email', options.emailLookup, 'Text me a code'],
  ]) {
    await anonymous.goto(path, phone);
    const ready = await anonymous.waitFor(`document.body.innerText.includes('available yet') || document.body.innerText.includes(${JSON.stringify(what)})`);
    const text = await anonymous.text();
    check(ready && (available ? text.includes(what) : text.includes('available yet') && !text.includes(what)), `${path} offers the form only when its provider is configured`, JSON.stringify(options));
    check((await anonymous.overflow()) <= 0, `${path} has no horizontal overflow on a phone`);
  }
  await anonymous.goto('/app/reset-password', phone);
  check(await anonymous.waitFor(`document.body.innerText.includes('needs the link from your password reset email')`), 'The reset page without a link asks for a new one');
  await anonymous.goto('/app/account-help', phone);
  check((await anonymous.text()).includes('Lost access to both your email and your phone?'), 'The account help page explains operator recovery');
  check((await anonymous.overflow()) <= 0, 'The account help page has no horizontal overflow on a phone');
  await anonymous.goto('/app/accept-invite', phone);
  check(await anonymous.waitFor(`document.body.innerText.includes('needs the invitation link')`), 'The invitation page without a link explains what it needs');

  // ---------- Admin (only with ADMIN_EMAIL and ADMIN_PASSWORD) ----------
  const pages = [owner, anonymous];
  if (ADMIN_EMAIL && ADMIN_PASSWORD) {
    owner.allow.add('403 /api/admin/session');
    await owner.goto('/admin');
    check(await owner.waitFor(`document.body.innerText.includes('only for Kartha administrators')`), 'A clinic owner is refused at /admin');

    const admin = await openPage(browser, 'admin');
    pages.push(admin);
    admin.allow.add('401 /api/admin/session').add('401 /api/auth/me');
    await admin.goto('/admin');
    check(await admin.waitFor(`location.pathname === '/app/login'`), 'A signed-out visitor at /admin is sent to the sign-in page');
    await admin.waitFor(`document.querySelector('astro-island') && !document.querySelector('astro-island[ssr]')`);
    await admin.type('Email', ADMIN_EMAIL);
    await admin.type('Password', ADMIN_PASSWORD);
    await admin.click('Sign in');
    check(await admin.waitFor(`location.pathname === '/admin' && document.body.innerText.includes('Kartha admin')`), 'The admin signs in and lands on /admin');
    await admin.waitFor(`document.querySelector('.kclinics input[type=search]')`);
    await admin.type('Search', businessName);
    check(await admin.waitFor(`document.querySelectorAll('.kclinic').length === 1 && document.querySelector('.kclinic').innerText.includes(${JSON.stringify(businessName)})`), 'The admin finds the clinic by name');
    check(await admin.waitFor(`document.querySelector('.kclinic').innerText.includes('1 active doctor')`), 'The clinic list counts its doctors');
    await admin.evaluate(`document.querySelector('.kclinic').click()`);
    await admin.waitFor(`document.querySelector('.kclinic__title')`);
    await admin.click('Bookings');
    await admin.waitFor(`document.querySelector('.kfilters')`);
    await admin.select('Show', 'all');
    check(await admin.waitFor(`document.querySelector('.kbookrow')?.innerText.includes('E2E Patient')`), "The admin sees the clinic's own booking and its cancellation");
    await admin.click('Clinic and access');
    await admin.click('Deactivate clinic');
    await admin.type('Reason, for Kartha only (optional)', 'E2E check');
    await admin.click('Deactivate');
    check(await admin.waitFor(`document.body.innerText.includes('Clinic deactivated')`), 'The admin can deactivate the clinic');
    await owner.goto('/app');
    check(await owner.waitFor(`document.body.innerText.includes('access is paused')`), "The owner's live session now only shows that access is paused");
    await admin.click('Reactivate clinic');
    await admin.click('Reactivate');
    check(await admin.waitFor(`document.body.innerText.includes('Clinic reactivated')`), 'The admin can reactivate the clinic');
    await admin.viewport(phone);
    await sleep(400);
    check((await admin.overflow()) <= 0, 'The admin dashboard has no horizontal overflow on a phone');
    await admin.screenshot('admin-clinic-phone');
    await owner.goto('/app?reactivated#bookings') // a new URL, so the page loads again;
    await owner.waitFor(`document.querySelector('.kfilters')`);
    await owner.select('Show', 'all');
    check(await owner.waitFor(`document.querySelector('.kbookrow')?.innerText.includes('E2E Patient')`), 'Reactivation gives the owner back the same records');
  }

  await owner.goto('/app');
  await owner.waitFor(`document.querySelector('.kapp__account button')`);
  await owner.click('Sign out');
  check(await owner.waitFor(`location.pathname === '/app/login'`), 'Signing out returns to the sign-in page');

  for (const page of pages) check(page.problems.length === 0, `No console errors or failed requests (${page.label})`, page.problems.slice(0, 6).join(' | '));
  browser.close();
} catch (error) {
  const problems = openedPages.flatMap((p) => p.problems.map((problem) => `${p.label}: ${problem}`)).slice(0, 6);
  check(false, 'Run completed', [error instanceof Error ? error.message : String(error), ...problems].join(' | '));
} finally {
  proc.kill();
  await sleep(300);
  try {
    rmSync(userDataDir, { recursive: true, force: true });
  } catch {
    /* Chrome may still hold files briefly on Windows */
  }
}

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n    ${r.detail}`}`);
console.log(`\n${results.length - failed.length}/${results.length} checks passed against ${BASE}${SCREENSHOTS ? ` (screenshots in ${OUT})` : ''}.`);
process.exit(failed.length ? 1 : 0);
