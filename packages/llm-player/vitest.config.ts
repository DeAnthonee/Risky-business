import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { include: ['test/**/*.test.ts'], testTimeout: 60000, env: { RISK_BOT_DELAY_MS: '0' } },
});
