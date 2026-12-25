// The MCP server (../../mcp) as one script, built with the website: a static asset, so starting it
// costs no Worker request. Authors' agents fetch it at every start (web/src/mcp.ts), so a deploy is
// also its release, and its checks are the ones this Worker has. Needs `npm ci` in mcp/ once.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "vite";
import { MCP_FILE, MCP_LICENCES } from "./src/mcp.ts";

const MCP = join(import.meta.dirname, "../../mcp");

export function mcpFile(): Plugin {
  const build = () => {
    if (!existsSync(join(MCP, "node_modules"))) throw new Error("The website includes the MCP server: run `npm ci` in mcp/ first.");
    execFileSync(process.execPath, [join(MCP, "build.mjs")], { stdio: "inherit" });
  };
  return {
    name: "mcp-file",
    generateBundle() {
      build();
      this.emitFile({ type: "asset", fileName: MCP_FILE, source: readFileSync(join(MCP, "dist/index.cjs")) });
      this.emitFile({ type: "asset", fileName: MCP_LICENCES, source: readFileSync(join(MCP, "dist/THIRD_PARTY_LICENSES.txt")) });
    },
  };
}
