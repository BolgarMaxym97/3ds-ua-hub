// GET /v1/catalog - every published translation with its variants, as the app reads it.
// The app talks plain HTTP (the 3DS's own TLS cannot reach workers.dev), so the body is signed
// with Ed25519 and carries the sha256 of every file; the app checks both before using anything.
// app/source/catalog.c reads this; keep the two in step.

export const CATALOG_VERSION = 1;
// The first app release that reads this catalog shape. An older app that gets a newer `v` shows
// "Оновіть 3DS UA Hub · потрібна v<app>" (A4): raise it together with CATALOG_VERSION.
export const CATALOG_APP = "0.1.0";

interface TranslationRow {
  slug: string;
  title: string;
  kind: "patch" | "cia";
  version: string;
  released_at: string | null;
  description: string | null;
  changelog: string | null;
  authors: string | null;
  authors_url: string | null;
  text_pct: number | null;
  textures_pct: number | null;
  third_party: number;
  pinned: number;
  min_app: string | null;
  banner_sha256: string | null;
  icon_sha256: string | null;
  web_image_sha256: string | null;
  web_image_type: "jpg" | "png" | null;
  partners_allowed: number;
  updated_at: string;
}

interface ScreenshotRow {
  slug: string;
  position: number;
  sha256: string;
  caption: string | null;
}

interface VariantRow {
  slug: string;
  region: string;
  title_id: string;
  product_code: string | null;
  game_version: number | null;
  game_version_name: string | null;
  file_key: string;
  file_size: number;
  file_sha256: string;
  data_key: string | null;
  data_size: number | null;
  data_sha256: string | null;
  data_dir: string | null;
  fallback_size: number | null;
  fallback_sha256: string | null;
  qr_url: string | null;
  link_broken_at: string | null;
}

// The app's own newest release (migrations/0024), which it offers to update itself to.
interface HubReleaseRow {
  version: string;
  notes: string;
  file_key: string;
  file_size: number;
  file_sha256: string;
}

export async function buildCatalog(db: D1Database): Promise<string> {
  const [translations, variants, installs, screenshots, added, releases] = await db.batch([
    db.prepare(
      `SELECT slug, title, kind, version, released_at, description, changelog, authors, authors_url,
              text_pct, textures_pct, third_party, pinned, min_app, banner_sha256, icon_sha256, web_image_sha256, web_image_type, partners_allowed, updated_at
       FROM translations WHERE published = 1 ORDER BY updated_at DESC, slug`,
    ),
    db.prepare(
      `SELECT v.slug, v.region, v.title_id, v.product_code, v.game_version, v.game_version_name, v.file_key, v.file_size, v.file_sha256,
              v.data_key, v.data_size, v.data_sha256, v.data_dir, v.fallback_size, v.fallback_sha256, v.qr_url, v.link_broken_at
       FROM variants v JOIN translations t ON t.slug = v.slug
       WHERE t.published = 1 ORDER BY v.slug, v.region, v.title_id`,
    ),
    // Popularity for the "Популярні" sort: consoles that installed it at least once.
    db.prepare(
      `SELECT slug, COUNT(DISTINCT install_id) AS n FROM events
       WHERE event IN ('install', 'update') AND slug IS NOT NULL GROUP BY slug`,
    ),
    db.prepare(
      `SELECT s.slug, s.position, s.sha256, s.caption
       FROM screenshots s JOIN translations t ON t.slug = s.slug
       WHERE t.published = 1 ORDER BY s.slug, s.position`,
    ),
    // When it first appeared here: released_at and updated_at move with every update.
    db.prepare("SELECT slug, MIN(at) AS at FROM catalog_events GROUP BY slug"),
    db.prepare(
      `SELECT version, notes, file_key, file_size, file_sha256 FROM hub_releases
       WHERE published = 1 ORDER BY created_at DESC LIMIT 1`,
    ),
  ]);

  const bySlug = new Map<string, VariantRow[]>();
  for (const v of variants.results as unknown as VariantRow[]) {
    const list = bySlug.get(v.slug) ?? [];
    list.push(v);
    bySlug.set(v.slug, list);
  }
  const shots = new Map<string, ScreenshotRow[]>();
  for (const s of screenshots.results as unknown as ScreenshotRow[]) {
    const list = shots.get(s.slug) ?? [];
    list.push(s);
    shots.set(s.slug, list);
  }
  const counts = new Map((installs.results as { slug: string; n: number }[]).map((r) => [r.slug, r.n]));

  const addedAt = new Map((added.results as { slug: string; at: string }[]).map((r) => [r.slug, r.at]));

  // A CIA whose link the daily check found broken (links.ts) stays out until it works again; a
  // translation left with no variant at all goes with it.
  const live = (translations.results as unknown as TranslationRow[]).filter((t) => {
    const all = bySlug.get(t.slug) ?? [];
    const ok = all.filter((v) => v.link_broken_at === null);
    bySlug.set(t.slug, ok);
    return all.length === 0 || ok.length > 0;
  });
  const items = live.map((t) => ({
    slug: t.slug,
    title: t.title,
    kind: t.kind,
    version: t.version,
    released: t.released_at,
    // for the website's "Нові" sort; the app does not use it
    added: addedAt.get(t.slug) ?? t.updated_at,
    updated: t.updated_at,
    description: t.description,
    changelog: t.changelog,
    authors: t.authors,
    authors_url: t.authors_url,
    text: t.text_pct,
    textures: t.textures_pct,
    third_party: t.third_party === 1,
    pinned: t.pinned === 1,
    min_app: t.min_app,
    installs: counts.get(t.slug) ?? 0,
    // the author lets partner websites have it (partner.ts); the app does not use it
    partners: t.partners_allowed === 1,
    banner: t.banner_sha256 === null ? null : { key: `${t.slug}/banner.png`, sha256: t.banner_sha256 },
    icon: t.icon_sha256 === null ? null : { key: `${t.slug}/icon.png`, sha256: t.icon_sha256 },
    // the website's picture (box art); the app does not use it
    web_image: t.web_image_sha256 === null || t.web_image_type === null ? null : { key: `${t.slug}/web.${t.web_image_type}`, sha256: t.web_image_sha256 },
    // both screens of the game in one PNG, 400x480; the app shows them on R from the page
    screenshots: (shots.get(t.slug) ?? []).map((s) => ({
      key: `${t.slug}/shots/${s.position}.png`,
      sha256: s.sha256,
      caption: s.caption,
    })),
    variants: (bySlug.get(t.slug) ?? []).map((v) => ({
      region: v.region,
      tid: v.title_id,
      product: v.product_code,
      game_version: v.game_version,
      // the same update as the game names it ("1.4" for 7.7.0): the app only shows it
      ...(v.game_version_name === null ? {} : { game_version_name: v.game_version_name }),
      key: v.file_key,
      size: v.file_size,
      sha256: v.file_sha256,
      // a CIA whose game lives on the SD card: the zip unpacked into <dir>
      ...(v.data_dir === null ? {} : { data: { key: v.data_key, size: v.data_size, sha256: v.data_sha256, dir: v.data_dir } }),
      // a patch's game for whoever does not have it: a CIA on another server, which the console
      // gets through /v1/fallback/<slug>/<tid> (fallback.ts); the link itself stays here
      ...(t.kind !== "patch" || v.fallback_sha256 === null
        ? {}
        : { fallback: { size: v.fallback_size, sha256: v.fallback_sha256 } }),
      // the game's page on its storage, shown as a QR code when the Hub cannot fetch the game (J8)
      ...(t.kind !== "patch" || v.qr_url === null ? {} : { qr: v.qr_url }),
    })),
  }));

  const release = (releases.results as unknown as HubReleaseRow[])[0];
  const hub = release && {
    version: release.version,
    notes: release.notes,
    key: release.file_key,
    size: release.file_size,
    sha256: release.file_sha256,
  };

  return JSON.stringify({ v: CATALOG_VERSION, app: CATALOG_APP, ...(hub ? { hub } : {}), items });
}

// The built catalog, kept for CATALOG_CACHE_SECONDS in this isolate. The website asks for it on
// every visit, and each build reads every row of `events` for the install counts: without this the
// site alone would eat D1's free daily reads. The Cache API would be the usual place, but on a
// workers.dev address it stores nothing. The website's pages (seo.ts) read the same copy.
export interface CachedCatalog {
  body: string;
  etag: string;
  signature: string;
  at: number;
}

let cached: CachedCatalog | null = null;

export async function cachedCatalog(env: Env): Promise<CachedCatalog> {
  const ttl = Number(env.CATALOG_CACHE_SECONDS ?? 0) * 1000;
  if (cached === null || Date.now() - cached.at >= ttl) {
    const body = await buildCatalog(env.DB);
    cached = { body, etag: `"${await sha256(body)}"`, signature: await sign(body, env.SIGNING_KEY), at: Date.now() };
  }
  return cached;
}

// The secret holds the private key as a JWK (scripts/keygen.mjs makes it).
export async function sign(body: string, jwk: string): Promise<string> {
  // `alg` is optional and spelled "EdDSA" or "Ed25519" depending on who exported the key;
  // workerd refuses the one it does not expect, and `crv` already says Ed25519.
  const { alg: _, ...privateJwk } = JSON.parse(jwk) as JsonWebKey;
  const key = await crypto.subtle.importKey("jwk", privateJwk, { name: "Ed25519" }, false, ["sign"]);
  const signature = await crypto.subtle.sign({ name: "Ed25519" }, key, new TextEncoder().encode(body));
  return hex(new Uint8Array(signature));
}

export async function sha256(body: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body))));
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
