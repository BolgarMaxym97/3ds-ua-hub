// Checks that need the bytes of each file: run by the browser on the chosen file and by the
// GitHub Action on the uploaded one. The Worker does not run them: unpacking up to 50 MB does not
// fit its 10 ms of CPU on the free plan.

import { inflateSync } from "fflate";
import { isExtraRootFile, unknownFile, type Issue, type StructureReport } from "./rules";
import { dataOffset, type ZipEntry } from "./zip";

export interface ContentReport {
  issues: Issue[];
  ipsRecords: number;
  romfsFiles: number;
  romfsSize: number;
}

// Above either, the romfs looks like the whole game rather than the changed files: the moderator
// is told to look (piracy), the upload is not refused.
const ROMFS_WARN_FILES = 2000;
const ROMFS_WARN_SIZE = 300 * 1024 * 1024;

export function checkContent(archive: Uint8Array, report: StructureReport): ContentReport {
  const issues: Issue[] = [];
  let ipsRecords = 0;
  let romfsFiles = 0;
  let romfsSize = 0;

  for (const title of report.titles) {
    let codeIps: Uint8Array | null = null;
    for (const file of title.files) {
      let bytes: Uint8Array;
      try {
        bytes = unpack(archive, file.entry);
      } catch (e) {
        issues.push({ level: "error", code: "BROKEN_FILE", message: `«${file.entry.name}»: ${e instanceof Error ? e.message : "не вдалося розпакувати"}.` });
        continue;
      }
      const format = sniff(bytes);
      if (format) {
        issues.push({ level: "error", code: "FORBIDDEN_FORMAT", message: `«${file.entry.name}» — це ${format}. Ігри, програми й прошивки в патчі заборонені.` });
      }
      if (file.path === "code.ips") {
        codeIps = bytes;
        const ips = checkIps(bytes);
        if (typeof ips === "string") issues.push({ level: "error", code: "BAD_IPS", message: `code.ips у ${title.tid}: ${ips}.` });
        else ipsRecords += ips;
      } else if (file.path === "locale.txt" && !LOCALE.test(new TextDecoder().decode(bytes).trim())) {
        issues.push({ level: "error", code: "BAD_LOCALE", message: `locale.txt у ${title.tid} має бути у форматі «EUR EN».` });
      } else if (file.path.startsWith("romfs/")) {
        romfsFiles++;
        romfsSize += bytes.byteLength;
      }
    }
    if (codeIps) {
      const code = pathText(codeIps);
      for (const { path } of title.files) {
        if (isExtraRootFile(path) && !code.includes(`/${title.tid}/${path}`.toLowerCase())) issues.push({ level: "error", ...unknownFile(path) });
      }
    }
    if (title.files.some((f) => f.path === "code.ips")) {
      issues.push({ level: "warning", code: "HAS_CODE_IPS", message: `${title.tid}: code.ips змінює код гри. Модератор перевірить автора.` });
    }
  }
  if (romfsFiles > ROMFS_WARN_FILES || romfsSize > ROMFS_WARN_SIZE) {
    issues.push({ level: "warning", code: "BIG_ROMFS", message: `romfs: ${romfsFiles} файлів. Схоже на всю гру, а не на змінені файли.` });
  }
  return { issues, ipsRecords, romfsFiles, romfsSize };
}

// The bytes as text to look for a path in: ASCII or UTF-16 (its zero bytes dropped), in lower case
// as the SD card (FAT) does not tell cases apart.
const pathText = (bytes: Uint8Array) => new TextDecoder("latin1").decode(bytes).replaceAll("\0", "").toLowerCase();

const LOCALE = /^(?:JPN|USA|EUR|AUS|CHN|KOR|TWN) (?:JP|EN|FR|DE|IT|ES|ZH|KO|NL|PT|RU|TW)$/;

export function unpack(archive: Uint8Array, entry: ZipEntry): Uint8Array {
  const start = dataOffset(archive, entry);
  const packed = archive.subarray(start, start + entry.compressedSize);
  const bytes = entry.method === 0 ? packed : inflateSync(packed, { out: new Uint8Array(entry.size) });
  if (bytes.byteLength !== entry.size) throw new Error("розмір не збігається");
  if (crc32(bytes) !== entry.crc32) throw new Error("контрольна сума не збігається");
  return bytes;
}

// What a file really is, whatever its name says.
export function sniff(bytes: Uint8Array): string | null {
  const ascii = (at: number, text: string) => text.split("").every((c, i) => bytes[at + i] === c.charCodeAt(0));
  if (ascii(0x100, "NCSD")) return "образ картриджа 3DS (NCSD)";
  if (ascii(0x100, "NCCH")) return "розділ гри 3DS (NCCH/CXI)";
  if (ascii(0, "3DSX")) return "homebrew-програма (3DSX)";
  if (ascii(0, "FIRM")) return "прошивка (FIRM)";
  if (bytes[0] === 0x7f && ascii(1, "ELF")) return "програма (ELF)";
  // A CIA starts with its header size, 0x2020, then type and version 0.
  if (bytes.byteLength >= 0x2020 && bytes[0] === 0x20 && bytes[1] === 0x20 && bytes[2] === 0 && bytes[3] === 0 && bytes[4] === 0 && bytes[5] === 0) {
    return "встановлюваний пакет (CIA)";
  }
  return null;
}

// IPS: "PATCH", records of offset (3 bytes) + size (2; 0 means RLE: count 2 + byte 1) + data,
// "EOF", and optionally a 3-byte truncation length. Returns the record count or what is wrong.
export function checkIps(bytes: Uint8Array): number | string {
  const text = (at: number, s: string) => s.split("").every((c, i) => bytes[at + i] === c.charCodeAt(0));
  if (!text(0, "PATCH")) return "немає заголовка PATCH";
  let p = 5;
  let records = 0;
  while (p + 3 <= bytes.byteLength) {
    if (text(p, "EOF")) {
      const rest = bytes.byteLength - (p + 3);
      return rest === 0 || rest === 3 ? records : "зайві байти після EOF";
    }
    if (p + 5 > bytes.byteLength) break;
    const size = (bytes[p + 3] << 8) | bytes[p + 4];
    p += 5;
    if (size === 0) {
      if (p + 3 > bytes.byteLength) break;
      p += 3;
    } else {
      p += size;
    }
    if (p > bytes.byteLength) break;
    records++;
  }
  return "файл обрізаний (немає EOF)";
}

export function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.byteLength < 24 || !signature.every((b, i) => bytes[i] === b)) return null;
  if (String.fromCharCode(...bytes.subarray(12, 16)) !== "IHDR") return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

export const IMAGES = {
  icon: { width: 48, height: 48, maxBytes: 256 * 1024, label: "Іконка" },
  banner: { width: 400, height: 120, maxBytes: 512 * 1024, label: "Банер" },
  // Both screens as the console shows them: the top 400x240 over the bottom 320x240, centred.
  shot: { width: 400, height: 480, maxBytes: 512 * 1024, label: "Скріншот" },
} as const;

// The website's picture of a translation (box art): JPEG or PNG, any proportions.
export const WEB_IMAGE = { minSide: 300, maxSide: 1600, maxBytes: 1024 * 1024, label: "Обкладинка" } as const;

export interface PictureInfo {
  type: "jpg" | "png";
  width: number;
  height: number;
}

// Type and size from the first bytes: the PNG IHDR, or the JPEG frame header (after any APPn
// segments, so a whole file or its first 128 KB).
export function pictureInfo(bytes: Uint8Array): PictureInfo | null {
  const png = pngSize(bytes);
  if (png) return { type: "png", ...png };
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let at = 2;
  while (at + 4 <= bytes.byteLength) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1];
    if (marker === 0xff) {
      at++; // fill byte
      continue;
    }
    const length = (bytes[at + 2] << 8) | bytes[at + 3];
    if (length < 2) return null;
    // SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC): height and width follow the precision byte
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (at + 9 > bytes.byteLength) return null;
      return { type: "jpg", height: (bytes[at + 5] << 8) | bytes[at + 6], width: (bytes[at + 7] << 8) | bytes[at + 8] };
    }
    if (marker === 0xda || marker === 0xd9) return null; // image data before any frame header
    at += 2 + length;
  }
  return null;
}

// `size` is the whole file's, when only its start is at hand.
export function checkWebImage(bytes: Uint8Array, size = bytes.byteLength): Issue[] {
  const { label, minSide, maxSide, maxBytes } = WEB_IMAGE;
  const info = pictureInfo(bytes);
  if (!info) return [{ level: "error", code: "NOT_PICTURE", message: `${label}: потрібен файл JPEG або PNG.` }];
  const issues: Issue[] = [];
  if (Math.min(info.width, info.height) < minSide || Math.max(info.width, info.height) > maxSide) {
    issues.push({ level: "error", code: "IMAGE_SIZE", message: `${label} ${info.width}×${info.height}: кожна сторона має бути від ${minSide} до ${maxSide} px.` });
  }
  if (size > maxBytes) issues.push({ level: "error", code: "IMAGE_TOO_LARGE", message: `${label} більша за ${maxBytes / 1024 / 1024} МБ.` });
  return issues;
}

// `label` names the picture in the messages when there are several of a kind ("Скріншот 2").
export function checkImage(kind: keyof typeof IMAGES, bytes: Uint8Array, label?: string): Issue[] {
  const spec = { ...IMAGES[kind], label: label ?? IMAGES[kind].label };
  const size = pngSize(bytes);
  if (!size) return [{ level: "error", code: "NOT_PNG", message: `${spec.label}: потрібен файл PNG.` }];
  const issues: Issue[] = [];
  if (size.width !== spec.width || size.height !== spec.height) {
    issues.push({ level: "error", code: "IMAGE_SIZE", message: `${spec.label} ${size.width}×${size.height}, а потрібно ${spec.width}×${spec.height}.` });
  }
  if (bytes.byteLength > spec.maxBytes) {
    issues.push({ level: "error", code: "IMAGE_TOO_LARGE", message: `${spec.label} більший за ${spec.maxBytes / 1024} КБ.` });
  }
  return issues;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
