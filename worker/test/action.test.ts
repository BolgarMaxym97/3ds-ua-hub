import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { zipSync, zlibSync, type Zippable } from "fflate";
import { beforeEach, describe, expect, it } from "vitest";
import { EMPTY_SHA256, signRequest } from "../src/action-auth";
import { outKey } from "../src/action";
import type { Outbound } from "../src/outbound";
import { handleSubmissions, incomingKey } from "../src/submissions";
import { crc32 } from "../src/validate/content";
import { decodePng, deepCheck, sha256 } from "../src/validate/deep";
import { readDirectory } from "../src/validate/zip";

const BASE = "https://hub.example";
const TID = "0004000000053F00";
const bytes = (s: string) => new TextEncoder().encode(s);

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.byteLength);
  out.set(bytes(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.byteLength, crc32(out.subarray(4, 8 + data.byteLength)));
  return out;
}

// A real RGBA picture: a filter byte and four zero bytes per pixel, deflated.
function png(width: number, height: number, extra: Uint8Array[] = []): Uint8Array {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    ...extra,
    chunk("IDAT", zlibSync(new Uint8Array(height * (1 + width * 4)))),
    chunk("IEND", new Uint8Array()),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.byteLength;
  }
  return out;
}

const PATCH = zipSync({
  [`release/luma/titles/${TID}/romfs/Message/Talk.msbt`]: bytes("привіт ".repeat(50)),
  [`release/luma/titles/${TID}/locale.txt`]: bytes("EUR EN"),
  "release/README.md": bytes("read me"),
} as Zippable);
const ICON = png(48, 48, [chunk("tEXt", bytes("Software\0Photoshop"))]);
const BANNER = png(400, 120);

describe("deep check", () => {
  it("rebuilds one Hub zip per game with its files at the root", async () => {
    const result = await deepCheck(PATCH, ICON, BANNER);
    expect(result.issues.filter((i) => i.level === "error")).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.variants.map((v) => v.tid)).toEqual([TID]);
    expect(readDirectory(result.variants[0].bytes).map((e) => e.name).sort()).toEqual(["locale.txt", "romfs/Message/Talk.msbt"]);
    expect(result.variants[0].sha256).toBe(await sha256(result.variants[0].bytes));
    expect(result.filelist).toContain(`${TID}/romfs/Message/Talk.msbt\t650\t`);
    expect(result.tree).toContain("romfs/  (1 файл");
  });

  it("drops text and other extras from the pictures", async () => {
    const result = await deepCheck(PATCH, ICON, BANNER);
    expect(result.icon!.size).toBeLessThan(ICON.byteLength);
    expect(new TextDecoder().decode(result.icon!.bytes)).not.toContain("Photoshop");
    expect(decodePng(result.icon!.bytes)).toBeInstanceOf(Uint8Array);
  });

  it("finds a damaged picture", async () => {
    const broken = BANNER.slice();
    broken[broken.length - 20] ^= 0xff; // inside IDAT: its CRC no longer matches
    const result = await deepCheck(PATCH, ICON, broken);
    expect(result.ok).toBe(false);
    expect(result.issues.map((i) => i.code)).toContain("BROKEN_PNG");
  });

  it("builds nothing when the archive has errors", async () => {
    const bad = zipSync({ [`luma/titles/${TID}/code.bin`]: bytes("x") } as Zippable);
    const result = await deepCheck(bad, ICON, BANNER);
    expect(result.ok).toBe(false);
    expect(result.variants).toEqual([]);
  });
});

// --- the Worker's routes for the Action

const mails: string[] = [];
const out: Outbound = {
  verifyTurnstile: async () => true,
  sendEmail: async (_to, subject) => void mails.push(subject),
  dispatchValidation: async () => "ok",
};

async function call(path: string, init: RequestInit = {}) {
  const ctx = createExecutionContext();
  const headers = new Headers(init.headers);
  headers.set("CF-Connecting-IP", `10.1.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`);
  const response = await handleSubmissions(new Request(BASE + path, { ...init, headers }), env, ctx, out);
  await waitOnExecutionContext(ctx);
  return response!;
}

async function signed(method: string, path: string, body?: Uint8Array | string, time?: number) {
  const data = typeof body === "string" ? bytes(body) : body;
  const headers = await signRequest("test-hmac", method, path, data ? await sha256(data) : EMPTY_SHA256, time);
  if (data) headers["Content-Length"] = String(data.byteLength);
  return call(path, { method, headers, body: data });
}

// A submission as finalize leaves it: files in R2, waiting for the Action.
async function validating(): Promise<string> {
  const files = { patch: PATCH, icon: ICON, banner: BANNER };
  const form = {
    turnstile: "t",
    agree: true,
    email: "author@example.com",
    meta: { title: `Game ${Math.random().toString(36).slice(2, 8)}`, version: "1.0.0", authors: "Хтось", description: "Перекладено всю гру повністю." },
    variants: [{ tid: TID, region: "EUR" }],
    files: Object.fromEntries(await Promise.all(Object.entries(files).map(async ([k, v]) => [k, { size: v.byteLength, sha256: await sha256(v) }]))),
  };
  const created = (await (await call("/v1/submissions", { method: "POST", body: JSON.stringify(form) })).json()) as { id: string; token: string };
  for (const [part, data] of Object.entries(files)) {
    await call(`/v1/submissions/${created.id}/${part}`, { method: "PUT", body: data, headers: { Authorization: `Bearer ${created.token}`, "Content-Length": String(data.byteLength) } });
  }
  const done = await call(`/v1/submissions/${created.id}/finalize`, { method: "POST", headers: { Authorization: `Bearer ${created.token}` } });
  expect(done.status).toBe(200);
  return created.id;
}

async function status(id: string) {
  return env.DB.prepare("SELECT status, report_json, email FROM submissions WHERE id = ?").bind(id).first<{ status: string; report_json: string; email: string | null }>();
}

beforeEach(async () => {
  mails.length = 0;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM submissions"),
    env.DB.prepare("INSERT OR REPLACE INTO storage_usage (id, bytes, measured_at) VALUES (1, 0, '2026-12-09T00:00:00Z')"),
  ]);
});

describe("action routes", () => {
  it("refuses unsigned, wrongly signed and old requests", async () => {
    const id = await validating();
    expect((await call(`/v1/submissions/${id}/action`)).status).toBe(401);
    const forged = await signRequest("wrong", "GET", `/v1/submissions/${id}/action`, EMPTY_SHA256);
    expect((await call(`/v1/submissions/${id}/action`, { headers: forged })).status).toBe(401);
    expect((await signed("GET", `/v1/submissions/${id}/action`, undefined, Math.floor(Date.now() / 1000) - 600)).status).toBe(401);
  });

  it("hands out the files and takes the verdict", async () => {
    const id = await validating();
    const info = (await (await signed("GET", `/v1/submissions/${id}/action`)).json()) as { files: { patch: { sha256: string } } };
    expect(info.files.patch.sha256).toBe(await sha256(PATCH));
    const patch = new Uint8Array(await (await signed("GET", `/v1/submissions/${id}/action/patch`)).arrayBuffer());
    expect(patch).toEqual(PATCH);

    const result = await deepCheck(PATCH, ICON, BANNER);
    for (const v of result.variants) expect((await signed("PUT", `/v1/submissions/${id}/action/out/${v.tid}.zip`, v.bytes)).status).toBe(204);
    await signed("PUT", `/v1/submissions/${id}/action/out/icon.png`, result.icon!.bytes);
    await signed("PUT", `/v1/submissions/${id}/action/out/banner.png`, result.banner!.bytes);

    const verdict = JSON.stringify({
      ok: true,
      issues: result.issues,
      stats: result.stats,
      tree: result.tree,
      variants: result.variants.map(({ tid, size, sha256 }) => ({ tid, size, sha256 })),
      icon: { size: result.icon!.size, sha256: result.icon!.sha256 },
      banner: { size: result.banner!.size, sha256: result.banner!.sha256 },
    });
    expect((await signed("POST", `/v1/submissions/${id}/verdict`, verdict)).status).toBe(200);
    const row = await status(id);
    expect(row?.status).toBe("review");
    expect(JSON.parse(row!.report_json).outputs.variants[0].tid).toBe(TID);
    expect(await env.FILES.head(outKey(id, `${TID}.zip`))).not.toBeNull();
  });

  it("will not pass a verdict whose zips never arrived", async () => {
    const id = await validating();
    const verdict = JSON.stringify({ ok: true, issues: [], stats: {}, tree: "", variants: [{ tid: TID, size: 10, sha256: "a".repeat(64) }], icon: { size: 1, sha256: "b".repeat(64) }, banner: { size: 1, sha256: "c".repeat(64) } });
    expect((await signed("POST", `/v1/submissions/${id}/verdict`, verdict)).status).toBe(409);
    expect((await status(id))?.status).toBe("validating");
  });

  it("fails the submission, removes its files and writes to the author", async () => {
    const id = await validating();
    await signed("PUT", `/v1/submissions/${id}/action/out/filelist.txt`, bytes("x"));
    const verdict = JSON.stringify({ ok: false, issues: [{ level: "error", code: "BAD_IPS", message: "code.ips зламаний" }], stats: {}, tree: "", variants: [], icon: null, banner: null });
    expect((await signed("POST", `/v1/submissions/${id}/verdict`, verdict)).status).toBe(200);
    expect(await status(id)).toMatchObject({ status: "failed", email: null });
    expect(await env.FILES.head(incomingKey(id, "patch"))).toBeNull();
    expect(await env.FILES.head(outKey(id, "filelist.txt"))).toBeNull();
    expect(mails.at(-1)).toContain("не пройшла перевірку");
  });

  it("accepts nothing once the submission left validating", async () => {
    const id = await validating();
    await env.DB.prepare("UPDATE submissions SET status = 'review' WHERE id = ?").bind(id).run();
    expect((await signed("GET", `/v1/submissions/${id}/action/patch`)).status).toBe(409);
  });
});
