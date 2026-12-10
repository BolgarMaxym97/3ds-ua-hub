// Run by .github/workflows/validate-submission.yml on one submission:
//   HUB_URL=https://3ds-ua-hub.<account>.workers.dev SUBMISSION_ID=<id> VERDICT_HMAC=... node validate-submission.mjs
// (bundled first: the workflow runs esbuild on this file). Locally, against `wrangler dev`, the same
// with HUB_URL=http://127.0.0.1:8787 and the VERDICT_HMAC from .dev.vars.
//
// Downloads the files (archive, icon, banner, screenshots), checks every byte (src/validate/deep.ts), uploads the rebuilt Hub zips
// and the cleaned pictures, then sends the verdict. Nothing from the archive is ever run.
// A CIA by link: the CIA comes from its author's server, hashed as it streams (only its head is
// kept), its Title ID read from the TMD (src/validate/cia.ts); then the pictures as above.

import { createHash } from "node:crypto";
import { EMPTY_SHA256, signRequest } from "../src/action-auth";
import { CIA_HEAD_BYTES, ciaWarnings, readCia } from "../src/validate/cia";
import { checkPictures, deepCheck, emptyResult, sha256, type DeepResult } from "../src/validate/deep";

const hub = (process.env.HUB_URL ?? "").replace(/\/+$/, "");
const id = process.env.SUBMISSION_ID ?? "";
const secret = process.env.VERDICT_HMAC ?? "";
if (!/^https?:\/\/[^/]+$/.test(hub) || !/^[0-9a-f]{16}$/.test(id) || !secret) {
  console.error("HUB_URL, SUBMISSION_ID (16 hex) and VERDICT_HMAC are required");
  process.exit(2);
}
const base = `/v1/submissions/${id}`;

async function call(method: string, path: string, body?: Uint8Array | string, bodySha = EMPTY_SHA256): Promise<Response> {
  const headers: Record<string, string> = await signRequest(secret, method, path, bodySha);
  if (typeof body === "string") headers["Content-Type"] = "application/json";
  const response = await fetch(hub + path, { method, headers, body });
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
  return response;
}

async function download(part: string, expected: { size: number; sha256: string }): Promise<Uint8Array> {
  const bytes = new Uint8Array(await (await call("GET", `${base}/action/${part}`)).arrayBuffer());
  if (bytes.byteLength !== expected.size || (await sha256(bytes)) !== expected.sha256) throw new Error(`${part}: bytes differ from the form`);
  return bytes;
}

async function upload(name: string, bytes: Uint8Array): Promise<void> {
  await call("PUT", `${base}/action/out/${name}`, bytes, await sha256(bytes));
}

async function verdict(body: object): Promise<string> {
  const text = JSON.stringify(body);
  const response = await call("POST", `${base}/verdict`, text, await sha256(new TextEncoder().encode(text)));
  return ((await response.json()) as { status: string }).status;
}

// The CIA at `url`, streamed: its size, sha256 and first CIA_HEAD_BYTES. A server that sends more
// than the Worker found when the form came in is cut off there.
async function fetchCia(url: string, expected: number): Promise<{ size: number; sha256: string; head: Uint8Array } | string> {
  let response: Response;
  try {
    response = await fetch(url, { redirect: "follow", headers: { "User-Agent": "3ds-ua-hub-check" } });
  } catch {
    return "сервер за посиланням не відповів";
  }
  if (!response.ok || !response.body) return `сервер відповів кодом ${response.status}`;
  const hash = createHash("sha256");
  const head = new Uint8Array(CIA_HEAD_BYTES);
  let size = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    if (size < CIA_HEAD_BYTES) head.set(chunk.subarray(0, CIA_HEAD_BYTES - size), size);
    size += chunk.byteLength;
    if (size > expected) return `за посиланням більше ${expected} байт, ніж було під час заявки`;
    hash.update(chunk);
  }
  if (size !== expected) return `за посиланням ${size} байт, а під час заявки було ${expected}`;
  return { size, sha256: hash.digest("hex"), head: head.subarray(0, Math.min(size, CIA_HEAD_BYTES)) };
}

async function checkCia(url: string, expected: number, icon: Uint8Array, banner: Uint8Array, shots: Uint8Array[], web: Uint8Array | null): Promise<DeepResult> {
  const result = emptyResult();
  const cia = await fetchCia(url, expected);
  const info = typeof cia === "string" ? cia : readCia(cia.head, cia.size);
  if (typeof info === "string") {
    result.issues.push({ level: "error", code: "BAD_CIA", message: `CIA: ${info}.` });
  } else if (typeof cia !== "string") {
    result.issues.push(...ciaWarnings(info, cia.size));
    result.variants.push({ tid: info.tid, size: cia.size, sha256: cia.sha256, bytes: new Uint8Array() });
    console.log(`CIA ${info.tid} v${info.titleVersion}, ${info.contents} contents, ${cia.size} B, sha256 ${cia.sha256}`);
  }
  await checkPictures(result, icon, banner, shots, web);
  result.ok = !result.issues.some((i) => i.level === "error");
  return result;
}

async function main(): Promise<void> {
  const info = (await (await call("GET", `${base}/action`)).json()) as {
    format?: "patch" | "cia";
    cia?: { url: string; size: number } | null;
    files: Record<"patch" | "icon" | "banner", { size: number; sha256: string }>;
    shots?: { size: number; sha256: string }[];
    web?: { size: number; sha256: string } | null;
  };
  const cia = info.format === "cia" ? info.cia : null;
  if (info.format === "cia" && !cia) throw new Error("a CIA submission without its link");
  const web = info.web ? await download("web", info.web) : null;
  const [icon, banner, ...shots] = await Promise.all([
    download("icon", info.files.icon),
    download("banner", info.files.banner),
    ...(info.shots ?? []).map((s, i) => download(`shot${i + 1}`, s)),
  ]);

  const result: DeepResult = cia
    ? await checkCia(cia.url, cia.size, icon, banner, shots, web)
    : await deepCheck(await download("patch", info.files.patch), icon, banner, shots, web);
  for (const issue of result.issues) console.log(`${issue.level} ${issue.code}: ${issue.message}`);

  if (result.ok) {
    if (!cia) for (const v of result.variants) await upload(`${v.tid}.zip`, v.bytes);
    await upload("icon.png", result.icon!.bytes);
    await upload("banner.png", result.banner!.bytes);
    for (const [i, shot] of result.shots.entries()) await upload(`shot${i + 1}.png`, shot.bytes);
    if (result.web) await upload(`web.${result.web.type}`, result.web.bytes);
    if (!cia) await upload("filelist.txt", new TextEncoder().encode(result.filelist));
  }
  const status = await verdict({
    ok: result.ok,
    issues: result.issues,
    stats: result.stats,
    tree: result.tree,
    variants: result.variants.map(({ tid, size, sha256 }) => ({ tid, size, sha256 })),
    icon: result.icon && { size: result.icon.size, sha256: result.icon.sha256 },
    banner: result.banner && { size: result.banner.size, sha256: result.banner.sha256 },
    shots: result.shots.map(({ size, sha256 }) => ({ size, sha256 })),
    web: result.web && { size: result.web.size, sha256: result.web.sha256, type: result.web.type },
  });
  console.log(`${id}: ${status}`);
  console.log(result.tree);
}

main().catch(async (e: unknown) => {
  console.error(e);
  // The author learns it failed now, not when the Cron gives up in half an hour.
  try {
    await verdict({
      ok: false,
      issues: [{ level: "error", code: "CHECK_CRASHED", message: "Автоматична перевірка зламалася на цьому архіві. Напишіть мені — розберемось." }],
      stats: {},
      tree: "",
      variants: [],
      icon: null,
      banner: null,
      shots: [],
      web: null,
    });
  } catch {
    /* the Cron marks it failed later */
  }
  process.exit(1);
});
