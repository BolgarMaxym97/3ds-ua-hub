// The AI skills for translators (../skills/) as one zip, built with the website: a static asset at
// /downloads/3ds-ua-translation-skills.zip, so downloading it costs no Worker request.
// The page reads its size and date from "virtual:skills".

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { zipSync } from "fflate";
import type { Plugin } from "vite";
import { MCP_COMMAND } from "./src/mcp.ts";

const SKILLS = join(import.meta.dirname, "../../skills");
const FILE = "downloads/3ds-ua-translation-skills.zip";
const VIRTUAL = "virtual:skills";

const README = `Скіли для перекладу ігор Nintendo 3DS українською з ШІ-агентом
================================================================

Що це: інструкції для ШІ-агента (Claude Code та інших) - як зробити українізатор 3DS-гри:
дамп власної гри, пошук і витяг тексту, літери і ї є ґ у шрифті гри, вміщення тексту в пікселі,
переклад пакетами, текстури з написами, перевірка в емуляторі, Luma-патч.

Claude Code: скопіюйте теку ukrainian-3ds-game-translation у ~/.claude/skills/
(Windows: %USERPROFILE%\\.claude\\skills\\). Агент підхопить скіл сам, коли попросите
зробити українізатор гри.

Інші агенти: додайте SKILL.md і файли з references/ як інструкції до проєкту
(AGENTS.md, rules тощо) або просто вставте їх у контекст.

Готовий переклад додавайте в каталог: https://3ds-ua-hub.bolgar-maxym.workers.dev/upload
або просто з агента, через MCP-сервер:
${MCP_COMMAND}
`;

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.name.startsWith(".") ? [] : e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)],
  );
}

// The date of the last commit that changed the skills; the newest file when they are not committed yet.
function updated(paths: string[]): string {
  try {
    const date = execFileSync("git", ["log", "-1", "--format=%cs", "--", SKILLS], { encoding: "utf8" }).trim();
    if (date) return date;
  } catch {
    // no git: fall through
  }
  return new Date(Math.max(...paths.map((p) => statSync(p).mtimeMs))).toISOString().slice(0, 10);
}

function build() {
  const paths = files(SKILLS).sort();
  // A fixed time in every entry: the same skills give the same zip.
  const mtime = new Date("2026-01-01T00:00:00Z");
  const entries: Record<string, [Uint8Array, { mtime: Date }]> = {
    "README.txt": [new TextEncoder().encode(README), { mtime }],
  };
  for (const p of paths) entries[relative(SKILLS, p).split("\\").join("/")] = [readFileSync(p), { mtime }];
  const zip = zipSync(entries, { level: 9 });
  const skills = [...new Set(paths.map((p) => relative(SKILLS, p).split(/[\\/]/)[0]))];
  return { zip, info: { url: `/${FILE}`, size: zip.byteLength, updated: updated(paths), skills } };
}

export function skillsZip(): Plugin {
  let built: ReturnType<typeof build> | null = null;
  const get = () => (built ??= build());
  return {
    name: "skills-zip",
    resolveId: (id) => (id === VIRTUAL ? `\0${VIRTUAL}` : null),
    load: (id) => (id === `\0${VIRTUAL}` ? `export default ${JSON.stringify(get().info)};` : null),
    generateBundle() {
      this.emitFile({ type: "asset", fileName: FILE, source: get().zip });
    },
    configureServer(server) {
      server.middlewares.use(`/${FILE}`, (_req, res) => {
        res.setHeader("Content-Type", "application/zip");
        res.end(build().zip);
      });
    },
  };
}
