// The owner of a translation proves it with a code sent to their email before sending an update.
//
// POST /v1/owners/code   {slug, email}       - the owner's email: a 6-digit code goes there -> 204
// POST /v1/owners/verify {slug, email, code} - the right code -> 204; the update may go for 3 hours
//
// POST /v1/submissions (kind "update") then looks for a confirmed code (ownerConfirmed) and uses it
// up (useOwnerCode). Translations published before the email was kept answer NO_OWNER_EMAIL: their
// update still goes with the owner's token (src/submissions.ts).

import type { Outbound } from "./outbound";
import { fail, isoIn, notAllowed, sha256hex } from "./submissions";

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CODE = /^\d{6}$/;
const MAX_BODY = 1024;
const CODE_MINUTES = 15;
const CONFIRMED_MINUTES = 3 * 60;
const RESEND_SECONDS = 60;
const MAX_ATTEMPTS = 5;
// Brevo's free plan sends 300 letters a day, status letters included: codes take at most a third.
export const MAX_CODES_PER_SLUG_DAY = 5;
export const MAX_CODES_PER_DAY = 100;

interface CodeRow {
  code_hash: string;
  attempts: number;
  sent_at: string;
  expires_at: string;
  verified_at: string | null;
}

// As the form keeps it (src/submission-form.ts): trimmed, lowercase.
export function normalEmail(email: string): string {
  return email.trim().toLowerCase();
}

export async function handleOwners(request: Request, env: Env, out: Outbound): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (pathname !== "/v1/owners/code" && pathname !== "/v1/owners/verify") return null;
  if (request.method !== "POST") return notAllowed(["POST"]);
  const { success } = await env.SUBMIT_LIMIT.limit({ key: request.headers.get("CF-Connecting-IP") ?? "none" });
  if (!success) return fail(429, "RATE_LIMIT", "Забагато спроб. Зачекайте хвилину.");

  const body = await readBody(request);
  if (!body) return fail(400, "BAD_JSON", "Не вдалося прочитати запит.");
  const owner = await ownerOf(env.DB, body.slug, body.email);
  if (owner instanceof Response) return owner;
  return pathname === "/v1/owners/code" ? sendCode(env, out, owner) : verify(env.DB, owner, body.code);
}

// A code confirmed for this translation (so by its owner's email), not yet used or stale.
export async function ownerConfirmed(db: D1Database, slug: string): Promise<boolean> {
  const row = await db.prepare("SELECT 1 FROM owner_codes WHERE slug = ? AND verified_at IS NOT NULL AND expires_at > ?")
    .bind(slug, isoIn(0))
    .first();
  return row !== null;
}

// One update per code.
export async function useOwnerCode(db: D1Database, slug: string): Promise<void> {
  await db.prepare("DELETE FROM owner_codes WHERE slug = ?").bind(slug).run();
}

// The hourly Cron.
export async function sweepOwnerCodes(db: D1Database): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM owner_codes WHERE expires_at < ?").bind(isoIn(0)),
    db.prepare("DELETE FROM owner_code_sends WHERE day < ?").bind(today()),
  ]);
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

async function readBody(request: Request): Promise<{ slug: string; email: string; code: string } | null> {
  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_BODY) return null;
  const text = await request.text();
  if (text.length > MAX_BODY) return null;
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
    return { slug: str(raw.slug), email: normalEmail(str(raw.email)), code: str(raw.code) };
  } catch {
    return null;
  }
}

async function ownerOf(db: D1Database, slug: string, email: string): Promise<{ slug: string; email: string } | Response> {
  const translation = SLUG.test(slug)
    ? await db.prepare("SELECT owner_email, owner_token_hash FROM translations WHERE slug = ?")
        .bind(slug)
        .first<{ owner_email: string | null; owner_token_hash: string | null }>()
    : null;
  if (!translation) return fail(404, "NO_TRANSLATION", "Такого перекладу в каталозі немає.");
  if (!translation.owner_email) {
    return translation.owner_token_hash
      ? fail(409, "NO_OWNER_EMAIL", "Цей переклад опубліковано ще до підтвердження поштою: оновіть його один раз із токеном власника, далі вистачить пошти.")
      : fail(403, "NO_OWNER", "Цей переклад додано вручну, тож оновити його через сайт не вийде. Напишіть мені — оновлю сам.");
  }
  if (email !== translation.owner_email) {
    return fail(403, "EMAIL_MISMATCH", "Це не та пошта, з якої надсилали переклад. Вкажіть ту саму адресу або напишіть мені.");
  }
  return { slug, email };
}

async function sendCode(env: Env, out: Outbound, owner: { slug: string; email: string }): Promise<Response> {
  const last = await env.DB.prepare("SELECT sent_at FROM owner_codes WHERE slug = ?").bind(owner.slug).first<{ sent_at: string }>();
  if (last && last.sent_at > isoIn(-RESEND_SECONDS / 60)) return fail(429, "TOO_SOON", "Код уже надіслано. Новий можна попросити за хвилину.");
  const day = today();
  const sends = await env.DB.prepare("SELECT COALESCE(SUM(sent), 0) AS total, COALESCE(SUM(CASE WHEN slug = ? THEN sent END), 0) AS mine FROM owner_code_sends WHERE day = ?")
    .bind(owner.slug, day)
    .first<{ total: number; mine: number }>();
  if ((sends?.mine ?? 0) >= MAX_CODES_PER_SLUG_DAY) return fail(429, "CODE_DAILY_LIMIT", "На сьогодні кодів досить. Спробуйте завтра або напишіть мені.");
  if ((sends?.total ?? 0) >= MAX_CODES_PER_DAY) return fail(429, "CODE_DAILY_LIMIT", "Сьогодні надіслано забагато кодів. Спробуйте завтра або напишіть мені.");

  const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, "0");
  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR REPLACE INTO owner_codes (slug, code_hash, attempts, sent_at, expires_at, verified_at)
       VALUES (?, ?, 0, ?, ?, NULL)`,
    ).bind(owner.slug, await sha256hex(code), isoIn(0), isoIn(CODE_MINUTES)),
    env.DB.prepare("INSERT INTO owner_code_sends (day, slug, sent) VALUES (?, ?, 1) ON CONFLICT (day, slug) DO UPDATE SET sent = sent + 1").bind(day, owner.slug),
  ]);
  // Local dev has no Brevo key: the code goes to the log instead.
  if (!env.BREVO_API_KEY) console.log(`owner code for ${owner.slug}: ${code}`);
  await out.sendEmail(owner.email, `Код ${code} для оновлення перекладу — UA HUB`, codeLetter(code));
  return new Response(null, { status: 204 });
}

async function verify(db: D1Database, owner: { slug: string }, code: string): Promise<Response> {
  const row = await db.prepare("SELECT * FROM owner_codes WHERE slug = ?").bind(owner.slug).first<CodeRow>();
  if (!row || row.expires_at < isoIn(0)) return fail(410, "CODE_EXPIRED", "Код застарів. Попросіть новий.");
  if (row.verified_at) return new Response(null, { status: 204 });
  if (CODE.test(code) && (await sha256hex(code)) === row.code_hash) {
    await db.prepare("UPDATE owner_codes SET verified_at = ?, expires_at = ? WHERE slug = ?").bind(isoIn(0), isoIn(CONFIRMED_MINUTES), owner.slug).run();
    return new Response(null, { status: 204 });
  }
  if (row.attempts + 1 >= MAX_ATTEMPTS) {
    await db.prepare("DELETE FROM owner_codes WHERE slug = ?").bind(owner.slug).run();
    return fail(410, "CODE_EXPIRED", "Забагато невдалих спроб. Попросіть новий код.");
  }
  await db.prepare("UPDATE owner_codes SET attempts = attempts + 1 WHERE slug = ?").bind(owner.slug).run();
  return fail(403, "BAD_CODE", "Код не підходить. Перевірте лист.");
}

function codeLetter(code: string): string {
  return [
    `Ваш код для оновлення перекладу: ${code}`,
    "",
    `Введіть його на сторінці завантаження. Код діє ${CODE_MINUTES} хвилин.`,
    "Якщо ви нічого не оновлювали, просто проігноруйте цей лист.",
    "",
    "UA HUB — українські переклади ігор",
  ].join("\n");
}
