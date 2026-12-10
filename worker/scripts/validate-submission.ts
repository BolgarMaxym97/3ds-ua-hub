// Run by .github/workflows/validate-submission.yml on one submission:
//   HUB_URL=https://3ds-ua-hub.<account>.workers.dev SUBMISSION_ID=<id> VERDICT_HMAC=... node validate-submission.mjs
// (bundled first: the workflow runs esbuild on this file). Locally, against `wrangler dev`, the same
// with HUB_URL=http://127.0.0.1:8787 and the VERDICT_HMAC from .dev.vars.
//
// Downloads the files (archive, icon, banner, screenshots), checks every byte (src/validate/deep.ts), uploads the rebuilt Hub zips
// and the cleaned pictures, then sends the verdict. Nothing from the archive is ever run.

import { EMPTY_SHA256, signRequest } from "../src/action-auth";
import { deepCheck, sha256, type DeepResult } from "../src/validate/deep";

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

async function main(): Promise<void> {
  const info = (await (await call("GET", `${base}/action`)).json()) as {
    files: Record<"patch" | "icon" | "banner", { size: number; sha256: string }>;
    shots?: { size: number; sha256: string }[];
    web?: { size: number; sha256: string } | null;
  };
  const web = info.web ? await download("web", info.web) : null;
  const [patch, icon, banner, ...shots] = await Promise.all([
    download("patch", info.files.patch),
    download("icon", info.files.icon),
    download("banner", info.files.banner),
    ...(info.shots ?? []).map((s, i) => download(`shot${i + 1}`, s)),
  ]);

  const result: DeepResult = await deepCheck(patch, icon, banner, shots, web);
  for (const issue of result.issues) console.log(`${issue.level} ${issue.code}: ${issue.message}`);

  if (result.ok) {
    for (const v of result.variants) await upload(`${v.tid}.zip`, v.bytes);
    await upload("icon.png", result.icon!.bytes);
    await upload("banner.png", result.banner!.bytes);
    for (const [i, shot] of result.shots.entries()) await upload(`shot${i + 1}.png`, shot.bytes);
    if (result.web) await upload(`web.${result.web.type}`, result.web.bytes);
    await upload("filelist.txt", new TextEncoder().encode(result.filelist));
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
