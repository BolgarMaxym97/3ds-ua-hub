import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The website: a React SPA that the same Worker serves as static assets (wrangler.jsonc "assets").
// `npm run dev:web` proxies /v1 and /dl to `wrangler dev` on :8787, so the API works while editing the UI.
export default defineConfig({
  root: import.meta.dirname,
  plugins: [react()],
  build: { outDir: "dist", emptyOutDir: true },
  server: { proxy: { "/v1": "http://localhost:8787", "/dl": "http://localhost:8787" } },
});
