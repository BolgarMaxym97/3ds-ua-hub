// One file with everything inside: the website serves it (worker/web/mcp-file.ts) and authors' agents
// run it with `node -e "fetch(...).then(eval)"`, so it is one plain script, not a module. The checks
// come from ../worker/src: the same code the website and the GitHub Action run.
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
  format: "iife",
  outfile: "dist/index.cjs",
  alias: { fflate: join(here, "node_modules/fflate") },
  define: { __VERSION__: JSON.stringify(version) },
  banner: { js: "// 3ds-ua-hub-mcp " + version + ". Licences of what is inside: /downloads/3ds-ua-hub-mcp-licenses.txt" },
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
