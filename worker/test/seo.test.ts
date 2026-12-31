import { createExecutionContext, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { isPage } from "../src/seo";
// @ts-expect-error: Vite's ?raw import, which has no types here
import wranglerConfig from "../wrangler.jsonc?raw";

const ORIGIN = "https://hub.example";
const SITE = env.SITE_URL; // the address search engines are given, whatever address the request came to
const SHA = (c: string) => c.repeat(64);

async function seed() {
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO translations (slug, title, kind, version, description, authors, text_pct, banner_sha256, web_image_sha256, web_image_type, updated_at, published)
       VALUES ('kirby', 'Kirby <Planet> Robobot', 'patch', '1.2.0', 'Перекладено «все» & навіть меню.', 'Side Quest', 100, ?, ?, 'jpg', '2026-11-05T10:00:00Z', 1)`,
    ).bind(SHA("b"), SHA("c")),
    env.DB.prepare(
      `INSERT INTO variants (slug, region, title_id, file_key, file_size, file_sha256)
       VALUES ('kirby', 'EUR', '0004000000183600', 'kirby/patch/1.2.0/eur.zip', 100, ?)`,
    ).bind(SHA("e")),
    env.DB.prepare(
      `INSERT INTO translations (slug, title, kind, version, published) VALUES ('hidden', 'Hidden Game', 'patch', '1.0.0', 0)`,
    ),
  ]);
}

function jsonLd(html: string) {
  return JSON.parse(/<script type="application\/ld\+json">(.*?)<\/script>/s.exec(html)![1]);
}

describe("website pages for search engines", () => {
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM screenshots; DELETE FROM variants; DELETE FROM translations; DELETE FROM events;");
    await seed();
  });

  it("moves the old /3ds addresses to the same pages at the root", async () => {
    const moves: [string, string][] = [
      ["/3ds", "/"],
      ["/3ds/", "/"],
      ["/3ds/t/kirby", "/t/kirby"],
      ["/3ds/install", "/install"],
      ["/3ds/upload?update=kirby", "/upload?update=kirby"],
      ["/3ds/submission/0123456789abcdef?t=secret", "/submission/0123456789abcdef?t=secret"],
    ];
    for (const [from, to] of moves) {
      const response = await SELF.fetch(`${ORIGIN}${from}`, { redirect: "manual" });
      expect(response.status, from).toBe(301);
      expect(response.headers.get("Location"), from).toBe(`${ORIGIN}${to}`);
    }
  });

  it("sends pages, and nothing else, from the workers.dev address to the site's own", async () => {
    const OLD = "https://3ds-ua-hub.example.workers.dev";
    const get = (url: string, status: string) =>
      worker.fetch(new Request<unknown, IncomingRequestCfProperties>(url), { ...env, MOVED_STATUS: status } as unknown as Env, createExecutionContext());

    for (const [from, to] of [["/", "/"], ["/t/kirby", "/t/kirby"], ["/3ds/t/kirby/", "/t/kirby"], ["/upload?update=kirby", "/upload?update=kirby"]]) {
      for (const status of ["301", "302"]) {
        const response = await get(OLD + from, status);
        expect(response.status, from).toBe(Number(status));
        expect(response.headers.get("Location"), from).toBe(SITE + to);
      }
      expect((await get(SITE + to, "301")).status, to).toBe(200); // no loop
    }
    expect((await get(`${OLD}/t/kirby`, "")).status).toBe(200); // switched off
    // the cookie with a visitor's submissions belongs to the address they were made at
    for (const path of ["/my", "/submission/0123456789abcdef?t=secret"]) expect((await get(OLD + path, "301")).status, path).toBe(200);
    // the app, FBI, MCP, readers, bots and partners
    for (const path of ["/v1/health", "/v1/catalog", "/v1/upload/status", "/feed/", "/api/v1/updates", "/robots.txt", "/sitemap.xml"]) {
      for (const origin of [OLD, OLD.replace("https:", "http:"), SITE]) expect((await get(origin + path, "301")).status, origin + path).toBe(200);
    }
    expect((await get(`${OLD}/v1/partner/catalog`, "301")).status).toBe(401);
  });

  it("drops a trailing slash", async () => {
    const response = await SELF.fetch(`${ORIGIN}/t/kirby/`, { redirect: "manual" });
    expect(response.status).toBe(301);
    expect(response.headers.get("Location")).toBe(`${ORIGIN}/t/kirby`);
  });

  // Without its own rule an address with a slash never reaches the Worker: the static files answer
  // it with the bare SPA, 200 and no canonical.
  it("has the Worker answer every page with a trailing slash too", () => {
    const rules = /"run_worker_first": \[(.*?)\]/s.exec(wranglerConfig)![1].match(/"[^"]+"/g)!.map((rule) => rule.slice(1, -1));
    const pages = rules.filter((rule) => isPage(rule) && !rule.endsWith("*") && !rule.endsWith("/"));
    expect(pages).toContain("/install");
    for (const page of pages) expect(rules.includes(`${page}/`) || rules.includes(`${page}/*`), page).toBe(true);
  });

  it("gives the catalog its title and a link to every published translation", async () => {
    const response = await SELF.fetch(`${ORIGIN}/`);
    expect(response.status).toBe(200);
    const html = await response.text();

    expect(html).toContain("<title>Українізатори ігор для Nintendo 3DS — українські переклади | 3DS UA Hub</title>");
    expect(html).toContain(`<link rel="canonical" href="${SITE}/">`);
    expect(html).toContain('href="/t/kirby">Kirby &lt;Planet&gt; Robobot</a>');
    expect(html).not.toContain("Hidden Game");
    expect(html).toContain("1 переклад.");
    expect(html).not.toContain("noindex");
    expect(html).toMatch(/<script type="module"[^>]+src="\/assets\//); // still the SPA
  });

  it("describes a translation, escaping what its author wrote", async () => {
    const html = await (await SELF.fetch(`${ORIGIN}/t/kirby`)).text();

    expect(html).toContain("<title>Kirby &lt;Planet&gt; Robobot українською — переклад для 3DS</title>");
    expect(html).toContain('content="Український переклад Kirby &lt;Planet&gt; Robobot для Nintendo 3DS. Перекладено «все» &amp; навіть меню."');
    expect(html).toContain(`<meta property="og:image" content="${SITE}/v1/f/kirby/web.jpg">`);
    expect(html).toContain("<h1>Kirby &lt;Planet&gt; Robobot — український переклад</h1>");
    expect(html).toContain("регіони: EUR");
  });

  it("links a translation to the others and names it in structured data", async () => {
    await env.DB.exec("INSERT INTO translations (slug, title, kind, version, published) VALUES ('zelda', 'Zelda', 'patch', '1.0.0', 1)");
    const html = await (await SELF.fetch(`${ORIGIN}/t/kirby`)).text();

    expect(html).toContain('<li><a href="/t/zelda">Zelda</a></li>');
    expect(html).not.toContain('<li><a href="/t/kirby">');
    expect(html).not.toContain("Hidden Game");
    const [work, crumbs] = jsonLd(html)["@graph"];
    expect(work).toMatchObject({ "@type": "CreativeWork", url: `${SITE}/t/kirby`, about: { name: "Kirby <Planet> Robobot" } });
    expect(crumbs.itemListElement).toHaveLength(2);
  });

  it("gives the front page the site's name with its address, and a picture for link previews", async () => {
    const html = await (await SELF.fetch(`${ORIGIN}/`)).text();

    expect(jsonLd(html)).toMatchObject({ "@type": "WebSite", name: "3DS UA Hub", url: `${SITE}/` });
    expect(html).toContain(`<meta property="og:image" content="${SITE}/og.jpg">`);
  });

  it("answers 404 with noindex for an unknown or unpublished translation", async () => {
    for (const path of ["/t/hidden", "/t/nope", "/submission/nope"]) {
      const response = await SELF.fetch(`${ORIGIN}${path}`);
      expect(response.status, path).toBe(404);
      expect(await response.text()).toContain('<meta name="robots" content="noindex">');
    }
  });

  it("serves the feedback form as a page", async () => {
    const response = await SELF.fetch(`${ORIGIN}/feedback?k=translation&t=kirby`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("<title>Повідомити про проблему — 3DS UA Hub</title>");
    expect(html).toContain(`<link rel="canonical" href="${SITE}/feedback">`);
  });

  it("gives the pages of instructions their whole text, without the email address", async () => {
    for (const [path, text] of [["/install", "Scan QR Code"], ["/translators", "ukrainian-3ds-game-translation"], ["/mcp", "submission_status"], ["/api-docs", "Як отримати токен"]]) {
      const html = await (await SELF.fetch(`${ORIGIN}${path}`)).text();
      expect(html, path).toContain(text);
      expect(html.match(/<h1/g), path).toHaveLength(1);
      expect(html, path).not.toContain("mailto:");
    }
  });

  it("lists every game in the article, escaped, without the system's translation", async () => {
    await env.DB.exec("INSERT INTO translations (slug, title, kind, version, pinned, published) VALUES ('3ds-ua', 'Українізатор', 'cia', '1.0.0', 1, 1)");
    const html = await (await SELF.fetch(`${ORIGIN}/games-in-ukrainian`)).text();

    expect(html).toContain("<title>Українізатори для Nintendo 3DS: список ігор українською і як встановити</title>");
    expect(html).toContain('<td><a href="/t/kirby">Kirby &lt;Planet&gt; Robobot</a><div class="small muted">Side Quest</div></td><td>100%</td><td>EUR</td>');
    expect(html).toContain("Зараз у каталозі 1 переклад.");
    expect(html).not.toContain('<td><a href="/t/3ds-ua">');
    expect(html).not.toContain("Hidden Game");
    expect(html).not.toContain("{{games}}");
    expect(html).toContain("Чи працює переклад з картриджем?");
    expect(jsonLd(html)["@graph"][0]).toMatchObject({ "@type": "Article", url: `${SITE}/games-in-ukrainian` });
  });

  it("keeps personal pages out of the index", async () => {
    const html = await (await SELF.fetch(`${ORIGIN}/my`)).text();
    expect(html).toContain('<meta name="robots" content="noindex">');
  });

  it("lists the pages in sitemap.xml and points robots.txt at it", async () => {
    const sitemap = await (await SELF.fetch(`${ORIGIN}/sitemap.xml`)).text();
    expect(sitemap).toContain(`<loc>${SITE}/</loc><lastmod>2026-11-05</lastmod>`);
    expect(sitemap).toContain(`<loc>${SITE}/t/kirby</loc><lastmod>2026-11-05</lastmod>`);
    expect(sitemap).toContain(`<loc>${SITE}/install</loc>`);
    expect(sitemap).toContain(`<loc>${SITE}/games-in-ukrainian</loc><lastmod>2026-11-05</lastmod>`);
    expect(sitemap).toContain(`<loc>${SITE}/support</loc>`);
    expect(sitemap).toContain(`<loc>${SITE}/mcp</loc>`);
    expect(sitemap).toContain(`<loc>${SITE}/api-docs</loc>`);
    expect(sitemap).toContain(`<loc>${SITE}/feedback</loc>`);
    expect(sitemap).not.toContain("hidden");

    const robots = await (await SELF.fetch(`${ORIGIN}/robots.txt`)).text();
    expect(robots).toContain(`Sitemap: ${SITE}/sitemap.xml`);
    expect(robots).toContain("Disallow: /my");
  });

  // Googlebot runs the SPA, which replaces the HTML served here with what it loads from the API:
  // a request robots.txt forbids leaves an error message in place of the page.
  it("lets crawlers load the data the pages are drawn from", async () => {
    const lines = (await (await SELF.fetch(`${ORIGIN}/robots.txt`)).text()).split("\n");
    for (const path of ["/v1/catalog", "/v1/f/", "/v1/upload/status", "/v1/feedback"]) {
      expect(lines, path).toContain(`Allow: ${path}`);
    }
    expect(lines).toContain("Disallow: /v1/");
  });

  it("names the https address as canonical on a page asked for over plain http", async () => {
    const html = await (await SELF.fetch("http://hub.example/t/kirby")).text();
    expect(html).toContain(`<link rel="canonical" href="${SITE}/t/kirby">`);
    expect(SITE).toMatch(/^https:/);
  });
});
