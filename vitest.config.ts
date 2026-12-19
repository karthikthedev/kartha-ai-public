import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // Fails any test that tries the real network (tests/setup.ts).
    setupFiles: ['tests/setup.ts'],
    // Each test file starts its own in-memory PGlite database, which takes a few seconds.
    hookTimeout: 60_000,
    testTimeout: 30_000,
  },
});
