import { join } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // worker/src/validate takes fflate from here: worker/node_modules need not be installed
  resolve: { alias: { fflate: join(import.meta.dirname, "node_modules/fflate") } },
  test: { include: ["test/*.test.ts"] },
});
