import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

const BASE = "https://hub.example";
const SHA = (c: string) => c.repeat(64);

interface Answer {
  items: { id: string; type: string; date: string; title: string; summary: string; url: string; game: { slug: string; cover: string | null }; release: { version: string; changelog_text: string | null } }[];
  count: number;
  latest: string | null;
  page: number;
  has_more: boolean;
  next: string | null;
}

const get = (path: string, init?: RequestInit) => SELF.fetch(BASE + path, init);
const updates = async (query = "") => (await (await get(`/api/v1/updates${query}`)).json()) as Answer;
const run = (sql: string, ...values: unknown[]) => env.DB.prepare(sql).bind(...values).run();

async function add(slug: string, { published = 1, version = "1.0.0" } = {}) {
  await run(
    `INSERT INTO translations (slug, title, kind, version, description, authors, published) VALUES (?, ?, 'patch', ?, 'Перекладено все', 'Side Quest', ?)`,
    slug, `Game ${slug}`, version, published,
  );
}

// Events with dates of their own, oldest first.
async function dated(...dates: string[]) {
  for (const [i, at] of dates.entries()) {
    await add(`g${i + 1}`);
    await run("UPDATE catalog_events SET at = ? WHERE slug = ?", at, `g${i + 1}`);
  }
}

beforeEach(async () => {
  await env.DB.exec("DELETE FROM submissions; DELETE FROM variants; DELETE FROM translations;");
});

describe("catalog events", () => {
  it("follow a translation filled by hand: a draft, its publishing, a new version", async () => {
    await add("mario", { published: 0 });
    expect((await updates()).items).toEqual([]);
    await run("UPDATE translations SET published = 1 WHERE slug = 'mario'");
    await run("UPDATE translations SET version = '1.1.0', changelog = 'Титри' WHERE slug = 'mario'");
    const { items } = await updates();
    expect(items.map((e) => [e.type, e.release.version])).toEqual([["update", "1.1.0"], ["new", "1.0.0"]]);
    expect(items[0].release.changelog_text).toBe("Титри");
  });

  it("are not made by other edits, nor by hiding and showing it again", async () => {
    await add("mario");
    await run("UPDATE translations SET description = 'Інший опис', banner_sha256 = ? WHERE slug = 'mario'", SHA("a"));
    await run("UPDATE translations SET version = version WHERE slug = 'mario'");
    await run("UPDATE translations SET published = 0 WHERE slug = 'mario'");
    await run("UPDATE translations SET published = 1 WHERE slug = 'mario'");
    expect((await updates()).count).toBe(1);
  });

  it("go with the translation", async () => {
    await add("mario");
    await run("DELETE FROM translations WHERE slug = 'mario'");
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM catalog_events").first()).toEqual({ n: 0 });
  });

  it("are filled from what the catalog had before the table", async () => {
    await env.DB.exec("DROP TRIGGER catalog_events_insert; DROP TRIGGER catalog_events_update; DROP TABLE catalog_events;");
    const submission = (id: string, slug: string, kind: string, status: string, version: string, at: string) =>
      run(
        `INSERT INTO submissions (id, kind, slug, status, meta_json, variants_json, patch_size, patch_sha256, icon_size, icon_sha256, banner_size, banner_sha256, token_hash, ip_hash, updated_at)
         VALUES (?, ?, ?, ?, ?, '[]', 1, ?, 1, ?, 1, ?, 'x', 'x', ?)`,
        id, kind, slug, status, JSON.stringify({ version, changelog: `зміни ${version}` }), SHA("a"), SHA("a"), SHA("a"), at,
      );
    await add("sent", { version: "1.1.0" }); // both versions came as submissions
    await submission("1".repeat(16), "sent", "new", "published", "1.0.0", "2026-12-10T10:00:00Z");
    await submission("2".repeat(16), "sent", "update", "published", "1.1.0", "2026-12-12T10:00:00Z");
    await submission("3".repeat(16), "sent", "update", "rejected", "1.2.0", "2026-12-13T10:00:00Z");
    await add("hand"); // added by hand
    await run("UPDATE translations SET released_at = '2026-11-01' WHERE slug = 'hand'");
    await add("draft", { published: 0 });

    const migration = env.TEST_MIGRATIONS.find((m) => m.name.startsWith("0022"))!;
    for (const query of migration.queries) await env.DB.prepare(query).run();

    expect((await updates()).items.map((e) => [e.game.slug, e.type, e.release.version, e.date])).toEqual([
      ["sent", "update", "1.1.0", "2026-12-12T10:00:00Z"],
      ["sent", "new", "1.0.0", "2026-12-10T10:00:00Z"],
      ["hand", "new", "1.0.0", "2026-11-01T00:00:00Z"],
    ]);
    await run("UPDATE translations SET version = '2.0.0' WHERE slug = 'hand'"); // the triggers are back
    expect((await updates()).items[0]).toMatchObject({ type: "update", release: { version: "2.0.0" } });
  });
});

describe("GET /api/v1/updates", () => {
  it("shows only what the catalog shows", async () => {
    await add("hidden");
    await run("UPDATE translations SET published = 0 WHERE slug = 'hidden'");
    await add("broken");
    await run(
      `INSERT INTO variants (slug, region, title_id, file_key, file_size, file_sha256, file_url, link_broken_at)
       VALUES ('broken', 'ALL', '0004000000183600', 'broken/cia/1.0.0/all.cia', 100, ?, 'https://example.com/a.cia', '2026-12-01T00:00:00Z')`,
      SHA("e"),
    );
    expect((await updates()).items).toEqual([]);
    await run("UPDATE variants SET link_broken_at = NULL WHERE slug = 'broken'");
    expect((await updates()).items.map((e) => e.game.slug)).toEqual(["broken"]);
  });

  it("describes an event", async () => {
    await add("mario");
    await run("UPDATE translations SET web_image_sha256 = ?, web_image_type = 'jpg' WHERE slug = 'mario'", SHA("c"));
    const { items } = await updates();
    expect(items[0]).toMatchObject({
      type: "new",
      title: "Новий переклад: Game mario (3DS)",
      summary: "Новий переклад: Game mario (3DS). Перекладено все. Від Side Quest.",
      url: `${env.SITE_URL}/t/mario`,
      game: { cover: `${env.SITE_URL}/v1/f/mario/web.jpg`, platform: { short: "3DS" } },
      translation: { by: "Side Quest", progress_text: null },
    });
    expect(items[0].id).toMatch(/^new-\d+$/);
  });

  it("takes since and until as a date, a time or Unix seconds, both exclusive", async () => {
    await dated("2026-12-01T10:00:00Z", "2026-12-02T10:00:00Z", "2026-12-03T10:00:00Z");
    const slugs = async (q: string) => (await updates(q)).items.map((e) => e.game.slug);
    expect(await slugs("?since=2026-12-02")).toEqual(["g3", "g2"]);
    expect(await slugs("?since=2026-12-02T10:00:00Z")).toEqual(["g3"]);
    expect(await slugs(`?since=${Date.parse("2026-12-02T10:00:00Z") / 1000}`)).toEqual(["g3"]);
    expect(await slugs("?since=2026-12-02T12:00:00+02:00")).toEqual(["g3"]);
    expect(await slugs("?until=2026-12-02T10:00:00Z")).toEqual(["g1"]);
    expect(await updates("?since=2026-12-20")).toMatchObject({ count: 0, latest: "2026-12-20T00:00:00Z", next: null });
  });

  it("goes through the pages by next", async () => {
    await dated("2026-12-01T10:00:00Z", "2026-12-02T10:00:00Z", "2026-12-03T10:00:00Z");
    const first = await updates("?limit=2&since=2026-11-01&type=new");
    expect(first).toMatchObject({ count: 2, page: 1, has_more: true, latest: "2026-12-03T10:00:00Z" });
    const next = new URL(first.next!);
    expect(next.origin).toBe(env.SITE_URL);
    const second = await updates(next.search);
    expect(second.items.map((e) => e.game.slug)).toEqual(["g1"]);
    expect(second).toMatchObject({ page: 2, has_more: false, next: null });
  });

  it("filters by type", async () => {
    await add("mario");
    await run("UPDATE translations SET version = '2.0.0' WHERE slug = 'mario'");
    expect((await updates("?type=new")).items.map((e) => e.type)).toEqual(["new"]);
    expect((await updates("?type=update")).items.map((e) => e.type)).toEqual(["update"]);
    expect((await updates("?type=new,update")).count).toBe(2);
  });

  it("says what is wrong with a question", async () => {
    for (const [query, code] of [["type=old", "bad_type"], ["since=yesterday", "bad_date"], ["until=2026-13-45", "bad_date"], ["limit=101", "bad_limit"], ["limit=x", "bad_limit"], ["page=0", "bad_page"]]) {
      const response = await get(`/api/v1/updates?${query}`);
      expect(response.status, query).toBe(400);
      expect(await response.json(), query).toMatchObject({ error: { code } });
    }
    expect((await get("/api/v1/games")).status).toBe(404);
    expect((await get("/api/v1/updates", { method: "POST" })).status).toBe(405);
  });

  it("answers any origin, and 304 to an unchanged ETag", async () => {
    await add("mario");
    for (const path of ["/api/v1/updates", "/feed/"]) {
      const response = await get(path);
      await response.text();
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
      const etag = response.headers.get("ETag")!;
      expect((await get(path, { headers: { "If-None-Match": etag } })).status).toBe(304);
      expect((await get(path, { headers: { "If-None-Match": `W/${etag}` } })).status).toBe(304);
      expect((await get(path, { method: "OPTIONS" })).status).toBe(204);
    }
  });
});

describe("GET /feed/", () => {
  it("is RSS with the text escaped", async () => {
    await add("mario");
    await run("UPDATE translations SET title = 'Tom & <Jerry>', description = ? WHERE slug = 'mario'", "Меню\u0001 & сюжет");
    for (const path of ["/feed/", "/feed"]) {
      const response = await get(path);
      expect(response.headers.get("Content-Type")).toContain("application/rss+xml");
      const text = await response.text();
      expect(text).toContain("<title>Новий переклад: Tom &amp; &lt;Jerry&gt; (3DS)</title>");
      expect(text).toContain("Меню &amp; сюжет");
      expect(text).toMatch(/<guid isPermaLink="false">new-\d+<\/guid>/);
      expect(text).toContain(`<link>${env.SITE_URL}/t/mario</link>`);
    }
  });

  it("names the title ID of every variant that can be installed", async () => {
    await add("mario");
    await add("bare");
    const variant = (region: string, tid: string, broken: string | null = null) =>
      run(
        `INSERT INTO variants (slug, region, title_id, file_key, file_size, file_sha256, file_url, link_broken_at) VALUES ('mario', ?, ?, ?, 100, ?, ?, ?)`,
        region, tid, `mario/cia/1.0.0/${region}.cia`, SHA("e"), `https://example.com/${region}.cia`, broken,
      );
    await variant("USA", "0004000000054000");
    await variant("EUR", "0004000000053F00");
    await variant("JPN", "0004000000054100", "2026-12-01T00:00:00Z");

    const text = await (await get("/feed/")).text();
    expect(text.match(/<hub:titleId.*?<\/hub:titleId>/g)).toEqual([
      '<hub:titleId region="EUR">0004000000053F00</hub:titleId>',
      '<hub:titleId region="USA">0004000000054000</hub:titleId>',
    ]);
    expect(text).toContain("0004000000053F00 (EUR)&lt;br&gt;0004000000054000 (USA)");
    expect(text.match(/Title ID:/g)).toHaveLength(1); // none for the one without variants

    const { items } = await updates();
    expect(items.find((e) => e.game.slug === "mario")!.game).toMatchObject({
      title_ids: [{ region: "EUR", title_id: "0004000000053F00" }, { region: "USA", title_id: "0004000000054000" }],
    });
    expect(items.find((e) => e.game.slug === "bare")!.game).toMatchObject({ title_ids: [] });
  });

  it("filters by type and stays valid when empty", async () => {
    await add("mario");
    const text = await (await get("/feed/?type=update")).text();
    expect(text).not.toContain("<item>");
    expect(text).toContain("</channel>");
  });
});

it("every page tells readers where the feed is", async () => {
  expect(await (await get("/install")).text()).toContain('type="application/rss+xml"');
});
