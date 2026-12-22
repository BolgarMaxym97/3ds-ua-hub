// Translations from Game Shelf (gameshelf.com.ua), the website where Ukrainian teams publish them.
// Its hub API (docs: gameshelf.com.ua/api/v1/hub3ds/docs.md) lists the 3DS translations their
// authors offered to the Hub. Each one we do not have yet goes through the same road as an upload
// from our website: a submission, the files in incoming/<id>/, finalize, the GitHub Action's check,
// the moderator's ✅ / ❌ in Telegram. A new file (another `revision`) of one published from here
// comes the same way, as an update; it keeps the Hub's title, description, pictures and game
// versions. Translations that came to the catalog another way are never touched.
//
// checkGameShelf - the hourly Cron: reads the catalog (an unchanged one is a 304), queues what is new
//                  or has a new file, and starts the import Action (.github/workflows/import-gameshelf.yml) for a few.
// For the Action, signed with VERDICT_HMAC like the check (src/action-auth.ts):
// GET  /v1/import/gs/<gs_id>             - the translation as Game Shelf described it
// GET  /v1/import/gs/<gs_id>/file/<key>  - one of its files, from Game Shelf with our key (it stays here)
// POST /v1/import/gs/<gs_id>/submission  - the form the Action made -> {id, token, slug}; the files
//                                          then go through the public PUT / finalize with that token
// POST /v1/import/gs/<gs_id>/result      - {error}: the import failed before it made a submission
// Both POSTs name the revision they worked on: when the file changed meanwhile they get 409 STALE
// and the new one waits in the queue.

import { verifyRequest } from "./action-auth";
import type { Outbound } from "./outbound";
import { closedReason, readUsage } from "./quota";
import { nextVersion } from "./gameshelf-form";
import { checkForm, slugify, type SubmissionForm } from "./submission-form";
import {
  CLOSED_MESSAGES, fail, insert, json, newToken, newSlugProblem, notAllowed, randomHex, sha256hex, shotsSize, slugFor,
} from "./submissions";
import { notifyFailure } from "./telegram";

const ROUTE = /^\/v1\/import\/gs\/(\d{1,9})(?:\/(submission|result)|\/file\/([0-9A-Za-z_-]{1,80}))?$/;
const MAX_ATTEMPTS = 3;
const RETRY_MINUTES = 60;
const MAX_BODY = 64 * 1024;

// What we read of a catalog item; the rest stays in item_json for the Action.
export interface GsVariant {
  key: string;
  tid: string;
  kind: string;
  size: number;
  sha256: string;
  root: string | null;
}

export interface GsItem {
  id: number;
  slug: string;
  title: string;
  kind: string;
  revision: number;
  variants: GsVariant[];
}

interface ItemRow {
  gs_id: number;
  status: string;
  attempts: number;
  title: string;
  revision: number;
  item_json: string | null;
}

interface KnownRow {
  gs_id: number;
  revision: number;
  status: string;
  submission_status: string | null; // of the last submission made from it
  published: number; // 1: one of its submissions is in the catalog
}

const WAS_PUBLISHED = "EXISTS (SELECT 1 FROM submissions p WHERE p.gs_id = g.gs_id AND p.source = 'gameshelf' AND p.status = 'published')";
const IS_PENDING = "EXISTS (SELECT 1 FROM submissions p WHERE p.gs_id = g.gs_id AND p.source = 'gameshelf' AND p.status IN ('reserved', 'validating', 'review'))";
const CIA_NOTE = "CIA: сайт приймає лише Luma-патчі.";

export async function checkGameShelf(env: Env, out: Outbound): Promise<void> {
  if (!env.GAMESHELF_KEY) return;
  try {
    await readCatalog(env, out);
  } catch (e) {
    console.error(`gameshelf catalog: ${e instanceof Error ? e.message : String(e)}`);
  }
  await startImports(env, out);
}

async function readCatalog(env: Env, out: Outbound): Promise<void> {
  const state = await env.DB.prepare("SELECT etag FROM gameshelf_state WHERE id = 1").first<{ etag: string | null }>();
  const response = await out.gameshelf("/catalog", state?.etag ? { "If-None-Match": state.etag } : {});
  if (!response) return;
  const saveState = (etag: string | null) =>
    env.DB.prepare(
      `INSERT INTO gameshelf_state (id, etag, checked_at) VALUES (1, ?, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
       ON CONFLICT (id) DO UPDATE SET etag = excluded.etag, checked_at = excluded.checked_at`,
    ).bind(etag);
  if (response.status === 304) {
    await saveState(state?.etag ?? null).run();
    return;
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = (await response.json()) as { items?: GsItem[] };
  const items = Array.isArray(body.items) ? body.items.filter(isItem) : [];

  const [known, tids, slugs] = await Promise.all([
    env.DB.prepare(
      `SELECT g.gs_id, g.revision, g.status, s.status AS submission_status, ${WAS_PUBLISHED} AS published
       FROM gameshelf_items g LEFT JOIN submissions s ON s.id = g.submission_id`,
    ).all<KnownRow>(),
    env.DB.prepare("SELECT DISTINCT title_id FROM variants").all<{ title_id: string }>(),
    env.DB.prepare("SELECT slug FROM translations").all<{ slug: string }>(),
  ]);
  const seen = new Map(known.results.map((r) => [r.gs_id, r]));
  const ourTids = new Set(tids.results.map((r) => r.title_id.toUpperCase()));
  const ourSlugs = new Set(slugs.results.map((r) => r.slug));

  const skipNote = (item: GsItem) =>
    item.kind !== "patch"
      ? CIA_NOTE
      : item.variants.some((v) => ourTids.has(v.tid.toUpperCase())) || ourSlugs.has(slugify(item.title))
        ? "Уже в каталозі."
        : null;

  const inserts = items
    .filter((item) => !seen.has(item.id))
    .map((item) => {
      const skip = skipNote(item);
      return env.DB.prepare(
        "INSERT INTO gameshelf_items (gs_id, revision, slug, title, status, note, item_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).bind(item.id, item.revision, item.slug, item.title, skip ? "skipped" : "queued", skip, skip ? null : JSON.stringify(item));
    });
  const changed = items.filter((item) => {
    const row = seen.get(item.id);
    return row !== undefined && row.revision !== item.revision && takesNewFile(row);
  });
  const updates = changed.map((item) => {
    const note = item.kind !== "patch" ? CIA_NOTE : seen.get(item.id)!.published ? null : skipNote(item);
    const status = note === null ? "queued" : note === CIA_NOTE ? "failed" : "skipped";
    return env.DB.prepare(
      `UPDATE gameshelf_items SET revision = ?, slug = ?, title = ?, status = ?, note = ?, item_json = ?, attempts = 0,
              updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE gs_id = ?`,
    ).bind(item.revision, item.slug, item.title, status, note, note === null ? JSON.stringify(item) : null, item.id);
  });
  // The ETag only once the items are in: a failure here reads the whole catalog again next hour.
  await env.DB.batch([...inserts, ...updates, saveState(response.headers.get("ETag"))]);
  for (const item of changed.filter((i) => i.kind !== "patch")) {
    await notifyFailure(env, out, { title: item.title, id: null, gsId: item.id, reason: `Новий файл на Game Shelf не взято. ${CIA_NOTE}` });
  }
}

// Not what we never imported from there, nor what the moderator turned down before it was ever published.
function takesNewFile(row: KnownRow): boolean {
  if (row.status === "skipped") return false;
  return row.published === 1 || row.submission_status !== "rejected";
}

function isItem(v: unknown): v is GsItem {
  const item = v as GsItem;
  return (
    typeof item === "object" && item !== null && Number.isSafeInteger(item.id) && item.id > 0 && typeof item.title === "string" &&
    typeof item.slug === "string" && Number.isSafeInteger(item.revision) && Array.isArray(item.variants) &&
    item.variants.every((x) => typeof x?.tid === "string" && typeof x.key === "string")
  );
}

// A few queued imports an hour; one the Action never finished is started again an hour later, up to
// three times.
async function startImports(env: Env, out: Outbound): Promise<void> {
  const stale = new Date(Date.now() - RETRY_MINUTES * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const { results: given } = await env.DB.prepare(
    "SELECT gs_id, title FROM gameshelf_items WHERE status = 'queued' AND attempts >= ? AND updated_at < ?",
  ).bind(MAX_ATTEMPTS, stale).all<ItemRow>();
  for (const row of given) {
    await markFailed(env, row.gs_id, "Імпорт не завершився за три спроби.");
    await notifyFailure(env, out, { title: row.title, id: null, gsId: row.gs_id, reason: "Імпорт не завершився за три спроби (GitHub Action)." });
  }

  // A new file came while the first submission was in review, and the moderator turned that one down.
  await env.DB.prepare(
    `UPDATE gameshelf_items AS g SET status = 'submitted', item_json = NULL
     WHERE status = 'queued' AND NOT ${WAS_PUBLISHED}
       AND EXISTS (SELECT 1 FROM submissions s WHERE s.id = g.submission_id AND s.status = 'rejected')`,
  ).run();

  // One submission of a translation at a time: its next file waits for the decision.
  const { results } = await env.DB.prepare(
    `SELECT gs_id FROM gameshelf_items g WHERE status = 'queued' AND attempts < ? AND (attempts = 0 OR updated_at < ?) AND NOT ${IS_PENDING}
     ORDER BY created_at, gs_id LIMIT ?`,
  ).bind(MAX_ATTEMPTS, stale, Number(env.GAMESHELF_PER_RUN) || 2).all<{ gs_id: number }>();
  for (const { gs_id } of results) {
    const started = await out.dispatchImport(gs_id);
    if (started === "skipped") return; // no GitHub token (local dev)
    if (started === "ok") {
      await env.DB.prepare(
        "UPDATE gameshelf_items SET attempts = attempts + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE gs_id = ?",
      ).bind(gs_id).run();
    }
  }
}

async function markFailed(env: Env, gsId: number, note: string): Promise<void> {
  await env.DB.prepare(
    `UPDATE gameshelf_items SET status = 'failed', note = ?, item_json = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
     WHERE gs_id = ? AND status = 'queued'`,
  ).bind(note.slice(0, 500), gsId).run();
}

// --- the Action's side

export async function handleImport(request: Request, env: Env, out: Outbound): Promise<Response | null> {
  const match = ROUTE.exec(new URL(request.url).pathname);
  if (!match) return null;
  const [, id, action, fileKey] = match;
  if (!(await verifyRequest(env.VERDICT_HMAC, request))) return fail(401, "BAD_SIGNATURE", "bad signature");

  const row = await env.DB.prepare("SELECT gs_id, status, attempts, title, revision, item_json FROM gameshelf_items WHERE gs_id = ?").bind(Number(id)).first<ItemRow>();
  if (!row) return fail(404, "NOT_FOUND", "no such item");
  if (row.status !== "queued" || !row.item_json) return fail(409, "NOT_QUEUED", `status is ${row.status}`);
  const item = JSON.parse(row.item_json) as GsItem;

  if (action) {
    if (request.method !== "POST") return notAllowed(["POST"]);
    const text = await request.text();
    if (text.length > MAX_BODY || (await sha256hex(text)) !== request.headers.get("X-Content-Sha256")) {
      return fail(400, "BAD_BODY", "body does not match its hash");
    }
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return fail(400, "BAD_JSON", "bad json");
    }
    if (body.revision !== row.revision) return fail(409, "STALE", `the file changed: revision is ${row.revision}`);
    return action === "submission" ? createImported(env, out, row, body) : importFailed(env, out, row, body);
  }

  if (request.method !== "GET") return notAllowed(["GET"]);
  if (!fileKey) return new Response(row.item_json, { headers: { "Content-Type": "application/json; charset=utf-8" } });
  return passFile(out, item, fileKey);
}

// Only the item's own files: the key never leaves for anything else on Game Shelf.
async function passFile(out: Outbound, item: GsItem, key: string): Promise<Response> {
  if (!item.variants.some((v) => v.key === key)) return fail(404, "NOT_FOUND", "not this item's file");
  const response = await out.gameshelf(`/files/${encodeURIComponent(key)}`);
  if (!response) return fail(503, "NO_KEY", "GAMESHELF_KEY is not set");
  if (!response.ok || !response.body) return fail(502, "UPSTREAM", `Game Shelf answered ${response.status}`);
  const headers: Record<string, string> = { "Content-Type": "application/octet-stream" };
  const length = response.headers.get("Content-Length");
  if (length) headers["Content-Length"] = length;
  return new Response(response.body, { headers });
}

// The website's create() without the person: no Turnstile, no per-address count (the request is
// signed), the same form rules, storage quota and catalog key checks.
async function createImported(env: Env, out: Outbound, row: ItemRow, raw: Record<string, unknown>): Promise<Response> {
  const { form, errors } = checkForm(raw, { imported: true });
  if (!form) return refuse(env, out, row, 400, "BAD_FORM", errors.map((e) => e.message).join(" "));

  const declared = (form.files.patch?.size ?? 0) * 2 + form.files.icon.size + form.files.banner.size + shotsSize(form.shots) + (form.web?.size ?? 0);
  const reason = closedReason(env, await readUsage(env), declared);
  // Busy or full: it stays queued, and the Cron tries again in an hour.
  if (reason) return json({ error: "CLOSED", reason, message: CLOSED_MESSAGES[reason] }, 503);

  const updated = await env.DB.prepare(
    "SELECT slug FROM submissions WHERE gs_id = ? AND source = 'gameshelf' AND status = 'published' ORDER BY updated_at DESC LIMIT 1",
  ).bind(row.gs_id).first<{ slug: string }>();
  const kind = updated ? "update" : "new";
  const slug = updated?.slug ?? slugFor(form.meta);
  if (updated) {
    const problem = await prepareUpdate(env.DB, slug, form);
    if (problem) return refuse(env, out, row, 409, "UPDATE", problem);
  } else {
    const taken = await newSlugProblem(env.DB, slug);
    if (taken) return refuse(env, out, row, taken.status, "SLUG", ((await taken.json()) as { message: string }).message);
  }

  const id = randomHex(8);
  const token = newToken();
  await insert(env.DB, { id, kind, slug, form, tokenHash: await sha256hex(token), ipHash: "gameshelf", gsId: row.gs_id });
  await env.DB.prepare(
    `UPDATE gameshelf_items SET status = 'submitted', submission_id = ?, item_json = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
     WHERE gs_id = ?`,
  ).bind(id, row.gs_id).run();
  return json({ id, token, slug, kind }, 201);
}

// Puts into the form what an update leaves as the Hub has it (the pictures: src/publish.ts), so the
// moderator sees what will be published. Returns why the translation cannot be updated, or null.
async function prepareUpdate(db: D1Database, slug: string, form: SubmissionForm): Promise<string | null> {
  const ours = await db.prepare("SELECT title, description, version, kind, partners_allowed, owner_email, owner_token_hash FROM translations WHERE slug = ?")
    .bind(slug)
    .first<{ title: string; description: string | null; version: string; kind: string; partners_allowed: number; owner_email: string | null; owner_token_hash: string | null }>();
  if (!ours) return `Оновлення: перекладу ${slug} уже немає в каталозі.`;
  if (ours.kind !== "patch") return `Оновлення: ${slug} у каталозі як CIA.`;
  if (ours.owner_email !== null || ours.owner_token_hash !== null) return `Оновлення: у перекладу ${slug} є власник, він оновлює його через сайт.`;

  const { results } = await db.prepare("SELECT title_id, game_version FROM variants WHERE slug = ?").bind(slug).all<{ title_id: string; game_version: number | null }>();
  const gameVersions = new Map(results.map((v) => [v.title_id, v.game_version]));
  form.variants = form.variants.map((v) => (gameVersions.has(v.tid) ? { ...v, game_version: gameVersions.get(v.tid) ?? null } : v));
  form.meta = {
    ...form.meta,
    title: ours.title,
    description: ours.description ?? form.meta.description,
    version: nextVersion(ours.version, form.meta.version),
    partners: ours.partners_allowed === 1,
  };
  return null;
}

async function importFailed(env: Env, out: Outbound, row: ItemRow, body: Record<string, unknown>): Promise<Response> {
  const message = typeof body.error === "string" && body.error.trim() ? body.error.trim() : "Імпорт не вдався.";
  return refuse(env, out, row, 200, "FAILED", message, true);
}

async function refuse(env: Env, out: Outbound, row: ItemRow, status: number, error: string, message: string, ok = false): Promise<Response> {
  await markFailed(env, row.gs_id, message);
  await notifyFailure(env, out, { title: row.title, id: null, gsId: row.gs_id, reason: message });
  return ok ? json({ status: "failed" }) : fail(status, error, message);
}
