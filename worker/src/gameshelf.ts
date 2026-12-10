// Translations from Game Shelf (gameshelf.com.ua), the website where Ukrainian teams publish them.
// Its hub API (docs: gameshelf.com.ua/api/v1/hub3ds/docs.md) lists the 3DS translations their
// authors offered to the Hub. Each one we do not have yet goes through the same road as an upload
// from our website: a submission, the files in incoming/<id>/, finalize, the GitHub Action's check,
// the moderator's ✅ / ❌ in Telegram. Only new translations: a new file of one we have is not taken.
//
// checkGameShelf - the hourly Cron: reads the catalog (an unchanged one is a 304), queues what is new
//                  and starts the import Action (.github/workflows/import-gameshelf.yml) for a few.
// For the Action, signed with VERDICT_HMAC like the check (src/action-auth.ts):
// GET  /v1/import/gs/<gs_id>             - the translation as Game Shelf described it
// GET  /v1/import/gs/<gs_id>/file/<key>  - one of its files, from Game Shelf with our key (it stays here)
// POST /v1/import/gs/<gs_id>/submission  - the form the Action made -> {id, token, slug}; the files
//                                          then go through the public PUT / finalize with that token
// POST /v1/import/gs/<gs_id>/result      - {error}: the import failed before it made a submission

import { verifyRequest } from "./action-auth";
import type { Outbound } from "./outbound";
import { closedReason, readUsage } from "./quota";
import { checkForm, slugify } from "./submission-form";
import {
  CLOSED_MESSAGES, fail, insert, json, newOwnerToken, newSlugProblem, notAllowed, randomHex, sha256hex, shotsSize, slugFor,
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
  item_json: string | null;
}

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
    env.DB.prepare("SELECT gs_id FROM gameshelf_items").all<{ gs_id: number }>(),
    env.DB.prepare("SELECT DISTINCT title_id FROM variants").all<{ title_id: string }>(),
    env.DB.prepare("SELECT slug FROM translations").all<{ slug: string }>(),
  ]);
  const seen = new Set(known.results.map((r) => r.gs_id));
  const ourTids = new Set(tids.results.map((r) => r.title_id.toUpperCase()));
  const ourSlugs = new Set(slugs.results.map((r) => r.slug));

  const inserts = items
    .filter((item) => !seen.has(item.id))
    .map((item) => {
      const skip =
        item.kind !== "patch"
          ? "CIA: сайт приймає лише Luma-патчі."
          : item.variants.some((v) => ourTids.has(v.tid.toUpperCase())) || ourSlugs.has(slugify(item.title))
            ? "Уже в каталозі."
            : null;
      return env.DB.prepare(
        "INSERT INTO gameshelf_items (gs_id, revision, slug, title, status, note, item_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).bind(item.id, item.revision, item.slug, item.title, skip ? "skipped" : "queued", skip, skip ? null : JSON.stringify(item));
    });
  // The ETag only once the new items are in: a failure here reads the whole catalog again next hour.
  await env.DB.batch([...inserts, saveState(response.headers.get("ETag"))]);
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

  const { results } = await env.DB.prepare(
    `SELECT gs_id FROM gameshelf_items WHERE status = 'queued' AND attempts < ? AND (attempts = 0 OR updated_at < ?)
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

  const row = await env.DB.prepare("SELECT gs_id, status, attempts, title, item_json FROM gameshelf_items WHERE gs_id = ?").bind(Number(id)).first<ItemRow>();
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

  const slug = slugFor(form.meta);
  const taken = await newSlugProblem(env.DB, slug);
  if (taken) return refuse(env, out, row, taken.status, "SLUG", ((await taken.json()) as { message: string }).message);

  const id = randomHex(8);
  const token = newOwnerToken();
  await insert(env.DB, { id, kind: "new", slug, form, tokenHash: await sha256hex(token), ipHash: "gameshelf", gsId: row.gs_id });
  await env.DB.prepare(
    `UPDATE gameshelf_items SET status = 'submitted', submission_id = ?, item_json = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
     WHERE gs_id = ?`,
  ).bind(id, row.gs_id).run();
  return json({ id, token, slug, kind: "new" }, 201);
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
