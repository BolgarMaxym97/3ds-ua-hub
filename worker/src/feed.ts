// What is new in the catalog, for readers and bots (docs/FEED.md). Public, read-only, any origin.
//
// GET /feed/           - RSS 2.0, the last 30 events; ?type=new|update
// GET /api/v1/updates  - the same events as JSON: since, until, type, limit, page
//
// The fields are named as in Game Shelf's API, so one bot can read both. The events come from
// catalog_events (migrations/0022), written by triggers. Read straight from D1, not from the
// in-memory catalog: a copy a minute old could hide an event behind the `since` of whoever polls.

import { sha256 } from "./catalog";
import { clip, esc, oneLine } from "./seo";

const FEED_ITEMS = 30;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_PAGE = 1000;
const TYPES = ["new", "update"] as const;
type EventType = (typeof TYPES)[number];

interface Row {
  id: number;
  type: EventType;
  event_version: string;
  event_changelog: string | null;
  at: string;
  slug: string;
  title: string;
  version: string;
  description: string | null;
  changelog: string | null;
  authors: string | null;
  authors_url: string | null;
  text_pct: number | null;
  textures_pct: number | null;
  banner_sha256: string | null;
  web_image_type: string | null;
  title_ids: string; // JSON: [{ region, title_id }]
}

interface Query {
  types: readonly EventType[];
  since: string | null;
  until: string | null;
  limit: number;
  page: number;
}

class BadQuery extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export async function handleFeed(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url);
  const rss = url.pathname === "/feed/" || url.pathname === "/feed";
  if (!rss && !url.pathname.startsWith("/api/")) return null;
  if (!rss && url.pathname !== "/api/v1/updates") return error(404, "not_found", "Такої адреси немає.");
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: { ...CORS, "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS", "Access-Control-Allow-Headers": "If-None-Match", "Access-Control-Max-Age": "86400" } });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return error(405, "method_not_allowed", "Лише GET.", { Allow: "GET, HEAD, OPTIONS" });
  }

  let query: Query;
  try {
    query = rss ? { types: types(url), since: null, until: null, limit: FEED_ITEMS, page: 1 } : parseQuery(url);
  } catch (e) {
    if (!(e instanceof BadQuery)) throw e;
    return error(400, e.code, e.message);
  }
  const { events, more } = await read(env, query);
  const body = rss ? rssOf(env.SITE_URL, events) : jsonOf(env.SITE_URL, url, query, events, more);

  const etag = `"${await sha256(body)}"`;
  const headers = { ...CORS, ETag: etag, "Cache-Control": "public, max-age=300" };
  // includes: Cloudflare turns the ETag of a compressed answer into W/"..."
  if (request.headers.get("If-None-Match")?.includes(etag)) return new Response(null, { status: 304, headers });
  return new Response(request.method === "HEAD" ? null : body, {
    headers: { ...headers, "Content-Type": rss ? "application/rss+xml; charset=utf-8" : "application/json; charset=utf-8" },
  });
}

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Expose-Headers": "ETag" };

function error(status: number, code: string, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

// --- the question

function parseQuery(url: URL): Query {
  return {
    types: types(url),
    since: date(url, "since"),
    until: date(url, "until"),
    limit: integer(url, "limit", DEFAULT_LIMIT, MAX_LIMIT),
    page: integer(url, "page", 1, MAX_PAGE),
  };
}

function types(url: URL): readonly EventType[] {
  const raw = url.searchParams.get("type");
  if (!raw) return TYPES;
  const asked = raw.split(",").map((t) => t.trim());
  if (asked.some((t) => !(TYPES as readonly string[]).includes(t))) throw new BadQuery("bad_type", "type: new, update або обидва через кому.");
  return TYPES.filter((t) => asked.includes(t));
}

function integer(url: URL, name: string, fallback: number, max: number): number {
  const raw = url.searchParams.get(name);
  if (!raw) return fallback;
  const n = /^\d{1,6}$/.test(raw) ? Number(raw) : 0;
  if (n < 1 || n > max) throw new BadQuery(`bad_${name}`, `${name}: від 1 до ${max}.`);
  return n;
}

// ISO 8601, a day (its start, UTC) or Unix seconds -> as catalog_events keeps it.
function date(url: URL, name: string): string | null {
  const raw = url.searchParams.get(name)?.trim();
  if (!raw) return null;
  // "+02:00" not encoded in the address arrives as " 02:00"
  const ms = /^\d{1,10}$/.test(raw) ? Number(raw) * 1000 : /^\d{4}-\d{2}-\d{2}(T.+)?$/.test(raw) ? Date.parse(raw.replace(" ", "+")) : NaN;
  if (Number.isNaN(ms)) throw new BadQuery("bad_date", `${name}: дата ISO 8601 (2026-12-24 або 2026-12-24T18:00:00Z) чи Unix-час.`);
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

// --- the events

// Only what the catalog shows (catalog.ts): published, and not a CIA whose every link is broken.
async function read(env: Env, q: Query): Promise<{ events: Row[]; more: boolean }> {
  const { results } = await env.DB.prepare(
    `SELECT e.id, e.type, e.version AS event_version, e.changelog AS event_changelog, e.at,
            t.slug, t.title, t.version, t.description, t.changelog, t.authors, t.authors_url, t.text_pct, t.textures_pct,
            t.banner_sha256, t.web_image_type,
            (SELECT json_group_array(json_object('region', v.region, 'title_id', v.title_id) ORDER BY v.region, v.title_id)
             FROM variants v WHERE v.slug = t.slug AND v.link_broken_at IS NULL) AS title_ids
     FROM catalog_events e JOIN translations t ON t.slug = e.slug
     WHERE t.published = 1
       AND (NOT EXISTS (SELECT 1 FROM variants v WHERE v.slug = t.slug)
            OR EXISTS (SELECT 1 FROM variants v WHERE v.slug = t.slug AND v.link_broken_at IS NULL))
       AND e.type IN (${q.types.map((t) => `'${t}'`).join(", ")})
       AND e.at > ? AND e.at < ?
     ORDER BY e.at DESC, e.id DESC LIMIT ? OFFSET ?`,
  ).bind(q.since ?? "", q.until ?? "9999", q.limit + 1, (q.page - 1) * q.limit).all<Row>();
  return { events: results.slice(0, q.limit), more: results.length > q.limit };
}

function eventOf(site: string, row: Row) {
  // the current version's changelog may have been corrected since
  const changelog = row.event_version === row.version ? row.changelog : row.event_changelog;
  const title = row.type === "new" ? `Новий переклад: ${row.title} (3DS)` : `Оновлення перекладу: ${row.title} (3DS) — v${row.event_version}`;
  const about = (row.type === "update" ? changelog : null) ?? row.description;
  const url = `${site}/t/${row.slug}`;
  return {
    id: `${row.type}-${row.id}`,
    type: row.type,
    date: row.at,
    title,
    summary: [`${title}.`, about ? sentence(clip(oneLine(about), 300)) : "", row.authors ? `Від ${row.authors}.` : ""].filter(Boolean).join(" "),
    url,
    game: {
      slug: row.slug,
      title: row.title,
      platform: { slug: "3ds", name: "Nintendo 3DS", short: "3DS" },
      description: row.description,
      url,
      cover: row.web_image_type ? `${site}/v1/f/${row.slug}/web.${row.web_image_type}` : row.banner_sha256 ? `${site}/v1/f/${row.slug}/banner.png` : null,
      title_ids: JSON.parse(row.title_ids) as { region: string; title_id: string }[],
    },
    translation: { by: row.authors, authors_url: row.authors_url, progress_text: row.text_pct, progress_gfx: row.textures_pct },
    release: { version: row.event_version, changelog_text: changelog },
  };
}

function sentence(text: string): string {
  return /[.!?…]$/.test(text) ? text : `${text}.`;
}

// --- the answers

function jsonOf(site: string, url: URL, q: Query, rows: Row[], more: boolean): string {
  const next = new URL(`${site}${url.pathname}`);
  for (const name of ["since", "until", "type"]) {
    const value = url.searchParams.get(name);
    if (value) next.searchParams.set(name, value);
  }
  next.searchParams.set("limit", String(q.limit));
  next.searchParams.set("page", String(q.page + 1));
  return JSON.stringify({
    items: rows.map((r) => eventOf(site, r)),
    count: rows.length,
    latest: rows[0]?.at ?? q.since,
    page: q.page,
    has_more: more,
    next: more ? next.href : null,
  });
}

function rssOf(site: string, rows: Row[]): string {
  const items = rows.map((row) => {
    const e = eventOf(site, row);
    const cover = e.game.cover;
    const titleIds = e.game.title_ids;
    const type = cover?.endsWith(".jpg") ? "image/jpeg" : "image/png";
    const html = [
      cover ? `<p><img src="${esc(cover)}" alt=""></p>` : "",
      `<p>${esc(e.summary)}</p>`,
      e.release.changelog_text ? `<p><b>Що нового у v${esc(e.release.version)}:</b><br>${esc(e.release.changelog_text).replace(/\n/g, "<br>")}</p>` : "",
      titleIds.length ? `<p><b>Title ID:</b><br>${titleIds.map((v) => `${esc(v.title_id)} (${esc(v.region)})`).join("<br>")}</p>` : "",
      `<p><a href="${esc(e.url)}">Сторінка перекладу</a></p>`,
    ].join("");
    return [
      "<item>",
      `<title>${xml(e.title)}</title>`,
      `<link>${xml(e.url)}</link>`,
      `<guid isPermaLink="false">${xml(e.id)}</guid>`,
      `<pubDate>${new Date(e.date).toUTCString()}</pubDate>`,
      "<category>3DS</category>",
      ...titleIds.map((v) => `<hub:titleId region="${xml(v.region)}">${xml(v.title_id)}</hub:titleId>`),
      `<description>${xml(e.summary)}</description>`,
      `<content:encoded>${xml(html)}</content:encoded>`,
      // the size of the picture is not kept: 0, as RSS advises when it is unknown
      cover ? `<enclosure url="${xml(cover)}" length="0" type="${type}"/><media:content url="${xml(cover)}" type="${type}" medium="image"/>` : "",
      "</item>",
    ].join("");
  });
  // the newest event's date, not today's: the same events give the same bytes, and so the same ETag
  const built = rows[0] ? `<lastBuildDate>${new Date(rows[0].at).toUTCString()}</lastBuildDate>` : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:media="http://search.yahoo.com/mrss/" xmlns:hub="https://3ds.uagamehub.com/ns/feed">
<channel>
<title>3DS UA Hub — українські переклади ігор для Nintendo 3DS</title>
<link>${xml(site)}/</link>
<atom:link href="${xml(site)}/feed/" rel="self" type="application/rss+xml"/>
<description>Нові переклади й оновлення перекладів у каталозі 3DS UA Hub.</description>
<language>uk</language>
<ttl>15</ttl>
${built}
${items.join("\n")}
</channel>
</rss>
`;
}

// Text typed by hand into D1 can hold control characters, which no XML may.
function xml(text: string): string {
  return esc(text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, ""));
}
