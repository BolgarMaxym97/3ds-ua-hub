// Translations people upload through the website.
//
// GET  /v1/upload/status                    - is the form open: {open, reason, turnstile}
// POST /v1/submissions                      - Turnstile + the form; reserves space -> {id, token, slug}
//                                              (without a browser: a code from a letter instead of Turnstile)
// POST /v1/submissions/code                 - sends that code - email-code.ts
//                                              (a CIA by link: the link is tried first, nothing to upload but the pictures)
// PUT  /v1/submissions/<id>/<patch|icon|banner> - one file, streamed into R2 incoming/<id>/
// POST /v1/submissions/<id>/finalize        - quick checks on what arrived -> validating
// POST /v1/submissions/<id>/problem         - the browser says why the files did not get through (upload_error)
// GET  /v1/submissions/<id>                 - status and report
// GET  /v1/submissions/mine                 - every submission the hub_subs cookie lists
//
// <id> needs the token POST returned: as `Authorization: Bearer`, or from the cookie. The Worker
// never unpacks the archive (10 ms of CPU): it reads the zip's directory with two range requests
// and runs the same rules as the browser; the GitHub Action checks the bytes later.

import {
  checkForm, isShot, MAX_CIA_BYTES, MAX_SHOTS, PART_LIMITS, PARTS, SHOT_PARTS, slugify,
  type DeclaredFile, type DeclaredShot, type SubmissionForm, type SubmissionFormat, type SubmissionMeta, type SubmissionVariant, type UploadPart,
} from "./submission-form";
import { EMPTY_SHA256 } from "./action-auth";
import { probeLink, type LinkProblem } from "./link";
import { checkWebImage, IMAGES, WEB_IMAGE } from "./validate/content";
import { closedReason, MAX_PER_IP_DAY, readUsage, recordUsage } from "./quota";
import { handleAction } from "./action";
import { emailCodeProblem, sendEmailCode, sweepEmailCodes, useEmailCode } from "./email-code";
import { ownerConfirmed, sweepOwnerCodes, useOwnerCode } from "./owner";
import { failureOf, notifyBackup, notifyFailure, notifyModerator } from "./telegram";
import type { Outbound } from "./outbound";
import { checkImage } from "./validate/content";
import { checkStructure, type Issue } from "./validate/rules";
import { locateDirectory, parseDirectory, TAIL_SIZE, ZipError } from "./validate/zip";

const COOKIE = "hub_subs";
const COOKIE_MAX = 20;
const ID = /^[0-9a-f]{16}$/;
const TOKEN = /^uah_[A-Za-z0-9_-]{32}$/;
const MAX_FORM_BYTES = 16 * 1024;
const MAX_DIRECTORY_BYTES = 4 * 1024 * 1024;
const MAX_PROBLEM_BYTES = 1024;
const RESERVE_MINUTES = 60; // to send the files
const VALIDATE_MINUTES = 30; // for the GitHub Action to answer

export function incomingKey(id: string, part: UploadPart): string {
  return `incoming/${id}/${part}.${part === "patch" ? "zip" : part === "web" ? "img" : "png"}`;
}

export function declaredShots(row: Pick<Row, "shots_json">): DeclaredShot[] {
  return JSON.parse(row.shots_json ?? "[]") as DeclaredShot[];
}

// The files this submission uploads: the three it must (two for a CIA by link), its screenshots,
// its website picture.
export function uploadParts(row: Pick<Row, "shots_json" | "web_size" | "format">): UploadPart[] {
  return [...PARTS.filter((p) => p !== "patch" || row.format !== "cia"), ...SHOT_PARTS.slice(0, declaredShots(row).length), ...(row.web_size ? (["web"] as const) : [])];
}

// What the form said about one of them: size and sha256. null for a screenshot it did not declare.
export function declaredFile(row: Row, part: UploadPart): DeclaredFile | null {
  if (isShot(part)) return declaredShots(row)[Number(part.slice(4)) - 1] ?? null;
  if (part === "web") return row.web_size && row.web_sha256 ? { size: row.web_size, sha256: row.web_sha256 } : null;
  return { size: row[`${part}_size`], sha256: row[`${part}_sha256`] };
}

interface Row {
  id: string;
  kind: "new" | "update";
  slug: string;
  status: string;
  meta_json: string;
  variants_json: string;
  patch_size: number;
  patch_sha256: string;
  icon_size: number;
  icon_sha256: string;
  banner_size: number;
  banner_sha256: string;
  shots_json: string;
  shots_size: number;
  web_size: number | null;
  web_sha256: string | null;
  format: SubmissionFormat; // migrations/0015
  cia_url: string | null;
  report_json: string | null;
  reject_reason: string | null;
  token_hash: string;
  email: string | null;
  created_at: string;
  updated_at: string;
  expires_at: string | null;
  notified_at?: string | null;
  backup_notified_at?: string | null; // migrations/0021
  source?: "gameshelf" | null; // migrations/0014: null - the website
  gs_id?: number | null;
  upload_error?: string | null; // migrations/0019
}

// Game Shelf's updates bring only the files: the translation's pictures in the Hub stay.
export function keepsPictures(row: Row): boolean {
  return row.kind === "update" && row.source === "gameshelf";
}

export interface Report {
  issues: Issue[];
  entries: number;
  unpacked: number;
  titles: { tid: string; files: number; size: number }[];
  // From the GitHub Action:
  stats?: { entries: number; unpacked: number; ipsRecords: number; romfsFiles: number; romfsSize: number };
  tree?: string;
  outputs?: {
    variants: { tid: string; size: number; sha256: string }[];
    icon: { size: number; sha256: string };
    banner: { size: number; sha256: string };
    shots?: { size: number; sha256: string }[]; // cleaned, in the declared order
    web?: { size: number; sha256: string; type: "jpg" | "png" } | null; // cleaned
  };
}

export async function handleSubmissions(request: Request, env: Env, ctx: ExecutionContext, out: Outbound): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (pathname === "/v1/upload/status") return request.method === "GET" ? uploadStatus(env) : notAllowed(["GET"]);
  if (pathname === "/v1/submissions") return request.method === "POST" ? create(request, env, out) : notAllowed(["POST"]);
  if (pathname === "/v1/submissions/code") return request.method === "POST" ? sendEmailCode(request, env, out) : notAllowed(["POST"]);
  if (pathname === "/v1/submissions/mine") return request.method === "GET" ? mine(request, env) : notAllowed(["GET"]);

  const fromAction = await handleAction(request, env, ctx, out);
  if (fromAction) return fromAction;

  const match = /^\/v1\/submissions\/([0-9a-f]{16})(?:\/(patch|icon|banner|shot[1-6]|web|finalize|problem))?$/.exec(pathname);
  if (!match) return null;
  const [, id, action] = match;
  if (!(await allowed(env.API_LIMIT, request))) return fail(429, "RATE_LIMIT", "Забагато запитів. Зачекайте хвилину.");
  if (action === undefined) return request.method === "GET" ? status(request, env, id) : notAllowed(["GET"]);
  if (action === "finalize") return request.method === "POST" ? finalize(request, env, ctx, out, id) : notAllowed(["POST"]);
  if (action === "problem") return request.method === "POST" ? problem(request, env, id) : notAllowed(["POST"]);
  return request.method === "PUT" ? upload(request, env, id, action as UploadPart) : notAllowed(["PUT"]);
}

async function uploadStatus(env: Env): Promise<Response> {
  const usage = await readUsage(env);
  const reason = closedReason(env, usage, PART_LIMITS.patch * 2 + PART_LIMITS.icon + PART_LIMITS.banner + MAX_SHOTS * IMAGES.shot.maxBytes + WEB_IMAGE.maxBytes);
  return json({ open: reason === null, reason, turnstile: env.TURNSTILE_SITE_KEY }, 200, { "Cache-Control": "no-store" });
}

async function create(request: Request, env: Env, out: Outbound): Promise<Response> {
  if (!(await allowed(env.SUBMIT_LIMIT, request))) return fail(429, "RATE_LIMIT", "Забагато спроб. Зачекайте хвилину.");
  if (!env.IP_SALT_KEY) return fail(503, "MISCONFIGURED", "Завантаження ще не налаштоване.");
  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_FORM_BYTES) return fail(413, "FORM_TOO_LARGE", "Форма завелика.");
  const text = await request.text();
  if (text.length > MAX_FORM_BYTES) return fail(413, "FORM_TOO_LARGE", "Форма завелика.");

  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return fail(400, "BAD_JSON", "Не вдалося прочитати форму.");
  }
  const { form, errors } = checkForm(raw);
  if (!form) return json({ error: "BAD_FORM", message: errors[0].message, errors }, 400);

  const ip = request.headers.get("CF-Connecting-IP");
  // Sent without a browser: the code proves the email, so a person, and an update's owner.
  const emailCode = typeof raw.email_code === "string" ? raw.email_code.trim() : null;
  if (emailCode !== null) {
    const problem = await emailCodeProblem(env, form.email ?? "", emailCode);
    if (problem) return problem;
  } else if (!(await out.verifyTurnstile(typeof raw.turnstile === "string" ? raw.turnstile : "", ip))) {
    return fail(403, "TURNSTILE", "Перевірка «я не робот» не пройшла. Оновіть сторінку й спробуйте ще раз.");
  }

  // a CIA by link: its server must hand out the file itself, of a size the app can take
  let ciaSize = 0;
  if (form.cia_url !== null) {
    const probe = await probeLink(form.cia_url, null, out.link);
    if ("problem" in probe) return json({ error: "BAD_LINK", message: linkMessage(probe.problem), errors: [{ field: "cia_url", message: linkMessage(probe.problem) }] }, 400);
    if (probe.size > MAX_CIA_BYTES) return fail(400, "LINK_TOO_BIG", "CIA більший за 4 ГБ: застосунок такий не встановить.");
    if (probe.size < 0x2020) return fail(400, "LINK_TOO_SMALL", "За посиланням надто малий файл для CIA.");
    ciaSize = probe.size;
  }

  // as quota.ts counts it (a CIA by link takes no room in R2)
  const declared = (form.files.patch?.size ?? 0) * 2 + form.files.icon.size + form.files.banner.size + shotsSize(form.shots) + (form.web?.size ?? 0);
  const reason = closedReason(env, await readUsage(env), declared);
  if (reason) return json({ error: "CLOSED", reason, message: CLOSED_MESSAGES[reason] }, 503);

  const ipHash = await hmac(env.IP_SALT_KEY, `${today()}|${ip ?? "none"}`);
  const sent = await env.DB.prepare("SELECT COUNT(*) AS n FROM submissions WHERE ip_hash = ?").bind(ipHash).first<{ n: number }>();
  if ((sent?.n ?? 0) >= MAX_PER_IP_DAY) {
    return fail(429, "DAILY_LIMIT", `З однієї адреси можна надіслати ${MAX_PER_IP_DAY} заявки на добу. Спробуйте завтра або напишіть мені.`);
  }

  const target = await submissionTarget(request, env, raw, form, emailCode !== null);
  if (target instanceof Response) return target;
  // Used up only now: whatever was refused above leaves the code for the next try.
  if (emailCode !== null) {
    const used = await useEmailCode(env, form.email ?? "", emailCode);
    if (used) return used;
  }
  const { kind, slug, token } = target;

  const id = randomHex(8);
  await insert(env.DB, { id, kind, slug, form, tokenHash: await sha256hex(token), ipHash, ciaSize });

  const headers = { "Set-Cookie": cookieWith(request, id, token) };
  return json({ id, token, slug, kind }, 201, headers);
}

// A new translation gets its key from the title. An update names its translation and proves
// ownership with a code its owner confirmed by email (src/owner.ts); a translation published before
// the email was kept, with the owner's token - typed in, or found in the cookie when the first
// submission came from this browser, which then stays the submission's token as before. Otherwise
// a submission gets a fresh token of its own: it opens the submission's status, nothing more.
async function submissionTarget(
  request: Request,
  env: Env,
  raw: Record<string, unknown>,
  form: SubmissionForm,
  emailProven: boolean, // by a code sent with the form (src/email-code.ts)
): Promise<{ kind: "new" | "update"; slug: string; token: string } | Response> {
  if (raw.kind !== "update") {
    const slug = slugFor(form.meta);
    return (await newSlugProblem(env.DB, slug)) ?? { kind: "new", slug, token: newToken() };
  }

  const slug = typeof raw.slug === "string" ? raw.slug.trim() : "";
  const existing = /^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)
    ? await env.DB.prepare("SELECT version, kind, owner_email, owner_token_hash FROM translations WHERE slug = ?")
        .bind(slug)
        .first<{ version: string; kind: "patch" | "cia"; owner_email: string | null; owner_token_hash: string | null }>()
    : null;
  if (!existing) return fail(404, "NO_TRANSLATION", "Такого перекладу в каталозі немає. Перевірте назву з адреси сторінки перекладу.");
  const byEmail = existing.owner_email !== null;
  let token = newToken();
  if (byEmail) {
    if (emailProven && form.email !== existing.owner_email) {
      return fail(403, "EMAIL_MISMATCH", "Це не та пошта, з якої надсилали переклад. Вкажіть ту саму адресу або напишіть мені.");
    }
    if (form.email !== existing.owner_email || !(emailProven || (await ownerConfirmed(env.DB, slug)))) {
      return fail(403, "OWNER_NOT_CONFIRMED", "Підтвердьте пошту власника кодом з листа (крок 1).");
    }
  } else if (!existing.owner_token_hash) {
    return fail(403, "NO_OWNER", "Цей переклад додано вручну, тож оновити його через сайт не вийде. Напишіть мені — оновлю сам.");
  } else {
    const ownerToken = await legacyOwner(request, raw, existing.owner_token_hash);
    if (!ownerToken) return fail(403, "BAD_OWNER_TOKEN", typeof raw.owner_token === "string" && raw.owner_token.trim() ? "Токен власника не підходить до цього перекладу." : "Вкажіть токен власника: його показали після першої заявки.");
    token = ownerToken; // publish.ts checks the update against it
  }
  if (existing.kind !== form.format) {
    return fail(409, "KIND_MISMATCH", existing.kind === "cia" ? "Це CIA: оновлення теж має бути посиланням на CIA." : "Це Luma-патч: оновлення теж має бути патчем.");
  }
  if (form.meta.version === existing.version) return fail(409, "SAME_VERSION", `Версія ${existing.version} уже в каталозі. Вкажіть нову версію.`);
  if (await pending(env.DB, slug)) return fail(409, "SLUG_PENDING", "Попереднє оновлення ще чекає на перевірку.");
  // Used up only now: a mistake in the form above leaves the code for the next try.
  if (byEmail && !emailProven) await useOwnerCode(env.DB, slug);
  return { kind: "update", slug, token };
}

// The owner's token of a translation published before the email was kept, or null.
async function legacyOwner(request: Request, raw: Record<string, unknown>, ownerTokenHash: string): Promise<string | null> {
  const typed = typeof raw.owner_token === "string" ? raw.owner_token.trim() : "";
  const candidates = [typed, ...readCookie(request).map((e) => e.token)].filter((t) => TOKEN.test(t));
  for (const candidate of candidates) {
    if ((await sha256hex(candidate)) === ownerTokenHash) return candidate;
  }
  return null;
}

function pending(db: D1Database, slug: string) {
  return db.prepare("SELECT 1 FROM submissions WHERE slug = ? AND status IN ('reserved', 'validating', 'review')").bind(slug).first();
}

// Why a new translation cannot take this key, or null when it can.
export async function newSlugProblem(db: D1Database, slug: string): Promise<Response | null> {
  if (await db.prepare("SELECT 1 FROM translations WHERE slug = ?").bind(slug).first()) {
    return fail(409, "SLUG_TAKEN", "Переклад цієї гри вже є в каталозі. Якщо він ваш, виберіть «Оновлення мого перекладу»; якщо ні — напишіть мені.");
  }
  if (await pending(db, slug)) return fail(409, "SLUG_PENDING", "Заявка на цю гру вже чекає на перевірку. Напишіть мені, якщо це не ваша.");
  return null;
}

export function newToken(): string {
  return `uah_${base64url(crypto.getRandomValues(new Uint8Array(24)))}`;
}

export async function insert(
  db: D1Database,
  s: { id: string; kind: "new" | "update"; slug: string; form: SubmissionForm; tokenHash: string; ipHash: string; gsId?: number; ciaSize?: number },
): Promise<void> {
  const { form } = s;
  // a CIA by link: its size as the server gave it; its sha256 comes with the Action's verdict
  const patch = form.files.patch ?? { size: s.ciaSize ?? 0, sha256: EMPTY_SHA256 };
  await db
    .prepare(
      `INSERT INTO submissions (id, kind, slug, status, meta_json, variants_json, patch_size, patch_sha256, icon_size, icon_sha256,
                                banner_size, banner_sha256, shots_json, shots_size, web_size, web_sha256, token_hash, email, ip_hash, expires_at,
                                source, gs_id, format, cia_url)
       VALUES (?, ?, ?, 'reserved', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      s.id, s.kind, s.slug, JSON.stringify(form.meta), JSON.stringify(form.variants),
      patch.size, patch.sha256, form.files.icon.size, form.files.icon.sha256,
      form.files.banner.size, form.files.banner.sha256, JSON.stringify(form.shots), shotsSize(form.shots), form.web?.size ?? null, form.web?.sha256 ?? null, s.tokenHash, form.email, s.ipHash, isoIn(RESERVE_MINUTES),
      s.gsId === undefined ? null : "gameshelf", s.gsId ?? null, form.format, form.cia_url,
    )
    .run();
}

export function shotsSize(shots: DeclaredShot[]): number {
  return shots.reduce((n, s) => n + s.size, 0);
}

async function upload(request: Request, env: Env, id: string, part: UploadPart): Promise<Response> {
  const auth = await authorize(request, env, id);
  if (!auth) return fail(404, "NOT_FOUND", "Заявку не знайдено.");
  const { row } = auth;
  if (row.status !== "reserved" || expired(row)) {
    await noteUploadError(env.DB, id, `NOT_OPEN ${part}: the time to send the files is over`);
    return fail(409, "NOT_OPEN", "Час на завантаження файлів минув. Почніть заявку заново.");
  }

  const declared = uploadParts(row).includes(part) ? declaredFile(row, part) : null;
  if (!declared) return fail(400, "NOT_DECLARED", "Цього файлу немає в заявці.");
  if (Number(request.headers.get("Content-Length")) !== declared.size || request.body === null) {
    await noteUploadError(env.DB, id, `SIZE_MISMATCH ${part}: got ${Number(request.headers.get("Content-Length"))}, declared ${declared.size}`);
    return fail(400, "SIZE_MISMATCH", `${part}: розмір не той, що в заявці.`);
  }
  try {
    // R2 compares the bytes with the sha256 itself, so this Worker only passes the stream through.
    await env.FILES.put(incomingKey(id, part), request.body, {
      sha256: declared.sha256,
      httpMetadata: { contentType: part === "patch" ? "application/zip" : "image/png" },
    });
  } catch (e) {
    // R2's own words: a wrong checksum, a broken connection and an R2 outage all end up here
    await noteUploadError(env.DB, id, `CHECKSUM ${part}: ${e instanceof Error ? e.message : String(e)}`);
    return fail(400, "CHECKSUM", `${part}: файл пошкодився під час завантаження. Спробуйте ще раз.`);
  }
  return new Response(null, { status: 204 });
}

// What only the browser knows: the connection broke, or the Worker itself fell over.
async function problem(request: Request, env: Env, id: string): Promise<Response> {
  const auth = await authorize(request, env, id);
  if (!auth) return fail(404, "NOT_FOUND", "Заявку не знайдено.");
  const text = await request.text();
  let raw: Record<string, unknown> | null = null;
  try {
    if (text.length <= MAX_PROBLEM_BYTES) raw = JSON.parse(text) as Record<string, unknown> | null;
  } catch {
    /* refused below */
  }
  const { code, step, sent } = raw ?? {};
  const known = step === "finalize" || uploadParts(auth.row).includes(step as UploadPart);
  if (typeof code !== "string" || !/^[A-Z0-9_]{1,40}$/.test(code) || !known || !Number.isSafeInteger(sent) || (sent as number) < 0) {
    return fail(400, "BAD_PROBLEM", "Не вдалося прочитати звіт.");
  }
  const size = step === "finalize" ? null : declaredFile(auth.row, step as UploadPart)?.size;
  await noteUploadError(env.DB, id, `${code} ${step as string}: browser${size ? `, sent ${sent as number} of ${size}` : ""}`);
  return new Response(null, { status: 204 });
}

// Only while the files are awaited: a late report never touches a submission that got through.
// A failed note must not change the answer the author gets.
async function noteUploadError(db: D1Database, id: string, text: string): Promise<void> {
  try {
    await db.prepare("UPDATE submissions SET upload_error = ? WHERE id = ? AND status = 'reserved'").bind(`${isoIn(0)} ${text}`.slice(0, 500), id).run();
  } catch {
    /* the note is only for the moderator */
  }
}

// The declared files R2 does not hold in full.
async function missingParts(bucket: R2Bucket, row: Row): Promise<UploadPart[]> {
  const parts = uploadParts(row);
  const heads = await Promise.all(parts.map((part) => bucket.head(incomingKey(row.id, part))));
  return parts.filter((part, i) => heads[i]?.size !== declaredFile(row, part)?.size);
}

async function finalize(request: Request, env: Env, ctx: ExecutionContext, out: Outbound, id: string): Promise<Response> {
  const auth = await authorize(request, env, id);
  if (!auth) return fail(404, "NOT_FOUND", "Заявку не знайдено.");
  const { row, token } = auth;
  if (row.status !== "reserved" || expired(row)) return fail(409, "NOT_OPEN", "Заявку вже надіслано або час на неї минув.");

  const missing = await missingParts(env.FILES, row);
  if (missing.length > 0) {
    await noteUploadError(env.DB, id, `MISSING_FILES finalize: ${missing.join(", ")}`);
    return json({ error: "MISSING_FILES", message: "Не всі файли завантажено.", missing }, 409);
  }

  const report = await quickCheck(env.FILES, id, row);
  if (report.issues.some((issue) => issue.level === "error")) {
    await env.DB.prepare(
      `UPDATE submissions SET status = 'failed', report_json = ?, email = NULL, expires_at = NULL,
              updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?`,
    ).bind(JSON.stringify(report), id).run();
    ctx.waitUntil(removeIncoming(env.FILES, id));
    ctx.waitUntil(notifyFailure(env, out, failureOf(row, report.issues.find((i) => i.level === "error")!.message)));
    return json({ error: "CHECK_FAILED", message: row.format === "cia" ? "Файли не пройшли перевірку." : "Архів не пройшов перевірку.", issues: report.issues }, 422);
  }

  await env.DB.prepare(
    `UPDATE submissions SET status = 'validating', report_json = ?, expires_at = ?,
            updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?`,
  ).bind(JSON.stringify(report), isoIn(VALIDATE_MINUTES), id).run();

  // The GitHub Action does the full check and calls back (src/action.ts).
  if ((await out.dispatchValidation(id)) === "failed") {
    await env.DB.prepare(
      `UPDATE submissions SET status = 'failed', reject_reason = ?, email = NULL, expires_at = NULL,
              updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?`,
    ).bind("Не вдалося запустити автоматичну перевірку. Напишіть мені.", id).run();
    ctx.waitUntil(removeIncoming(env.FILES, id));
    ctx.waitUntil(notifyFailure(env, out, failureOf(row, "GitHub Action не запустився.")));
    return fail(503, "CHECK_UNAVAILABLE", "Не вдалося запустити перевірку. Спробуйте пізніше або напишіть мені.");
  }

  if (row.email) {
    const link = `${new URL(request.url).origin}/submission/${id}?t=${token}`;
    ctx.waitUntil(out.sendEmail(row.email, `Заявку #${id} прийнято — UA HUB`, acceptedLetter(id, link)));
  }
  return json({ status: "validating" });
}

// The zip's directory and the two pictures: the same rules the browser ran, on what really arrived.
// A CIA by link: only the pictures; the GitHub Action reads the CIA.
export async function quickCheck(bucket: R2Bucket, id: string, row: Pick<Row, "patch_size" | "variants_json" | "shots_json" | "web_size" | "format">): Promise<Report> {
  const report: Report = { issues: [], entries: 0, unpacked: 0, titles: [] };
  if (row.format !== "cia") await checkArchive(bucket, id, row, report);
  await checkPictures(bucket, id, row, report);
  return report;
}

async function checkArchive(bucket: R2Bucket, id: string, row: Pick<Row, "patch_size" | "variants_json">, report: Report): Promise<void> {
  try {
    const key = incomingKey(id, "patch");
    const tail = await readRange(bucket, key, { suffix: Math.min(TAIL_SIZE, row.patch_size) });
    const location = locateDirectory(tail, row.patch_size);
    if (location.size > MAX_DIRECTORY_BYTES) throw new ZipError("ZIP_TOO_MANY", "Зміст архіву завеликий.");
    const directory = await readRange(bucket, key, { offset: location.offset, length: location.size });
    const structure = checkStructure(parseDirectory(directory, location.count));
    report.issues.push(...structure.issues);
    report.entries = structure.entryCount;
    report.unpacked = structure.unpackedSize;
    report.titles = structure.titles.map((t) => ({ tid: t.tid, files: t.files.length, size: t.size }));

    const declared = (JSON.parse(row.variants_json) as SubmissionVariant[]).map((v) => v.tid).sort();
    const found = report.titles.map((t) => t.tid).sort();
    if (declared.join() !== found.join()) {
      report.issues.push({ level: "error", code: "TID_MISMATCH", message: `В архіві ігри ${found.join(", ") || "не знайдено"}, а в заявці — ${declared.join(", ")}.` });
    }
  } catch (e) {
    if (!(e instanceof ZipError)) throw e;
    report.issues.push({ level: "error", code: e.code, message: e.message });
  }
}

async function checkPictures(bucket: R2Bucket, id: string, row: Pick<Row, "shots_json" | "web_size">, report: Report): Promise<void> {
  for (const kind of ["icon", "banner"] as const) {
    const object = await bucket.get(incomingKey(id, kind));
    if (object) report.issues.push(...checkImage(kind, new Uint8Array(await object.arrayBuffer())));
  }
  // Screenshots: the PNG header is enough here (the size was checked against the form on upload);
  // the GitHub Action decodes them whole.
  for (const [i, part] of SHOT_PARTS.slice(0, declaredShots(row).length).entries()) {
    const object = await bucket.get(incomingKey(id, part), { range: { offset: 0, length: 33 } });
    if (object) report.issues.push(...checkImage("shot", new Uint8Array(await object.arrayBuffer()), `Скріншот ${i + 1}`));
  }
  if (row.web_size) {
    // a JPEG's frame header comes after its metadata: the first 128 KB hold it
    const object = await bucket.get(incomingKey(id, "web"), { range: { offset: 0, length: 128 * 1024 } });
    if (object) report.issues.push(...checkWebImage(new Uint8Array(await object.arrayBuffer()), row.web_size));
  }
}

async function readRange(bucket: R2Bucket, key: string, range: R2Range): Promise<Uint8Array> {
  const object = await bucket.get(key, { range });
  if (!object) throw new ZipError("ZIP_NOT_FOUND", "Архів не знайдено.");
  return new Uint8Array(await object.arrayBuffer());
}

async function status(request: Request, env: Env, id: string): Promise<Response> {
  const auth = await authorize(request, env, id);
  if (!auth) return fail(404, "NOT_FOUND", "Заявку не знайдено або посилання неповне.");
  // Opened from the letter on another device: from now on it is listed in «Мої заявки» there too.
  const headers: Record<string, string> = { "Cache-Control": "no-store" };
  if (auth.fromHeader) headers["Set-Cookie"] = cookieWith(request, id, auth.token);
  return json(view(auth.row), 200, headers);
}

async function mine(request: Request, env: Env): Promise<Response> {
  if (!(await allowed(env.API_LIMIT, request))) return fail(429, "RATE_LIMIT", "Забагато запитів. Зачекайте хвилину.");
  const entries = readCookie(request);
  if (entries.length === 0) return json({ items: [] }, 200, { "Cache-Control": "no-store" });

  const { results } = await env.DB.prepare(`SELECT * FROM submissions WHERE id IN (${entries.map(() => "?").join(", ")})`)
    .bind(...entries.map((e) => e.id))
    .all<Row>();
  const rows = new Map(results.map((r) => [r.id, r]));
  const valid: { id: string; token: string; row: Row }[] = [];
  for (const entry of entries) {
    const row = rows.get(entry.id);
    if (row && row.token_hash === (await sha256hex(entry.token))) valid.push({ ...entry, row });
  }
  const headers: Record<string, string> = { "Cache-Control": "no-store" };
  if (valid.length !== entries.length) headers["Set-Cookie"] = cookieHeader(request, valid);
  return json({ items: valid.map((v) => view(v.row)) }, 200, headers);
}

// What the author sees: never the email, the hashes or the token.
function view(row: Row) {
  const meta = JSON.parse(row.meta_json) as SubmissionMeta;
  const report = row.report_json ? (JSON.parse(row.report_json) as Report) : null;
  return {
    id: row.id,
    kind: row.kind,
    format: row.format,
    cia_url: row.cia_url,
    slug: row.slug,
    status: row.status,
    title: meta.title,
    version: meta.version,
    authors: meta.authors,
    variants: JSON.parse(row.variants_json) as SubmissionVariant[],
    created: row.created_at,
    updated: row.updated_at,
    reason: row.reject_reason,
    issues: report?.issues ?? [],
  };
}

export type SubmissionView = ReturnType<typeof view>;
export type SubmissionRow = Row;

// Expired reservations and checks that never answered; then a fresh measure of R2. The hourly Cron.
export async function sweep(env: Env, out: Outbound): Promise<void> {
  const now = isoIn(0);
  const { results } = await env.DB.prepare(
    "SELECT * FROM submissions WHERE status IN ('reserved', 'validating') AND expires_at < ?",
  ).bind(now).all<Row>();
  if (results.length > 0) {
    // Before the files go: which of them arrived says where the author stopped.
    const notes = await Promise.all(results.map((r) => (r.status === "reserved" ? expiryNote(env.FILES, r).catch(() => r.upload_error ?? null) : (r.upload_error ?? null))));
    await env.DB.batch(
      results.map((r, i) =>
        env.DB.prepare(
          `UPDATE submissions SET status = ?, reject_reason = ?, upload_error = ?, email = NULL, expires_at = NULL,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ? AND status = ?`,
        ).bind(
          r.status === "reserved" ? "expired" : "failed",
          r.status === "reserved" ? "Файли не надійшли вчасно." : "Автоматична перевірка не завершилась. Надішліть заявку ще раз або напишіть мені.",
          notes[i],
          r.id,
          r.status,
        ),
      ),
    );
    for (const r of results) await removeIncoming(env.FILES, r.id);
    // Files a person never sent are not worth a message (they did not finish); an import's are.
    for (const r of results.filter((r) => r.status === "validating" || r.source === "gameshelf")) {
      await notifyFailure(env, out, failureOf(r, r.status === "validating" ? "Автоматична перевірка не відповіла за 30 хвилин." : "Імпорт не довантажив файли."));
    }
  }
  // Checked, but the moderator never got the message (Telegram was down, or no bot yet).
  const { results: unsent } = await env.DB.prepare(
    "SELECT * FROM submissions WHERE status = 'review' AND notified_at IS NULL ORDER BY updated_at LIMIT 3",
  ).all<Row>();
  for (const row of unsent) await notifyModerator(env, out, row, env.SITE_URL);
  await notifyBackup(env, out, env.SITE_URL);

  await sweepOwnerCodes(env.DB);
  await sweepEmailCodes(env.DB);
  await recordUsage(env);
}

async function expiryNote(bucket: R2Bucket, row: Row): Promise<string> {
  const missing = await missingParts(bucket, row);
  const end = missing.length > 0 ? `never arrived: ${missing.join(", ")}` : "all files arrived, finalize did not";
  return [row.upload_error, end].filter(Boolean).join("; ");
}

// Everything under incoming/<id>/: the three uploads and what the Action made from them.
export async function removeIncoming(bucket: R2Bucket, id: string): Promise<void> {
  const { objects } = await bucket.list({ prefix: `incoming/${id}/`, limit: 1000 });
  if (objects.length > 0) await bucket.delete(objects.map((o) => o.key));
}

// --- token and cookie

async function authorize(request: Request, env: Env, id: string): Promise<{ row: Row; token: string; fromHeader: boolean } | null> {
  const header = /^Bearer (\S+)$/.exec(request.headers.get("Authorization") ?? "")?.[1];
  const token = header ?? readCookie(request).find((e) => e.id === id)?.token;
  if (!token || !TOKEN.test(token)) return null;
  const row = await env.DB.prepare("SELECT * FROM submissions WHERE id = ?").bind(id).first<Row>();
  if (!row || row.token_hash !== (await sha256hex(token))) return null;
  return { row, token, fromHeader: header !== undefined };
}

function readCookie(request: Request): { id: string; token: string }[] {
  const raw = (request.headers.get("Cookie") ?? "")
    .split(/;\s*/)
    .find((c) => c.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1);
  if (!raw) return [];
  const entries: { id: string; token: string }[] = [];
  for (const pair of raw.split("~")) {
    const [id, token] = pair.split(".");
    if (ID.test(id ?? "") && TOKEN.test(token ?? "") && !entries.some((e) => e.id === id)) entries.push({ id, token });
  }
  return entries.slice(0, COOKIE_MAX);
}

function cookieWith(request: Request, id: string, token: string): string {
  return cookieHeader(request, [{ id, token }, ...readCookie(request).filter((e) => e.id !== id)]);
}

// HttpOnly: scripts on the page never see the tokens. Path: only the submission routes get it.
function cookieHeader(request: Request, entries: { id: string; token: string }[]): string {
  const value = entries.slice(0, COOKIE_MAX).map((e) => `${e.id}.${e.token}`).join("~");
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  const age = entries.length === 0 ? 0 : 365 * 24 * 60 * 60;
  return `${COOKIE}=${value}; Path=/v1/submissions; Max-Age=${age}; HttpOnly; SameSite=Strict${secure}`;
}

// --- small helpers

// What a broken CIA link means, for the author.
export function linkMessage(problem: LinkProblem): string {
  if (problem === "unreachable") return "Сервер за посиланням не відповів. Перевірте посилання.";
  if (problem === "html") return "За посиланням сторінка, а не файл. Потрібне пряме посилання, що одразу завантажує CIA (напр. з GitHub Releases).";
  if (problem === "no-size") return "Сервер не каже розміру файлу. Покладіть CIA туди, де посилання віддає файл напряму (напр. GitHub Releases).";
  return `Сервер відповів ${problem.replace("status-", "кодом ")} замість файлу. Перевірте, що посилання відкривається без входу.`;
}

export const CLOSED_MESSAGES = {
  disabled: "Прийом перекладів тимчасово вимкнено. Напишіть мені — додам вручну.",
  full: "У сховищі закінчується місце. Напишіть мені — додам переклад вручну.",
  busy: "Зараз на перевірці багато заявок. Спробуйте за кілька годин або напишіть мені.",
} as const;

export function slugFor(meta: SubmissionMeta): string {
  return slugify(meta.title);
}

async function allowed(limiter: RateLimit, request: Request): Promise<boolean> {
  const { success } = await limiter.limit({ key: request.headers.get("CF-Connecting-IP") ?? "none" });
  return success;
}

function expired(row: Row): boolean {
  return row.expires_at !== null && row.expires_at < isoIn(0);
}

export function isoIn(minutes: number): string {
  return new Date(Date.now() + minutes * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function today(): string {
  return new Date().toISOString().slice(0, 10);
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...headers } });
}

export function fail(status: number, error: string, message: string): Response {
  return json({ error, message }, status);
}

export function notAllowed(methods: string[]): Response {
  return new Response(null, { status: 405, headers: { Allow: methods.join(", ") } });
}

function acceptedLetter(id: string, link: string): string {
  return [
    `Вашу заявку #${id} на переклад прийнято. Зараз її автоматично перевіряють, потім перегляне модератор.`,
    "",
    `Статус заявки: ${link}`,
    "",
    "Посилання відкриває заявку без пароля, тож не пересилайте його.",
    "Якщо ви нічого не надсилали, просто проігноруйте цей лист.",
    "",
    "UA HUB — українські переклади ігор",
  ].join("\n");
}

export function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function hmac(key: string, text: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(text));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
