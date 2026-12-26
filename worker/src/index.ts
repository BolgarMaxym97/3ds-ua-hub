import { cachedCatalog } from "./catalog";
import { serveLatestCia } from "./download";
import { MAX_BODY, parseEvent, type StatsEvent } from "./event";
import { fallbackTarget, serveFallback } from "./fallback";
import { handleFeed } from "./feed";
import { handleFeedback, sweepFeedbackSends } from "./feedback";
import { serveCatalogFile } from "./files";
import { checkGameShelf, handleImport } from "./gameshelf";
import { outbound } from "./outbound";
import { handlePartner, sweepPartnerUsage } from "./partner";
import { announceChanges } from "./indexnow";
import { isPage, robots, servePage, sitemap } from "./seo";
import { handleOwners } from "./owner";
import { handleSubmissions, sweep } from "./submissions";
import { handleTelegram } from "./telegram";
import { checkLinks } from "./links";

// GET      /v1/catalog  - published translations, signed (X-Signature) - catalog.ts
// GET|HEAD /v1/f/<key>  - a file from R2 (or a CIA from its author's server), with Range - files.ts
// GET|HEAD /v1/fallback/<slug>/<TID> - a patch's game from the server its link names - fallback.ts
// POST     /v1/event    - one stats report from the app; 204, the app does not read the answer
// GET      /v1/partner/catalog, GET|HEAD /v1/partner/f/<key> - the same for other websites, by token - partner.ts
// GET      /v1/health   - "ok", for checking a console can reach the Worker at all
// /v1/upload/status, /v1/submissions/* - translations people upload through the website - submissions.ts
// POST /v1/owners/code, /v1/owners/verify - the owner's email confirms an update - owner.ts
// GET|POST /v1/feedback - the feedback form: to the moderator's Telegram and the translation's owner - feedback.ts
// POST /v1/tg/webhook, GET /v1/mod/<id>/<file> - moderation in Telegram - telegram.ts
// /v1/import/gs/* - the GitHub Action importing a Game Shelf translation, signed - gameshelf.ts
// GET|HEAD /feed/ (RSS), /api/v1/updates (JSON) - new translations and versions, for readers and bots - feed.ts
// GET|HEAD /dl/3ds-ua-hub.cia - 302 to the app's CIA in the latest GitHub release - download.ts
// GET|HEAD /, /t/*, /install, ... - the website's index.html with each page's title, description and text
//          for search engines and link previews (old /3ds/* addresses: 301 to them); GET /robots.txt, /sitemap.xml - seo.ts
// anything else: the website's files (wrangler.jsonc "assets"), which never reach this code
export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/v1/health") return only(request, ["GET"]) ?? new Response("ok");
    if (pathname === "/v1/catalog") return only(request, ["GET"]) ?? catalog(request, env);
    if (pathname.startsWith("/v1/f/")) {
      return only(request, ["GET", "HEAD"]) ?? serveCatalogFile(request, env, decodeURIComponent(pathname.slice(6)));
    }
    const fallback = fallbackTarget(pathname);
    if (fallback) {
      return only(request, ["GET", "HEAD"]) ?? serveFallback(request, env.DB, fallback.slug, fallback.tid);
    }
    if (pathname === "/v1/event") return only(request, ["POST"]) ?? event(request, env);
    if (pathname.startsWith("/v1/partner/")) {
      const response = await handlePartner(request, env);
      if (response) return response;
    }
    if (pathname === "/v1/upload/status" || pathname.startsWith("/v1/submissions")) {
      const response = await handleSubmissions(request, env, ctx, outbound(env));
      if (response) return response;
    }
    if (pathname.startsWith("/v1/owners/")) {
      const response = await handleOwners(request, env, outbound(env));
      if (response) return response;
    }
    if (pathname === "/v1/feedback") {
      const response = await handleFeedback(request, env, outbound(env));
      if (response) return response;
    }
    if (pathname.startsWith("/v1/import/")) {
      const response = await handleImport(request, env, outbound(env));
      if (response) return response;
    }
    if (pathname.startsWith("/v1/tg/") || pathname.startsWith("/v1/mod/")) {
      const response = await handleTelegram(request, env, outbound(env));
      if (response) return response;
    }
    if (pathname === "/feed" || pathname === "/feed/" || pathname.startsWith("/api/")) {
      const response = await handleFeed(request, env);
      if (response) return response;
    }
    if (pathname === "/dl/3ds-ua-hub.cia") return only(request, ["GET", "HEAD"]) ?? serveLatestCia();
    if (pathname === "/robots.txt") return only(request, ["GET", "HEAD"]) ?? robots(request, env);
    if (pathname === "/sitemap.xml") return only(request, ["GET", "HEAD"]) ?? sitemap(request, env);
    if (isPage(pathname)) return only(request, ["GET", "HEAD"]) ?? servePage(request, env);
    return new Response(null, { status: 404 });
  },

  // Hourly (wrangler.jsonc "triggers"): drops submissions whose time ran out, measures R2,
  // forgets partners' usage older than 90 days, imports new translations from Game Shelf, tries
  // the CIA links not tried for a day, forgets the feedback letters' counts of days gone by, tells Bing what changed.
  async scheduled(_controller, env): Promise<void> {
    await sweep(env, outbound(env));
    await sweepFeedbackSends(env.DB);
    await sweepPartnerUsage(env.DB);
    await checkGameShelf(env, outbound(env));
    await checkLinks(env, outbound(env));
    await announceChanges(env);
  },
} satisfies ExportedHandler<Env>;

function only(request: Request, methods: string[]): Response | null {
  if (methods.includes(request.method)) return null;
  return new Response(null, { status: 405, headers: { Allow: methods.join(", ") } });
}

async function catalog(request: Request, env: Env): Promise<Response> {
  const { body, etag, signature } = await cachedCatalog(env);
  if (request.headers.get("If-None-Match") === etag) return new Response(null, { status: 304, headers: { ETag: etag } });

  return new Response(body, {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "X-Signature": signature,
      ETag: etag,
      // A row edited by hand reaches consoles within CATALOG_CACHE_SECONDS; nothing in between keeps it longer.
      "Cache-Control": "no-cache",
    },
  });
}

async function event(request: Request, env: Env): Promise<Response> {
  const declared = Number(request.headers.get("Content-Length") ?? 0);
  if (declared > MAX_BODY) return new Response(null, { status: 413 });
  const body = await request.text();
  if (body.length > MAX_BODY) return new Response(null, { status: 413 });

  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return new Response("bad json", { status: 400 });
  }
  const parsed = parseEvent(raw);
  if (!parsed.ok) return new Response(parsed.error, { status: 400 });

  await insert(env.DB, parsed.event);
  return new Response(null, { status: 204 });
}

const COLUMNS = [
  "install_id", "event", "app_version", "model", "system_version", "luma_version", "region", "slug",
  "translation_version", "variant_region", "title_id", "kind", "manual", "risky", "duration_ms",
  "error_stage", "error_code", "error_detail", "log",
] as const satisfies readonly (keyof StatsEvent)[];

const INSERT = `INSERT INTO events (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map(() => "?").join(", ")})`;

async function insert(db: D1Database, event: StatsEvent): Promise<void> {
  await db.prepare(INSERT).bind(...COLUMNS.map((column) => event[column])).run();
}
