import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

const ORIGIN = "https://hub.example";
const SHA = (c: string) => c.repeat(64);
const TOKEN = "uahp_test-token-aaaaaaaaaaaaaaaaaaaaaaaa";
const OFF_TOKEN = "uahp_test-token-bbbbbbbbbbbbbbbbbbbbbbbb";
const ZIP = "kirby/patch/1.2.0/eur.zip";

async function sha256hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function get(path: string, token: string | null = TOKEN, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return SELF.fetch(`${ORIGIN}${path}`, { ...init, headers });
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

async function usage(partnerId: number): Promise<{ catalog: number; downloads: number } | null> {
  return env.DB.prepare("SELECT catalog, downloads FROM partner_usage WHERE partner_id = ? AND day = ?")
    .bind(partnerId, today()).first();
}

describe("partner API", () => {
  beforeEach(async () => {
    await env.DB.exec(
      "DELETE FROM screenshots; DELETE FROM variants; DELETE FROM translations; DELETE FROM partners; DELETE FROM partner_usage;",
    );
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO translations (slug, title, kind, version, authors, pinned, min_app, icon_sha256, updated_at, published)
         VALUES ('kirby', 'Kirby Planet Robobot', 'patch', '1.2.0', 'Side Quest', 1, '0.2.0', ?, '2026-11-05T10:00:00Z', 1)`,
      ).bind(SHA("a")),
      env.DB.prepare(
        `INSERT INTO variants (slug, region, title_id, game_version, game_version_name, file_key, file_size, file_sha256, qr_url)
         VALUES ('kirby', 'EUR', '0004000000183600', 7280, '1.4', ?, 10, ?, 'https://example.com/game')`,
      ).bind(ZIP, SHA("e")),
      env.DB.prepare(`INSERT INTO translations (slug, title, kind, version, published) VALUES ('hidden', 'Hidden', 'patch', '1.0.0', 0)`),
      env.DB.prepare("INSERT INTO partners (id, name, token_hash, daily_downloads, daily_catalog) VALUES (1, 'Site', ?, 2, 2)")
        .bind(await sha256hex(TOKEN)),
      env.DB.prepare("INSERT INTO partners (id, name, token_hash, disabled) VALUES (2, 'Off', ?, 1)").bind(await sha256hex(OFF_TOKEN)),
    ]);
    await env.FILES.put(ZIP, "0123456789");
  });

  it("wants a known, enabled token", async () => {
    expect((await get("/v1/partner/catalog", null)).status).toBe(401);
    const bad = await get("/v1/partner/catalog", "uahp_unknown-token-cccccccccccccccc");
    expect(bad.status).toBe(401);
    expect(await bad.json()).toMatchObject({ error: "BAD_TOKEN" });
    expect((await get("/v1/partner/catalog", OFF_TOKEN)).status).toBe(403);
  });

  it("gives the catalog in its own format with absolute links", async () => {
    const response = await get("/v1/partner/catalog");
    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
    const body = (await response.json()) as { v: number; updated: string; items: Record<string, unknown>[] };

    expect(body.v).toBe(1);
    expect(body.updated).toBe("2026-11-05T10:00:00Z");
    expect(body.items.map((t) => t.slug)).toEqual(["kirby"]);
    const kirby = body.items[0];
    expect(kirby).toMatchObject({
      title: "Kirby Planet Robobot",
      authors: "Side Quest",
      page: `${ORIGIN}/t/kirby`,
      icon: { url: `${ORIGIN}/v1/partner/f/kirby/icon.png`, sha256: SHA("a") },
      banner: null,
      variants: [{ region: "EUR", tid: "0004000000183600", game_version: 7280, game_version_name: "1.4", url: `${ORIGIN}/v1/partner/f/${ZIP}`, size: 10, sha256: SHA("e") }],
    });
    for (const internal of ["pinned", "min_app", "third_party"]) expect(kirby).not.toHaveProperty(internal);
    expect((kirby.variants as Record<string, unknown>[])[0]).not.toHaveProperty("qr");
  });

  it("does not count an unchanged catalog", async () => {
    const etag = (await get("/v1/partner/catalog")).headers.get("ETag")!;
    const again = await get("/v1/partner/catalog", TOKEN, { headers: { "If-None-Match": etag } });
    expect(again.status).toBe(304);
    expect(await usage(1)).toEqual({ catalog: 1, downloads: 0 });
  });

  it("stops the catalog at the token's daily limit", async () => {
    expect((await get("/v1/partner/catalog")).status).toBe(200);
    expect((await get("/v1/partner/catalog")).status).toBe(200);
    const third = await get("/v1/partner/catalog");
    expect(third.status).toBe(429);
    expect(await third.json()).toMatchObject({ error: "DAILY_LIMIT" });
    expect(Number(third.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await usage(1)).toEqual({ catalog: 2, downloads: 0 }); // the refused one wrote nothing
  });

  it("serves a file, with Range, and counts each GET but not HEAD", async () => {
    const whole = await get(`/v1/partner/f/${ZIP}`);
    expect(whole.status).toBe(200);
    expect(await whole.text()).toBe("0123456789");

    expect((await get(`/v1/partner/f/${ZIP}`, TOKEN, { method: "HEAD" })).status).toBe(200);

    const part = await get(`/v1/partner/f/${ZIP}`, TOKEN, { headers: { Range: "bytes=5-" } });
    expect(part.status).toBe(206);
    expect(await part.text()).toBe("56789");

    expect(await usage(1)).toEqual({ catalog: 0, downloads: 2 });
    expect(await usage(0)).toEqual({ catalog: 0, downloads: 2 });

    const over = await get(`/v1/partner/f/${ZIP}`);
    expect(over.status).toBe(429);
    expect(await over.json()).toMatchObject({ error: "DAILY_LIMIT" });
  });

  it("does not count pictures against the day", async () => {
    await env.FILES.put("kirby/icon.png", "png");
    for (let i = 0; i < 3; i++) expect((await get("/v1/partner/f/kirby/icon.png")).status).toBe(200);
    expect(await usage(1)).toBeNull();
  });

  it("stops every partner at the shared daily limit", async () => {
    await env.DB.prepare("INSERT INTO partner_usage (partner_id, day, downloads) VALUES (0, ?, ?)")
      .bind(today(), Number(env.PARTNER_DAILY_DOWNLOADS)).run();
    const response = await get(`/v1/partner/f/${ZIP}`);
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ error: "GLOBAL_LIMIT" });
  });

  it("leaves out a translation its author keeps from partners, and its files", async () => {
    await env.DB.prepare("UPDATE translations SET partners_allowed = 0 WHERE slug = 'kirby'").run();
    await env.FILES.put("kirby/icon.png", "png");
    const body = (await (await get("/v1/partner/catalog")).json()) as { items: unknown[] };
    expect(body.items).toEqual([]);
    expect((await get(`/v1/partner/f/${ZIP}`)).status).toBe(404);
    expect((await get("/v1/partner/f/kirby/icon.png")).status).toBe(404);
    expect(await usage(1)).toEqual({ catalog: 1, downloads: 0 }); // a refused file counts nothing
    // the app and the website still have it
    expect(await (await SELF.fetch(`${ORIGIN}/v1/catalog`)).text()).toContain('"partners":false');
  });

  it("serves only the keys /v1/f/ serves", async () => {
    expect((await get("/v1/partner/f/incoming/abc/patch.zip")).status).toBe(404);
    expect((await get("/v1/partner/f/kirby/../secret")).status).toBe(404);
    expect((await get("/v1/partner/nothing")).status).toBe(404);
    expect((await get("/v1/partner/catalog", TOKEN, { method: "POST" })).status).toBe(405);
  });
});
