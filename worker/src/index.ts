import { buildCatalog, sha256, sign } from "./catalog";
import { serveLatestCia } from "./download";
import { MAX_BODY, parseEvent, type StatsEvent } from "./event";
import { fallbackTarget, serveFallback } from "./fallback";
import { serveFile } from "./files";
import { outbound } from "./outbound";
import { handleSubmissions, sweep } from "./submissions";
import { handleTelegram } from "./telegram";

// GET      /v1/catalog  - published translations, signed (X-Signature) - catalog.ts
// GET|HEAD /v1/f/<key>  - a file from R2, with Range - files.ts
// GET|HEAD /v1/fallback/<slug>/<TID> - a patch's game from the server its link names - fallback.ts
// POST     /v1/event    - one stats report from the app; 204, the app does not read the answer
// GET      /v1/health   - "ok", for checking a console can reach the Worker at all
// /v1/upload/status, /v1/submissions/* - translations people upload through the website - submissions.ts
// POST /v1/tg/webhook, GET /v1/mod/<id>/<file> - moderation in Telegram - telegram.ts
// GET|HEAD /dl/3ds-ua-hub.cia - 302 to the app's CIA in the latest GitHub release - download.ts
// anything else: the website (wrangler.jsonc "assets"), which never reaches this code
export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/v1/health") return only(request, ["GET"]) ?? new Response("ok");
    if (pathname === "/v1/catalog") return only(request, ["GET"]) ?? catalog(request, env);
    if (pathname.startsWith("/v1/f/")) {
      return only(request, ["GET", "HEAD"]) ?? serveFile(request, env.FILES, decodeURIComponent(pathname.slice(6)));
    }
    const fallback = fallbackTarget(pathname);
    if (fallback) {
      return only(request, ["GET", "HEAD"]) ?? serveFallback(request, env.DB, fallback.slug, fallback.tid);
    }
    if (pathname === "/v1/event") return only(request, ["POST"]) ?? event(request, env);
    if (pathname === "/v1/upload/status" || pathname.startsWith("/v1/submissions")) {
      const response = await handleSubmissions(request, env, ctx, outbound(env));
      if (response) return response;
    }
    if (pathname.startsWith("/v1/tg/") || pathname.startsWith("/v1/mod/")) {
      const response = await handleTelegram(request, env, outbound(env));
      if (response) return response;
    }
    if (pathname === "/dl/3ds-ua-hub.cia") return only(request, ["GET", "HEAD"]) ?? serveLatestCia();
    return new Response(null, { status: 404 });
  },

  // Hourly (wrangler.jsonc "triggers"): drops submissions whose time ran out, measures R2.
  async scheduled(_controller, env): Promise<void> {
    await sweep(env, outbound(env));
  },
} satisfies ExportedHandler<Env>;

function only(request: Request, methods: string[]): Response | null {
  if (methods.includes(request.method)) return null;
  return new Response(null, { status: 405, headers: { Allow: methods.join(", ") } });
}

// The built catalog, kept for CATALOG_CACHE_SECONDS in this isolate. The website asks for it on
// every visit, and each build reads every row of `events` for the install counts: without this the
// site alone would eat D1's free daily reads. The Cache API would be the usual place, but on a
// workers.dev address it stores nothing.
let cached: { body: string; etag: string; signature: string; at: number } | null = null;

async function catalog(request: Request, env: Env): Promise<Response> {
  const ttl = Number(env.CATALOG_CACHE_SECONDS ?? 0) * 1000;
  if (cached === null || Date.now() - cached.at >= ttl) {
    const body = await buildCatalog(env.DB);
    cached = { body, etag: `"${await sha256(body)}"`, signature: await sign(body, env.SIGNING_KEY), at: Date.now() };
  }
  const { body, etag, signature } = cached;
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
