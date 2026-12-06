import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Each test builds real git repos, and git is several times slower on Windows.
    testTimeout: 30_000,
  },
});
