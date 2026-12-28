import { env } from "cloudflare:workers";
import { strFromU8, unzipSync, zipSync, type Zippable } from "fflate";
import { beforeEach, describe, expect, it } from "vitest";
import { signRequest } from "../src/action-auth";
import { checkGameShelf, handleImport } from "../src/gameshelf";
import { keepCheckFile, metaOf, nextVersion, olderVersion, regionOf, repack, sameFiles, shotsOf, variantsOf, versionOf, type GsFullItem } from "../src/gameshelf-form";
import type { Outbound } from "../src/outbound";
import { checkForm } from "../src/submission-form";

const BASE = "https://hub.example";
const TID = "0004000000183600";
const SHA = "a".repeat(64);
const bytes = (s: string) => new TextEncoder().encode(s);

function item(id: number, overrides: Partial<GsFullItem> = {}): GsFullItem {
  return {
    id,
    slug: `game-${id}`,
    title: `Game ${id}`,
    kind: "patch",
    version: "v1.2",
    revision: 500 + id,
    description: "Опис гри простим текстом, досить довгий.",
    notes: null,
    changelog: null,
    authors: "Max Bolhar",
    authors_url: "https://gameshelf.com.ua/authors/maxbolhar/",
    text: 100,
    textures: 50,
    page: null,
    cover: { url: "https://gameshelf.com.ua/media/covers/x.webp", w: 600, h: 540 },
    screenshots: [],
    variants: [{ key: `${500 + id}-${TID.slice(0, 12)}${String(id).padStart(4, "0")}`, region: "EUR", tid: `${TID.slice(0, 12)}${String(id).padStart(4, "0")}`, product: null, game_version: null, kind: "patch", size: 10, sha256: SHA, root: "" }],
    ...overrides,
  };
}

function fake(catalog: () => Response) {
  const dispatched: number[] = [];
  const messages: string[] = [];
  const asked: string[] = [];
  const out: Outbound = {
    link: async () => new Response("nope", { status: 404 }),
    verifyTurnstile: async () => false,
    sendEmail: async () => {},
    dispatchValidation: async () => "skipped",
    dispatchImport: async (id) => {
      dispatched.push(id);
      return "ok";
    },
    gameshelf: async (path, headers = {}) => {
      asked.push(`${path} ${headers["If-None-Match"] ?? ""}`.trim());
      return path === "/catalog" ? catalog() : new Response(bytes("zip-bytes"), { headers: { "Content-Length": "9" } });
    },
    telegram: async (_method, body) => {
      messages.push(String((body as { text?: string }).text ?? ""));
      return true;
    },
  };
  return { out, dispatched, messages, asked };
}

const catalogOf = (items: GsFullItem[], etag = '"e1"') => () => new Response(JSON.stringify({ v: 1, items }), { headers: { ETag: etag } });

async function signed(method: string, path: string, body?: string, out = fake(catalogOf([])).out) {
  const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes(body ?? "")))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const headers = await signRequest("test-hmac", method, path, sha);
  return (await handleImport(new Request(BASE + path, { method, headers, body }), env, out))!;
}

const statusOf = async (id: number) =>
  (await env.DB.prepare("SELECT status, note, attempts FROM gameshelf_items WHERE gs_id = ?").bind(id).first<{ status: string; note: string | null; attempts: number }>());

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM gameshelf_items"),
    env.DB.prepare("DELETE FROM gameshelf_state"),
    env.DB.prepare("DELETE FROM submissions"),
    env.DB.prepare("DELETE FROM variants"),
    env.DB.prepare("DELETE FROM translations"),
    env.DB.prepare("INSERT OR REPLACE INTO storage_usage (id, bytes, measured_at) VALUES (1, 0, '2026-12-09T00:00:00Z')"),
  ]);
  (env as { GAMESHELF_KEY?: string }).GAMESHELF_KEY = "gsh_test";
});

describe("the hourly check", () => {
  it("queues new translations, skips what we have and CIAs, starts two an hour", async () => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO translations (slug, title, kind, version, published) VALUES ('game-2', 'Game 2', 'patch', '1.0', 1)"),
      env.DB.prepare("INSERT INTO translations (slug, title, kind, version, published) VALUES ('other', 'Other', 'patch', '1.0', 1)"),
      env.DB.prepare("INSERT INTO variants (slug, region, title_id, file_key, file_size, file_sha256) VALUES ('other', 'EUR', ?, 'other/patch/1.0/eur.zip', 1, ?)").bind(`${TID.slice(0, 12)}0003`, SHA),
    ]);
    const f = fake(catalogOf([item(1), item(2), item(3), item(4, { kind: "cia" }), item(5), item(6)]));
    await checkGameShelf(env, f.out);

    expect((await statusOf(1))?.status).toBe("queued");
    expect(await statusOf(2)).toMatchObject({ status: "skipped", note: "Уже в каталозі." }); // by title
    expect(await statusOf(3)).toMatchObject({ status: "skipped", note: "Уже в каталозі." }); // by Title ID
    expect((await statusOf(4))?.status).toBe("skipped");
    expect(f.dispatched).toEqual([1, 5]);
    expect((await statusOf(1))?.attempts).toBe(1);
    expect((await statusOf(6))?.attempts).toBe(0);
  });

  it("asks with the ETag and does nothing on 304", async () => {
    await checkGameShelf(env, fake(catalogOf([item(1)])).out);
    const f = fake(() => new Response(null, { status: 304 }));
    await checkGameShelf(env, f.out);
    expect(f.asked).toEqual(['/catalog "e1"']);
    expect(f.dispatched).toEqual([]); // item 1 was started an hour ago at most
  });

  it("starts an unfinished import again after an hour, and gives up after three", async () => {
    await checkGameShelf(env, fake(catalogOf([item(1)])).out);
    await env.DB.prepare("UPDATE gameshelf_items SET updated_at = '2026-01-01T00:00:00Z'").run();
    const again = fake(() => new Response(null, { status: 304 }));
    await checkGameShelf(env, again.out);
    expect(again.dispatched).toEqual([1]);

    await env.DB.prepare("UPDATE gameshelf_items SET attempts = 3, updated_at = '2026-01-01T00:00:00Z'").run();
    const last = fake(() => new Response(null, { status: 304 }));
    await checkGameShelf(env, last.out);
    expect(last.dispatched).toEqual([]);
    expect((await statusOf(1))?.status).toBe("failed");
    expect(last.messages[0]).toContain("Game Shelf #1");
  });

  it("does nothing without the key", async () => {
    (env as { GAMESHELF_KEY?: string }).GAMESHELF_KEY = undefined;
    const f = fake(catalogOf([item(1)]));
    await checkGameShelf(env, f.out);
    expect(f.asked).toEqual([]);
  });
});

describe("a new file of a known translation", () => {
  // Item 1 as an earlier import left it, its submission in the given status.
  async function known(status: string, submission: string | null, published = false) {
    await checkGameShelf(env, fake(catalogOf([item(1)])).out);
    const add = (id: string, state: string) =>
      env.DB.prepare(
        `INSERT INTO submissions (id, kind, slug, status, meta_json, variants_json, patch_size, patch_sha256, icon_size, icon_sha256, banner_size, banner_sha256, token_hash, ip_hash, source, gs_id)
         VALUES (?, 'new', 'game-1', ?, '{}', '[]', 1, '${SHA}', 1, '${SHA}', 1, '${SHA}', 't', 'gameshelf', 'gameshelf', 1)`,
      ).bind(id, state).run();
    if (published) {
      await add("a".repeat(16), "published");
      await env.DB.prepare("INSERT INTO translations (slug, title, kind, version, published) VALUES ('game-1', 'Game 1', 'patch', '1.2', 1)").run();
    }
    if (submission) await add("b".repeat(16), submission);
    await env.DB.prepare("UPDATE gameshelf_items SET status = ?, submission_id = ?, item_json = NULL, attempts = 1 WHERE gs_id = 1")
      .bind(status, submission ? "b".repeat(16) : published ? "a".repeat(16) : null).run();
  }
  const newFile = (overrides: Partial<GsFullItem> = {}) => fake(catalogOf([item(1, { revision: 900, ...overrides })], '"e2"'));

  it("queues an update of a published one, and nothing for the same revision", async () => {
    await known("submitted", null, true);
    const same = fake(catalogOf([item(1)], '"e2"'));
    await checkGameShelf(env, same.out);
    expect(same.dispatched).toEqual([]);
    expect((await statusOf(1))?.status).toBe("submitted");

    const f = newFile();
    await checkGameShelf(env, f.out);
    expect(f.dispatched).toEqual([1]);
    expect(await statusOf(1)).toMatchObject({ status: "queued", attempts: 1 });
    expect(((await (await signed("GET", "/v1/import/gs/1")).json()) as GsFullItem).revision).toBe(900);
  });

  it.each([
    ["a failed import", "failed", null, false],
    ["a first submission that failed the check", "submitted", "failed", false],
    ["an update turned down before", "submitted", "rejected", true],
  ])("tries again after %s", async (_name, status, submission, published) => {
    await known(status, submission, published);
    const f = newFile();
    await checkGameShelf(env, f.out);
    expect(f.dispatched).toEqual([1]);
  });

  it.each([
    ["skipped", null],
    ["submitted", "rejected"],
  ])("leaves alone what is %s (%s) and was never published", async (status, submission) => {
    await known(status, submission);
    const f = newFile();
    await checkGameShelf(env, f.out);
    expect(f.dispatched).toEqual([]);
    expect((await statusOf(1))?.status).toBe(status);
  });

  it("replaces the file of one still in the queue", async () => {
    await checkGameShelf(env, fake(catalogOf([item(1)])).out);
    const f = newFile();
    await checkGameShelf(env, f.out);
    expect(f.dispatched).toEqual([1]);
  });

  it("waits for the decision on the previous submission", async () => {
    await known("submitted", "review", true);
    const f = newFile();
    await checkGameShelf(env, f.out);
    expect(f.dispatched).toEqual([]);
    expect((await statusOf(1))?.status).toBe("queued");
    await env.DB.prepare("UPDATE submissions SET status = 'published' WHERE status = 'review'").run();
    const later = fake(() => new Response(null, { status: 304 }));
    await checkGameShelf(env, later.out);
    expect(later.dispatched).toEqual([1]);
  });

  it("drops the waiting file when the first submission is rejected", async () => {
    await known("submitted", "review");
    await checkGameShelf(env, newFile().out);
    await env.DB.prepare("UPDATE submissions SET status = 'rejected'").run();
    const later = fake(() => new Response(null, { status: 304 }));
    await checkGameShelf(env, later.out);
    expect(later.dispatched).toEqual([]);
    expect((await statusOf(1))?.status).toBe("submitted");
  });

  it("tells the moderator when the new file is a CIA", async () => {
    await known("submitted", null, true);
    const f = newFile({ kind: "cia" });
    await checkGameShelf(env, f.out);
    expect(f.dispatched).toEqual([]);
    expect((await statusOf(1))?.status).toBe("failed");
    expect(f.messages[0]).toContain("CIA");
  });
});

describe("a translation linked by hand", () => {
  const GAME = item(1).variants[0].tid;
  const translation = (slug: string, tid: string, kind = "patch") =>
    env.DB.batch([
      env.DB.prepare("INSERT INTO translations (slug, title, kind, version, published, authors) VALUES (?, 'Our title', ?, '1.0.2', 1, 'Ми <3')").bind(slug, kind),
      env.DB.prepare("INSERT INTO variants (slug, region, title_id, file_key, file_size, file_sha256) VALUES (?, 'EUR', ?, ?, 1, ?)").bind(slug, tid, `${slug}/patch/1.0.2/eur.zip`, SHA),
    ]);
  const link = (id: number, slug: string) =>
    env.DB.batch([
      env.DB.prepare("UPDATE gameshelf_items SET linked_slug = ?, revision = 0 WHERE gs_id = ?").bind(slug, id),
      env.DB.prepare("UPDATE gameshelf_state SET etag = NULL"),
    ]);
  const linkOf = (id: number) => env.DB.prepare("SELECT status, revision, linked_slug FROM gameshelf_items WHERE gs_id = ?").bind(id).first();

  beforeEach(async () => {
    await translation("ours", GAME);
    await checkGameShelf(env, fake(catalogOf([item(1)])).out);
    expect((await statusOf(1))?.status).toBe("skipped");
  });

  it("starts from the file that is there now, then takes the next one", async () => {
    await link(1, "ours");
    const first = fake(catalogOf([item(1, { revision: 700 })]));
    await checkGameShelf(env, first.out);
    expect(first.dispatched).toEqual([]);
    expect(await linkOf(1)).toEqual({ status: "skipped", revision: 700, linked_slug: "ours" });
    expect(first.messages).toHaveLength(1);
    expect(first.messages[0]).toContain("Game Shelf #1: Game 1 · Max Bolhar · v1.2");
    expect(first.messages[0]).toContain("Our title · Ми &lt;3 · 1.0.2");

    const same = fake(catalogOf([item(1, { revision: 700 })]));
    await checkGameShelf(env, same.out);
    expect([same.dispatched, same.messages]).toEqual([[], []]);

    const next = fake(catalogOf([item(1, { revision: 701 })]));
    await checkGameShelf(env, next.out);
    expect(next.dispatched).toEqual([1]);
    const sent = (await (await signed("GET", "/v1/import/gs/1")).json()) as { current: unknown };
    expect(sent.current).toEqual([{ tid: GAME, key: "ours/patch/1.0.2/eur.zip", sha256: SHA }]);
  });

  it("takes the link back when the games differ", async () => {
    await env.DB.prepare("UPDATE variants SET title_id = '00040000000AAA00' WHERE slug = 'ours'").run();
    await link(1, "ours");
    const f = fake(catalogOf([item(1)]));
    await checkGameShelf(env, f.out);
    expect(await linkOf(1)).toEqual({ status: "skipped", revision: 501, linked_slug: null });
    expect(f.messages[0]).toContain("ігри не збігаються");
    const later = fake(catalogOf([item(1, { revision: 900 })]));
    await checkGameShelf(env, later.out);
    expect(later.dispatched).toEqual([]);
  });

  it("is refused by the database when it could go wrong", async () => {
    await expect(link(1, "no-such")).rejects.toThrow("no such translation");
    await expect(env.DB.prepare("UPDATE gameshelf_items SET linked_slug = 'ours' WHERE gs_id = 1").run()).rejects.toThrow("revision = 0");
    await translation("app", "00040000000BBB00", "cia");
    await expect(link(1, "app")).rejects.toThrow("is a CIA");
    await env.DB.prepare("UPDATE translations SET owner_token_hash = ? WHERE slug = 'ours'").bind(SHA).run();
    await expect(link(1, "ours")).rejects.toThrow("has an owner");
    await env.DB.prepare("UPDATE translations SET owner_token_hash = NULL").run();
    await env.DB.prepare("UPDATE gameshelf_items SET status = 'submitted'").run();
    await expect(link(1, "ours")).rejects.toThrow("only a skipped item");
  });

  it("gives a translation one Game Shelf id only", async () => {
    await checkGameShelf(env, fake(catalogOf([item(1), item(2, { variants: item(1).variants })], '"e3"')).out);
    await link(1, "ours");
    await expect(link(2, "ours")).rejects.toThrow("UNIQUE");
    // or one that came from another id in the first place
    await env.DB.batch([
      env.DB.prepare("UPDATE gameshelf_items SET linked_slug = NULL, status = 'submitted' WHERE gs_id = 1"),
      env.DB.prepare(
        `INSERT INTO submissions (id, kind, slug, status, meta_json, variants_json, patch_size, patch_sha256, icon_size, icon_sha256, banner_size, banner_sha256, token_hash, ip_hash, source, gs_id)
         VALUES ('${"c".repeat(16)}', 'new', 'ours', 'published', '{}', '[]', 1, '${SHA}', 1, '${SHA}', 1, '${SHA}', 't', 'gameshelf', 'gameshelf', 1)`,
      ),
    ]);
    await expect(link(2, "ours")).rejects.toThrow("another Game Shelf id");
  });

  it("makes no submission from the same files, and waits for the next", async () => {
    await link(1, "ours");
    await checkGameShelf(env, fake(catalogOf([item(1)])).out);
    await checkGameShelf(env, fake(catalogOf([item(1, { revision: 700 })])).out);
    expect((await signed("POST", "/v1/import/gs/1/result", JSON.stringify({ unchanged: true, revision: 700 }))).status).toBe(200);
    expect(await statusOf(1)).toMatchObject({ status: "submitted", note: "Без змін: ті самі файли, що в каталозі." });
    expect(await env.DB.prepare("SELECT count(*) AS n FROM submissions").first()).toEqual({ n: 0 });
    const next = fake(catalogOf([item(1, { revision: 701 })]));
    await checkGameShelf(env, next.out);
    expect(next.dispatched).toEqual([1]);
  });
});

describe("the Action's side", () => {
  beforeEach(async () => {
    await checkGameShelf(env, fake(catalogOf([item(7)])).out);
  });

  it("refuses unsigned requests", async () => {
    const response = await handleImport(new Request(`${BASE}/v1/import/gs/7`), env, fake(catalogOf([])).out);
    expect(response!.status).toBe(401);
  });

  it("gives the item and only its own files", async () => {
    expect(((await (await signed("GET", "/v1/import/gs/7")).json()) as GsFullItem).title).toBe("Game 7");
    const key = item(7).variants[0].key;
    const file = await signed("GET", `/v1/import/gs/7/file/${key}`);
    expect(await file.text()).toBe("zip-bytes");
    expect((await signed("GET", "/v1/import/gs/7/file/999-0004000000000000")).status).toBe(404);
  });

  it("makes a submission like the website's, without Turnstile or email", async () => {
    const form = {
      revision: 507,
      meta: metaOf(item(7)),
      variants: variantsOf(item(7)),
      files: { patch: { size: 100, sha256: SHA }, icon: { size: 64, sha256: SHA }, banner: { size: 64, sha256: SHA } },
      shots: [],
      web: null,
    };
    const response = await signed("POST", "/v1/import/gs/7/submission", JSON.stringify(form));
    expect(response.status).toBe(201);
    const { id, token, slug } = (await response.json()) as { id: string; token: string; slug: string };
    expect(token).toMatch(/^uah_/);
    expect(slug).toBe("game-7");
    const row = await env.DB.prepare("SELECT status, source, gs_id, email FROM submissions WHERE id = ?").bind(id).first();
    expect(row).toEqual({ status: "reserved", source: "gameshelf", gs_id: 7, email: null });
    expect(await statusOf(7)).toMatchObject({ status: "submitted" });
    // done: the Action cannot use it again
    expect((await signed("GET", "/v1/import/gs/7")).status).toBe(409);
  });

  it("fails and tells the moderator when the form is wrong or the game is taken", async () => {
    await env.DB.prepare("INSERT INTO translations (slug, title, kind, version, published) VALUES ('game-7', 'Game 7', 'patch', '1.0', 1)").run();
    const f = fake(catalogOf([]));
    const form = { revision: 507, meta: metaOf(item(7)), variants: variantsOf(item(7)), files: { patch: { size: 100, sha256: SHA }, icon: { size: 64, sha256: SHA }, banner: { size: 64, sha256: SHA } } };
    const response = await signed("POST", "/v1/import/gs/7/submission", JSON.stringify(form), f.out);
    expect(response.status).toBe(409);
    expect((await statusOf(7))?.status).toBe("failed");
    expect(f.messages[0]).toMatch(/Не пройшла перевірку: <b>Game 7<\/b> · Game Shelf #7/);
  });

  it("records an import that failed before the form", async () => {
    const f = fake(catalogOf([]));
    expect((await signed("POST", "/v1/import/gs/7/result", JSON.stringify({ error: "Немає обкладинки.", revision: 507 }), f.out)).status).toBe(200);
    expect(await statusOf(7)).toMatchObject({ status: "failed", note: "Немає обкладинки." });
    expect(f.messages[0]).toContain("Немає обкладинки.");
  });
});

describe("turning an item into the form", () => {
  it("finds the region from the product code", () => {
    expect(regionOf("USA", "CTR-P-AT3P")).toBe("USA");
    expect(regionOf(null, "CTR-P-AT3P")).toBe("EUR");
    expect(regionOf(null, "CTR-P-AREE")).toBe("USA");
    expect(regionOf(null, "CTR-P-AREJ")).toBe("JPN");
    expect(regionOf(null, null)).toBeNull();
  });

  it("takes a game sold as one for every region (Pokémon X, CTR-P-EKJA)", () => {
    const [variant] = item(1).variants;
    const variants = variantsOf(item(1, { variants: [{ ...variant, region: null, product: "CTR-P-EKJA" }] }));
    expect(variants).toMatchObject([{ region: "ALL" }]);
    expect(checkForm({ variants }, { imported: true }).errors.filter((e) => e.field === "variants")).toEqual([]);
  });

  it("refuses a game of an unknown region", () => {
    expect(() => variantsOf(item(1, { variants: [{ ...item(1).variants[0], region: null }] }))).toThrow(/регіон/);
  });

  it("makes a version the form takes", () => {
    expect(versionOf("v1.2")).toBe("1.2");
    expect(versionOf("1.0.1")).toBe("1.0.1");
    expect(versionOf("2")).toBe("2.0");
    expect(versionOf("beta 2")).toBe("1.0");
    expect(versionOf(null)).toBe("1.0");
  });

  it("makes an update's version greater than ours", () => {
    expect(nextVersion("1.2", "1.3")).toBe("1.3");
    expect(nextVersion("1.2", "1.2.1")).toBe("1.2.1");
    expect(nextVersion("1.9", "1.10")).toBe("1.10");
    expect(nextVersion("1.2", "1.2")).toBe("1.2.1");
    expect(nextVersion("1.2.1", "1.2")).toBe("1.2.2");
    expect(nextVersion("2.0", "1.9.9")).toBe("2.0.1");
  });

  it("tells an older version from Game Shelf", () => {
    expect(olderVersion("1.0.2", "v1.0.1")).toBe("1.0.1");
    expect(olderVersion("1.0.2", "1.0.2")).toBeNull();
    expect(olderVersion("1.0.2", "1.1")).toBeNull();
    expect(olderVersion("1.0.2", "beta")).toBeNull();
    expect(olderVersion("1.0.2", null)).toBeNull();
  });

  it("compares archives by their files, not by how they are packed", () => {
    const zip = (files: Record<string, string>, level: 0 | 9 = 9) => zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, bytes(v)])) as Zippable, { level });
    const ours = zip({ "code.ips": "PATCH", "romfs/a": "aaaa" });
    expect(sameFiles(ours, zip({ "romfs/": "", "romfs/a": "aaaa", "code.ips": "PATCH" }, 0))).toBe(true);
    expect(sameFiles(ours, zip({ "code.ips": "PATCH", "romfs/a": "aaab" }))).toBe(false);
    expect(sameFiles(ours, zip({ "code.ips": "PATCH" }))).toBe(false);
    expect(sameFiles(ours, zip({ "code.ips": "PATCH", "romfs/a": "aaaa", "romfs/b": "" }))).toBe(false);
  });

  it("does not take check.txt for a change of the translation", () => {
    const zip = (files: Record<string, string>) => zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, bytes(v)])) as Zippable);
    const ours = zip({ "code.ips": "PATCH", "check.txt": "sha  romfs/a" });
    expect(sameFiles(ours, zip({ "code.ips": "PATCH" }))).toBe(true);
    expect(sameFiles(ours, zip({ "code.ips": "PATCH", "check.txt": "other" }))).toBe(true);
    expect(sameFiles(ours, zip({ "code.ips": "PATCX" }))).toBe(false);
    expect(sameFiles(ours, zip({ "code.ips": "PATCH", "romfs/check.txt": "a game's file" }))).toBe(false);
  });

  it("keeps the catalog's check.txt in an update that has none", () => {
    const zip = (files: Record<string, string>) => zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, bytes(v)])) as Zippable);
    const [a, b, c] = ["0004000000183600", "0004000000183700", "0004000000183800"];
    const patch = zip({ [`luma/titles/${a}/romfs/a`]: "new", [`luma/titles/${b}/romfs/b`]: "new", [`luma/titles/${b}/check.txt`]: "theirs" });
    const kept = keepCheckFile(patch, new Map([a, b, c].map((tid) => [tid!, zip({ "romfs/a": "old", "check.txt": "ours" })])));
    const files = Object.fromEntries(Object.entries(unzipSync(kept)).map(([k, v]) => [k, new TextDecoder().decode(v)]));
    expect(files).toEqual({
      [`luma/titles/${a}/romfs/a`]: "new",
      [`luma/titles/${a}/check.txt`]: "ours",
      [`luma/titles/${b}/romfs/b`]: "new",
      [`luma/titles/${b}/check.txt`]: "theirs", // the update's own one wins
    });
    expect(keepCheckFile(patch, new Map())).toBe(patch);
    expect(keepCheckFile(patch, new Map([[a!, zip({ "romfs/a": "old" })]]))).toBe(patch);
  });

  it("passes the website's form rules", () => {
    const { form, errors } = checkForm(
      {
        meta: metaOf(item(1, { description: "Коротко", notes: "Перекладено все: меню, діалоги, текстури." })),
        variants: variantsOf(item(1)),
        files: { patch: { size: 100, sha256: SHA }, icon: { size: 64, sha256: SHA }, banner: { size: 64, sha256: SHA } },
      },
      { imported: true },
    );
    expect(errors).toEqual([]);
    expect(form?.meta.description).toContain("Перекладено все");
    expect(form?.email).toBeNull();
  });

  it("moves the files under each root into luma/titles/<TID>/ and leaves the rest", () => {
    const a = zipSync({
      "README.txt": bytes("hi"),
      "Game/luma/titles/0004000000183600/romfs/a.bin": bytes("A"),
      "Game/luma/titles/0004000000183600/../evil": bytes("x"),
      "__MACOSX/Game/x": bytes("x"),
    } as Zippable);
    const b = zipSync({ "romfs/b.bin": bytes("B"), "code.ips": bytes("PATCHEOF"), "readme.md": bytes("no") } as Zippable);
    const it = item(1, {
      variants: [
        { key: "1-A", region: "EUR", tid: "0004000000183600", product: null, game_version: null, kind: "patch", size: 1, sha256: SHA, root: "Game/luma/titles/0004000000183600/" },
        { key: "2-B", region: "USA", tid: "0004000000183700", product: null, game_version: null, kind: "patch", size: 1, sha256: SHA, root: "" },
      ],
    });
    const out = unzipSync(repack(it, new Map([["1-A", a], ["2-B", b]])));
    expect(Object.keys(out).sort()).toEqual([
      "luma/titles/0004000000183600/romfs/a.bin",
      "luma/titles/0004000000183700/code.ips",
      "luma/titles/0004000000183700/romfs/b.bin",
    ]);
    expect(strFromU8(out["luma/titles/0004000000183700/romfs/b.bin"])).toBe("B");
  });

  it("puts the translation's screenshots first and drops captions the app cannot draw", () => {
    const shots = shotsOf(
      item(1, {
        screenshots: [
          { url: "g1", w: 400, h: 240, caption: "Гра", of_translation: false },
          { url: "t1", w: 400, h: 480, caption: "Меню ★", of_translation: true },
          { url: "big", w: 1280, h: 720, caption: null, of_translation: true },
        ],
      }),
    );
    expect(shots).toEqual([
      { url: "t1", w: 400, h: 480, caption: null },
      { url: "g1", w: 400, h: 240, caption: "Гра" },
    ]);
  });
});
