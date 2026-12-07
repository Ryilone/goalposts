import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Each test builds real git repos, and git is several times slower on Windows.
    testTimeout: process.platform === 'win32' ? 60_000 : 30_000,
  },
});
