import { mkdtemp, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { zipSync, zlibSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { crc32 } from "../../worker/src/validate/content";
import { Hub } from "../src/hub";
import { createServer } from "../src/server";
import { HUB, Store } from "../src/store";

const TID = "0004000000053F00";
const ID = "0123456789abcdef";
const TOKEN = `uah_${"a".repeat(32)}`;
const text = (s: string) => new TextEncoder().encode(s);

function png(width: number, height: number): Uint8Array {
  const chunk = (type: string, data: Uint8Array) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "latin1");
    out.set(data, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlibSync(new Uint8Array(height * (1 + width * 4)))),
    chunk("IEND", new Uint8Array()),
  ]);
}

// A Hub that remembers what it was asked; `fail` breaks the connection for a path, once per entry.
let calls: { method: string; path: string; auth: string | null; body: unknown }[] = [];
let fail: string[] = [];
let answers: Record<string, () => Response> = {};
const catalog = [{ slug: "old-game", title: "Old Game", kind: "patch", version: "1.0.0", authors: "Side Quest", updated: "", variants: [{ region: "EUR", tid: TID, game_version: null }] }];

const fakeFetch = (async (url: string, init: RequestInit) => {
  const path = new URL(url).pathname;
  const key = `${init.method} ${path}`;
  const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : init.body;
  calls.push({ method: init.method!, path, auth: new Headers(init.headers).get("Authorization"), body });
  const broken = fail.indexOf(key);
  if (broken >= 0) {
    fail.splice(broken, 1);
    throw new TypeError("fetch failed");
  }
  if (answers[key]) return answers[key]();
  if (path === "/v1/catalog") return Response.json({ v: 1, items: catalog });
  if (path === "/v1/upload/status") return Response.json({ open: true, reason: null });
  if (key === "POST /v1/submissions") return Response.json({ id: ID, token: TOKEN, slug: "new-game", kind: "new" }, { status: 201 });
  if (path.endsWith("/finalize")) return Response.json({ status: "validating" });
  if (key === `GET /v1/submissions/${ID}`) return Response.json({ slug: "new-game", status: "rejected", reason: "Замало перекладено", issues: [] });
  return new Response(null, { status: 204 });
}) as typeof fetch;

let dir: string;
let client: Client;
let form: Record<string, unknown>;
const consent = { email: "author@example.com", code: "123456", agree: true, partners: false };
const sent = (method: string, end = "") => calls.filter((c) => c.method === method && c.path.endsWith(end));

async function call(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  return { error: result.isError === true, text: (result.content as { text: string }[]).map((c) => c.text).join("\n") };
}

beforeEach(async () => {
  calls = [];
  fail = [];
  answers = {};
  dir = await mkdtemp(join(tmpdir(), "hub-mcp-"));
  await writeFile(join(dir, "patch.zip"), zipSync({ [`luma/titles/${TID}/romfs/a.msbt`]: text("привіт") }));
  await writeFile(join(dir, "icon.png"), png(48, 48));
  await writeFile(join(dir, "banner.png"), png(400, 120));
  form = {
    kind: "new", title: "New Game", version: "1.0.0", authors: "Side Quest", description: "Перекладено всю гру, меню і сюжет.",
    variants: [{ tid: TID, region: "EUR" }], patch: join(dir, "patch.zip"), icon: join(dir, "icon.png"), banner: join(dir, "banner.png"),
  };
  const server = createServer(new Hub("https://hub.example", "test", fakeFetch, 0), new Store(join(dir, "config")), "test");
  client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
});

afterEach(async () => {
  await client.close();
  await rm(dir, { recursive: true });
});

describe("the store after the hub's move to its own domain", () => {
  it("keeps the submissions made at the old address", async () => {
    const store = new Store(join(dir, "moved"));
    const old = "https://3ds-ua-hub.bolgar-maxym.workers.dev";
    const entry = { id: "0123456789abcdef", token: "t", slug: "s", title: "T", version: "1", created: "", form: "f", uploaded: [], sent: false };
    await store.save({ ...entry, hub: old });
    expect(await store.list(HUB)).toHaveLength(1);
    expect(await store.list("https://hub.example")).toHaveLength(0);

    await store.save({ ...entry, hub: HUB, sent: true }); // the same submission, not a second one
    expect(await store.list(HUB)).toMatchObject([{ hub: HUB, sent: true }]);
    expect(await store.list(old)).toHaveLength(1);
  });
});

describe("find_translation", () => {
  it("finds by title, slug and Title ID", async () => {
    for (const query of ["old game", "old-game", TID]) expect((await call("find_translation", { query })).text).toContain("slug old-game");
    expect((await call("find_translation", { query: "zelda" })).text).toContain("нічого немає");
  });
});

describe("check_submission", () => {
  it("passes a good one and sends nothing", async () => {
    const { error, text } = await call("check_submission", form);
    expect(text).toContain(TID);
    expect(error).toBe(false);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("names every problem at once", async () => {
    await writeFile(join(dir, "icon.png"), png(64, 64));
    const { error, text } = await call("check_submission", { ...form, version: "x", description: "мало" });
    expect(error).toBe(true);
    expect(text).toMatch(/48×48/);
    expect(text).toMatch(/Версія у форматі/);
    expect(text).toMatch(/Опис: від 20/);
  });

  it("says which file is missing or too big, without reading the big one", async () => {
    await truncate(join(dir, "patch.zip"), 60 * 1024 * 1024);
    const { text } = await call("check_submission", { ...form, icon: join(dir, "none.png") });
    expect(text).toContain("none.png: файл не вдалося прочитати");
    expect(text).toContain("60.0 МБ, а можна до 50 МБ");
    expect(text).not.toContain("контрольної суми");
  });

  it("asks to look again at a game version that seems to be the game's own", async () => {
    const check = (v: object) => call("check_submission", { ...form, variants: [{ tid: TID, region: "EUR", ...v }] });
    const wrong = await check({ game_version: "1.4.0", game_version_name: "1.4" });
    expect(wrong.error).toBe(false);
    expect(wrong.text).toContain("FBI");
    expect((await check({ game_version: "7.7.0", game_version_name: "1.4" })).text).not.toContain("FBI");
  });

  it("compares the games and the catalog", async () => {
    expect((await call("check_submission", { ...form, variants: [{ tid: "0004000000053F01", region: "EUR" }] })).text).toContain("В архіві ігри");
    expect((await call("check_submission", { ...form, title: "Old Game" })).text).toContain('kind "update"');
    expect((await call("check_submission", { ...form, kind: "update", slug: "old-game" })).text).toContain("Вкажіть нову");
    expect((await call("check_submission", { ...form, kind: "update", slug: "old-game", version: "1.1.0" })).error).toBe(false);
  });
});

describe("submit", () => {
  it("sends the form with the code, every file, and finalizes", async () => {
    const { error, text } = await call("submit", { ...form, ...consent });
    expect(text).toContain(`#${ID}`);
    expect(error).toBe(false);
    expect(sent("POST", "/v1/submissions")[0].body).toMatchObject({ email_code: "123456", agree: true, email: "author@example.com", meta: { partners: false } });
    expect(sent("PUT").map((c) => c.path.split("/").at(-1))).toEqual(["patch", "icon", "banner"]);
    expect(sent("PUT").every((c) => c.auth === `Bearer ${TOKEN}`)).toBe(true);
    expect(sent("POST", "/finalize")).toHaveLength(1);
    expect((await stat(join(dir, "config/submissions.json"))).mode & 0o777).toBe(0o600);
  });

  it("refuses without consent, an answer about partners, or a code", async () => {
    const { agree: _a, ...noAgree } = consent;
    const { partners: _p, ...noPartners } = consent;
    const { code: _c, ...noCode } = consent;
    for (const args of [noAgree, { ...consent, agree: false }, noPartners, noCode]) expect((await call("submit", { ...form, ...args })).error).toBe(true);
    expect(sent("POST")).toEqual([]);
  });

  it("keeps a bad archive on this computer", async () => {
    await writeFile(join(dir, "patch.zip"), zipSync({ [`${TID}/code.bin`]: text("game") }));
    expect((await call("submit", { ...form, ...consent })).error).toBe(true);
    expect(sent("POST")).toEqual([]);
  });

  it("goes on where it broke, without a new code or the files already there", async () => {
    fail = Array(3).fill(`PUT /v1/submissions/${ID}/banner`) as string[];
    const first = await call("submit", { ...form, ...consent });
    expect(first.error).toBe(true);
    expect(first.text).toContain("без нового коду");
    expect(sent("POST", "/problem")[0].body).toEqual({ code: "NETWORK", step: "banner", sent: 0 });

    calls = [];
    const { code: _c, ...noCode } = consent;
    expect((await call("submit", { ...form, ...noCode })).error).toBe(false);
    expect(sent("POST", "/v1/submissions")).toEqual([]);
    expect(sent("PUT").map((c) => c.path.split("/").at(-1))).toEqual(["banner"]);

    calls = []; // it is over: the same again is a new submission
    expect((await call("submit", { ...form, ...noCode })).text).toContain("Потрібен код");
  });

  it("does not go on with another text", async () => {
    fail = Array(3).fill(`PUT /v1/submissions/${ID}/patch`) as string[];
    await call("submit", { ...form, ...consent });
    const { code: _c, ...noCode } = consent;
    expect((await call("submit", { ...form, ...noCode, authors: "Someone Else" })).text).toContain("Потрібен код");
  });

  it("knows a finalize whose answer was lost", async () => {
    fail = [`POST /v1/submissions/${ID}/finalize`];
    answers[`GET /v1/submissions/${ID}`] = () => Response.json({ status: "validating", issues: [] });
    expect((await call("submit", { ...form, ...consent })).error).toBe(false);
  });

  it("passes on the Hub's refusal", async () => {
    answers["POST /v1/submissions"] = () => Response.json({ error: "BAD_CODE", message: "Код не підходить." }, { status: 403 });
    expect(await call("submit", { ...form, ...consent })).toMatchObject({ error: true, text: "BAD_CODE: Код не підходить." });
  });
});

describe("the rest", () => {
  it("asks for a code only while the Hub takes submissions", async () => {
    expect((await call("request_code", { email: " Author@Example.com " })).error).toBe(false);
    expect(sent("POST", "/code")[0].body).toEqual({ email: "author@example.com" });
    answers["GET /v1/upload/status"] = () => Response.json({ open: false, reason: "busy" });
    expect((await call("request_code", { email: "author@example.com" })).error).toBe(true);
    expect(sent("POST", "/code")).toHaveLength(1);
  });

  it("tells what became of the submissions", async () => {
    expect((await call("submission_status", {})).text).toContain("ще нічого не надсилали");
    await call("submit", { ...form, ...consent });
    expect((await call("submission_status", { id: `#${ID}` })).text).toMatch(/відхилено\nПричина: Замало перекладено/);
  });

  it("does not overwrite a damaged file of tokens", async () => {
    await call("submit", { ...form, ...consent });
    await writeFile(join(dir, "config/submissions.json"), "{broken");
    expect((await call("submit", { ...form, ...consent })).text).toContain("пошкоджено");
    expect(await readFile(join(dir, "config/submissions.json"), "utf8")).toBe("{broken");
  });

  it("takes only https, or this computer", () => {
    for (const url of ["http://hub.example", "ftp://x", "nope"]) expect(() => new Hub(url, "1")).toThrow("HUB_URL");
    expect(new Hub("http://localhost:8787/", "1").url).toBe("http://localhost:8787");
  });
});

it("the built file, run from an address, answers over stdio", async () => {
  const stdio = new Client({ name: "test", version: "1" });
  // as the website's command does (worker/web/src/mcp.ts), from this computer
  const file = await readFile(join(import.meta.dirname, "../dist/index.cjs"));
  const site = http.createServer((_, res) => res.end(file)).listen(0, "127.0.0.1");
  await once(site, "listening");
  const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
  await stdio.connect(new StdioClientTransport({ command: process.execPath, args: ["-e", `fetch('${url}').then(r=>r.text()).then(eval)`] }));
  site.close();
  const { tools } = await stdio.listTools();
  expect(tools.map((t) => t.name)).toEqual(["find_translation", "check_submission", "request_code", "submit", "submission_status"]);
  await stdio.close();
});
