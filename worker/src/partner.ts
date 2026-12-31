// /v1/partner/* - the catalog and its files for other websites, behind a token the owner hands out
// (docs/PARTNER_API.md). /v1/catalog and /v1/f/ stay open for the app; this route adds a format of
// its own that does not follow the app's, and per-partner limits that keep the free tier ours:
//   GET      /v1/partner/catalog   - every published translation, absolute links, ETag
//   GET|HEAD /v1/partner/f/<key>   - one file, as /v1/f/ serves it; only archives count per day
// No CORS headers on purpose: the token belongs on the partner's server, not in a browser.

import { cachedCatalog } from "./catalog";
import { isFileKey, serveCatalogFile } from "./files";
import { fail, notAllowed, sha256hex } from "./submissions";

export const PARTNER_FORMAT = 1;

interface Partner {
  id: number;
  name: string;
  daily_downloads: number;
  daily_catalog: number;
  disabled: number;
}

export async function handlePartner(request: Request, env: Env): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  const isCatalog = pathname === "/v1/partner/catalog";
  const fileKey = pathname.startsWith("/v1/partner/f/") ? decodeURIComponent(pathname.slice(14)) : null;
  if (!isCatalog && fileKey === null) return null;

  const methods = isCatalog ? ["GET"] : ["GET", "HEAD"];
  if (!methods.includes(request.method)) return notAllowed(methods);

  const auth = await authenticate(request, env);
  if (auth instanceof Response) return auth;

  if (isCatalog) return catalog(request, env, auth);
  if (!isFileKey(fileKey!)) return new Response(null, { status: 404 });
  // A translation whose author keeps it from partners: its files are not theirs either, even by a
  // link they saved before.
  const { slugs } = await partnerView(env, new URL(request.url).origin);
  if (!slugs.has(fileKey!.split("/")[0])) return new Response(null, { status: 404 });
  // Pictures do not count against the day: a partner keeps them and fetches one again only when
  // its sha256 changes, and the first sync alone has a few hundred. PARTNER_LIMIT still applies.
  if (request.method === "GET" && !isPicture(fileKey!)) {
    const denied = await count(env, auth, "downloads", auth.daily_downloads);
    if (denied) return denied;
  }
  return serveCatalogFile(request, env, fileKey!);
}

// ---- token ----

// Partners by token hash, for CATALOG_CACHE_SECONDS: a disabled token stops working within that time.
const partners = new Map<string, { partner: Partner | null; at: number }>();

async function authenticate(request: Request, env: Env): Promise<Partner | Response> {
  const match = /^Bearer (uahp_[A-Za-z0-9_-]{20,64})$/.exec(request.headers.get("Authorization") ?? "");
  if (!match) {
    if (!(await allowed(env.API_LIMIT, ip(request)))) return limited("RATE_LIMIT", "Забагато запитів. Зачекайте хвилину.", 60);
    return fail(401, "NO_TOKEN", "Потрібен заголовок Authorization: Bearer <токен>.");
  }
  const hash = await sha256hex(match[1]);
  const ttl = Number(env.CATALOG_CACHE_SECONDS ?? 0) * 1000;
  let entry = partners.get(hash);
  if (!entry || Date.now() - entry.at >= ttl) {
    const partner = await env.DB.prepare(
      "SELECT id, name, daily_downloads, daily_catalog, disabled FROM partners WHERE token_hash = ?",
    ).bind(hash).first<Partner>();
    entry = { partner, at: Date.now() };
    partners.set(hash, entry);
  }
  const partner = entry.partner;

  if (!partner) {
    // Guessing tokens costs a D1 read each; per IP, like the rest of the open API.
    if (!(await allowed(env.API_LIMIT, ip(request)))) return limited("RATE_LIMIT", "Забагато запитів. Зачекайте хвилину.", 60);
    return fail(401, "BAD_TOKEN", "Невідомий токен.");
  }
  if (partner.disabled === 1) return fail(403, "DISABLED", "Доступ за цим токеном вимкнено.");
  if (!(await allowed(env.PARTNER_LIMIT, `p${partner.id}`))) return limited("RATE_LIMIT", "Забагато запитів. Зачекайте хвилину.", 60);
  return partner;
}

// ---- daily limits ----

// One conditional UPSERT: it adds 1 only while the day's count is under the limit, so a request
// past the limit writes nothing to D1 and gets no row back.
async function bump(db: D1Database, partnerId: number, column: "catalog" | "downloads", limit: number): Promise<boolean> {
  if (limit <= 0) return false;
  const row = await db.prepare(
    `INSERT INTO partner_usage (partner_id, day, ${column}) VALUES (?, ?, 1)
     ON CONFLICT (partner_id, day) DO UPDATE SET ${column} = partner_usage.${column} + 1
       WHERE partner_usage.${column} < ?
     RETURNING ${column} AS n`,
  ).bind(partnerId, utcDay(), limit).first<{ n: number }>();
  return row !== null;
}

async function count(env: Env, partner: Partner, column: "catalog" | "downloads", limit: number): Promise<Response | null> {
  if (!(await bump(env.DB, partner.id, column, limit))) {
    return limited("DAILY_LIMIT", "Денний ліміт для цього токена вичерпано.", untilMidnight());
  }
  // All partners together (row 0), so many of them cannot eat the Worker's free day between them.
  if (column === "downloads" && !(await bump(env.DB, 0, "downloads", Number(env.PARTNER_DAILY_DOWNLOADS ?? 0)))) {
    return limited("GLOBAL_LIMIT", "Денний ліміт для всіх партнерів вичерпано.", untilMidnight());
  }
  return null;
}

// ---- catalog ----

interface PartnerView { source: string; origin: string; body: string; etag: string; slugs: Set<string> }

let shaped: PartnerView | null = null;

// The partner catalog built from the app's, again only when that one changes.
async function partnerView(env: Env, origin: string): Promise<PartnerView> {
  const source = await cachedCatalog(env);
  if (!shaped || shaped.source !== source.etag || shaped.origin !== origin) {
    const formatted = toPartnerFormat(JSON.parse(source.body) as AppCatalog, origin);
    shaped = {
      source: source.etag,
      origin,
      body: JSON.stringify(formatted),
      etag: `"p${PARTNER_FORMAT}-${source.etag.slice(1, 17)}"`,
      slugs: new Set(formatted.items.map((t) => t.slug)),
    };
  }
  return shaped;
}

async function catalog(request: Request, env: Env, partner: Partner): Promise<Response> {
  const shaped = await partnerView(env, new URL(request.url).origin);
  const headers = { ETag: shaped.etag, "Cache-Control": "no-cache" };
  // An unchanged catalog costs nothing against the day's limit: partners are asked to send ETag.
  if (request.headers.get("If-None-Match") === shaped.etag) return new Response(null, { status: 304, headers });

  const denied = await count(env, partner, "catalog", partner.daily_catalog);
  if (denied) return denied;
  return new Response(shaped.body, { headers: { ...headers, "Content-Type": "application/json; charset=utf-8" } });
}

interface FileRef { key: string; sha256: string }
interface AppCatalog {
  items: {
    slug: string; title: string; kind: string; version: string; released: string | null; updated: string;
    description: string | null; changelog: string | null; authors: string | null; authors_url: string | null;
    text: number | null; textures: number | null; installs: number;
    partners?: boolean; // false: the author keeps it from partners; older catalogs lack it
    banner: FileRef | null; icon: FileRef | null; web_image: FileRef | null;
    screenshots: (FileRef & { caption: string | null })[];
    variants: {
      region: string; tid: string; product: string | null; game_version: number | null; game_version_name?: string;
      key: string; size: number; sha256: string;
      data?: { key: string; size: number; sha256: string; dir: string };
    }[];
  }[];
}

// Partner format v1 (docs/PARTNER_API.md). Fields are only ever added to it; anything else is v2.
// Translations whose authors did not allow partner websites are left out.
export function toPartnerFormat(app: AppCatalog, origin: string) {
  const url = (key: string) => `${origin}/v1/partner/f/${key}`;
  const file = (f: FileRef | null) => (f === null ? null : { url: url(f.key), sha256: f.sha256 });
  const items = app.items.filter((t) => t.partners !== false).map((t) => ({
    slug: t.slug,
    title: t.title,
    kind: t.kind,
    version: t.version,
    released: t.released,
    updated: t.updated,
    description: t.description,
    changelog: t.changelog,
    authors: t.authors,
    authors_url: t.authors_url,
    text: t.text,
    textures: t.textures,
    installs: t.installs,
    page: `${origin}/t/${t.slug}`,
    icon: file(t.icon),
    banner: file(t.banner),
    image: file(t.web_image),
    screenshots: t.screenshots.map((s) => ({ url: url(s.key), sha256: s.sha256, caption: s.caption })),
    variants: t.variants.map((v) => ({
      region: v.region,
      tid: v.tid,
      product: v.product,
      game_version: v.game_version,
      game_version_name: v.game_version_name ?? null,
      url: url(v.key),
      size: v.size,
      sha256: v.sha256,
      ...(v.data ? { data: { url: url(v.data.key), size: v.data.size, sha256: v.data.sha256, dir: v.data.dir } } : {}),
    })),
  }));
  const updated = items.reduce<string | null>((max, t) => (max === null || t.updated > max ? t.updated : max), null);
  return { v: PARTNER_FORMAT, updated, items };
}

// ---- helpers ----

function isPicture(key: string): boolean {
  return /\.(?:png|jpg)$/.test(key);
}

export function utcDay(at = Date.now()): string {
  return new Date(at).toISOString().slice(0, 10);
}

function untilMidnight(): number {
  const now = Date.now();
  const next = new Date(now);
  next.setUTCHours(24, 0, 0, 0);
  return Math.max(1, Math.ceil((next.getTime() - now) / 1000));
}

function limited(code: string, message: string, retryAfter: number): Response {
  const response = fail(429, code, message);
  response.headers.set("Retry-After", String(retryAfter));
  return response;
}

function ip(request: Request): string {
  return request.headers.get("CF-Connecting-IP") ?? "none";
}

async function allowed(limiter: RateLimit, key: string): Promise<boolean> {
  return (await limiter.limit({ key })).success;
}

// Days of partner_usage kept; the hourly Cron drops older ones.
export async function sweepPartnerUsage(db: D1Database): Promise<void> {
  await db.prepare("DELETE FROM partner_usage WHERE day < ?").bind(utcDay(Date.now() - 90 * 86_400_000)).run();
}
