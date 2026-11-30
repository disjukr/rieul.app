import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "./web/tests/ui",
  use: {
    baseURL: "http://127.0.0.1:5187",
    headless: true,
    // Keep functional fixtures independent of software GPU throughput.
    // The wallpaper motion test opts into normal animation explicitly.
    contextOptions: { reducedMotion: "reduce" },
  },
  webServer: [
    {
      command:
        "pnpm --dir web exec vite --host 127.0.0.1 --port 5187 --strictPort",
      url: "http://127.0.0.1:5187",
      reuseExistingServer: false,
    },
    {
      // CI and the documented local sequence build before running UI tests.
      command:
        "pnpm --dir web exec vite preview --host 127.0.0.1 --port 5186 --strictPort",
      url: "http://127.0.0.1:5186",
      reuseExistingServer: false,
    },
  ],
});
