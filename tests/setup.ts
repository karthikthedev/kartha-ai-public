/**
 * No test may reach a real service. Every adapter takes the network as an argument, and the tests pass
 * fakes (helpers/fake-claude.ts, fake-notify.ts, fake-speech.ts), so the global fetch is never needed
 * for the web: an http(s) request that reaches it fails the test instead of going to Exotel, Google,
 * Resend or an AI provider. Other URLs (a local file a library loads) go through as before.
 */
const real = globalThis.fetch;
globalThis.fetch = (async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return real(input, init);
  throw new Error(`A test made a real network request (${url.host}); give the code a fake instead.`);
}) as typeof fetch;
