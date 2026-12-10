// The checks the Worker and the GitHub Action run, here on the files the person picked: they see
// what is wrong before anything is sent.

import { MAX_PATCH_BYTES } from "../../src/submission-form";
import { checkContent, checkImage, checkWebImage, IMAGES } from "../../src/validate/content";
import { checkStructure, type Issue } from "../../src/validate/rules";
import { readDirectory, ZipError } from "../../src/validate/zip";
import { sha256 } from "./submissions";

export interface PatchCheck {
  issues: Issue[];
  tids: string[];
  entries: number;
  unpacked: number;
  folders: string[]; // top-level names inside the patch, as the Hub zip holds them
  ipsRecords: number;
  sha256: string;
}

export async function checkPatch(file: File): Promise<PatchCheck> {
  const result: PatchCheck = { issues: [], tids: [], entries: 0, unpacked: 0, folders: [], ipsRecords: 0, sha256: "" };
  if (file.size > MAX_PATCH_BYTES) {
    result.issues.push({ level: "error", code: "PATCH_TOO_LARGE", message: `Архів ${mb(file.size)}, а можна до ${mb(MAX_PATCH_BYTES)}.` });
    return result;
  }
  const buffer = await file.arrayBuffer();
  const archive = new Uint8Array(buffer);
  result.sha256 = await sha256(buffer);
  try {
    const structure = checkStructure(readDirectory(archive));
    result.issues.push(...structure.issues);
    result.tids = structure.titles.map((t) => t.tid);
    result.entries = structure.entryCount;
    result.unpacked = structure.unpackedSize;
    result.folders = [...new Set(structure.titles.flatMap((t) => t.files.map((f) => f.path.split("/")[0] + (f.path.includes("/") ? "/" : ""))))].sort();
    if (!structure.issues.some((i) => i.level === "error")) {
      const content = checkContent(archive, structure);
      result.issues.push(...content.issues);
      result.ipsRecords = content.ipsRecords;
    }
  } catch (e) {
    if (!(e instanceof ZipError)) throw e;
    result.issues.push({ level: "error", code: e.code, message: e.message });
  }
  return result;
}

export async function checkPicture(kind: keyof typeof IMAGES, file: File, label?: string): Promise<{ issues: Issue[]; sha256: string; url: string }> {
  const buffer = await file.arrayBuffer();
  return { issues: checkImage(kind, new Uint8Array(buffer), label), sha256: await sha256(buffer), url: URL.createObjectURL(file) };
}

export async function checkWebPicture(file: File): Promise<{ issues: Issue[]; sha256: string; url: string }> {
  const buffer = await file.arrayBuffer();
  return { issues: checkWebImage(new Uint8Array(buffer)), sha256: await sha256(buffer), url: URL.createObjectURL(file) };
}

export function mb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1).replace(".", ",")} МБ`;
}
