import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // Each test file gets its own storage, so a lease left behind by one
        // test cannot make another pass or fail.
        isolatedStorage: true,
      },
    }),
  ],
});
