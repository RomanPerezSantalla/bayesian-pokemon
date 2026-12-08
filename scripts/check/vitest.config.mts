import {defineConfig} from 'vitest/config';

// The checks against your saved battles (npm run check:board): run on their own, not with the tests.
export default defineConfig({
  // As vite.config.ts defines them (src/testlog.ts, the crash screen).
  define: {__TEST_LOG__: 'false', __APP_BUILD__: '"check"'},
  test: {
    include: ['scripts/check/*.check.ts'],
    testTimeout: 3_600_000,
  },
});
