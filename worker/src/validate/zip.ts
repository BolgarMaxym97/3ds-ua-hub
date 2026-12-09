// The ZIP central directory, read without unpacking anything. The Worker reads it with two range
// requests to R2 (the end of the file, then the directory), the browser and the GitHub Action from
// the whole file; all three then run the same rules (rules.ts) over the entries.
// ZIP64 and multi-disk archives are refused: a patch is at most 50 MB and 4096 entries.

export interface ZipEntry {
  name: string;
  method: number; // 0 stored, 8 deflate
  flags: number;
  crc32: number;
  compressedSize: number;
  size: number;
  localOffset: number;
  madeByOs: number; // high byte of "version made by": 3 = Unix
  externalAttrs: number;
}

export class ZipError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

const EOCD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const CENTRAL = 0x02014b50;
const EOCD_SIZE = 22;
// The end record plus the longest comment it may carry.
export const TAIL_SIZE = EOCD_SIZE + 0xffff;

export interface DirectoryLocation {
  offset: number;
  size: number;
  count: number;
}

// Finds the central directory from the last TAIL_SIZE bytes (or fewer, for a small file).
export function locateDirectory(tail: Uint8Array, archiveSize: number): DirectoryLocation {
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  const tailStart = archiveSize - tail.byteLength;
  for (let i = tail.byteLength - EOCD_SIZE; i >= 0; i--) {
    if (view.getUint32(i, true) !== EOCD) continue;
    const commentLength = view.getUint16(i + 20, true);
    if (i + EOCD_SIZE + commentLength !== tail.byteLength) continue; // a stray signature inside the comment

    if (i >= 20 && view.getUint32(i - 20, true) === ZIP64_LOCATOR) {
      throw new ZipError("ZIP64", "Архів у форматі ZIP64 не підтримується. Запакуйте звичайним ZIP.");
    }
    const disk = view.getUint16(i + 4, true);
    const directoryDisk = view.getUint16(i + 6, true);
    const onDisk = view.getUint16(i + 8, true);
    const count = view.getUint16(i + 10, true);
    if (disk !== 0 || directoryDisk !== 0 || onDisk !== count) {
      throw new ZipError("ZIP_MULTIDISK", "Багатотомні архіви не підтримуються.");
    }
    const size = view.getUint32(i + 12, true);
    const offset = view.getUint32(i + 16, true);
    if (offset + size > tailStart + i) throw new ZipError("ZIP_BROKEN", "Архів пошкоджений: зміст архіву за його межами.");
    return { offset, size, count };
  }
  throw new ZipError("ZIP_NOT_FOUND", "Це не ZIP-архів або він пошкоджений.");
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

export function parseDirectory(bytes: Uint8Array, count: number): ZipEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries: ZipEntry[] = [];
  let p = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > bytes.byteLength || view.getUint32(p, true) !== CENTRAL) {
      throw new ZipError("ZIP_BROKEN", "Архів пошкоджений: не вдалося прочитати список файлів.");
    }
    const nameLength = view.getUint16(p + 28, true);
    const extraLength = view.getUint16(p + 30, true);
    const commentLength = view.getUint16(p + 32, true);
    const end = p + 46 + nameLength + extraLength + commentLength;
    if (end > bytes.byteLength) throw new ZipError("ZIP_BROKEN", "Архів пошкоджений: список файлів обрізаний.");

    let name: string;
    try {
      name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLength));
    } catch {
      throw new ZipError("ZIP_NAME_ENCODING", "Імена файлів в архіві не в UTF-8. Перепакуйте архів сучасним архіватором.");
    }
    const compressedSize = view.getUint32(p + 20, true);
    const size = view.getUint32(p + 24, true);
    const localOffset = view.getUint32(p + 42, true);
    if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) {
      throw new ZipError("ZIP64", "Архів у форматі ZIP64 не підтримується. Запакуйте звичайним ZIP.");
    }
    entries.push({
      name,
      method: view.getUint16(p + 10, true),
      flags: view.getUint16(p + 8, true),
      crc32: view.getUint32(p + 16, true),
      compressedSize,
      size,
      localOffset,
      madeByOs: view.getUint8(p + 5),
      externalAttrs: view.getUint32(p + 38, true),
    });
    p = end;
  }
  return entries;
}

// Both steps on a whole archive in memory (browser, GitHub Action, tests).
export function readDirectory(archive: Uint8Array): ZipEntry[] {
  const tail = archive.subarray(Math.max(0, archive.byteLength - TAIL_SIZE));
  const location = locateDirectory(tail, archive.byteLength);
  return parseDirectory(archive.subarray(location.offset, location.offset + location.size), location.count);
}

// Where an entry's data starts: the local header has its own name and extra lengths.
export function dataOffset(archive: Uint8Array, entry: ZipEntry): number {
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  const p = entry.localOffset;
  if (p + 30 > archive.byteLength || view.getUint32(p, true) !== 0x04034b50) {
    throw new ZipError("ZIP_BROKEN", `Архів пошкоджений: не знайдено файл ${entry.name}.`);
  }
  const start = p + 30 + view.getUint16(p + 26, true) + view.getUint16(p + 28, true);
  if (start + entry.compressedSize > archive.byteLength) {
    throw new ZipError("ZIP_BROKEN", `Архів пошкоджений: файл ${entry.name} обрізаний.`);
  }
  return start;
}
