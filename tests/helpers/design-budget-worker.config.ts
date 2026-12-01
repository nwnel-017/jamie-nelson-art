import { defineConfig } from 'vitest/config';
import config from '../../vitest.config';
export default defineConfig({
  resolve: config.resolve,
  test: { include: ['tests/integration/design-budget-worker.acceptance.ts'], setupFiles: ['tests/helpers/setup.ts'], testTimeout: 480000 },
});
