import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { installQr } from "./install-qr.ts";
import { mcpFile } from "./mcp-file.ts";
import { prerenderPages } from "./prerender.ts";
import { skillsZip } from "./skills-zip.ts";

// The website: a React SPA that the same Worker serves as static assets (wrangler.jsonc "assets").
// `npm run dev:web` proxies /v1, /dl, /feed and /api to `wrangler dev` on :8787, so the API works while editing the UI.
export default defineConfig({
  root: import.meta.dirname,
  plugins: [react(), skillsZip(), mcpFile(), installQr(), prerenderPages()],
  build: { outDir: "dist", emptyOutDir: true },
  server: { proxy: { "/v1": "http://localhost:8787", "/dl": "http://localhost:8787", "/feed": "http://localhost:8787", "/api": "http://localhost:8787" } },
});
