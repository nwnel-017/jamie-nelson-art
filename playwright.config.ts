import { defineConfig, devices } from "@playwright/test";
export default defineConfig({
  testDir: "./tests",
  testMatch: "e2e/browsing.spec.ts",
  use: { baseURL: "http://127.0.0.1:3010", trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      command: "node tests/helpers/browse-server.mjs",
      url: "http://127.0.0.1:54399/health",
    },
    {
      command: "npm run build && node .output/server/index.mjs",
      url: "http://127.0.0.1:3010/artworks/gallery",
      timeout: 120000,
      env: {
        SUPABASE_URL: "http://127.0.0.1:54399",
        SUPABASE_KEY: "test-only",
        HOST: "127.0.0.1",
        PORT: "3010",
        SUPABASE_DOMAIN: "127.0.0.1",
        STRIPE_SECRET_KEY: "sk_test_fake",
        IS_VERCEL_PREVIEW: "true",
        NITRO_PRESET: "node-server",
        VERCEL_ENV: "preview",
        VERCEL_GIT_COMMIT_REF: "agent/design-12345678-1234-4234-8234-123456789abc",
        VERCEL_GIT_COMMIT_SHA: "a".repeat(40),
      },
    },
  ],
});
