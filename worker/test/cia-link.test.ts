// A CIA sent as a link to its author's server: the form, the check, moderation, the catalog, the
// console's download through /v1/f and the daily link check.

import { createExecutionContext, SELF, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { zlibSync } from "fflate";
import { beforeEach, describe, expect, it } from "vitest";
import { signRequest, EMPTY_SHA256 } from "../src/action-auth";
import { serveCatalogFile } from "../src/files";
import { linkProblem, probeLink, type Upstream } from "../src/link";
import { checkLinks } from "../src/links";
import type { Outbound } from "../src/outbound";
import { checkForm } from "../src/submission-form";
import { handleSubmissions } from "../src/submissions";
import { handleTelegram } from "../src/telegram";
import { ciaWarnings, readCia } from "../src/validate/cia";
import { crc32 } from "../src/validate/content";
import { checkPictures, emptyResult, sha256 } from "../src/validate/deep";

const BASE = "https://hub.example";
const LINK = "https://github.com/author/game/releases/download/v1.0/game.cia";
const HOMEBREW = "000400000F800100";
const bytes = (s: string) => new TextEncoder().encode(s);
const align = (n: number) => Math.ceil(n / 64) * 64;

// A CIA as makerom lays it out: header, certificates, ticket, TMD (RSA-2048 SHA-256), one content.
function cia(tid: string, contentSize = 0x1000): Uint8Array {
  const certSize = 0xa00;
  const ticketSize = 0x350;
  const tmdSize = 0xb34;
  const tmdAt = align(align(align(0x2020) + certSize) + ticketSize);
  const out = new Uint8Array(align(tmdAt + tmdSize) + contentSize).map((_, i) => (i * 7) % 251);
  const view = new DataView(out.buffer);
  out.fill(0, 0, 0x2020);
  view.setUint32(0, 0x2020, true);
  view.setUint16(4, 0, true);
  view.setUint32(0x08, certSize, true);
  view.setUint32(0x0c, ticketSize, true);
  view.setUint32(0x10, tmdSize, true);
  view.setUint32(0x14, 0, true);
  view.setBigUint64(0x18, BigInt(contentSize), true);
  view.setUint32(tmdAt, 0x10004, false);
  view.setBigUint64(tmdAt + 0x140 + 0x4c, BigInt(`0x${tid}`), false);
  view.setUint16(tmdAt + 0x140 + 0x9c, 1040, false);
  view.setUint16(tmdAt + 0x140 + 0x9e, 1, false);
  return out;
}

const CIA = cia(HOMEBREW);

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.byteLength);
  out.set(bytes(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.byteLength, crc32(out.subarray(4, 8 + data.byteLength)));
  return out;
}

function png(width: number, height: number): Uint8Array {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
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

const ICON = png(48, 48);
const BANNER = png(400, 120);

// The author's server: `file` at LINK, Range as servers do it; `twist` changes its answer.
let file: Uint8Array = CIA;
let twist: (() => Response | null) | null = null;
const server: Upstream = async (url, init) => {
  const t = twist?.();
  if (t) return t;
  if (url !== LINK) return new Response("<html>not found</html>", { status: 404, headers: { "Content-Type": "text/html" } });
  const range = new Headers(init.headers).get("Range");
  const m = range ? /^bytes=(\d+)-(\d*)$/.exec(range) : null;
  if (!m) return new Response(file, { headers: { "Content-Type": "application/octet-stream", "Content-Length": String(file.length) } });
  const from = Number(m[1]);
  const to = m[2] === "" ? file.length - 1 : Number(m[2]);
  return new Response(file.slice(from, to + 1), {
    status: 206,
    headers: { "Content-Type": "application/octet-stream", "Content-Length": String(to - from + 1), "Content-Range": `bytes ${from}-${to}/${file.length}` },
  });
};

const tg: { method: string; body: Record<string, unknown> | FormData }[] = [];
const out: Outbound = {
  link: server,
  verifyTurnstile: async () => true,
  sendEmail: async () => {},
  dispatchValidation: async () => "ok",
  dispatchImport: async () => "skipped",
  gameshelf: async () => null,
  telegram: async (method, body) => {
    tg.push({ method, body });
    return { message_id: 1 };
  },
};

async function call(path: string, init: RequestInit = {}) {
  const ctx = createExecutionContext();
  const headers = new Headers(init.headers);
  headers.set("CF-Connecting-IP", `10.2.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`);
  const response = await handleSubmissions(new Request(BASE + path, { ...init, headers }), env, ctx, out);
  await waitOnExecutionContext(ctx);
  return response!;
}

async function signed(method: string, path: string, body?: string) {
  const data = body === undefined ? undefined : bytes(body);
  const headers = await signRequest("test-hmac", method, path, data ? await sha256(data) : EMPTY_SHA256);
  if (data) headers["Content-Length"] = String(data.byteLength);
  return call(path, { method, headers, body: data });
}

async function ciaForm(extra: Record<string, unknown> = {}) {
  return {
    turnstile: "t",
    agree: true,
    email: "author@example.com",
    format: "cia",
    cia_url: LINK,
    meta: { title: `Kozak ${Math.random().toString(36).slice(2, 8)}`, version: "1.0", authors: "Хтось", description: "Власна українська гра для 3DS." },
    files: { icon: { size: ICON.byteLength, sha256: await sha256(ICON) }, banner: { size: BANNER.byteLength, sha256: await sha256(BANNER) } },
    ...extra,
  };
}

async function create(extra: Record<string, unknown> = {}) {
  const response = await call("/v1/submissions", { method: "POST", body: JSON.stringify(await ciaForm(extra)) });
  return { response, body: (await response.json()) as { id: string; token: string; slug: string; error?: string; message?: string } };
}

// A CIA submission as finalize leaves it: pictures in R2, waiting for the Action.
async function validating(extra: Record<string, unknown> = {}): Promise<{ id: string; token: string; slug: string }> {
  const { response, body } = await create(extra);
  expect(response.status, body.message).toBe(201);
  const auth = { Authorization: `Bearer ${body.token}` };
  for (const [part, data] of [["icon", ICON], ["banner", BANNER]] as const) {
    const put = await call(`/v1/submissions/${body.id}/${part}`, { method: "PUT", body: data, headers: { ...auth, "Content-Length": String(data.byteLength) } });
    expect(put.status).toBe(204);
  }
  const done = await call(`/v1/submissions/${body.id}/finalize`, { method: "POST", headers: auth });
  expect(done.status).toBe(200);
  return body;
}

// The Action's part: the CIA read and hashed, the pictures cleaned, the verdict.
async function reviewed(extra: Record<string, unknown> = {}, tid = HOMEBREW) {
  const s = await validating(extra);
  const result = emptyResult();
  await checkPictures(result, ICON, BANNER);
  for (const [name, data] of [["icon.png", result.icon!.bytes], ["banner.png", result.banner!.bytes]] as const) {
    const headers = await signRequest("test-hmac", "PUT", `/v1/submissions/${s.id}/action/out/${name}`, await sha256(data));
    headers["Content-Length"] = String(data.byteLength);
    expect((await call(`/v1/submissions/${s.id}/action/out/${name}`, { method: "PUT", headers, body: data })).status).toBe(204);
  }
  const verdict = JSON.stringify({
    ok: true,
    issues: ciaWarnings({ tid, titleVersion: 0, contents: 1 }, file.length),
    stats: {},
    tree: "",
    variants: [{ tid, size: file.length, sha256: await sha256(file) }],
    icon: { size: result.icon!.size, sha256: result.icon!.sha256 },
    banner: { size: result.banner!.size, sha256: result.banner!.sha256 },
    shots: [],
    web: null,
  });
  const answer = await signed("POST", `/v1/submissions/${s.id}/verdict`, verdict);
  expect(answer.status, await answer.clone().text()).toBe(200);
  return s;
}

// What POST /v1/owners/verify leaves (test/owner.test.ts): the owner's email confirmed for an update.
async function asOwner(slug: string) {
  await env.DB.prepare(
    "INSERT OR REPLACE INTO owner_codes (slug, code_hash, sent_at, expires_at, verified_at) VALUES (?, ?, '2026-01-01T00:00:00Z', '2999-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
  ).bind(slug, "0".repeat(64)).run();
  return { kind: "update", slug };
}

async function tap(data: string) {
  const update = { callback_query: { id: "q1", from: { id: 4242 }, data, message: { message_id: 7, chat: { id: 4242 } } } };
  const request = new Request(`${BASE}/v1/tg/webhook`, { method: "POST", body: JSON.stringify(update), headers: { "X-Telegram-Bot-Api-Secret-Token": "test-webhook" } });
  return (await handleTelegram(request, env, out))!;
}

beforeEach(async () => {
  file = CIA;
  twist = null;
  tg.length = 0;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM submissions"),
    env.DB.prepare("DELETE FROM screenshots"),
    env.DB.prepare("DELETE FROM variants"),
    env.DB.prepare("DELETE FROM translations"),
    env.DB.prepare("INSERT OR REPLACE INTO storage_usage (id, bytes, measured_at) VALUES (1, 0, '2026-12-09T00:00:00Z')"),
  ]);
});

describe("reading a CIA", () => {
  it("finds the Title ID in the TMD", () => {
    expect(readCia(CIA.subarray(0, 64 * 1024), CIA.length)).toEqual({ tid: HOMEBREW, titleVersion: 1040, contents: 1 });
  });

  it("says what is wrong with something else", () => {
    expect(readCia(bytes("PK\u0003\u0004".padEnd(0x3000, "x")), 0x3000)).toMatch(/не CIA/);
    expect(readCia(CIA.subarray(0, 0x2000), CIA.length)).toMatch(/закороткий/);
    expect(readCia(CIA.subarray(0, 64 * 1024), CIA.length - 0x800)).toMatch(/обрізаний/);
  });

  it("warns about a licensed game's or a system Title ID, and a large file", () => {
    expect(ciaWarnings({ tid: HOMEBREW, titleVersion: 0, contents: 1 }, 1000)).toEqual([]);
    expect(ciaWarnings({ tid: "0004000000053F00", titleVersion: 0, contents: 1 }, 1000).map((i) => i.code)).toEqual(["CIA_NOT_HOMEBREW"]);
    expect(ciaWarnings({ tid: "0004001000021000", titleVersion: 0, contents: 1 }, 1000).map((i) => i.code)).toEqual(["CIA_NOT_APP"]);
    expect(ciaWarnings({ tid: HOMEBREW, titleVersion: 0, contents: 1 }, 600 * 1024 * 1024).map((i) => i.code)).toEqual(["CIA_LARGE"]);
  });
});

describe("the link", () => {
  it("takes a server on the internet by name only", () => {
    expect(linkProblem(LINK)).toBeNull();
    expect(linkProblem("ftp://example.com/a.cia")).toMatch(/https/);
    expect(linkProblem("http://localhost/a.cia")).not.toBeNull();
    expect(linkProblem("http://192.168.1.5/a.cia")).toMatch(/не IP/);
    expect(linkProblem("https://user:pw@example.com/a.cia")).toMatch(/пароля/);
  });

  it("finds the size with one byte, and a page instead of a file", async () => {
    expect(await probeLink(LINK, null, server)).toEqual({ size: CIA.length });
    expect(await probeLink(LINK, CIA.length + 1, server)).toEqual({ problem: `size-${CIA.length}` });
    expect(await probeLink("https://github.com/nope", null, server)).toEqual({ problem: "status-404" });
    twist = () => new Response("<html>", { headers: { "Content-Type": "text/html; charset=utf-8" } });
    expect(await probeLink(LINK, null, server)).toEqual({ problem: "html" });
  });

  it("the form wants a link for a CIA and no archive or games", () => {
    const { form, errors } = checkForm({
      agree: true, email: "a@b.cd", format: "cia", cia_url: "",
      meta: { title: "Kozak", version: "1.0", authors: "Хтось", description: "Власна українська гра для 3DS." },
      files: { icon: { size: 10, sha256: "a".repeat(64) }, banner: { size: 10, sha256: "b".repeat(64) } },
    });
    expect(form).toBeNull();
    expect(errors.map((e) => e.field)).toEqual(["cia_url"]);
  });
});

describe("a CIA submission", () => {
  it("is refused when the link gives a page or nothing", async () => {
    twist = () => new Response("<html>", { headers: { "Content-Type": "text/html" } });
    const { response, body } = await create();
    expect(response.status).toBe(400);
    expect(body.error).toBe("BAD_LINK");
    expect(body.message).toMatch(/сторінка/);
  });

  it("takes the link's size, uploads only the pictures and goes to the Action", async () => {
    const { response, body } = await create();
    expect(response.status).toBe(201);
    const row = await env.DB.prepare("SELECT format, cia_url, patch_size, patch_sha256, variants_json FROM submissions WHERE id = ?").bind(body.id).first();
    expect(row).toEqual({ format: "cia", cia_url: LINK, patch_size: CIA.length, patch_sha256: EMPTY_SHA256, variants_json: "[]" });
    const put = await call(`/v1/submissions/${body.id}/patch`, { method: "PUT", body: CIA, headers: { Authorization: `Bearer ${body.token}`, "Content-Length": String(CIA.length) } });
    expect(put.status).toBe(400);
  });

  it("the Action gets the link and the size instead of an archive", async () => {
    const s = await validating();
    const info = (await (await signed("GET", `/v1/submissions/${s.id}/action`)).json()) as Record<string, unknown>;
    expect(info.format).toBe("cia");
    expect(info.cia).toEqual({ url: LINK, size: CIA.length });
    expect(Object.keys(info.files as object).sort()).toEqual(["banner", "icon"]);
  });

  it("a verdict of another size is not taken", async () => {
    const s = await validating();
    const verdict = JSON.stringify({
      ok: true, issues: [], stats: {}, tree: "",
      variants: [{ tid: HOMEBREW, size: CIA.length + 1, sha256: "c".repeat(64) }],
      icon: { size: 1, sha256: "a".repeat(64) }, banner: { size: 1, sha256: "b".repeat(64) }, shots: [], web: null,
    });
    expect((await signed("POST", `/v1/submissions/${s.id}/verdict`, verdict)).status).toBe(409);
  });

  it("shows the moderator the link, the Title ID and the sha256", async () => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO translations (slug, title, kind, version, published) VALUES ('other', 'Other', 'cia', '1.0', 1)"),
      env.DB.prepare("INSERT INTO variants (slug, region, title_id, file_key, file_size, file_sha256) VALUES ('other', 'EUR', ?, 'other/cia/1.0/eur.cia', 10, ?)").bind(HOMEBREW, "d".repeat(64)),
    ]);
    const s = await reviewed();
    const row = await env.DB.prepare("SELECT status, variants_json, patch_sha256 FROM submissions WHERE id = ?").bind(s.id).first<{ status: string; variants_json: string; patch_sha256: string }>();
    expect(row?.status).toBe("review");
    expect(JSON.parse(row!.variants_json)).toEqual([{ tid: HOMEBREW, region: "ALL", game_version: null, game_version_name: null, qr_url: null }]);
    expect(row?.patch_sha256).toBe(await sha256(CIA));
    expect(tg.map((c) => c.method)).toEqual(["sendMediaGroup", "sendMessage"]);
    const text = (tg[1].body as { text: string }).text;
    expect(text).toContain("📦 CIA");
    expect(text).toContain("github.com");
    expect(text).toContain(HOMEBREW);
    expect(text).toContain("уже є в каталозі (other)");
    expect(text).not.toContain("zip для Azahar");
  });

  it("is published with the link kept, region ALL, and the console gets it through /v1/f", async () => {
    const s = await reviewed();
    expect((await tap(`pub:${s.id}`)).status).toBe(200);
    const t = await env.DB.prepare("SELECT kind, version FROM translations WHERE slug = ?").bind(s.slug).first();
    expect(t).toEqual({ kind: "cia", version: "1.0" });
    const key = `${s.slug}/cia/1.0/all.cia`;
    const v = await env.DB.prepare("SELECT region, title_id, file_key, file_size, file_sha256, file_url FROM variants WHERE slug = ?").bind(s.slug).first();
    expect(v).toEqual({ region: "ALL", title_id: HOMEBREW, file_key: key, file_size: CIA.length, file_sha256: await sha256(CIA), file_url: LINK });
    expect(await env.FILES.head(key)).toBeNull(); // nothing of it in R2

    const catalog = JSON.parse(await (await SELF.fetch(`${BASE}/v1/catalog`)).text()) as { items: { slug: string; kind: string; variants: { region: string; key: string }[] }[] };
    const item = catalog.items.find((i) => i.slug === s.slug)!;
    expect(item.kind).toBe("cia");
    expect(item.variants).toMatchObject([{ region: "ALL", key }]);

    const whole = await serveCatalogFile(new Request(`${BASE}/v1/f/${key}`), env, key, server);
    expect(new Uint8Array(await whole.arrayBuffer())).toEqual(CIA);
    const part = await serveCatalogFile(new Request(`${BASE}/v1/f/${key}`, { headers: { Range: "bytes=100-" } }), env, key, server);
    expect(part.status).toBe(206);
    expect(part.headers.get("Content-Range")).toBe(`bytes 100-${CIA.length - 1}/${CIA.length}`);
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(CIA.slice(100));

    file = cia(HOMEBREW, 0x2000); // the author put another file there
    const changed = await serveCatalogFile(new Request(`${BASE}/v1/f/${key}`, { method: "HEAD" }), env, key, server);
    expect(changed.status).toBe(502);
    expect(changed.headers.get("X-Fallback-Error")).toBe(`size-${file.length}`);
  });

  it("an update must stay a CIA", async () => {
    const s = await reviewed();
    await tap(`pub:${s.id}`);
    const patch = await call("/v1/submissions", {
      method: "POST",
      body: JSON.stringify({
        ...(await ciaForm(await asOwner(s.slug))),
        format: "patch",
        meta: { title: "Kozak", version: "1.1", authors: "Хтось", description: "Власна українська гра для 3DS." },
        variants: [{ tid: HOMEBREW, region: "EUR" }],
        files: { patch: { size: 100, sha256: "e".repeat(64) }, icon: { size: ICON.byteLength, sha256: await sha256(ICON) }, banner: { size: BANNER.byteLength, sha256: await sha256(BANNER) } },
      }),
    });
    expect(((await patch.json()) as { error: string }).error).toBe("KIND_MISMATCH");

    const update = await validating({ ...(await asOwner(s.slug)), meta: { title: "Kozak", version: "1.1", authors: "Хтось", description: "Власна українська гра для 3DS." } });
    expect(update.slug).toBe(s.slug);
  });
});

describe("the daily link check", () => {
  async function published() {
    const s = await reviewed();
    await tap(`pub:${s.id}`);
    tg.length = 0;
    return s.slug;
  }

  const inCatalog = async (slug: string) => (await (await SELF.fetch(`${BASE}/v1/catalog`)).text()).includes(`"${slug}"`);

  it("takes a broken link out of the catalog and back once it works", async () => {
    const slug = await published();
    twist = () => new Response("gone", { status: 404 });
    await checkLinks(env, out);
    const broken = await env.DB.prepare("SELECT link_broken_at, link_checked_at FROM variants WHERE slug = ?").bind(slug).first<{ link_broken_at: string; link_checked_at: string }>();
    expect(broken?.link_broken_at).toBeTruthy();
    expect(await inCatalog(slug)).toBe(false);
    expect((tg[0].body as { text: string }).text).toContain("не працює (status-404)");

    // tried again only a day later
    tg.length = 0;
    twist = null;
    await checkLinks(env, out);
    expect(tg).toEqual([]);
    await checkLinks(env, out, new Date(Date.now() + 25 * 60 * 60 * 1000));
    expect((await env.DB.prepare("SELECT link_broken_at FROM variants WHERE slug = ?").bind(slug).first())?.link_broken_at).toBeNull();
    expect(await inCatalog(slug)).toBe(true);
    expect((tg[0].body as { text: string }).text).toContain("знову працює");
  });

  it("says nothing about a link that keeps working", async () => {
    await published();
    await checkLinks(env, out);
    expect(tg).toEqual([]);
  });
});
