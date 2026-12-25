// The full check the GitHub Action runs on an uploaded submission (scripts/validate-submission.ts):
// every file unpacked with its CRC, the same rules as everywhere, the pictures decoded, and then the
// Hub's archives built - one zip per game (TID), its files at the root, as the app installs them.
// Pure code on bytes, so the tests run it as it is.

import { unzlibSync, zipSync, type Zippable } from "fflate";
import { checkContent, checkImage, checkWebImage, crc32, IMAGES, pictureInfo, unpack, WEB_IMAGE } from "./content";
import { checkStructure, type Issue, type PatchTitle } from "./rules";
import { readDirectory, ZipError } from "./zip";

export interface Output {
  bytes: Uint8Array;
  size: number;
  sha256: string;
}

export interface DeepResult {
  ok: boolean;
  issues: Issue[];
  stats: { entries: number; unpacked: number; ipsRecords: number; romfsFiles: number; romfsSize: number };
  variants: (Output & { tid: string })[];
  icon: Output | null;
  banner: Output | null;
  shots: Output[]; // cleaned, in order; only when all of them are good
  web: (Output & { type: "jpg" | "png" }) | null; // the website's picture, cleaned; null without one
  tree: string; // for the moderator's message, at most TREE_MAX characters
  filelist: string; // every file: path, size, sha256
}

export const TREE_MAX = 3500;

export async function deepCheck(
  patch: Uint8Array,
  icon: Uint8Array,
  banner: Uint8Array,
  shots: Uint8Array[] = [],
  web: Uint8Array | null = null,
): Promise<DeepResult> {
  const result = emptyResult();

  let titles: PatchTitle[] = [];
  try {
    const structure = checkStructure(readDirectory(patch));
    result.issues.push(...structure.issues);
    result.stats.entries = structure.entryCount;
    result.stats.unpacked = structure.unpackedSize;
    titles = structure.titles;
    if (!structure.issues.some((i) => i.level === "error")) {
      const content = checkContent(patch, structure);
      result.issues.push(...content.issues);
      result.stats.ipsRecords = content.ipsRecords;
      result.stats.romfsFiles = content.romfsFiles;
      result.stats.romfsSize = content.romfsSize;
    }
  } catch (e) {
    if (!(e instanceof ZipError)) throw e;
    result.issues.push({ level: "error", code: e.code, message: e.message });
  }

  await checkPictures(result, icon, banner, shots, web);

  if (result.issues.some((i) => i.level === "error")) return result;

  const lines: string[] = [];
  for (const title of titles) {
    const files: Zippable = {};
    for (const file of title.files) {
      const data = unpack(patch, file.entry); // checkContent already unpacked each one: CRCs are good
      files[file.path] = [data, { level: data.byteLength < 64 ? 0 : 6, mtime: new Date("2026-01-01T00:00:00Z") }];
      lines.push(`${title.tid}/${file.path}\t${data.byteLength}\t${await sha256(data)}`);
    }
    result.variants.push({ tid: title.tid, ...(await output(zipSync(files))) });
  }
  result.filelist = lines.join("\n") + "\n";
  result.tree = renderTree(titles);
  result.ok = true;
  return result;
}

export function emptyResult(): DeepResult {
  return {
    ok: false,
    issues: [],
    stats: { entries: 0, unpacked: 0, ipsRecords: 0, romfsFiles: 0, romfsSize: 0 },
    variants: [],
    icon: null,
    banner: null,
    shots: [],
    web: null,
    tree: "",
    filelist: "",
  };
}

// The pictures, decoded and cleaned into `result` (icon, banner, shots, web), their problems into
// its issues. A CIA by link has only these to check here.
export async function checkPictures(
  result: DeepResult,
  icon: Uint8Array,
  banner: Uint8Array,
  shots: Uint8Array[] = [],
  web: Uint8Array | null = null,
): Promise<void> {
  for (const [kind, bytes] of [["icon", icon], ["banner", banner]] as const) {
    const issues = checkImage(kind, bytes);
    const png = issues.length === 0 ? decodePng(bytes) : null;
    if (typeof png === "string") issues.push({ level: "error", code: "BROKEN_PNG", message: `${IMAGES[kind].label}: ${png}.` });
    result.issues.push(...issues);
    if (png instanceof Uint8Array) result[kind] = await output(png);
  }
  for (const [i, bytes] of shots.entries()) {
    const label = `Скріншот ${i + 1}`;
    const issues = checkImage("shot", bytes, label);
    const png = issues.length === 0 ? decodePng(bytes) : null;
    if (typeof png === "string") issues.push({ level: "error", code: "BROKEN_PNG", message: `${label}: ${png}.` });
    result.issues.push(...issues);
    if (png instanceof Uint8Array) result.shots.push(await output(png));
  }
  if (web) {
    const issues = checkWebImage(web);
    const type = pictureInfo(web)?.type;
    const clean = issues.length > 0 ? null : type === "png" ? decodePng(web) : cleanJpeg(web);
    if (typeof clean === "string") issues.push({ level: "error", code: "BROKEN_IMAGE", message: `${WEB_IMAGE.label}: ${clean}.` });
    result.issues.push(...issues);
    if (clean instanceof Uint8Array && type) result.web = { ...(await output(clean)), type };
  }
}

async function output(bytes: Uint8Array): Promise<Output> {
  return { bytes, size: bytes.byteLength, sha256: await sha256(bytes) };
}

export async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// --- JPEG: the segments up to the image data must chain up to a frame header and a scan, and the
// data must end with EOI. Returns the same picture without metadata - EXIF (camera, GPS), XMP,
// Photoshop blocks, comments: only APP0 (JFIF), an ICC colour profile, and what decoding needs -
// or why it is broken. The pixels are not decoded: the browser that shows it does that.

export function cleanJpeg(bytes: Uint8Array): Uint8Array | string {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return "це не JPEG";
  const kept: Uint8Array[] = [bytes.subarray(0, 2)];
  let at = 2;
  let frame = false;
  while (at + 4 <= bytes.byteLength) {
    if (bytes[at] !== 0xff) return "пошкоджена структура файлу";
    const marker = bytes[at + 1];
    if (marker === 0xff) {
      at++;
      continue;
    }
    const length = (bytes[at + 2] << 8) | bytes[at + 3];
    if (length < 2 || at + 2 + length > bytes.byteLength) return "файл обрізаний";
    const segment = bytes.subarray(at, at + 2 + length);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) frame = true;
    if (marker === 0xda) {
      if (!frame) return "немає заголовка кадру";
      // the scan and everything after it (more scans in a progressive JPEG) up to EOI
      let end = bytes.byteLength;
      while (end > at && bytes[end - 1] !== 0xd9) end--;
      if (end - at < 4 || bytes[end - 2] !== 0xff) return "файл обрізаний (немає кінця зображення)";
      kept.push(bytes.subarray(at, end));
      const out = new Uint8Array(kept.reduce((n, k) => n + k.byteLength, 0));
      let p = 0;
      for (const k of kept) {
        out.set(k, p);
        p += k.byteLength;
      }
      return out;
    }
    const isApp = marker >= 0xe0 && marker <= 0xef;
    const icc = marker === 0xe2 && String.fromCharCode(...segment.subarray(4, 15)) === "ICC_PROFILE";
    if ((!isApp || marker === 0xe0 || icc) && marker !== 0xfe) kept.push(segment);
    at += 2 + length;
  }
  return "немає даних зображення";
}

// --- PNG: every chunk's CRC, the image data inflated to exactly the size its header promises.
// Returns the same picture with only the chunks needed to draw it (no text, EXIF or other extras),
// or why it is broken.

const KEEP = new Set(["IHDR", "PLTE", "tRNS", "IDAT", "IEND"]);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const ADAM7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];

export function decodePng(bytes: Uint8Array): Uint8Array | string {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const kept: Uint8Array[] = [bytes.subarray(0, 8)];
  const idat: Uint8Array[] = [];
  let header: { width: number; height: number; depth: number; color: number; interlace: number } | null = null;
  let p = 8;
  let ended = false;
  while (p + 12 <= bytes.byteLength) {
    const length = view.getUint32(p);
    if (p + 12 + length > bytes.byteLength) return "файл обрізаний";
    const type = String.fromCharCode(...bytes.subarray(p + 4, p + 8));
    const body = bytes.subarray(p + 8, p + 8 + length);
    if (crc32(bytes.subarray(p + 4, p + 8 + length)) !== view.getUint32(p + 8 + length)) return `пошкоджений блок ${type}`;
    if (type === "IHDR") {
      header = { width: view.getUint32(p + 8), height: view.getUint32(p + 12), depth: body[8], color: body[9], interlace: body[12] };
    }
    if (type === "IDAT") idat.push(body);
    if (KEEP.has(type)) kept.push(bytes.subarray(p, p + 12 + length));
    p += 12 + length;
    if (type === "IEND") {
      ended = true;
      break;
    }
  }
  if (!header || !ended || idat.length === 0) return "неповний PNG";
  const channels = CHANNELS[header.color];
  if (!channels || ![1, 2, 4, 8, 16].includes(header.depth)) return "невідомий формат кольору";

  const joined = new Uint8Array(idat.reduce((n, c) => n + c.byteLength, 0));
  let o = 0;
  for (const chunk of idat) {
    joined.set(chunk, o);
    o += chunk.byteLength;
  }
  let raw: Uint8Array;
  try {
    raw = unzlibSync(joined);
  } catch {
    return "не вдалося розпакувати зображення";
  }
  const row = (w: number) => (w === 0 ? 0 : 1 + Math.ceil((w * channels * header!.depth) / 8));
  let expected = 0;
  if (header.interlace === 0) {
    expected = header.height * row(header.width);
  } else {
    for (const [x0, y0, dx, dy] of ADAM7) {
      const w = Math.ceil((header.width - x0) / dx);
      const h = Math.ceil((header.height - y0) / dy);
      if (w > 0 && h > 0) expected += h * row(w);
    }
  }
  if (raw.byteLength !== expected) return "дані зображення не збігаються з його розміром";

  const out = new Uint8Array(kept.reduce((n, c) => n + c.byteLength, 0));
  o = 0;
  for (const chunk of kept) {
    out.set(chunk, o);
    o += chunk.byteLength;
  }
  return out;
}

// --- the archive as folders, for the moderator: three levels deep, folders with their file count
// and size, at most a dozen entries per folder.

interface Node {
  files: number;
  size: number;
  children: Map<string, Node>;
  leaf: boolean;
}

const PER_FOLDER = 12;
const DEPTH = 3;

export function renderTree(titles: PatchTitle[]): string {
  const lines: string[] = [];
  for (const title of titles) {
    const root: Node = { files: 0, size: 0, children: new Map(), leaf: false };
    for (const file of title.files) {
      let node = root;
      const parts = file.path.split("/");
      node.files++;
      node.size += file.entry.size;
      parts.forEach((part, i) => {
        const leaf = i === parts.length - 1;
        let child = node.children.get(part);
        if (!child) {
          child = { files: 0, size: 0, children: new Map(), leaf };
          node.children.set(part, child);
        }
        child.files++;
        child.size += file.entry.size;
        node = child;
      });
    }
    lines.push(`${title.tid}  (${root.files} ${files(root.files)}, ${human(root.size)})`);
    draw(root, "", 1, lines);
  }
  let text = lines.join("\n");
  if (text.length > TREE_MAX) {
    const cut = text.lastIndexOf("\n", TREE_MAX - 40);
    const rest = text.slice(cut).split("\n").length - 1;
    text = `${text.slice(0, cut)}\n… ще ${rest} рядків у filelist.txt`;
  }
  return text;
}

function draw(node: Node, prefix: string, depth: number, lines: string[]): void {
  const entries = [...node.children.entries()].sort(([a, x], [b, y]) => Number(x.leaf) - Number(y.leaf) || a.localeCompare(b));
  const shown = entries.slice(0, PER_FOLDER);
  shown.forEach(([name, child], i) => {
    const last = i === shown.length - 1 && entries.length <= PER_FOLDER;
    const label = child.leaf ? `${name}  ${human(child.size)}` : `${name}/  (${child.files} ${files(child.files)}, ${human(child.size)})`;
    lines.push(`${prefix}${last ? "└─ " : "├─ "}${label}`);
    if (!child.leaf && depth < DEPTH) draw(child, prefix + (last ? "   " : "│  "), depth + 1, lines);
  });
  if (entries.length > PER_FOLDER) lines.push(`${prefix}└─ … ще ${entries.length - PER_FOLDER}`);
}

function files(n: number): string {
  const d = n % 10;
  const h = n % 100;
  if (d === 1 && h !== 11) return "файл";
  if (d >= 2 && d <= 4 && (h < 12 || h > 14)) return "файли";
  return "файлів";
}

function human(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} МБ`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} КБ`;
  return `${bytes} Б`;
}
