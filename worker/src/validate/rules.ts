// The rules for a Luma (LayeredFS) patch that people upload themselves, checked on the list of
// entries alone. The same function runs in the browser (instant answers), in the Worker (the one
// check that cannot be skipped) and in the GitHub Action (before it looks inside the files).
//
// What the app needs (docs/FILLING.md): the contents of luma/titles/<TID>/ - romfs/, code.ips,
// locale.txt, any folder or file code.ips reads (ua/, ua.bin, ...). The upload must carry the luma/titles/<TID>/
// prefix, since that is where the TID comes from; the Hub zips are cut from it (one per TID).
// Name rules follow app/source/core/unzip.c safe_name() and the 200-byte limit of record.h.

import type { ZipEntry } from "./zip";

export interface Issue {
  level: "error" | "warning";
  code: string;
  message: string;
}

export interface PatchFile {
  entry: ZipEntry;
  path: string; // inside luma/titles/<TID>/, as the Hub zip will hold it
}

export interface PatchTitle {
  tid: string; // upper case
  files: PatchFile[];
  size: number; // unpacked bytes
}

export interface StructureReport {
  issues: Issue[];
  titles: PatchTitle[];
  ignored: string[]; // README and the like next to luma/, left out of the Hub zips
  entryCount: number;
  unpackedSize: number;
}

export const LIMITS = {
  entries: 4096, // app/source/core/unzip.h ZIP_MAX_ENTRIES
  file: 256 * 1024 * 1024, // ZIP_MAX_FILE
  unpacked: 512 * 1024 * 1024,
  ratio: 100, // a file may unpack to at most 100x its packed size: past that it is a zip bomb
  nameBytes: 200, // record.h: the install record keeps the path in 200 bytes
  codeIps: 1024 * 1024,
} as const;

// luma/titles/<TID>/..., also with titles/ or luma/titles/ left out, and inside one folder around
// it ("release/luma/titles/<TID>/..."): the TID is in the path either way.
const PREFIX = /^(?:[^/]+\/)?(?:luma\/)?(?:titles\/)?([0-9A-F]{16})\/(.*)$/i;
// What sits in a TID folder: a zip with these at its root (or in one folder) lost the TID folder.
const PATCH_ROOT = /^(?:[^/]+\/)?(?:romfs\/|code\.ips$|locale\.txt$|exheader\.bin$)/i;
// An ordinary game: 00040000. Its Download Play child (00040001) is patched by some releases too,
// but the app installs a patch for the game on the console only, so that folder is left out of the
// Hub zips. System titles (HOME Menu 00040030, system modules 00040130, ...) can be patched by Luma
// as well, and a broken one does not let the console start: those are refused.
const APP_TID = /^00040000[0-9A-F]{8}$/;
const CHILD_TID = /^00040001[0-9A-F]{8}$/;
const EXTRA_FOLDER = /^[A-Za-z0-9_-]{1,32}$/;
// Allowed, but the moderator looks at it: it can change the game's memory layout and its rights in
// the system (metroid-samus-returns-3ds-ua grows the code section with it).
const EXHEADER = "exheader.bin";
const ROOT_FILES = new Set(["code.ips", "locale.txt", "check.txt", EXHEADER]);
// Any other file at the root: only one that code.ips opens itself (Fantasy Life: ua.bin). The names
// alone cannot tell, so with a code.ips it passes here and checkContent looks for its path there.
const EXTRA_FILE = /^[A-Za-z0-9_-]{1,32}\.[A-Za-z0-9]{1,8}$/;
const FORBIDDEN_ROOT: Record<string, string> = {
  "code.bin": "code.bin — це весь виконуваний код гри. Публікувати його не можна; використовуйте code.ips.",
  "exefs": "Тека exefs/ не підтримується. Зміни коду — тільки через code.ips.",
};
// Packaged games, programs and firmware: never part of a translation patch.
export const FORBIDDEN_EXTENSIONS = [".cia", ".3ds", ".cci", ".cxi", ".cfa", ".3dsx", ".firm", ".app", ".tik", ".tmd", ".elf", ".exe"];
// At the root or in the one folder around luma/ ("release/luma/..."), as PREFIX allows.
const IGNORED_OUTSIDE = /^(?:[^/]+\/)?(?:[^/]*(?:readme|license|licence|changelog)[^/]*|[^/]+\.(?:txt|md))$/i;

const utf8 = new TextEncoder();

export function checkStructure(entries: ZipEntry[]): StructureReport {
  const issues: Issue[] = [];
  const error = (code: string, message: string) => issues.push({ level: "error", code, message });
  const warning = (code: string, message: string) => issues.push({ level: "warning", code, message });
  const otherTitles = new Set<string>(); // reported once per title, not per file
  const titles = new Map<string, PatchTitle>();
  const ignored: string[] = [];
  const outside: string[] = []; // files outside any TID folder: one message for all of them
  const seen = new Map<string, string>();
  let unpackedSize = 0;

  if (entries.length > LIMITS.entries) error("TOO_MANY_FILES", `В архіві ${entries.length} записів, а можна не більше ${LIMITS.entries}.`);

  for (const entry of entries) {
    const name = entry.name;
    if (!safeName(name)) {
      error("UNSAFE_PATH", `Небезпечний шлях у архіві: «${name}».`);
      continue;
    }
    if (isSymlink(entry)) {
      error("SYMLINK", `Символьні посилання заборонені: «${name}».`);
      continue;
    }
    if (name.endsWith("/")) continue; // folders come with their files

    const folded = name.toLowerCase(); // the SD card is FAT: Abc and abc are one file
    const clash = seen.get(folded);
    if (clash !== undefined) {
      error("DUPLICATE", `Файли «${clash}» і «${name}» на карті пам'яті стали б одним файлом.`);
      continue;
    }
    seen.set(folded, name);

    if (entry.flags & 1) error("ENCRYPTED", `Файл «${name}» зашифрований. Архів має бути без пароля.`);
    if (entry.method !== 0 && entry.method !== 8) error("METHOD", `Файл «${name}» стиснутий непідтримуваним способом. Використовуйте звичайний ZIP (Deflate).`);
    if (entry.size > LIMITS.file) error("FILE_TOO_LARGE", `Файл «${name}» більший за 256 МБ.`);
    if (entry.size > Math.max(entry.compressedSize, 1) * LIMITS.ratio) error("ZIP_BOMB", `Файл «${name}» підозріло сильно стиснутий.`);
    if (FORBIDDEN_EXTENSIONS.some((ext) => folded.endsWith(ext))) {
      error("FORBIDDEN_TYPE", `«${name}»: ігри, програми й прошивки (CIA, 3DS, 3DSX, FIRM...) в патчі заборонені.`);
      continue;
    }
    unpackedSize += entry.size;

    const match = PREFIX.exec(name);
    if (!match) {
      if (IGNORED_OUTSIDE.test(name)) ignored.push(name);
      else outside.push(name);
      continue;
    }
    const tid = match[1].toUpperCase();
    const path = match[2];
    if (!APP_TID.test(tid)) {
      if (CHILD_TID.test(tid)) ignored.push(name);
      if (!otherTitles.has(tid)) {
        otherTitles.add(tid);
        if (CHILD_TID.test(tid)) {
          warning("CHILD_TITLE", `${tid} — гра по завантаженню (Download Play). Застосунок ставить патч лише для основної гри, тож цю теку буде пропущено.`);
        } else {
          error("SYSTEM_TITLE", `${tid} — не звичайна гра (системний тайтл, оновлення або DLC). Такі патчі через сайт не приймаються.`);
        }
      }
      continue;
    }
    const pathIssue = checkTitlePath(path, entry);
    if (pathIssue) {
      error(pathIssue.code, pathIssue.message);
      continue;
    }
    let title = titles.get(tid);
    if (!title) {
      title = { tid, files: [], size: 0 };
      titles.set(tid, title);
    }
    title.files.push({ entry, path });
    title.size += entry.size;
  }

  if (unpackedSize > LIMITS.unpacked) error("UNPACKED_TOO_LARGE", "Розпакований архів більший за 512 МБ.");
  if (outside.length > 0 && titles.size === 0 && outside.some((n) => PATCH_ROOT.test(n))) {
    error(
      "NO_TID_FOLDER",
      "Файли патча лежать без теки з ID гри. Покладіть їх у теку з TID (як на карті пам'яті: luma/titles/0004000000XXXXXX/) і запакуйте її. TID видно в FBI → Titles або в назві теки на SD.",
    );
  } else if (outside.length > 0) {
    const shown = outside.slice(0, 3).map((n) => `«${n}»`).join(", ");
    const more = outside.length > 3 ? ` і ще ${outside.length - 3}` : "";
    error("OUTSIDE_TITLES", `${shown}${more} лежать поза текою гри luma/titles/<TID>/.`);
  }
  if (titles.size === 0 && !issues.some((i) => i.level === "error")) {
    error("NO_TITLES", "В архіві немає теки luma/titles/<TID>/ з патчем.");
  }
  for (const title of titles.values()) {
    const top = new Set(title.files.map((f) => f.path.split("/")[0]));
    if (!top.has("romfs") && !top.has("code.ips")) {
      error("EMPTY_PATCH", `У ${title.tid} немає ні romfs/, ні code.ips: Luma нічого не застосує.`);
    }
    if (!top.has("code.ips")) {
      for (const { path } of title.files) {
        if (isExtraRootFile(path)) issues.push({ level: "error", ...unknownFile(path) });
      }
    }
    if (top.has(EXHEADER)) {
      warning("HAS_EXHEADER", `${title.tid}: exheader.bin змінює параметри гри (пам'ять, права). Модератор перевірить.`);
    }
  }

  return { issues, titles: [...titles.values()], ignored, entryCount: entries.length, unpackedSize };
}

export const isExtraRootFile = (path: string) => !path.includes("/") && !ROOT_FILES.has(path);

export function unknownFile(path: string): Omit<Issue, "level"> {
  return { code: "UNKNOWN_FILE", message: `«${path}»: у корені патча дозволені тільки code.ips, locale.txt, теки (romfs/ та теки, які читає code.ips) і файли, шлях до яких є в code.ips.` };
}

function checkTitlePath(path: string, entry: ZipEntry): Omit<Issue, "level"> | null {
  const [top, ...rest] = path.split("/");
  const lower = top.toLowerCase();
  if (lower in FORBIDDEN_ROOT) return { code: "FORBIDDEN_FILE", message: FORBIDDEN_ROOT[lower] };
  if (rest.length === 0) {
    if (!ROOT_FILES.has(top) && !EXTRA_FILE.test(top)) return unknownFile(path);
    if (top === "code.ips" && entry.size > LIMITS.codeIps) return { code: "CODE_IPS_TOO_LARGE", message: "code.ips більший за 1 МБ." };
  } else if (top !== "romfs" && !EXTRA_FOLDER.test(top)) {
    return { code: "BAD_FOLDER", message: `Тека «${top}»: назва має складатися з латинських літер, цифр, «-» або «_» (до 32 символів).` };
  }
  if (utf8.encode(path).byteLength >= LIMITS.nameBytes) {
    return { code: "PATH_TOO_LONG", message: `Шлях «${path}» задовгий: застосунок зберігає до ${LIMITS.nameBytes - 1} байт.` };
  }
  return null;
}

// app/source/core/unzip.c safe_name(): no absolute path, no backslash or colon, no "." or ".." part.
export function safeName(name: string): boolean {
  if (name === "" || name.startsWith("/") || name.includes("\\") || name.includes(":") || name.includes("\0")) return false;
  const parts = name.replace(/\/$/, "").split("/");
  return parts.every((part) => part !== "" && part !== "." && part !== "..");
}

function isSymlink(entry: ZipEntry): boolean {
  return entry.madeByOs === 3 && ((entry.externalAttrs >>> 16) & 0o170000) === 0o120000;
}
