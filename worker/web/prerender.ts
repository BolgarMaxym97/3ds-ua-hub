// The pages of instructions as HTML (src/prerender.tsx), built with the website into
// /prerendered.json. The Worker reads it from its assets (worker/src/seo.ts).

import react from "@vitejs/plugin-react";
import { createServer, type Plugin } from "vite";
import { installQr } from "./install-qr.ts";
import { skillsZip } from "./skills-zip.ts";

export function prerenderPages(): Plugin {
  return {
    name: "prerender-pages",
    apply: "build",
    async generateBundle() {
      const server = await createServer({
        configFile: false,
        root: import.meta.dirname,
        appType: "custom",
        logLevel: "error",
        plugins: [react(), skillsZip(), installQr()],
        optimizeDeps: { noDiscovery: true },
        server: { middlewareMode: true, hmr: false, ws: false, watch: null },
      });
      try {
        const { prerender } = await server.ssrLoadModule("/src/prerender.tsx");
        this.emitFile({ type: "asset", fileName: "prerendered.json", source: JSON.stringify(prerender()) });
      } finally {
        await server.close();
      }
    },
  };
}
