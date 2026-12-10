// GET|HEAD /v1/fallback/<slug>/<TID> - the game a patch is for, for whoever does not have it.
// The CIA lives on someone else's server (variants.fallback_url); the console cannot reach most of
// them (its TLS is too old for today's HTTPS), so the bytes come through here, with Range for
// resuming, and nothing is kept. Only links of the catalog are followed: no open proxy.
//
// HEAD checks the link before the app offers the download (J4): the server answers, with a file
// of the catalog's size. Anything wrong is a 502 whose X-Fallback-Error says what, and the app
// tells the person (J7). The app checks the sha256 itself, as it arrives.

import { defaultUpstream, proxyLink, type Upstream } from "./link";

export type { Upstream } from "./link";

const PATH = /^\/v1\/fallback\/([a-z0-9][a-z0-9-]*)\/([0-9A-F]{16})$/;

export function fallbackTarget(pathname: string): { slug: string; tid: string } | null {
  const match = PATH.exec(pathname);
  return match ? { slug: match[1], tid: match[2] } : null;
}

export async function serveFallback(
  request: Request,
  db: D1Database,
  slug: string,
  tid: string,
  upstream: Upstream = defaultUpstream,
): Promise<Response> {
  const link = await db
    .prepare(
      `SELECT v.fallback_url AS url, v.fallback_size AS size
       FROM variants v JOIN translations t ON t.slug = v.slug
       WHERE v.slug = ? AND v.title_id = ? AND t.published = 1 AND t.kind = 'patch' AND v.fallback_url IS NOT NULL`,
    )
    .bind(slug, tid)
    .first<{ url: string; size: number }>();
  if (!link) return new Response(null, { status: 404 });

  return proxyLink(request, link.url, link.size, upstream);
}
