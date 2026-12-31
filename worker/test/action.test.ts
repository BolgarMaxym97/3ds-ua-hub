import { createExecutionContext, SELF, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { zipSync, zlibSync, type Zippable } from "fflate";
import { beforeEach, describe, expect, it } from "vitest";
import { EMPTY_SHA256, signRequest } from "../src/action-auth";
import { outKey } from "../src/action";
import { handleImport } from "../src/gameshelf";
import type { Outbound } from "../src/outbound";
import { buildCatalog } from "../src/catalog";
import { variantKeys } from "../src/publish";
import { handleTelegram } from "../src/telegram";
import { handleOwners } from "../src/owner";
import { handleSubmissions, incomingKey, sweep } from "../src/submissions";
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
let tgDown: string | null = null; // the chat Telegram refuses to write to
const chatOf = (body: Record<string, unknown> | FormData) => String(body instanceof FormData ? body.get("chat_id") : body.chat_id);
const tg: { method: string; body: Record<string, unknown> | FormData }[] = [];
const out: Outbound = {
  link: async () => new Response("nope", { status: 404 }),
  verifyTurnstile: async () => true,
  sendEmail: async (_to, subject) => void mails.push(subject),
  dispatchValidation: async () => "ok",
  dispatchImport: async () => "skipped",
  gameshelf: async () => null,
  telegram: async (method, body) => {
    tg.push({ method, body });
    if (tgDown !== null && chatOf(body) === tgDown) return null;
    return { message_id: 1 };
  },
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
let lastToken = "";

interface Shot {
  bytes: Uint8Array;
  caption: string | null;
}

// The form as the Game Shelf import sends it.
async function imported(gsId: number, body: string): Promise<Response> {
  const path = `/v1/import/gs/${gsId}/submission`;
  const headers = await signRequest("test-hmac", "POST", path, await sha256(bytes(body)));
  return (await handleImport(new Request(BASE + path, { method: "POST", headers, body }), env, out))!;
}

async function validating(extra: Record<string, unknown> = {}, version = "1.0.0", shots: Shot[] = [], web: Uint8Array | null = null): Promise<string> {
  const files: Record<string, Uint8Array> = { patch: PATCH, icon: ICON, banner: BANNER };
  const form = {
    turnstile: "t",
    agree: true,
    email: "author@example.com",
    meta: { title: `Game ${Math.random().toString(36).slice(2, 8)}`, version, authors: "Хтось", description: "Перекладено всю гру повністю." },
    variants: [{ tid: TID, region: "EUR", game_version: "1.1.0" }],
    files: Object.fromEntries(await Promise.all(Object.entries(files).map(async ([k, v]) => [k, { size: v.byteLength, sha256: await sha256(v) }]))),
    shots: await Promise.all(shots.map(async (s) => ({ size: s.bytes.byteLength, sha256: await sha256(s.bytes), caption: s.caption }))),
    web: web && { size: web.byteLength, sha256: await sha256(web) },
    ...extra,
  };
  if (web) files.web = web;
  shots.forEach((s, i) => (files[`shot${i + 1}`] = s.bytes));
  const response = typeof extra.gs_id === "number" ? await imported(extra.gs_id, JSON.stringify(form)) : await call("/v1/submissions", { method: "POST", body: JSON.stringify(form) });
  const created = (await response.json()) as { id: string; token: string; error?: string };
  if (response.status !== 201) throw new Error(created.error);
  lastToken = created.token;
  for (const [part, data] of Object.entries(files)) {
    await call(`/v1/submissions/${created.id}/${part}`, { method: "PUT", body: data, headers: { Authorization: `Bearer ${created.token}`, "Content-Length": String(data.byteLength) } });
  }
  const done = await call(`/v1/submissions/${created.id}/finalize`, { method: "POST", headers: { Authorization: `Bearer ${created.token}` } });
  expect(done.status).toBe(200);
  return created.id;
}

// The owner confirms their email with the code from the letter; the update may then go.
async function asOwner(slug: string, email = "author@example.com") {
  const post = (path: string, body: unknown) =>
    handleOwners(new Request(BASE + path, { method: "POST", body: JSON.stringify(body), headers: { "CF-Connecting-IP": `10.9.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` } }), env, out);
  expect((await post("/v1/owners/code", { slug, email }))?.status).toBe(204);
  const code = /Код (\d{6})/.exec(mails.at(-1) ?? "")![1];
  expect((await post("/v1/owners/verify", { slug, email, code }))?.status).toBe(204);
  return { kind: "update", slug };
}

async function status(id: string) {
  return env.DB.prepare("SELECT status, report_json, email FROM submissions WHERE id = ?").bind(id).first<{ status: string; report_json: string; email: string | null }>();
}

beforeEach(async () => {
  mails.length = 0;
  tg.length = 0;
  tgDown = null;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM submissions"),
    env.DB.prepare("DELETE FROM owner_codes"),
    env.DB.prepare("DELETE FROM owner_code_sends"),
    env.DB.prepare("DELETE FROM translations"),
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
    const notice = tg.find((m) => m.method === "sendMessage" && String((m.body as { text?: string }).text).includes(`#${id}`));
    expect((notice?.body as { text: string }).text).toMatch(/Не пройшла перевірку.*· сайт\ncode\.ips зламаний/s);
  });

  it("accepts nothing once the submission left validating", async () => {
    const id = await validating();
    await env.DB.prepare("UPDATE submissions SET status = 'review' WHERE id = ?").bind(id).run();
    expect((await signed("GET", `/v1/submissions/${id}/action/patch`)).status).toBe(409);
  });
});

// --- moderation: the Action passes it, the bot shows it, a button decides

async function reviewed(extra: Record<string, unknown> = {}, version = "1.0.0", shots: Shot[] = [], web: Uint8Array | null = null): Promise<string> {
  const id = await validating(extra, version, shots, web);
  const result = await deepCheck(PATCH, ICON, BANNER, shots.map((s) => s.bytes), web);
  if (result.web) await signed("PUT", `/v1/submissions/${id}/action/out/web.${result.web.type}`, result.web.bytes);
  for (const [i, s] of result.shots.entries()) await signed("PUT", `/v1/submissions/${id}/action/out/shot${i + 1}.png`, s.bytes);
  for (const v of result.variants) await signed("PUT", `/v1/submissions/${id}/action/out/${v.tid}.zip`, v.bytes);
  await signed("PUT", `/v1/submissions/${id}/action/out/icon.png`, result.icon!.bytes);
  await signed("PUT", `/v1/submissions/${id}/action/out/banner.png`, result.banner!.bytes);
  await signed("PUT", `/v1/submissions/${id}/action/out/filelist.txt`, bytes(result.filelist));
  const verdict = JSON.stringify({
    ok: true,
    issues: [{ level: "warning", code: "HAS_CODE_IPS", message: "<b>code.ips</b> змінює код" }],
    stats: result.stats,
    tree: result.tree,
    variants: result.variants.map(({ tid, size, sha256 }) => ({ tid, size, sha256 })),
    icon: { size: result.icon!.size, sha256: result.icon!.sha256 },
    banner: { size: result.banner!.size, sha256: result.banner!.sha256 },
    shots: result.shots.map(({ size, sha256 }) => ({ size, sha256 })),
    web: result.web && { size: result.web.size, sha256: result.web.sha256, type: result.web.type },
  });
  expect((await signed("POST", `/v1/submissions/${id}/verdict`, verdict)).status).toBe(200);
  return id;
}

async function tap(data: string, from = 4242, secret = "test-webhook") {
  const update = { callback_query: { id: "q1", from: { id: from }, data, message: { message_id: 7, chat: { id: 4242 } } } };
  const ctx = createExecutionContext();
  const request = new Request(`${BASE}/v1/tg/webhook`, { method: "POST", body: JSON.stringify(update), headers: { "X-Telegram-Bot-Api-Secret-Token": secret } });
  const response = await handleTelegram(request, env, out);
  await waitOnExecutionContext(ctx);
  return response!;
}

describe("moderation", () => {
  it("sends the moderator the pictures, the summary with buttons, the tree and the file list", async () => {
    const id = await reviewed();
    expect(tg.map((c) => c.method)).toEqual(["sendMediaGroup", "sendMessage", "sendMessage", "sendDocument"]);
    const text = (tg[1].body as { text: string }).text;
    expect(text).toContain(`#${id}`);
    expect(text).toContain("гра v1.1.0");
    expect(text).toContain("Пошта: author@example.com");
    expect(text).toContain("&lt;b&gt;code.ips&lt;/b&gt;"); // the form's and the checker's text never becomes markup
    expect(text).toMatch(/\/v1\/mod\/[0-9a-f]{16}\/0004000000053F00\.zip\?e=\d+&s=[0-9a-f]{64}/);
    expect(JSON.stringify((tg[1].body as { reply_markup: unknown }).reply_markup)).toContain(`pub:${id}`);
    const row = await env.DB.prepare("SELECT notified_at FROM submissions WHERE id = ?").bind(id).first<{ notified_at: string }>();
    expect(row?.notified_at).toBeTruthy();
  });

  it("serves the moderator's zip only by an unexpired, signed link", async () => {
    await reviewed();
    const link = new URL(/href="([^"]+)"/.exec((tg[1].body as { text: string }).text)![1].replace(/&amp;/g, "&"));
    const ok = await handleTelegram(new Request(BASE + link.pathname + link.search), env, out);
    expect(ok?.status).toBe(200);
    const forged = await handleTelegram(new Request(`${BASE}${link.pathname}?e=${link.searchParams.get("e")}&s=${"0".repeat(64)}`), env, out);
    expect(forged?.status).toBe(403);
  });

  it("ignores taps from anyone but the moderator and requests without the secret", async () => {
    const id = await reviewed();
    expect((await tap(`pub:${id}`, 1)).status).toBe(200);
    expect((await tap(`pub:${id}`, 4242, "wrong")).status).toBe(401);
    expect((await status(id))?.status).toBe("review");
  });

  it("publishes into the catalog with one tap", async () => {
    const id = await reviewed();
    const row = await env.DB.prepare("SELECT slug, token_hash FROM submissions WHERE id = ?").bind(id).first<{ slug: string; token_hash: string }>();
    expect((await tap(`pub:${id}`)).status).toBe(200);

    expect((await status(id))?.status).toBe("published");
    const t = await env.DB.prepare("SELECT published, version, owner_email, owner_token_hash, icon_sha256 FROM translations WHERE slug = ?").bind(row!.slug).first();
    expect(t).toMatchObject({ published: 1, version: "1.0.0", owner_email: "author@example.com", owner_token_hash: null });
    const v = await env.DB.prepare("SELECT region, title_id, game_version, file_key FROM variants WHERE slug = ?").bind(row!.slug).first();
    expect(v).toEqual({ region: "EUR", title_id: TID, game_version: 1040, file_key: `${row!.slug}/patch/1.0.0/eur.zip` });
    expect(await env.FILES.head(`${row!.slug}/patch/1.0.0/eur.zip`)).not.toBeNull();
    expect(await env.FILES.head(`${row!.slug}/icon.png`)).not.toBeNull();
    expect(await env.FILES.head(outKey(id, `${TID}.zip`))).toBeNull(); // incoming/ cleaned
    expect(mails.at(-1)).toContain("опубліковано");

    const catalog = await SELF.fetch(`${BASE}/v1/catalog`);
    expect(await catalog.text()).toContain(row!.slug);
    const events = await env.DB.prepare("SELECT type, version FROM catalog_events WHERE slug = ?").bind(row!.slug).all(); // src/feed.ts
    expect(events.results).toEqual([{ type: "new", version: "1.0.0" }]);

    tg.length = 0;
    await tap(`pub:${id}`); // a second tap changes nothing
    expect(tg.at(-1)).toMatchObject({ method: "answerCallbackQuery" });
  });

  it("asks for a reason, then rejects", async () => {
    const id = await reviewed();
    await tap(`rej:${id}`);
    expect(JSON.stringify(tg.find((c) => c.method === "editMessageReplyMarkup")?.body)).toContain(`rej:${id}:piracy`);
    expect((await status(id))?.status).toBe("review");

    await tap(`rej:${id}:piracy`);
    const row = await env.DB.prepare("SELECT status, reject_reason FROM submissions WHERE id = ?").bind(id).first<{ status: string; reject_reason: string }>();
    expect(row?.status).toBe("rejected");
    expect(row?.reject_reason).toContain("файли гри");
    expect(await env.FILES.head(incomingKey(id, "patch"))).toBeNull();
    expect(mails.at(-1)).toContain("відхилено");
  });

  it("leaves the game version open when the author leaves it empty", async () => {
    const id = await reviewed({ variants: [{ tid: TID, region: "EUR", game_version: "" }] });
    expect((tg[1].body as { text: string }).text).toContain("гра будь-яка версія");
    await tap(`pub:${id}`);
    const row = await env.DB.prepare("SELECT slug FROM submissions WHERE id = ?").bind(id).first<{ slug: string }>();
    const v = await env.DB.prepare("SELECT game_version FROM variants WHERE slug = ?").bind(row!.slug).first();
    expect(v).toEqual({ game_version: null }); // the app installs it on any update of the game
  });

  it("carries the version as the game shows it to the moderator, the catalog and the partners", async () => {
    const id = await reviewed({ variants: [{ tid: TID, region: "EUR", game_version: "7.7.0", game_version_name: "1.4" }] });
    const text = (tg[1].body as { text: string }).text;
    expect(text).toContain("гра 1.4 (v7.7.0)");
    expect(text).not.toContain("FBI");
    await tap(`pub:${id}`);
    const { slug } = (await env.DB.prepare("SELECT slug FROM submissions WHERE id = ?").bind(id).first<{ slug: string }>())!;
    const items = (JSON.parse(await buildCatalog(env.DB)) as { items: { slug: string; variants: object[] }[] }).items;
    expect(items.find((t) => t.slug === slug)!.variants[0]).toMatchObject({ game_version: 7280, game_version_name: "1.4" });
  });

  it("points the moderator at a technical version that looks like the game's own", async () => {
    await reviewed({ variants: [{ tid: TID, region: "EUR", game_version: "1.4.0", game_version_name: "1.4" }] });
    expect((tg[1].body as { text: string }).text).toMatch(/⚠️[^]*перевірте число у FBI/);
  });

  it("names two games of one region apart in the catalog", () => {
    expect(variantKeys("g", "1.0", [{ tid: "A", region: "EUR" }, { tid: "B", region: "EUR" }, { tid: "C", region: "USA" }] as never)).toEqual([
      "g/patch/1.0/eur.zip",
      "g/patch/1.0/eurb.zip",
      "g/patch/1.0/usa.zip",
    ]);
  });
});

describe("the backup moderator", () => {
  const BACKUP = 5353;
  const sentTo = (chat: number) => tg.filter((c) => chatOf(c.body) === String(chat));
  const textsTo = (chat: number) => sentTo(chat).map((c) => String((c.body as { text?: string }).text ?? "")).join("\n");
  const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString().replace(/\.\d{3}Z$/, "Z");

  // A submission the moderator got `hours` ago, after one run of the Cron.
  async function waited(hours: number, worker: Env = env): Promise<string> {
    const id = await reviewed();
    await env.DB.prepare("UPDATE submissions SET notified_at = ? WHERE id = ?").bind(hoursAgo(hours), id).run();
    tg.length = 0;
    await sweep(worker, out);
    return id;
  }

  it("leaves a submission younger than a day to the moderator", async () => {
    await waited(23);
    expect(tg).toEqual([]);
  });

  it("gets a day-old one once, with everything but the author's email, and the moderator is told", async () => {
    const id = await waited(25);
    expect(sentTo(BACKUP).map((c) => c.method)).toEqual(["sendMediaGroup", "sendMessage", "sendMessage", "sendDocument"]);
    expect(JSON.stringify(sentTo(BACKUP)[1].body)).toContain(`pub:${id}`);
    expect(JSON.stringify(sentTo(BACKUP).map((c) => c.body))).not.toContain("author@example.com");
    expect(textsTo(4242)).toContain(`#${id} чекає понад 24 год`);

    tg.length = 0;
    await sweep(env, out);
    expect(tg).toEqual([]);
    expect(await status(id)).toMatchObject({ status: "review", email: "author@example.com" });
  });

  it("gets what came from Game Shelf too, and may publish it", async () => {
    await env.DB.prepare(
      "INSERT OR REPLACE INTO gameshelf_items (gs_id, revision, slug, title, status, item_json) VALUES (78, 1, 'g', 'G', 'queued', '{}')",
    ).run();
    const id = await reviewed({ gs_id: 78, revision: 1 });
    await env.DB.prepare("UPDATE submissions SET notified_at = ? WHERE id = ?").bind(hoursAgo(25), id).run();
    tg.length = 0;
    await sweep(env, out);
    expect(textsTo(BACKUP)).toContain("Джерело: Game Shelf #78");
    await tap(`pub:${id}`, BACKUP);
    expect((await status(id))?.status).toBe("published");
  });

  it("is tried again when Telegram did not deliver", async () => {
    tgDown = String(BACKUP);
    const id = await waited(25);
    expect(textsTo(4242)).toBe("");
    await tap(`pub:${id}`, BACKUP); // not handed over yet
    expect((await status(id))?.status).toBe("review");

    tgDown = null;
    tg.length = 0;
    await sweep(env, out);
    expect(textsTo(BACKUP)).toContain(id);
  });

  it("is off without BACKUP_TG_ID, or when it is the moderator's own", async () => {
    await waited(25, { ...env, BACKUP_TG_ID: undefined });
    expect(tg).toEqual([]);
    await sweep({ ...env, BACKUP_TG_ID: "4242" }, out);
    expect(tg).toEqual([]);
  });

  it("cannot decide what was not handed over", async () => {
    const id = await reviewed();
    for (const data of [`pub:${id}`, `rej:${id}`, `rej:${id}:other`]) await tap(data, BACKUP);
    expect((await status(id))?.status).toBe("review");
    expect(tg.some((c) => c.method === "editMessageReplyMarkup")).toBe(false);
  });

  it("publishes; the moderator is told, and their old buttons go on a tap", async () => {
    const id = await waited(25);
    tg.length = 0;
    await tap(`pub:${id}`, BACKUP);
    expect((await status(id))?.status).toBe("published");
    expect(textsTo(4242)).toMatch(new RegExp(`#${id} ✅ Опубліковано.*резервний модератор`, "s"));

    tg.length = 0;
    await tap(`rej:${id}`);
    expect(tg.map((c) => c.method)).toEqual(["editMessageReplyMarkup", "answerCallbackQuery"]);
    expect(tg[0].body).toMatchObject({ reply_markup: { inline_keyboard: [] } });
    expect((await status(id))?.status).toBe("published");
  });

  it("rejects with a reason", async () => {
    const id = await waited(25);
    await tap(`rej:${id}`, BACKUP);
    await tap(`rej:${id}:broken`, BACKUP);
    expect((await status(id))?.status).toBe("rejected");
  });

  it("hears of the moderator's decision only on what was handed over", async () => {
    const handed = await waited(25);
    tg.length = 0;
    await tap(`rej:${handed}:other`);
    expect(textsTo(BACKUP)).toMatch(/Відхилено.*основний модератор/s);

    const own = await reviewed();
    tg.length = 0;
    await tap(`rej:${own}:other`);
    expect(sentTo(BACKUP)).toEqual([]);
  });
});

describe("updates by the owner's email", () => {
  async function published() {
    const id = await reviewed();
    await tap(`pub:${id}`);
    const row = await env.DB.prepare("SELECT slug FROM submissions WHERE id = ?").bind(id).first<{ slug: string }>();
    return { slug: row!.slug };
  }

  it("refuses an update without a confirmed code, or from another email", async () => {
    const { slug } = await published();
    await expect(validating({ kind: "update", slug }, "1.1.0")).rejects.toThrow("OWNER_NOT_CONFIRMED");
    await asOwner(slug);
    await expect(validating({ kind: "update", slug, email: "someone@example.com" }, "1.1.0")).rejects.toThrow("OWNER_NOT_CONFIRMED");
    await expect(validating({ kind: "update", slug: "no-such-game" }, "1.1.0")).rejects.toThrow("NO_TRANSLATION");
  });

  it("refuses the version already in the catalog and keeps the code for the next try", async () => {
    const { slug } = await published();
    await asOwner(slug);
    await expect(validating({ kind: "update", slug }, "1.0.0")).rejects.toThrow("SAME_VERSION");
    await validating({ kind: "update", slug }, "1.1.0");
  });

  it("takes one update per code", async () => {
    const { slug } = await published();
    await asOwner(slug);
    const id = await validating({ kind: "update", slug }, "1.1.0");
    await env.DB.prepare("UPDATE submissions SET status = 'rejected' WHERE id = ?").bind(id).run();
    await expect(validating({ kind: "update", slug }, "1.2.0")).rejects.toThrow("OWNER_NOT_CONFIRMED");
  });

  it("refuses translations added by hand: they have no owner", async () => {
    const { slug } = await published();
    await env.DB.prepare("UPDATE translations SET owner_email = NULL WHERE slug = ?").bind(slug).run();
    await expect(validating({ kind: "update", slug }, "1.1.0")).rejects.toThrow("NO_OWNER");
  });

  it("keeps the game version's name while the version is the same, and drops it with another one", async () => {
    const { slug } = await published(); // game_version 1.1.0
    await env.DB.prepare("UPDATE variants SET game_version_name = '1.05' WHERE slug = ?").bind(slug).run();
    const name = async () => (await env.DB.prepare("SELECT game_version_name AS n FROM variants WHERE slug = ?").bind(slug).first<{ n: string | null }>())!.n;

    await tap(`pub:${await reviewed(await asOwner(slug), "1.1.0")}`);
    expect(await name()).toBe("1.05");
    await tap(`pub:${await reviewed({ ...(await asOwner(slug)), variants: [{ tid: TID, region: "EUR", game_version: "2.0.0" }] }, "1.2.0")}`);
    expect(await name()).toBeNull();
  });

  it("publishes the new version over the old one and removes the old zip", async () => {
    const { slug } = await published();
    const before = await env.DB.prepare("SELECT id FROM variants WHERE slug = ?").bind(slug).first<{ id: number }>();
    await env.DB.prepare("UPDATE variants SET product_code = 'CTR-P-AT3P' WHERE slug = ?").bind(slug).run();

    tg.length = 0;
    const id = await reviewed(await asOwner(slug), "1.1.0");
    expect((tg.find((c) => c.method === "sendMessage")?.body as { text: string }).text).toContain("🔄 Оновлення");
    await tap(`pub:${id}`);

    expect((await status(id))?.status).toBe("published");
    const t = await env.DB.prepare("SELECT version FROM translations WHERE slug = ?").bind(slug).first<{ version: string }>();
    expect(t?.version).toBe("1.1.0");
    const variants = (await env.DB.prepare("SELECT id, file_key, product_code FROM variants WHERE slug = ?").bind(slug).all()).results;
    // The same row, so what was set by hand stays.
    expect(variants).toEqual([{ id: before!.id, file_key: `${slug}/patch/1.1.0/eur.zip`, product_code: "CTR-P-AT3P" }]);
    expect(await env.FILES.head(`${slug}/patch/1.1.0/eur.zip`)).not.toBeNull();
    expect(await env.FILES.head(`${slug}/patch/1.0.0/eur.zip`)).toBeNull();
    expect(mails.at(-1)).toContain("оновлено");
  });

  it("keeps a translation from partners when the author unticks the box; an update decides again", async () => {
    tg.length = 0;
    const meta = { title: `Game ${Math.random().toString(36).slice(2, 8)}`, version: "1.0.0", authors: "Хтось", description: "Перекладено всю гру повністю.", partners: false };
    const id = await reviewed({ meta });
    expect((tg.find((c) => c.method === "sendMessage")?.body as { text: string }).text).toContain("Партнерам: ні");
    await tap(`pub:${id}`);
    const slug = (await env.DB.prepare("SELECT slug FROM submissions WHERE id = ?").bind(id).first<{ slug: string }>())!.slug;
    const allowed = async () => (await env.DB.prepare("SELECT partners_allowed AS a FROM translations WHERE slug = ?").bind(slug).first<{ a: number }>())!.a;
    expect(await allowed()).toBe(0);

    const catalog = (await (await SELF.fetch(`${BASE}/v1/catalog`)).json()) as { items: { slug: string; partners: boolean }[] };
    expect(catalog.items.find((t) => t.slug === slug)?.partners).toBe(false);

    // the form left as it was (box ticked) allows it again
    const update = await reviewed(await asOwner(slug), "1.1.0");
    await tap(`pub:${update}`);
    expect(await allowed()).toBe(1);
  });

  it("will not publish an update once the translation has another owner", async () => {
    const { slug } = await published();
    const id = await reviewed(await asOwner(slug), "1.1.0");
    await env.DB.prepare("UPDATE translations SET owner_email = ? WHERE slug = ?").bind("someone@example.com", slug).run();
    await tap(`pub:${id}`);
    expect((await status(id))?.status).toBe("review");
  });
});

describe("updates from Game Shelf", () => {
  const GS = 77;
  const queue = (revision: number) =>
    env.DB.prepare(
      "INSERT OR REPLACE INTO gameshelf_items (gs_id, revision, slug, title, status, item_json) VALUES (?, ?, 'g', 'G', 'queued', '{}')",
    ).bind(GS, revision).run();
  const meta = (version: string, title: string) => ({ title, version, authors: "Нова команда", description: "Опис з Game Shelf, досить довгий.", changelog: "Виправлено меню", text_pct: 90 });

  async function published() {
    await queue(1);
    const id = await reviewed({ gs_id: GS, revision: 1, meta: meta("1.2", "Shelf Game") });
    await tap(`pub:${id}`);
    const slug = (await env.DB.prepare("SELECT slug FROM submissions WHERE id = ?").bind(id).first<{ slug: string }>())!.slug;
    // edited by hand since
    await env.DB.batch([
      env.DB.prepare("UPDATE translations SET title = 'Назва в хабі', description = 'Опис у хабі', icon_sha256 = ?, partners_allowed = 0 WHERE slug = ?").bind("e".repeat(64), slug),
      env.DB.prepare("UPDATE variants SET game_version = 2064, game_version_name = '1.3' WHERE slug = ?").bind(slug),
    ]);
    await env.FILES.put(`${slug}/icon.png`, "my icon");
    return slug;
  }

  it("publishes the new files under a greater version and keeps the title, description, pictures and game version", async () => {
    const slug = await published();
    await queue(2);
    tg.length = 0;
    const id = await reviewed({ gs_id: GS, revision: 2, meta: meta("1.2", "Renamed Game") }, "1.2", [{ bytes: png(400, 480), caption: null }]);
    expect(tg.some((c) => c.method === "sendMediaGroup")).toBe(false);
    const text = (tg.find((c) => c.method === "sendMessage")?.body as { text: string }).text;
    expect(text).toContain("🔄 Оновлення <b>Назва в хабі</b> v1.2.1");
    expect(text).toContain("лишаються як у каталозі");
    await tap(`pub:${id}`);

    expect((await status(id))?.status).toBe("published");
    const t = await env.DB.prepare("SELECT title, description, version, authors, changelog, text_pct, icon_sha256, partners_allowed, owner_email FROM translations WHERE slug = ?").bind(slug).first();
    expect(t).toEqual({
      title: "Назва в хабі", description: "Опис у хабі", version: "1.2.1", authors: "Нова команда", changelog: "Виправлено меню",
      text_pct: 90, icon_sha256: "e".repeat(64), partners_allowed: 0, owner_email: null,
    });
    expect(await (await env.FILES.get(`${slug}/icon.png`))!.text()).toBe("my icon");
    expect((await env.DB.prepare("SELECT 1 FROM screenshots WHERE slug = ?").bind(slug).all()).results).toEqual([]);
    expect((await env.DB.prepare("SELECT game_version, game_version_name, file_key FROM variants WHERE slug = ?").bind(slug).all()).results).toEqual([
      { game_version: 2064, game_version_name: "1.3", file_key: `${slug}/patch/1.2.1/eur.zip` },
    ]);
    expect(await env.FILES.head(`${slug}/patch/1.2.1/eur.zip`)).not.toBeNull();
    expect(await env.FILES.head(`${slug}/patch/1.2/eur.zip`)).toBeNull();
  });

  it("refuses a translation that has an owner by now, when sent and when published", async () => {
    const slug = await published();
    await queue(2);
    const id = await reviewed({ gs_id: GS, revision: 2, meta: meta("1.3", "Game") });
    await env.DB.prepare("UPDATE translations SET owner_email = 'a@example.com' WHERE slug = ?").bind(slug).run();
    await tap(`pub:${id}`);
    expect((await status(id))?.status).toBe("review");
    await env.DB.prepare("UPDATE submissions SET status = 'rejected' WHERE id = ?").bind(id).run();
    await queue(3);
    await expect(validating({ gs_id: GS, revision: 3, meta: meta("1.4", "Game") })).rejects.toThrow("UPDATE");
  });

  // Added by hand, then linked to a Game Shelf id; its next file is in the queue.
  async function linked() {
    const id = await reviewed();
    await tap(`pub:${id}`);
    const slug = (await env.DB.prepare("SELECT slug FROM submissions WHERE id = ?").bind(id).first<{ slug: string }>())!.slug;
    await env.DB.batch([
      env.DB.prepare("UPDATE translations SET owner_email = NULL, version = '1.0.2', authors = 'Max · Claude' WHERE slug = ?").bind(slug),
      env.DB.prepare("INSERT OR REPLACE INTO gameshelf_items (gs_id, revision, slug, title, status) VALUES (?, 1, 'g', 'G', 'skipped')").bind(GS),
      env.DB.prepare("UPDATE gameshelf_items SET linked_slug = ?, revision = 0 WHERE gs_id = ?").bind(slug, GS),
      env.DB.prepare("UPDATE gameshelf_items SET revision = 5, status = 'queued', item_json = '{\"version\":\"v1.0.1\"}' WHERE gs_id = ?").bind(GS),
    ]);
    return slug;
  }
  const next = { gs_id: GS, revision: 5, meta: meta("1.0.1", "Quite Another Title") };

  it("updates a linked translation in place: one entry, its own authors, a warning about an older version", async () => {
    const slug = await linked();
    tg.length = 0;
    const id = await reviewed(next);
    expect((tg.find((c) => c.method === "sendMessage")?.body as { text: string }).text).toContain("На Game Shelf версія 1.0.1, менша за нашу");
    await tap(`pub:${id}`);
    const { results } = await env.DB.prepare("SELECT slug, version, authors FROM translations").all();
    expect(results).toEqual([{ slug, version: "1.0.3", authors: "Max · Claude" }]);
    expect((await env.DB.prepare("SELECT slug, title_id FROM variants").all()).results).toEqual([{ slug, title_id: TID }]);
  });

  it("will not publish once unlinked", async () => {
    await linked();
    const id = await reviewed(next);
    await env.DB.prepare("UPDATE gameshelf_items SET linked_slug = NULL, status = 'skipped'").run();
    await tap(`pub:${id}`);
    expect((await status(id))?.status).toBe("review");
  });

  it("will not drop a game the translation has, nor take one from another", async () => {
    const slug = await linked();
    const add = (to: string, tid: string) =>
      env.DB.prepare("INSERT INTO variants (slug, region, title_id, file_key, file_size, file_sha256) VALUES (?, 'USA', ?, ?, 1, ?)").bind(to, tid, `${to}/patch/1.0/usa.zip`, "a".repeat(64)).run();
    await add(slug, "0004000000054000");
    await expect(validating(next)).rejects.toThrow("UPDATE");
    expect(await env.DB.prepare("SELECT status, note FROM gameshelf_items").first()).toEqual({ status: "failed", note: "Оновлення прибрало б ігри, які є в каталозі: 0004000000054000." });

    await env.DB.batch([
      env.DB.prepare("DELETE FROM variants WHERE title_id = '0004000000054000'"),
      env.DB.prepare("INSERT INTO translations (slug, title, kind, version, published) VALUES ('other', 'Other', 'patch', '1.0', 1)"),
      env.DB.prepare("UPDATE gameshelf_items SET status = 'queued', item_json = '{}'"),
    ]);
    await add("other", "0004000000054000");
    const both = { ...next, variants: [{ tid: TID, region: "EUR" }, { tid: "0004000000054000", region: "USA" }] };
    await expect(validating(both)).rejects.toThrow("UPDATE");
    expect(await env.DB.prepare("SELECT note FROM gameshelf_items").first()).toEqual({ note: "Оновлення: гра 0004000000054000 уже є в перекладі other." });
  });

  it("refuses a file replaced while it was imported, and leaves the new one queued", async () => {
    await published();
    await queue(3);
    await expect(validating({ gs_id: GS, revision: 2, meta: meta("1.3", "Game") })).rejects.toThrow("STALE");
    expect(await env.DB.prepare("SELECT status FROM gameshelf_items WHERE gs_id = ?").bind(GS).first()).toEqual({ status: "queued" });
  });
});

describe("updates by the owner's token (published before emails were kept)", () => {
  async function legacy() {
    const id = await reviewed();
    await tap(`pub:${id}`);
    const row = await env.DB.prepare("SELECT slug, token_hash FROM submissions WHERE id = ?").bind(id).first<{ slug: string; token_hash: string }>();
    await env.DB.prepare("UPDATE translations SET owner_email = NULL, owner_token_hash = ? WHERE slug = ?").bind(row!.token_hash, row!.slug).run();
    return { slug: row!.slug, token: lastToken };
  }

  it("refuses a wrong token and asks for it instead of a code", async () => {
    const { slug } = await legacy();
    await expect(validating({ kind: "update", slug, owner_token: `uah_${"A".repeat(32)}` }, "1.1.0")).rejects.toThrow("BAD_OWNER_TOKEN");
    const code = await handleOwners(new Request(`${BASE}/v1/owners/code`, { method: "POST", body: JSON.stringify({ slug, email: "author@example.com" }) }), env, out);
    expect(((await code!.json()) as { error: string }).error).toBe("NO_OWNER_EMAIL");
  });

  it("moves the translation over to the email once the update is published", async () => {
    const { slug, token } = await legacy();
    await tap(`pub:${await reviewed({ kind: "update", slug, owner_token: token }, "1.1.0")}`);
    const t = await env.DB.prepare("SELECT version, owner_email, owner_token_hash FROM translations WHERE slug = ?").bind(slug).first();
    expect(t).toEqual({ version: "1.1.0", owner_email: "author@example.com", owner_token_hash: null });
    await expect(validating({ kind: "update", slug, owner_token: token }, "1.2.0")).rejects.toThrow("OWNER_NOT_CONFIRMED");
  });

  it("finds the owner's token in the cookie when none is typed", async () => {
    const { slug, token } = await legacy();
    const id = await validating({ kind: "update", slug }, "1.2.0").catch((e: Error) => e.message);
    expect(id).toBe("BAD_OWNER_TOKEN"); // no cookie in this request
    const cookie = `hub_subs=0123456789abcdef.${token}`;
    const response = await call("/v1/submissions", {
      method: "POST",
      headers: { Cookie: cookie },
      body: JSON.stringify({ kind: "update", slug, turnstile: "t", agree: true, email: "a@example.com",
        meta: { title: "Game", version: "1.2.0", authors: "Хтось", description: "Перекладено всю гру повністю." },
        variants: [{ tid: TID, region: "EUR" }],
        files: { patch: { size: 10, sha256: "0".repeat(64) }, icon: { size: 10, sha256: "0".repeat(64) }, banner: { size: 10, sha256: "0".repeat(64) } } }),
    });
    expect(response.status).toBe(201);
  });
});

describe("screenshots", () => {
  const SHOT = png(400, 480, [chunk("tEXt", bytes("Comment\0from Azahar"))]);
  const shot = (caption: string | null = null) => ({ bytes: SHOT, caption });

  it("refuses more than 6 screenshots or a caption the app cannot draw", async () => {
    const { checkForm } = await import("../src/submission-form");
    const base = { meta: {}, files: {}, shots: [{ size: 10, sha256: "0".repeat(64), caption: "Кнопка Ⓐ" }] };
    expect(checkForm(base).errors.find((e) => e.field === "shots")?.message).toContain("шрифті");
    const many = { ...base, shots: Array.from({ length: 7 }, () => ({ size: 10, sha256: "0".repeat(64), caption: null })) };
    expect(checkForm(many).errors.find((e) => e.field === "shots")?.message).toContain("Не більше 6");
  });

  it("fails the quick check on a screenshot that is not 400×480", async () => {
    await expect(validating({}, "1.0.0", [{ bytes: png(400, 240), caption: null }])).rejects.toThrow();
  });

  it("shows them to the moderator and publishes them with their captions", async () => {
    const id = await reviewed({}, "1.0.0", [shot("Титульний екран: «НОВА ГРА»"), shot()]);
    const album = tg.find((c) => c.method === "sendMediaGroup")!.body as FormData;
    const media = JSON.parse(album.get("media") as string) as { media: string; caption?: string }[];
    expect(media.map((m) => m.media)).toEqual(["attach://banner", "attach://icon", "attach://shot1", "attach://shot2"]);
    expect(media[2].caption).toBe("Скріншот 1: Титульний екран: «НОВА ГРА»");

    await tap(`pub:${id}`);
    const { slug } = (await env.DB.prepare("SELECT slug FROM submissions WHERE id = ?").bind(id).first<{ slug: string }>())!;
    const rows = (await env.DB.prepare("SELECT position, caption, sha256 FROM screenshots WHERE slug = ? ORDER BY position").bind(slug).all()).results;
    expect(rows.map((r) => [r.position, r.caption])).toEqual([[1, "Титульний екран: «НОВА ГРА»"], [2, null]]);
    const stored = await env.FILES.get(`${slug}/shots/1.png`);
    const cleaned = new Uint8Array(await stored!.arrayBuffer());
    expect(new TextDecoder("latin1").decode(cleaned)).not.toContain("Azahar"); // metadata stripped
    expect(rows[0].sha256).toBe(await sha256(cleaned));

    const catalog = (await (await SELF.fetch(`${BASE}/v1/catalog`)).json()) as { items: { slug: string; screenshots: { key: string }[] }[] };
    expect(catalog.items.find((i) => i.slug === slug)?.screenshots.map((s) => s.key)).toEqual([`${slug}/shots/1.png`, `${slug}/shots/2.png`]);
  });

  it("an update replaces the screenshots, or keeps them when it brings none", async () => {
    const id = await reviewed({}, "1.0.0", [shot("one"), shot("two")]);
    await tap(`pub:${id}`);
    const { slug } = (await env.DB.prepare("SELECT slug FROM submissions WHERE id = ?").bind(id).first<{ slug: string }>())!;
    const count = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM screenshots WHERE slug = ?").bind(slug).first<{ n: number }>())!.n;

    await tap(`pub:${await reviewed(await asOwner(slug), "1.1.0")}`);
    expect(await count()).toBe(2);

    await tap(`pub:${await reviewed(await asOwner(slug), "1.2.0", [shot("new")])}`);
    expect(await count()).toBe(1);
    expect(await env.FILES.head(`${slug}/shots/2.png`)).toBeNull();
  });
});

describe("the website's picture", () => {
  // A JPEG's structure as the check reads it (the pixels are never decoded): SOI, APP0, an EXIF
  // block with a GPS tag, a comment, the frame header, a scan, EOI.
  function jpeg(width: number, height: number): Uint8Array {
    const seg = (marker: number, body: Uint8Array) => {
      const out = new Uint8Array(4 + body.byteLength);
      out.set([0xff, marker, (body.byteLength + 2) >> 8, (body.byteLength + 2) & 0xff]);
      out.set(body, 4);
      return out;
    };
    const parts = [
      new Uint8Array([0xff, 0xd8]),
      seg(0xe0, bytes("JFIF\0\x01\x01\0\0\x01\0\x01\0\0")),
      seg(0xe1, bytes("Exif\0\0GPSLatitude 50.45")),
      seg(0xfe, bytes("made by someone")),
      seg(0xc0, new Uint8Array([8, height >> 8, height & 0xff, width >> 8, width & 0xff, 1, 1, 0x11, 0])),
      seg(0xda, new Uint8Array([1, 1, 0, 0, 63, 0])),
      new Uint8Array([0x12, 0x34, 0x56, 0xff, 0x00, 0x78]),
      new Uint8Array([0xff, 0xd9]),
    ];
    const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.byteLength;
    }
    return out;
  }

  it("reads a JPEG's size and refuses a tiny one", async () => {
    const { pictureInfo, checkWebImage } = await import("../src/validate/content");
    expect(pictureInfo(jpeg(600, 533))).toEqual({ type: "jpg", width: 600, height: 533 });
    expect(pictureInfo(png(400, 480))).toEqual({ type: "png", width: 400, height: 480 });
    expect(checkWebImage(jpeg(200, 200))[0].code).toBe("IMAGE_SIZE");
    expect(checkWebImage(bytes("GIF89a"))[0].code).toBe("NOT_PICTURE");
  });

  it("strips a JPEG's metadata and publishes it next to the banner", async () => {
    const id = await reviewed({}, "1.0.0", [], jpeg(600, 533));
    const media = JSON.parse((tg.find((c) => c.method === "sendMediaGroup")!.body as FormData).get("media") as string) as { media: string }[];
    expect(media[0].media).toBe("attach://web");

    await tap(`pub:${id}`);
    const { slug } = (await env.DB.prepare("SELECT slug FROM submissions WHERE id = ?").bind(id).first<{ slug: string }>())!;
    const stored = new Uint8Array(await (await env.FILES.get(`${slug}/web.jpg`))!.arrayBuffer());
    const text = new TextDecoder("latin1").decode(stored);
    expect(text).not.toContain("GPSLatitude");
    expect(text).not.toContain("made by someone");
    expect(text).toContain("JFIF");

    const catalog = (await (await SELF.fetch(`${BASE}/v1/catalog`)).json()) as { items: { slug: string; web_image: { key: string; sha256: string } | null }[] };
    const item = catalog.items.find((i) => i.slug === slug)!;
    expect(item.web_image).toEqual({ key: `${slug}/web.jpg`, sha256: await sha256(stored) });
    const served = await SELF.fetch(`${BASE}/v1/f/${slug}/web.jpg`);
    expect(served.headers.get("Content-Type")).toBe("image/jpeg");
  });

  it("an update with a PNG replaces the JPEG; one without keeps it", async () => {
    const id = await reviewed({}, "1.0.0", [], jpeg(600, 533));
    await tap(`pub:${id}`);
    const { slug } = (await env.DB.prepare("SELECT slug FROM submissions WHERE id = ?").bind(id).first<{ slug: string }>())!;
    const type = async () => (await env.DB.prepare("SELECT web_image_type AS t FROM translations WHERE slug = ?").bind(slug).first<{ t: string }>())!.t;

    await tap(`pub:${await reviewed(await asOwner(slug), "1.1.0")}`);
    expect(await type()).toBe("jpg");

    await tap(`pub:${await reviewed(await asOwner(slug), "1.2.0", [], png(400, 480))}`);
    expect(await type()).toBe("png");
    expect(await env.FILES.head(`${slug}/web.png`)).not.toBeNull();
    expect(await env.FILES.head(`${slug}/web.jpg`)).toBeNull();
  });
});

describe("QR link of a game", () => {
  it("checks it as the app reads it", async () => {
    const { qrUrlProblem } = await import("../src/submission-form");
    expect(qrUrlProblem("")).toBeNull();
    expect(qrUrlProblem("https://example.com/t/432")).toBeNull();
    expect(qrUrlProblem("ftp://example.com")).not.toBeNull();
    expect(qrUrlProblem("https://example.com/гра")).not.toBeNull();
    expect(qrUrlProblem(`https://example.com/${"a".repeat(200)}`)).not.toBeNull();
  });

  it("publishes it into variants.qr_url and an update without one keeps it", async () => {
    const id = await reviewed({ variants: [{ tid: TID, region: "EUR", qr_url: "https://example.com/t/432" }] });
    expect((tg.find((c) => c.method === "sendMessage")!.body as { text: string }).text).toContain("QR гри: <code>https://example.com/t/432</code>");
    await tap(`pub:${id}`);
    const { slug } = (await env.DB.prepare("SELECT slug FROM submissions WHERE id = ?").bind(id).first<{ slug: string }>())!;
    const qr = async () => (await env.DB.prepare("SELECT qr_url FROM variants WHERE slug = ?").bind(slug).first<{ qr_url: string | null }>())!.qr_url;
    expect(await qr()).toBe("https://example.com/t/432");

    await tap(`pub:${await reviewed({ ...(await asOwner(slug)), variants: [{ tid: TID, region: "EUR" }] }, "1.1.0")}`);
    expect(await qr()).toBe("https://example.com/t/432");
  });
});
