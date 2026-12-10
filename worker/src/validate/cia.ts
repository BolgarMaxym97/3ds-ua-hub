// A CIA sent as a link (homebrew): the GitHub Action reads its head and finds the Title ID the
// system installs it under. Nothing in it is run or unpacked. Layout (3dbrew "CIA"): a 0x2020-byte
// header, then the certificate chain, the ticket, the TMD, the contents and the meta, each starting
// on a 64-byte boundary. The Title ID is in the TMD's header, after its signature.

import type { Issue } from "./rules";

export const CIA_HEADER_SIZE = 0x2020;
// The head the Action keeps: the header, a certificate chain, a ticket and a TMD with up to a few
// hundred contents fit well inside it.
export const CIA_HEAD_BYTES = 64 * 1024;
// Homebrew Title IDs: unique IDs 0xF0000-0xFFFFF are the range no licensed game uses. Many homebrew
// pick others (the Hub itself is 0xB3DA2), so outside it is only a warning.
const HOMEBREW_MIN = 0xf0000;
const LARGE = 512 * 1024 * 1024;

// TMD signature types: the signature's size before the 0x40-aligned header.
const SIGNATURES: Record<number, number> = {
  0x10000: 0x200, 0x10001: 0x100, 0x10002: 0x3c, // SHA-1: RSA-4096, RSA-2048, ECDSA
  0x10003: 0x200, 0x10004: 0x100, 0x10005: 0x3c, // SHA-256
};

export interface CiaInfo {
  tid: string; // 16 hex digits, upper case
  titleVersion: number;
  contents: number;
}

// What the CIA's head says, or why it is not a CIA. `size`: the whole file's.
export function readCia(head: Uint8Array, size: number): CiaInfo | string {
  if (head.byteLength < CIA_HEADER_SIZE + 0x20) return "файл закороткий для CIA";
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const u32 = (at: number) => view.getUint32(at, true);
  if (u32(0) !== CIA_HEADER_SIZE || view.getUint16(4, true) !== 0) return "це не CIA (немає заголовка CIA)";
  const certSize = u32(0x08);
  const ticketSize = u32(0x0c);
  const tmdSize = u32(0x10);
  const metaSize = u32(0x14);
  const contentSize = Number(view.getBigUint64(0x18, true));

  const certAt = align(CIA_HEADER_SIZE);
  const ticketAt = align(certAt + certSize);
  const tmdAt = align(ticketAt + ticketSize);
  const contentAt = align(tmdAt + tmdSize);
  const end = align(contentAt + contentSize) + metaSize;
  if (certSize === 0 || ticketSize === 0 || tmdSize < 0xc4) return "у CIA немає сертифікатів, квитка або TMD";
  if (end > size + 64) return "розділи CIA не вміщаються у файл: файл обрізаний або це не CIA";
  // the TMD's header: an RSA-4096 signature (0x240 with its padding) and the 0xC4-byte header
  if (tmdAt + Math.min(tmdSize, 0x240 + 0xc4) > head.byteLength) return "TMD надто далеко від початку файлу";

  const tmd = new DataView(head.buffer, head.byteOffset + tmdAt, Math.min(tmdSize, head.byteLength - tmdAt));
  const signature = SIGNATURES[tmd.getUint32(0, false)];
  if (signature === undefined) return "невідомий тип підпису TMD";
  const header = align(4 + signature);
  if (header + 0xa0 > tmd.byteLength) return "TMD обрізаний";
  const tid = tmd.getBigUint64(header + 0x4c, false).toString(16).toUpperCase().padStart(16, "0");
  return { tid, titleVersion: tmd.getUint16(header + 0x9c, false), contents: tmd.getUint16(header + 0x9e, false) };
}

// What the moderator should look at; nothing here refuses the CIA (the moderator decides).
export function ciaWarnings(info: CiaInfo, size: number): Issue[] {
  const issues: Issue[] = [];
  const high = info.tid.slice(0, 8);
  const unique = (parseInt(info.tid.slice(8), 16) >>> 8) & 0xfffff;
  if (high !== "00040000") {
    issues.push({ level: "warning", code: "CIA_NOT_APP", message: `Title ID ${info.tid} — не звичайна програма (${high}): системний тайтл, DLC, оновлення або демо.` });
  } else if (unique < HOMEBREW_MIN) {
    issues.push({ level: "warning", code: "CIA_NOT_HOMEBREW", message: `Title ID ${info.tid} поза типовим діапазоном homebrew (unique ID 0x${unique.toString(16).toUpperCase()} < 0xF0000): перевір, що це не ліцензійна гра.` });
  }
  if (size > LARGE) {
    issues.push({ level: "warning", code: "CIA_LARGE", message: `CIA великий: ${(size / 1024 / 1024).toFixed(0)} МБ. Для homebrew незвично.` });
  }
  return issues;
}

function align(n: number): number {
  return Math.ceil(n / 64) * 64;
}
