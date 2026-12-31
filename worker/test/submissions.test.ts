import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { zipSync, type Zippable } from "fflate";
import { beforeEach, describe, expect, it } from "vitest";
import type { Outbound } from "../src/outbound";
import { checkForm, slugify } from "../src/submission-form";
import { handleSubmissions, incomingKey, sweep } from "../src/submissions";

const BASE = "https://hub.example";
const TID = "0004000000053F00";
const bytes = (s: string) => new TextEncoder().encode(s);

function png(width: number, height: number): Uint8Array {
  const out = new Uint8Array(64);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(out.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return out;
}

const PATCH = zipSync({ [`luma/titles/${TID}/romfs/msg.bin`]: bytes("привіт"), [`luma/titles/${TID}/locale.txt`]: bytes("EUR EN") } as Zippable);
const ICON = png(48, 48);
const BANNER = png(400, 120);

async function sha(data: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function fakeOutbound(turnstile = true) {
  const mails: { to: string; subject: string; text: string }[] = [];
  const notices: string[] = [];
  const out: Outbound = {
    link: async () => new Response("nope", { status: 404 }),
    verifyTurnstile: async () => turnstile,
    sendEmail: async (to, subject, text) => void mails.push({ to, subject, text }),
    dispatchValidation: async () => "skipped",
    dispatchImport: async () => "skipped",
    gameshelf: async () => null,
    telegram: async (_method, body) => {
      notices.push(String((body as { text?: string }).text ?? ""));
      return null;
    },
  };
  return { out, mails, notices };
}

let ip = 0;
async function call(path: string, init: RequestInit = {}, out = fakeOutbound().out, address = `10.0.0.${ip}`) {
  const ctx = createExecutionContext();
  const headers = new Headers(init.headers);
  headers.set("CF-Connecting-IP", address);
  const response = await handleSubmissions(new Request(BASE + path, { ...init, headers }), env, ctx, out);
  await waitOnExecutionContext(ctx);
  return response!;
}

async function form(overrides: Record<string, unknown> = {}) {
  return {
    turnstile: "token",
    agree: true,
    email: "author@example.com",
    meta: { title: "Super Mario 3D Land", version: "1.0.0", authors: "Side Quest", description: "Перекладено всю гру, меню і сюжет.", text_pct: 100 },
    variants: [{ tid: TID, region: "EUR" }],
    files: {
      patch: { size: PATCH.byteLength, sha256: await sha(PATCH) },
      icon: { size: ICON.byteLength, sha256: await sha(ICON) },
      banner: { size: BANNER.byteLength, sha256: await sha(BANNER) },
    },
    ...overrides,
  };
}

async function start(overrides: Record<string, unknown> = {}, out = fakeOutbound().out) {
  const response = await call("/v1/submissions", { method: "POST", body: JSON.stringify(await form(overrides)) }, out);
  return { response, body: (await response.json()) as { id: string; token: string; slug: string; error?: string } };
}

async function put(id: string, token: string, part: string, data: Uint8Array) {
  return call(`/v1/submissions/${id}/${part}`, {
    method: "PUT",
    body: data,
    headers: { Authorization: `Bearer ${token}`, "Content-Length": String(data.byteLength) },
  });
}

async function uploadAll(id: string, token: string, patch = PATCH) {
  for (const [part, data] of [["patch", patch], ["icon", ICON], ["banner", BANNER]] as const) {
    expect((await put(id, token, part, data)).status).toBe(204);
  }
}

async function uploadError(id: string): Promise<string | null> {
  return (await env.DB.prepare("SELECT upload_error FROM submissions WHERE id = ?").bind(id).first<{ upload_error: string | null }>())!.upload_error;
}

beforeEach(async () => {
  ip++;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM submissions"),
    env.DB.prepare("DELETE FROM translations"),
    env.DB.prepare("INSERT OR REPLACE INTO storage_usage (id, bytes, measured_at) VALUES (1, 0, '2026-12-09T00:00:00Z')"),
  ]);
});

describe("the form", () => {
  it("turns a title into a catalog key", () => {
    expect(slugify("The Legend of Zelda: A Link Between Worlds")).toBe("the-legend-of-zelda-a-link-between-worlds");
    expect(slugify("Pokémon X & Y")).toBe("pokemon-x-and-y");
  });

  it("cleans invisible characters and lists every problem", async () => {
    const { form: ok } = checkForm(await form({ meta: { ...(await form()).meta, title: "Mario‮ 3D" } }));
    expect(ok?.meta.title).toBe("Mario 3D");
    const { errors } = checkForm({ meta: { title: "Гра", version: "v1", authors: "", authors_url: "http://x.com", description: "коротко" }, email: "no", variants: [{ tid: "0004003000008F02", region: "EUR" }] });
    expect(errors.map((e) => e.field)).toEqual(expect.arrayContaining(["title", "version", "authors", "authors_url", "description", "email", "variants", "patch", "agree"]));
  });

  it("allows partner websites unless the author unticks the box", async () => {
    const base = await form();
    expect(checkForm(base).form?.meta.partners).toBe(true);
    expect(checkForm({ ...base, meta: { ...base.meta, partners: false } }).form?.meta.partners).toBe(false);
  });
});

describe("submissions", () => {
  it("says whether the form is open", async () => {
    const response = await call("/v1/upload/status");
    expect(await response.json()).toMatchObject({ open: true, reason: null });
  });

  it("closes when less than 1 GB would stay free", async () => {
    await env.DB.prepare("UPDATE storage_usage SET bytes = ?").bind(9 * 1024 ** 3 - 100).run();
    expect(await (await call("/v1/upload/status")).json()).toMatchObject({ open: false, reason: "full" });
    const { response, body } = await start();
    expect(response.status).toBe(503);
    expect(body.error).toBe("CLOSED");
  });

  it("refuses a failed Turnstile check", async () => {
    const { response, body } = await start({}, fakeOutbound(false).out);
    expect(response.status).toBe(403);
    expect(body.error).toBe("TURNSTILE");
  });

  it("refuses a game already in the catalog", async () => {
    await env.DB.prepare(
      "INSERT INTO translations (slug, title, kind, version, published) VALUES ('super-mario-3d-land', 'Super Mario 3D Land', 'patch', '1.0.0', 1)",
    ).run();
    expect((await start()).body.error).toBe("SLUG_TAKEN");
  });

  it("lets one address start two submissions a day", async () => {
    for (const title of ["Game One", "Game Two"]) expect((await start({ meta: { ...(await form()).meta, title } })).response.status).toBe(201);
    expect((await start({ meta: { ...(await form()).meta, title: "Game Three" } })).body.error).toBe("DAILY_LIMIT");
  });

  it("takes the files, checks them and sends the letter", async () => {
    const { out, mails } = fakeOutbound();
    const { response, body } = await start({}, out);
    expect(response.status).toBe(201);
    expect(response.headers.get("Set-Cookie")).toMatch(/^hub_subs=[0-9a-f]{16}\.uah_[^;]+; Path=\/v1\/submissions; .*HttpOnly; SameSite=Strict; Secure$/);
    await uploadAll(body.id, body.token);
    expect(await env.FILES.head(incomingKey(body.id, "patch"))).not.toBeNull();

    const done = await call(`/v1/submissions/${body.id}/finalize`, { method: "POST", headers: { Authorization: `Bearer ${body.token}` } }, out);
    expect(done.status).toBe(200);
    expect(mails).toHaveLength(1);
    expect(mails[0].text).toContain(`/submission/${body.id}?t=${body.token}`);

    const row = await env.DB.prepare("SELECT status, report_json FROM submissions WHERE id = ?").bind(body.id).first<{ status: string; report_json: string }>();
    expect(row?.status).toBe("validating");
    expect(JSON.parse(row!.report_json).titles).toEqual([{ tid: TID, files: 2, size: expect.any(Number) }]);
  });

  it("refuses bytes that do not match the declared checksum", async () => {
    const { body } = await start();
    const other = new Uint8Array(PATCH.byteLength).fill(7);
    const response = await put(body.id, body.token, "patch", other);
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe("CHECKSUM");
    expect(await uploadError(body.id)).toMatch(/^\d{4}-\S+Z CHECKSUM patch: .+/);
  });

  it("keeps why the files did not get through", async () => {
    const { body } = await start();
    expect((await put(body.id, body.token, "icon", BANNER.slice(0, 10))).status).toBe(400);
    expect(await uploadError(body.id)).toContain(`SIZE_MISMATCH icon: got 10, declared ${ICON.byteLength}`);

    await put(body.id, body.token, "icon", ICON);
    const done = await call(`/v1/submissions/${body.id}/finalize`, { method: "POST", headers: { Authorization: `Bearer ${body.token}` } });
    expect(done.status).toBe(409);
    expect(await uploadError(body.id)).toContain("MISSING_FILES finalize: patch, banner");
    const seen = await call(`/v1/submissions/${body.id}`, { headers: { Authorization: `Bearer ${body.token}` } });
    expect(await seen.text()).not.toContain("MISSING_FILES");
  });

  it("takes the browser's report of a broken connection, and only a well-formed one", async () => {
    const { body } = await start();
    const report = (data: unknown, token = body.token) =>
      call(`/v1/submissions/${body.id}/problem`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(data) });
    const good = { code: "UPLOAD_NETWORK", step: "patch", sent: 100 };
    expect((await report(good, `uah_${"A".repeat(32)}`)).status).toBe(404);
    for (const bad of [null, { ...good, code: "<b>" }, { ...good, step: "shot1" }, { ...good, sent: -1 }, { ...good, pad: "x".repeat(2000) }]) {
      expect((await report(bad)).status).toBe(400);
    }
    expect(await uploadError(body.id)).toBeNull();
    expect((await report(good)).status).toBe(204);
    expect(await uploadError(body.id)).toContain(`UPLOAD_NETWORK patch: browser, sent 100 of ${PATCH.byteLength}`);
  });

  it("ignores a late report about a submission that got through", async () => {
    const { body } = await start();
    await env.DB.prepare("UPDATE submissions SET status = 'validating' WHERE id = ?").bind(body.id).run();
    await call(`/v1/submissions/${body.id}/problem`, { method: "POST", headers: { Authorization: `Bearer ${body.token}` }, body: JSON.stringify({ code: "NETWORK", step: "finalize", sent: 0 }) });
    expect(await uploadError(body.id)).toBeNull();
  });

  it("refuses a wrong token", async () => {
    const { body } = await start();
    expect((await put(body.id, `uah_${"A".repeat(32)}`, "patch", PATCH)).status).toBe(404);
    expect((await call(`/v1/submissions/${body.id}`)).status).toBe(404);
  });

  it("fails an archive whose games differ from the form", async () => {
    const { body } = await start({ variants: [{ tid: "0004000000054000", region: "USA" }] });
    await uploadAll(body.id, body.token);
    const { out, notices } = fakeOutbound();
    const response = await call(`/v1/submissions/${body.id}/finalize`, { method: "POST", headers: { Authorization: `Bearer ${body.token}` } }, out);
    expect(response.status).toBe(422);
    expect(notices[0]).toMatch(new RegExp(`Не пройшла перевірку: <b>Super Mario 3D Land</b> · #${body.id} · сайт`));
    expect(JSON.stringify(await response.json())).toContain("TID_MISMATCH");
    expect(await env.FILES.head(incomingKey(body.id, "patch"))).toBeNull();
  });

  it("lists the cookie's submissions and adds one opened from the letter", async () => {
    const { body } = await start();
    const opened = await call(`/v1/submissions/${body.id}`, { headers: { Authorization: `Bearer ${body.token}` } });
    expect(await opened.json()).toMatchObject({ id: body.id, status: "reserved", title: "Super Mario 3D Land" });
    const cookie = opened.headers.get("Set-Cookie")!.split(";")[0];

    const list = await call("/v1/submissions/mine", { headers: { Cookie: `${cookie}~0123456789abcdef.uah_${"B".repeat(32)}` } });
    const items = ((await list.json()) as { items: { id: string; email?: string }[] }).items;
    expect(items.map((i) => i.id)).toEqual([body.id]);
    expect(items[0].email).toBeUndefined();
    expect(list.headers.get("Set-Cookie")).toContain(`hub_subs=${body.id}.`); // the stale entry is dropped
  });

  it("expires a submission whose files never came", async () => {
    const { body } = await start();
    await env.FILES.put(incomingKey(body.id, "icon"), ICON);
    await env.DB.prepare("UPDATE submissions SET upload_error = 'UPLOAD_NETWORK patch', expires_at = '2000-01-01T00:00:00Z' WHERE id = ?").bind(body.id).run();
    const { out, notices } = fakeOutbound();
    await sweep(env, out);
    const row = await env.DB.prepare("SELECT status, email FROM submissions WHERE id = ?").bind(body.id).first();
    expect(row).toEqual({ status: "expired", email: null });
    expect(await uploadError(body.id)).toBe("UPLOAD_NETWORK patch; never arrived: patch, banner");
    expect(notices).toEqual([]); // the person did not finish: nothing to tell
    expect(await env.FILES.head(incomingKey(body.id, "icon"))).toBeNull();
  });
});

describe("game version", () => {
  it("reads 0, the number, or the version FBI shows", async () => {
    const { parseGameVersion, formatGameVersion } = await import("../src/submission-form");
    expect(parseGameVersion(undefined)).toBeNull(); // any version
    expect(parseGameVersion(" ")).toBeNull();
    expect(parseGameVersion("0")).toBe(0);
    expect(parseGameVersion("1.1.0")).toBe(1040);
    expect(parseGameVersion("v2.0.3")).toBe(2051);
    expect(parseGameVersion(1040)).toBe(1040);
    expect(parseGameVersion("1.1")).toBe(false);
    expect(parseGameVersion("1.99.0")).toBe(false);
    expect(formatGameVersion(1040)).toBe("v1.1.0");
    expect(formatGameVersion(0)).toBe("без оновлень");
    expect(formatGameVersion(null)).toBe("будь-яка версія");
    expect(formatGameVersion(7280, "1.4")).toBe("1.4 (v7.7.0)");
    expect(formatGameVersion(0, "1.4")).toBe("без оновлень");
  });

  it("reads the version the game itself shows", async () => {
    const { parseGameVersionName } = await import("../src/submission-form");
    for (const empty of [undefined, null, "", " "]) expect(parseGameVersionName(empty)).toBeNull();
    expect(parseGameVersionName(" 1.4 ")).toBe("1.4");
    expect(parseGameVersionName("v1.4")).toBe("1.4");
    expect(parseGameVersionName("Ver. 1.2.1")).toBe("1.2.1");
    for (const bad of ["1", "1.4b", "1.2.3.4", "123.4", "<b>", 1.4]) expect(parseGameVersionName(bad)).toBe(false);
  });

  it("warns when the game's own version seems to stand for the technical one", async () => {
    const { gameVersionWarning } = await import("../src/submission-form");
    expect(gameVersionWarning(7280, "1.4")).toBeNull();
    expect(gameVersionWarning(1088, "1.4")).toContain("FBI");
    expect(gameVersionWarning(1088, "1.4.0")).toContain("FBI");
    expect(gameVersionWarning(1088, null)).toContain("FBI");
    expect(gameVersionWarning(0, null)).toBeNull();
    expect(gameVersionWarning(null, null)).toBeNull();
  });

  it("keeps the name only next to an update's version", async () => {
    const { checkForm } = await import("../src/submission-form");
    const variant = (v: object) => {
      const file = { size: 100, sha256: "a".repeat(64) };
      const { form, errors } = checkForm({
        agree: true, email: "a@example.com", files: { patch: file, icon: file, banner: file },
        meta: { title: "Pokemon", version: "1.0", authors: "Хтось", description: "Перекладено всю гру повністю." },
        variants: [{ tid: "000400000011C500", region: "ALL", ...v }],
      });
      return { variant: form?.variants[0], errors: errors.filter((e) => e.field === "variants").map((e) => e.message) };
    };
    expect(variant({ game_version: "7.7.0", game_version_name: "1.4" }).variant).toMatchObject({ game_version: 7280, game_version_name: "1.4" });
    expect(variant({ game_version: "7.7.0" }).variant).toMatchObject({ game_version_name: null });
    expect(variant({ game_version: "0", game_version_name: "1.4" }).variant).toMatchObject({ game_version: 0, game_version_name: null });
    expect(variant({ game_version: "7.7.0", game_version_name: "latest" }).errors.join()).toContain("як у грі");
    expect(variant({ game_version: "", game_version_name: "1.4" }).errors.join()).toContain("технічну");
  });
});
