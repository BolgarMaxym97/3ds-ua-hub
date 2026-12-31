// Turning a Game Shelf catalog item into what the upload form sends: the meta, the games, one
// patch.zip. Pure, so the tests run it; scripts/import-gameshelf.ts adds the pictures (sharp) and
// the network.

import { unzipSync, zipSync, type Zippable } from "fflate";
import { captionProblem, clean, MAX_SHOTS, REGIONS, type Region, type SubmissionMeta, type SubmissionVariant } from "./submission-form";

export interface GsFullVariant {
  key: string;
  region: string | null;
  tid: string;
  product: string | null;
  game_version: number | null;
  kind: string;
  size: number;
  sha256: string;
  root: string | null;
  filename?: string | null;
}

export interface GsPicture {
  url: string;
  w: number;
  h: number;
  caption?: string | null;
  of_translation?: boolean;
}

export interface GsFullItem {
  id: number;
  slug: string;
  title: string;
  kind: string;
  version: string | null;
  revision: number;
  description: string | null;
  notes: string | null;
  changelog: string | null;
  authors: string | null;
  authors_url: string | null;
  text: number | null;
  textures: number | null;
  page: string | null;
  cover: GsPicture | null;
  screenshots: GsPicture[];
  variants: GsFullVariant[];
}

export class ImportError extends Error {}

// The product code's last letter is the region the cartridge was made for (CTR-P-AT3P -> EUR);
// A is one game for all of them (Pokémon X, CTR-P-EKJA).
const PRODUCT_REGION: Record<string, Region> = {
  A: "ALL", E: "USA", J: "JPN", K: "KOR", C: "CHN", W: "TWN",
  P: "EUR", D: "EUR", F: "EUR", S: "EUR", I: "EUR", U: "EUR", V: "EUR", X: "EUR", Y: "EUR", Z: "EUR",
};

export function regionOf(region: string | null, product: string | null): Region | null {
  if (region && (REGIONS as readonly string[]).includes(region)) return region as Region;
  const letter = /^[A-Z]{3}-[A-Z]-[A-Z0-9]{3}([A-Z])$/.exec(product ?? "")?.[1];
  return letter ? (PRODUCT_REGION[letter] ?? null) : null;
}

// The form wants 1.0 or 1.0.0; teams write "v1.2", "1.0.1", "beta 2" or nothing.
export function versionOf(version: string | null): string {
  return readVersion(version) ?? "1.0";
}

function readVersion(version: string | null): string | null {
  const text = (version ?? "").trim().replace(/^v\.?\s*/i, "");
  return /^\d{1,4}\.\d{1,4}(?:\.\d{1,4})?$/.test(text) ? text : /^\d{1,4}$/.test(text) ? `${text}.0` : null;
}

const numbers = (version: string) => version.split(".").map((n) => Number.parseInt(n, 10) || 0);

// Below 0: a is older than b.
function compareVersions(a: string, b: string): number {
  const [x, y] = [numbers(a), numbers(b)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

// Game Shelf's version when it is plainly lower than ours: the file there may be an older one.
export function olderVersion(ours: string, theirs: string | null): string | null {
  const version = readVersion(theirs);
  return version !== null && compareVersions(version, ours) < 0 ? version : null;
}

// The version an update gets. The app offers an update only for a greater one, and a version's files
// are cached for good, but teams replace a file and leave the version: then ours grows by one.
export function nextVersion(ours: string, theirs: string): string {
  if (compareVersions(theirs, ours) > 0) return theirs;
  const a = numbers(ours);
  return `${a[0]}.${a[1] ?? 0}.${(a[2] ?? 0) + 1}`;
}

export function metaOf(item: GsFullItem): SubmissionMeta {
  let description = clean(item.description ?? "", true);
  const notes = clean(item.notes ?? "", true);
  if (description.length < 20 && notes) description = clean(`${description}\n\n${notes}`, true);
  const url = item.authors_url && item.authors_url.startsWith("https://") && item.authors_url.length <= 200 ? item.authors_url : null;
  return {
    title: clean(item.title),
    version: versionOf(item.version),
    authors: clean(item.authors ?? ""),
    authors_url: url,
    description: description.slice(0, 2000),
    changelog: clean(item.changelog ?? "", true).slice(0, 2000) || null,
    text_pct: item.text,
    textures_pct: item.textures,
    partners: true,
  };
}

// One game per Title ID; the form refuses a TID twice.
export function variantsOf(item: GsFullItem): SubmissionVariant[] {
  const seen = new Set<string>();
  const out: SubmissionVariant[] = [];
  for (const v of item.variants) {
    const tid = v.tid.toUpperCase();
    if (seen.has(tid)) continue;
    seen.add(tid);
    const region = regionOf(v.region, v.product);
    if (!region) throw new ImportError(`${tid}: невідомий регіон гри (немає ні region, ні коду гри).`);
    out.push({ tid, region, game_version: v.game_version ?? null, game_version_name: null, qr_url: null });
  }
  return out;
}

// One patch.zip for the form: from each game's archive, what lies under its `root`, moved to
// luma/titles/<TID>/. READMEs, __MACOSX and the rest of the archive stay behind; names that climb
// out (..) or start at the root of the disk are dropped, as Game Shelf asks.
export function repack(item: GsFullItem, archives: Map<string, Uint8Array>): Uint8Array {
  const out: Zippable = {};
  const done = new Set<string>();
  for (const v of item.variants) {
    const tid = v.tid.toUpperCase();
    if (done.has(tid)) continue;
    done.add(tid);
    const archive = archives.get(v.key);
    if (!archive) throw new ImportError(`Немає файла ${v.key}.`);
    let files: Record<string, Uint8Array>;
    try {
      files = unzipSync(archive);
    } catch {
      throw new ImportError(`${v.filename ?? v.key}: не вдалося розпакувати zip.`);
    }
    const root = v.root ?? "";
    let count = 0;
    for (const [name, bytes] of Object.entries(files)) {
      if (name.endsWith("/") || !name.startsWith(root)) continue;
      const rest = name.slice(root.length);
      if (!rest || rest.startsWith("/") || rest.includes("\\") || /^[A-Za-z]:/.test(rest) || rest.split("/").some((p) => p === ".." || p === "." || p === "")) continue;
      if (rest.split("/").some((p) => p === "__MACOSX")) continue;
      // Without a TID folder (root ""), only what belongs in one: no README beside romfs/.
      if (root === "" && !/^(?:romfs\/|code\.ips$|locale\.txt$|check\.txt$|exheader\.bin$|[A-Za-z0-9_-]{1,32}\/)/i.test(rest)) continue;
      out[`luma/titles/${tid}/${rest}`] = bytes;
      count++;
    }
    if (count === 0) throw new ImportError(`${tid}: під «${root}» в архіві немає файлів.`);
  }
  return zipSync(out, { level: 6 });
}

// The hashes of the original game's files, for a game picked by hand (docs/FILLING.md). It is not
// installed, and Game Shelf's archives often come without it.
const CHECK_FILE = "check.txt";

// An update without check.txt keeps the one the catalog has. `current`: each game's zip in the
// catalog by title id. The same patch comes back when there is nothing to add.
export function keepCheckFile(patch: Uint8Array, current: Map<string, Uint8Array>): Uint8Array {
  const files = unzipSync(patch);
  const names = Object.keys(files);
  let added = false;
  for (const [tid, zip] of current) {
    const folder = `luma/titles/${tid.toUpperCase()}/`;
    if (!names.some((name) => name.startsWith(folder)) || files[folder + CHECK_FILE]) continue;
    const ours = unzipSync(zip, { filter: (f) => f.name === CHECK_FILE })[CHECK_FILE];
    if (!ours) continue;
    files[folder + CHECK_FILE] = ours;
    added = true;
  }
  return added ? zipSync(files, { level: 6 }) : patch;
}

// Do two games' zips install the same files? Folders, order, compression and check.txt do not count.
export function sameFiles(a: Uint8Array, b: Uint8Array): boolean {
  const files = (zip: Uint8Array) => Object.entries(unzipSync(zip)).filter(([name]) => !name.endsWith("/") && name !== CHECK_FILE);
  const [ours, theirs] = [new Map(files(a)), files(b)];
  return ours.size === theirs.length && theirs.every(([name, bytes]) => {
    const other = ours.get(name);
    return other !== undefined && other.byteLength === bytes.byteLength && other.every((v, i) => v === bytes[i]);
  });
}

// Screenshots of the translation first, then of the game; captions the app cannot draw go.
export function shotsOf(item: GsFullItem): { url: string; w: number; h: number; caption: string | null }[] {
  const ordered = [...item.screenshots.filter((s) => s.of_translation), ...item.screenshots.filter((s) => !s.of_translation)];
  return ordered
    .filter((s) => s.w === 400 && (s.h === 240 || s.h === 480))
    .slice(0, MAX_SHOTS)
    .map((s) => {
      const caption = clean(s.caption ?? "");
      return { url: s.url, w: s.w, h: s.h, caption: caption && !captionProblem(caption) ? caption : null };
    });
}
