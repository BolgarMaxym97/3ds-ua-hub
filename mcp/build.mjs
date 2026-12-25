// One file with everything inside, so that npx downloads only this package. The checks come from
// ../worker/src: the same code the website and the GitHub Action run.
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const here = import.meta.dirname;
const { version } = JSON.parse(readFileSync(join(here, "package.json"), "utf8"));

rmSync(join(here, "dist"), { recursive: true, force: true });
const { metafile } = await build({
  absWorkingDir: here,
  entryPoints: ["src/index.ts"],
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  outfile: "dist/index.js",
  alias: { fflate: join(here, "node_modules/fflate") },
  define: { __VERSION__: JSON.stringify(version) },
  // some dependencies are CommonJS and ask for node's own modules with require()
  banner: { js: '#!/usr/bin/env node\nimport { createRequire as __createRequire } from "node:module";\nconst require = __createRequire(import.meta.url);' },
  metafile: true,
  logLevel: "warning",
});

// The licences of what went inside.
const packages = new Set(Object.keys(metafile.inputs).flatMap((p) => /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(p)?.[1] ?? []));
const texts = [...packages].sort().map((dir) => {
  const { name, version, license } = JSON.parse(readFileSync(join(here, dir, "package.json"), "utf8"));
  const file = existsSync(join(here, dir)) && readdirSync(join(here, dir)).find((f) => /^licen[cs]e/i.test(f));
  return `${name} ${version} (${license})\n\n${file ? readFileSync(join(here, dir, file), "utf8").trim() : ""}`;
});
writeFileSync(join(here, "dist/THIRD_PARTY_LICENSES.txt"), texts.join("\n\n----\n\n") + "\n");
