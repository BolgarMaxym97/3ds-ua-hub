// From what the agent passed (texts and paths) to the form and the bytes, checked on this computer
// by the rules of the website, the Worker and the GitHub Action: nothing is sent from here.

import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { checkForm, formatLimit, gameVersionWarning, parseGameVersion, parseGameVersionName, slugify, uploadLimit, type UploadPart } from "../../worker/src/submission-form";
import { checkPictures, deepCheck, emptyResult, sha256 } from "../../worker/src/validate/deep";
import type { Issue } from "../../worker/src/validate/rules";
import type { CatalogItem } from "./hub";

export interface Input {
  kind: "new" | "update";
  slug?: string;
  format: "patch" | "cia";
  title: string;
  version: string;
  authors: string;
  authors_url?: string;
  description: string;
  changelog?: string;
  text_pct?: number;
  textures_pct?: number;
  partners?: boolean;
  email?: string;
  variants?: { tid: string; region: string; game_version?: string; game_version_name?: string; qr_url?: string }[];
  patch?: string;
  cia_url?: string;
  icon: string;
  banner: string;
  screenshots?: { path: string; caption?: string }[];
  web_image?: string;
}

export interface Prepared {
  problems: string[]; // empty: it can be sent
  warnings: string[];
  found: string[]; // Title IDs in the archive
  tree: string;
  slug: string;
  body: object; // for POST /v1/submissions, without the code
  files: Map<UploadPart, Uint8Array>;
}

const NOTHING = new Uint8Array();

export async function prepare(input: Input, catalog: CatalogItem[]): Promise<Prepared> {
  const problems: string[] = [];
  const cia = input.format === "cia";
  const shots = input.screenshots ?? [];

  const files = new Map<UploadPart, Uint8Array>();
  const read = async (part: UploadPart, path: string | undefined) => {
    if (!path) return void problems.push(`${part}: вкажіть шлях до файлу.`);
    const bytes = await load(path, uploadLimit(part));
    if (typeof bytes === "string") problems.push(bytes);
    else files.set(part, bytes);
  };
  if (!cia) await read("patch", input.patch);
  await read("icon", input.icon);
  await read("banner", input.banner);
  for (const [i, shot] of shots.slice(0, 6).entries()) await read(`shot${i + 1}` as UploadPart, shot.path);
  if (input.web_image) await read("web", input.web_image);

  // A file that could not be read is said above; the rest are still checked.
  const bytesOf = (part: UploadPart) => files.get(part) ?? NOTHING;
  const shotBytes = shots.slice(0, 6).map((_, i) => bytesOf(`shot${i + 1}` as UploadPart));
  let result = emptyResult();
  if (problems.length === 0) {
    const web = files.get("web") ?? null;
    if (cia) await checkPictures(result, bytesOf("icon"), bytesOf("banner"), shotBytes, web);
    else result = await deepCheck(bytesOf("patch"), bytesOf("icon"), bytesOf("banner"), shotBytes, web);
  }
  const text = (i: Issue) => `${i.code}: ${i.message}`;
  problems.push(...result.issues.filter((i) => i.level === "error").map(text));
  const warnings = result.issues.filter((i) => i.level !== "error").map(text);
  const found = result.variants.map((v) => v.tid);

  const declared = async (part: UploadPart) => ({ size: bytesOf(part).byteLength, sha256: await sha256(bytesOf(part)) });
  const body = {
    ...(input.kind === "update" ? { kind: "update", slug: input.slug } : {}),
    agree: true, // asked for by the `submit` tool itself
    email: input.email ?? "",
    format: input.format,
    cia_url: cia ? (input.cia_url ?? "") : null,
    meta: {
      title: input.title,
      version: input.version,
      authors: input.authors,
      authors_url: input.authors_url ?? "",
      description: input.description,
      changelog: input.changelog ?? "",
      text_pct: input.text_pct ?? null,
      textures_pct: input.textures_pct ?? null,
      partners: input.partners === true,
    },
    variants: cia ? [] : (input.variants ?? []),
    files: { ...(cia ? {} : { patch: await declared("patch") }), icon: await declared("icon"), banner: await declared("banner") },
    shots: await Promise.all(shots.map(async (s, i) => ({ ...(await declared(`shot${i + 1}` as UploadPart)), caption: s.caption ?? null }))),
    web: input.web_image ? await declared("web") : null,
  };
  const { errors } = checkForm(body);
  // of a missing file only its own problem is said; the email is asked for later than the check
  const said = new Set(["patch", "icon", "banner", "web"].filter((p) => !files.has(p as UploadPart)));
  if (shotBytes.includes(NOTHING)) said.add("shots");
  if (input.email === undefined) said.add("email");
  problems.push(...errors.filter((e) => !said.has(e.field)).map((e) => e.message));

  for (const v of cia ? [] : (input.variants ?? [])) {
    const version = parseGameVersion(v.game_version);
    const name = parseGameVersionName(v.game_version_name);
    const warning = version === false || name === false ? null : gameVersionWarning(version, name);
    if (warning) warnings.push(`${v.tid}: ${warning}`);
  }

  if (found.length > 0 && input.variants?.length) {
    const listed = input.variants.map((v) => v.tid.toUpperCase());
    if ([...listed].sort().join() !== [...found].sort().join()) problems.push(`В архіві ігри ${found.join(", ")}, а у variants — ${listed.join(", ")}.`);
  }

  const slug = input.kind === "update" ? (input.slug ?? "") : slugify(input.title);
  const existing = catalog.find((t) => t.slug === slug);
  if (input.kind === "new" && existing) {
    problems.push(`Переклад «${existing.title}» (${slug}) вже є в каталозі. Якщо він ваш, це оновлення: kind "update", slug "${slug}".`);
  } else if (input.kind === "update" && !existing) {
    problems.push(`Перекладу «${slug}» у каталозі немає. Знайдіть slug через find_translation.`);
  } else if (input.kind === "update" && existing) {
    if (existing.kind !== input.format) problems.push(`У каталозі це ${existing.kind}, тож і оновлення має бути ${existing.kind}.`);
    if (existing.version === input.version.trim()) problems.push(`Версія ${existing.version} уже в каталозі. Вкажіть нову.`);
    const gone = existing.variants.map((v) => v.tid).filter((tid) => found.length > 0 && !found.includes(tid));
    if (gone.length > 0) warnings.push(`Ігор ${gone.join(", ")} немає в новому архіві: з каталогу вони зникнуть.`);
  }
  return { problems, warnings, found, tree: result.tree, slug, body, files };
}

// The size is looked at before the file is read.
async function load(path: string, limit: number): Promise<Uint8Array | string> {
  const full = resolve(path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
  try {
    const info = await stat(full);
    if (!info.isFile()) return `${full}: це не файл.`;
    if (info.size === 0) return `${full}: файл порожній.`;
    if (info.size > limit) return `${basename(full)}: ${(info.size / 1024 / 1024).toFixed(1)} МБ, а можна до ${formatLimit(limit)}.`;
    return new Uint8Array(await readFile(full));
  } catch {
    return `${full}: файл не вдалося прочитати.`;
  }
}
