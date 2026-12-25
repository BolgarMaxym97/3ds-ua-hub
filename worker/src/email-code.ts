// A code sent to the author's email, for submissions made without a browser (the MCP server, mcp/).
//
// POST /v1/submissions/code {email} - a 6-digit code goes there -> 204
// POST /v1/submissions {..., email_code} - the code instead of Turnstile (src/submissions.ts). For an
//   update it is the owner's confirmation as well, when the email is the owner's.
//
// One code, one submission; a mistake in the form leaves the code for the next try.

import type { Outbound } from "./outbound";
import { isEmail } from "./submission-form";
import { CLOSED_MESSAGES, fail, hmac, isoIn, json, today } from "./submissions";

const MAX_BODY = 1024;
const CODE_MINUTES = 15;
const RESEND_MINUTES = 1;
const MAX_ATTEMPTS = 5;
// Brevo's free plan sends 300 letters a day; the owners' codes (src/owner.ts) have a count of their own.
export const MAX_PER_EMAIL_DAY = 5;
export const MAX_PER_IP_DAY = 5;
export const MAX_PER_DAY = 40;

export async function sendEmailCode(request: Request, env: Env, out: Outbound): Promise<Response> {
  const ip = request.headers.get("CF-Connecting-IP") ?? "none";
  if (!(await env.SUBMIT_LIMIT.limit({ key: ip })).success) return fail(429, "RATE_LIMIT", "Забагато спроб. Зачекайте хвилину.");
  if (!env.IP_SALT_KEY) return fail(503, "MISCONFIGURED", "Завантаження ще не налаштоване.");
  if (env.UPLOADS_ENABLED !== "true") return json({ error: "CLOSED", reason: "disabled", message: CLOSED_MESSAGES.disabled }, 503);

  const text = await request.text();
  let email = "";
  try {
    const raw = text.length <= MAX_BODY ? (JSON.parse(text) as { email?: unknown } | null) : null;
    if (typeof raw?.email === "string") email = raw.email.trim().toLowerCase();
  } catch {
    /* refused below */
  }
  if (!isEmail(email)) return fail(400, "BAD_EMAIL", "Вкажіть справжню адресу пошти.");

  const emailHash = await hashOf(env, email);
  const last = await env.DB.prepare("SELECT 1 FROM email_codes WHERE email_hash = ? AND sent_at > ?").bind(emailHash, isoIn(-RESEND_MINUTES)).first();
  if (last) return fail(429, "TOO_SOON", "Код уже надіслано. Новий можна попросити за хвилину.");

  const day = today();
  const limits: [key: string, max: number][] = [
    [`email:${emailHash}`, MAX_PER_EMAIL_DAY],
    [`ip:${await hmac(env.IP_SALT_KEY, `${day}|${ip}`)}`, MAX_PER_IP_DAY],
    ["all", MAX_PER_DAY],
  ];
  const { results } = await env.DB.prepare("SELECT key, sent FROM email_code_sends WHERE day = ? AND key IN (?, ?, ?)")
    .bind(day, ...limits.map(([key]) => key))
    .all<{ key: string; sent: number }>();
  if (limits.some(([key, max]) => (results.find((r) => r.key === key)?.sent ?? 0) >= max)) {
    return fail(429, "CODE_DAILY_LIMIT", "На сьогодні кодів досить. Спробуйте завтра або надішліть переклад через сайт.");
  }

  const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, "0");
  await env.DB.batch([
    env.DB.prepare("INSERT OR REPLACE INTO email_codes (email_hash, code_hash, attempts, sent_at, expires_at) VALUES (?, ?, 0, ?, ?)")
      .bind(emailHash, await codeHash(env, email, code), isoIn(0), isoIn(CODE_MINUTES)),
    ...limits.map(([key]) =>
      env.DB.prepare("INSERT INTO email_code_sends (day, key, sent) VALUES (?, ?, 1) ON CONFLICT (day, key) DO UPDATE SET sent = sent + 1").bind(day, key),
    ),
  ]);
  // Local dev has no Brevo key: the code goes to the log instead.
  if (!env.BREVO_API_KEY) console.log(`submission code: ${code}`);
  await out.sendEmail(email, `Код ${code} для заявки на переклад — UA HUB`, letter(code));
  return new Response(null, { status: 204 });
}

// Why the code does not fit this email, or null when it does. A wrong one costs an attempt.
export async function emailCodeProblem(env: Env, email: string, code: string): Promise<Response | null> {
  const emailHash = await hashOf(env, email);
  // counted before it is compared, so that tries sent at once are all counted
  const row = await env.DB.prepare("UPDATE email_codes SET attempts = attempts + 1 WHERE email_hash = ? AND expires_at > ? AND attempts < ? RETURNING code_hash")
    .bind(emailHash, isoIn(0), MAX_ATTEMPTS)
    .first<{ code_hash: string }>();
  if (!row) return expired();
  if (row.code_hash !== (await codeHash(env, email, code))) return fail(403, "BAD_CODE", "Код не підходить. Перевірте лист і пошту в заявці.");
  await env.DB.prepare("UPDATE email_codes SET attempts = 0 WHERE email_hash = ? AND code_hash = ?").bind(emailHash, row.code_hash).run();
  return null;
}

// Uses the code up, right before the submission is made; a problem when another request was first.
export async function useEmailCode(env: Env, email: string, code: string): Promise<Response | null> {
  const used = await env.DB.prepare("DELETE FROM email_codes WHERE email_hash = ? AND code_hash = ? RETURNING 1 AS ok")
    .bind(await hashOf(env, email), await codeHash(env, email, code))
    .first();
  return used ? null : expired();
}

// The hourly Cron.
export async function sweepEmailCodes(db: D1Database): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM email_codes WHERE expires_at < ?").bind(isoIn(0)),
    db.prepare("DELETE FROM email_code_sends WHERE day < ?").bind(today()),
  ]);
}

function expired(): Response {
  return fail(410, "CODE_EXPIRED", "Код застарів або вже використаний. Попросіть новий.");
}

function hashOf(env: Env, email: string): Promise<string> {
  return hmac(env.IP_SALT_KEY!, `email|${email}`);
}

function codeHash(env: Env, email: string, code: string): Promise<string> {
  return hmac(env.IP_SALT_KEY!, `code|${email}|${code}`);
}

function letter(code: string): string {
  return [
    `Ваш код для заявки на переклад: ${code}`,
    "",
    `Скажіть його своєму ШІ-агенту, який надсилає переклад у 3DS UA Hub. Код діє ${CODE_MINUTES} хвилин, на одну заявку.`,
    "Називаючи код, ви погоджуєтесь надіслати саме ту заявку, яку агент вам показав.",
    "",
    "Якщо ви нічого не надсилали, просто проігноруйте цей лист і нікому не кажіть код.",
    "",
    "UA HUB — українські переклади ігор",
  ].join("\n");
}
