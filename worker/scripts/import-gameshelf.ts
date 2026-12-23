// Run by .github/workflows/import-gameshelf.yml on one Game Shelf translation the hourly Cron queued
// (src/gameshelf.ts):
//   HUB_URL=https://3ds-ua-hub.<account>.workers.dev GS_ID=<id> VERDICT_HMAC=... node import-gameshelf.mjs
// (bundled first: the workflow runs esbuild on this file, with sharp left outside the bundle).
//
// Makes what a person would send through the upload form, from what Game Shelf has:
// - patch.zip: each game's files under its `root`, in luma/titles/<TID>/ (src/gameshelf-form.ts);
// - icon 48x48 and banner 400x120 cut from the cover, the website picture from the cover,
//   screenshots 400x480 (a top-screen one goes over a black bottom screen).
// Then it sends the form and the files the way the website does (POST, PUT each, finalize): the
// usual GitHub Action checks them and the moderator decides in Telegram. Nothing is ever run.

import sharp, { type Sharp } from "sharp";
import { EMPTY_SHA256, signRequest } from "../src/action-auth";
import { ImportError, keepCheckFile, metaOf, repack, sameFiles, shotsOf, variantsOf, type GsFullItem } from "../src/gameshelf-form";
import { IMAGES, WEB_IMAGE } from "../src/validate/content";
import { MAX_PATCH_BYTES } from "../src/submission-form";
import { deepCheck, sha256 } from "../src/validate/deep";

const hub = (process.env.HUB_URL ?? "").replace(/\/+$/, "");
const gsId = process.env.GS_ID ?? "";
const secret = process.env.VERDICT_HMAC ?? "";
if (!/^https?:\/\/[^/]+$/.test(hub) || !/^\d{1,9}$/.test(gsId) || !secret) {
  console.error("HUB_URL, GS_ID (a number) and VERDICT_HMAC are required");
  process.exit(2);
}
const base = `/v1/import/gs/${gsId}`;
// Pictures come from Game Shelf's own media only.
const MEDIA = /^https:\/\/gameshelf\.com\.ua\//;
const MAX_PICTURE_BYTES = 10 * 1024 * 1024;

async function signed(method: string, path: string, body?: string): Promise<Response> {
  const bodySha = body === undefined ? EMPTY_SHA256 : await sha256(new TextEncoder().encode(body));
  const headers: Record<string, string> = await signRequest(secret, method, path, bodySha);
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return fetch(hub + path, { method, headers, body });
}

async function picture(url: string): Promise<Buffer> {
  if (!MEDIA.test(url)) throw new ImportError(`Картинка не з Game Shelf: ${url}`);
  const response = await fetch(url);
  if (!response.ok) throw new ImportError(`Картинка ${url}: HTTP ${response.status}.`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.byteLength > MAX_PICTURE_BYTES) throw new ImportError(`Картинка ${url} завелика.`);
  return bytes;
}

// A PNG no larger than `max`: with a palette when the full-colour one is too big.
async function png(image: Sharp, max: number): Promise<Uint8Array | null> {
  const full = await image.clone().png({ compressionLevel: 9 }).toBuffer();
  if (full.byteLength <= max) return new Uint8Array(full);
  const small = await image.clone().png({ compressionLevel: 9, palette: true }).toBuffer();
  return small.byteLength <= max ? new Uint8Array(small) : null;
}

interface Parts {
  patch: Uint8Array;
  icon: Uint8Array;
  banner: Uint8Array;
  shots: { bytes: Uint8Array; caption: string | null }[];
  web: Uint8Array | null;
}

async function build(item: GsFullItem): Promise<Parts> {
  const archives = new Map<string, Uint8Array>();
  for (const v of item.variants) {
    if (archives.has(v.key)) continue;
    const response = await signed("GET", `${base}/file/${v.key}`);
    if (!response.ok) throw new ImportError(`Файл ${v.key}: ${response.status} ${await response.text()}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength !== v.size || (await sha256(bytes)) !== v.sha256) throw new ImportError(`Файл ${v.key} не збігається з sha256 у каталозі Game Shelf.`);
    archives.set(v.key, bytes);
  }
  const patch = repack(item, archives);
  if (patch.byteLength > MAX_PATCH_BYTES) throw new ImportError(`Патч ${(patch.byteLength / 1024 / 1024).toFixed(1)} МБ, а можна до ${MAX_PATCH_BYTES / 1024 / 1024} МБ.`);

  if (!item.cover?.url) throw new ImportError("Немає обкладинки: нема з чого зробити іконку й банер.");
  const cover = sharp(await picture(item.cover.url)).rotate();
  const icon = await png(cover.clone().resize(IMAGES.icon.width, IMAGES.icon.height, { fit: "cover" }).flatten({ background: "#000" }), IMAGES.icon.maxBytes);
  const banner = await png(
    cover.clone().resize(IMAGES.banner.width, IMAGES.banner.height, { fit: "cover", position: sharp.strategy.attention }).flatten({ background: "#000" }),
    IMAGES.banner.maxBytes,
  );
  if (!icon || !banner) throw new ImportError("Не вдалося зробити іконку чи банер з обкладинки.");

  // The website picture is optional: a cover too small for it is left out.
  const { width = 0, height = 0 } = await cover.metadata();
  let web: Uint8Array | null = null;
  if (Math.min(width, height) >= WEB_IMAGE.minSide) {
    const jpeg = await cover.clone().resize(WEB_IMAGE.maxSide, WEB_IMAGE.maxSide, { fit: "inside", withoutEnlargement: true }).flatten({ background: "#fff" }).jpeg({ quality: 85 }).toBuffer();
    if (jpeg.byteLength <= WEB_IMAGE.maxBytes) web = new Uint8Array(jpeg);
  }

  const shots: Parts["shots"] = [];
  for (const shot of shotsOf(item)) {
    try {
      const source = sharp(await picture(shot.url)).resize(400, shot.h, { fit: "fill" }).flatten({ background: "#000" });
      const canvas =
        shot.h === 480
          ? source
          : sharp({ create: { width: 400, height: 480, channels: 3, background: "#000" } }).composite([{ input: await source.png().toBuffer(), top: 0, left: 0 }]);
      const bytes = await png(canvas, IMAGES.shot.maxBytes);
      if (bytes) shots.push({ bytes, caption: shot.caption });
    } catch (e) {
      console.log(`screenshot skipped: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { patch, icon, banner, shots, web };
}

interface CurrentFile {
  tid: string;
  key: string;
  sha256: string;
}

// The zips the catalog has now, by title id; none for a new translation. Any failure stops the
// run before a submission is made, and the Cron tries again.
async function currentZips(current: CurrentFile[]): Promise<Map<string, Uint8Array>> {
  const zips = new Map<string, Uint8Array>();
  for (const ours of current) {
    const response = await fetch(`${hub}/v1/f/${ours.key}`);
    if (!response.ok) throw new Error(`${ours.key}: HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if ((await sha256(bytes)) !== ours.sha256) throw new Error(`${ours.key}: not the file the catalog names`);
    zips.set(ours.tid, bytes);
  }
  return zips;
}

// An update that brings what consoles already get: the same games with the same files. The new zips
// are made as the check makes them; one it would refuse goes on, for the check to say why.
async function unchanged(current: Map<string, Uint8Array>, parts: Parts): Promise<boolean> {
  if (current.size === 0) return false;
  const next = await deepCheck(parts.patch, parts.icon, parts.banner);
  if (!next.ok || next.variants.length !== current.size) return false;
  return next.variants.every((theirs) => {
    const ours = current.get(theirs.tid);
    return ours !== undefined && sameFiles(ours, theirs.bytes);
  });
}

async function declared(bytes: Uint8Array) {
  return { size: bytes.byteLength, sha256: await sha256(bytes) };
}

async function main(): Promise<void> {
  const response = await signed("GET", base);
  if (!response.ok) {
    console.log(`${gsId}: ${response.status} ${await response.text()}`); // done already, or gone
    return;
  }
  const item = (await response.json()) as GsFullItem & { current: CurrentFile[] };
  console.log(`${gsId}: ${item.title} r${item.revision}`);

  const current = await currentZips(item.current);
  let parts: Parts;
  let form: Record<string, unknown>;
  try {
    const variants = variantsOf(item);
    parts = await build(item);
    const kept = keepCheckFile(parts.patch, current);
    if (kept.byteLength <= MAX_PATCH_BYTES) parts.patch = kept; // check.txt is optional
    form = {
      revision: item.revision,
      meta: metaOf(item),
      variants,
      files: { patch: await declared(parts.patch), icon: await declared(parts.icon), banner: await declared(parts.banner) },
      shots: await Promise.all(parts.shots.map(async (s) => ({ ...(await declared(s.bytes)), caption: s.caption }))),
      web: parts.web ? await declared(parts.web) : null,
    };
  } catch (e) {
    const message = e instanceof ImportError ? e.message : `Імпорт зламався: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300);
    console.error(message);
    const failed = await signed("POST", `${base}/result`, JSON.stringify({ error: message, revision: item.revision }));
    if (failed.status === 409) {
      console.log(`${gsId}: ${await failed.text()}`); // replaced meanwhile: the new file is in the queue
      return;
    }
    process.exit(1);
  }

  if (await unchanged(current, parts)) {
    const done = await signed("POST", `${base}/result`, JSON.stringify({ unchanged: true, revision: item.revision }));
    console.log(`${gsId}: the same files as in the catalog, no update: ${done.status} ${await done.text()}`);
    return;
  }

  const created = await signed("POST", `${base}/submission`, JSON.stringify(form));
  const answer = (await created.json()) as { id?: string; token?: string; error?: string; message?: string };
  if (created.status === 503) {
    console.log(`${gsId}: uploads closed (${answer.message}); the Cron tries again in an hour`);
    return;
  }
  if (created.status === 409 && answer.error === "STALE") {
    console.log(`${gsId}: ${answer.message}; the Cron starts the new one`);
    return;
  }
  if (!created.ok || !answer.id || !answer.token) {
    console.error(`${gsId}: ${created.status} ${answer.error}: ${answer.message}`); // the Worker told the moderator
    process.exit(1);
  }

  // From here on, exactly what the website does.
  const auth = { Authorization: `Bearer ${answer.token}` };
  const uploads: [string, Uint8Array][] = [
    ["patch", parts.patch],
    ["icon", parts.icon],
    ["banner", parts.banner],
    ...parts.shots.map((s, i): [string, Uint8Array] => [`shot${i + 1}`, s.bytes]),
    ...(parts.web ? [["web", parts.web] as [string, Uint8Array]] : []),
  ];
  for (const [part, bytes] of uploads) {
    const put = await fetch(`${hub}/v1/submissions/${answer.id}/${part}`, { method: "PUT", headers: { ...auth, "Content-Length": String(bytes.byteLength) }, body: Buffer.from(bytes) });
    if (put.status !== 204) throw new Error(`PUT ${part}: ${put.status} ${await put.text()}`);
  }
  const finalize = await fetch(`${hub}/v1/submissions/${answer.id}/finalize`, { method: "POST", headers: auth });
  console.log(`${gsId} -> #${answer.id}: ${finalize.status} ${await finalize.text()}`);
}

main().catch((e: unknown) => {
  // After the submission was made: it expires in an hour and the Cron tells the moderator.
  console.error(e);
  process.exit(1);
});
