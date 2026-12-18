// The feedback form: someone found a problem in the app, the website or a translation.
//
// GET  /v1/feedback - the Turnstile site key the form needs
// POST /v1/feedback - multipart/form-data: kind, slug, text, email, app_id, page, turnstile, shot1..shot5
//
// Nothing is kept: the report goes straight to the moderator's Telegram, and one about a translation
// whose owner left an email (translations.owner_email) goes there too, screenshots attached, with
// Reply-To set to the sender's email when they gave one. Letters are capped per day (feedback_sends).

import type { Outbound } from "./outbound";
import { normalEmail } from "./owner";
import { fail, isoIn, json, notAllowed } from "./submissions";
import { cut, escape } from "./telegram";

export const FEEDBACK_KINDS = { app: "Додаток 3DS UA Hub", site: "Сайт", translation: "Переклад", other: "Інше" } as const;
export type FeedbackKind = keyof typeof FEEDBACK_KINDS;

export const MIN_TEXT = 10;
export const MAX_TEXT = 3000;
export const MAX_SHOTS = 5;
export const MAX_SHOT_BYTES = 1_500_000;
const MAX_SHOTS_BYTES = 6_000_000;
const MAX_BODY = MAX_SHOTS_BYTES + 64 * 1024;
const MAX_PAGE = 200;
// Brevo's free plan sends 300 letters a day for everything: feedback takes at most a sixth.
export const MAX_LETTERS_PER_SLUG_DAY = 10;
export const MAX_LETTERS_PER_DAY = 50;

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// The install ID the app's Help screen shows: Crockford base32 without I L O U, "K7QM-29XD".
const APP_ID = /^([0-9A-HJKMNP-TV-Z]{4})-?([0-9A-HJKMNP-TV-Z]{4})$/;

export interface Feedback {
  kind: FeedbackKind;
  slug: string | null;
  text: string;
  email: string | null;
  appId: string | null;
  page: string | null;
  turnstile: string;
  shots: Uint8Array[];
}

interface Target {
  slug: string;
  title: string;
  owner_email: string | null;
}

type Letter = "sent" | "no_email" | "limit" | null;

export async function handleFeedback(request: Request, env: Env, out: Outbound): Promise<Response | null> {
  if (new URL(request.url).pathname !== "/v1/feedback") return null;
  if (request.method === "GET") return json({ turnstile: env.TURNSTILE_SITE_KEY }, 200, { "Cache-Control": "no-store" });
  if (request.method !== "POST") return notAllowed(["GET", "POST"]);

  const ip = request.headers.get("CF-Connecting-IP");
  const { success } = await env.SUBMIT_LIMIT.limit({ key: ip ?? "none" });
  if (!success) return fail(429, "RATE_LIMIT", "Забагато спроб. Зачекайте хвилину.");
  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_BODY) return fail(413, "TOO_BIG", "Скріншоти завеликі. Додайте менше або менших.");

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return fail(400, "BAD_FORM", "Не вдалося прочитати форму.");
  }
  const feedback = await checkFeedback(form);
  if (feedback instanceof Response) return feedback;
  if (!(await out.verifyTurnstile(feedback.turnstile, ip))) {
    return fail(403, "TURNSTILE", "Перевірка «я не робот» не пройшла. Спробуйте ще раз.");
  }

  const target = feedback.slug ? await translationOf(env.DB, feedback.slug) : null;
  if (feedback.slug && !target) return fail(400, "NO_TRANSLATION", "Такого перекладу в каталозі немає.");

  const origin = new URL(request.url).origin;
  const letter = target ? await letterAllowed(env.DB, target) : null;
  if (!(await notify(env, out, feedback, target, letter, origin))) {
    return fail(502, "SEND_FAILED", "Не вдалося надіслати заявку. Спробуйте пізніше або напишіть мені напряму.");
  }
  if (target?.owner_email && letter === "sent") {
    await env.DB.prepare("INSERT INTO feedback_sends (day, slug, sent) VALUES (?, ?, 1) ON CONFLICT (day, slug) DO UPDATE SET sent = sent + 1")
      .bind(today(), target.slug)
      .run();
    await out.sendEmail(target.owner_email, `Проблема в перекладі «${cut(target.title, 80)}» — UA HUB`, authorLetter(feedback, target, origin), {
      replyTo: feedback.email ?? undefined,
      attachments: feedback.shots.map((content, i) => ({ name: `screenshot-${i + 1}.jpg`, content })),
    });
  }
  return new Response(null, { status: 204 });
}

// What the form sent, cleaned; a 400 for anything it should not have sent.
export async function checkFeedback(form: FormData): Promise<Feedback | Response> {
  const str = (name: string) => {
    const value = form.get(name);
    return typeof value === "string" ? value.trim() : "";
  };
  const kind = str("kind");
  if (!(kind in FEEDBACK_KINDS)) return fail(400, "BAD_KIND", "Оберіть, чого стосується заявка.");
  const slug = str("slug");
  if (kind === "translation" && !SLUG.test(slug)) return fail(400, "NO_TRANSLATION", "Оберіть переклад.");

  const text = str("text").replace(/\r\n/g, "\n");
  if (text.length < MIN_TEXT) return fail(400, "TEXT_SHORT", `Опишіть проблему трохи докладніше: хоча б ${MIN_TEXT} символів.`);
  if (text.length > MAX_TEXT) return fail(400, "TEXT_LONG", `Текст задовгий: до ${MAX_TEXT} символів.`);

  const email = normalEmail(str("email"));
  if (email && (email.length > 254 || !EMAIL.test(email))) return fail(400, "BAD_EMAIL", "Пошта виглядає неправильно.");
  const appId = str("app_id").toUpperCase();
  const id = APP_ID.exec(appId);
  if (appId && !id) return fail(400, "BAD_APP_ID", "ID установки має вигляд XXXX-XXXX: його показує екран «Довідка» в додатку.");

  const files = [...Array(MAX_SHOTS + 1).keys()].map((i) => form.get(`shot${i + 1}`)).filter((f): f is File => f instanceof File);
  if (files.length > MAX_SHOTS) return fail(400, "TOO_MANY_SHOTS", `Не більше ${MAX_SHOTS} скріншотів.`);
  if (files.reduce((n, f) => n + f.size, 0) > MAX_SHOTS_BYTES) return fail(413, "TOO_BIG", "Скріншоти завеликі. Додайте менше або менших.");
  const shots: Uint8Array[] = [];
  for (const file of files) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.length > MAX_SHOT_BYTES) return fail(413, "TOO_BIG", "Один зі скріншотів завеликий.");
    if (bytes.length < 3 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return fail(400, "BAD_SHOT", "Скріншот має бути картинкою.");
    shots.push(bytes);
  }

  return {
    kind: kind as FeedbackKind,
    slug: kind === "translation" ? slug : null,
    text,
    email: email || null,
    appId: id ? `${id[1]}-${id[2]}` : null,
    page: str("page").slice(0, MAX_PAGE) || null,
    turnstile: str("turnstile"),
    shots,
  };
}

// The hourly Cron.
export async function sweepFeedbackSends(db: D1Database): Promise<void> {
  await db.prepare("DELETE FROM feedback_sends WHERE day < ?").bind(today()).run();
}

function today(): string {
  return isoIn(0).slice(0, 10);
}

async function translationOf(db: D1Database, slug: string): Promise<Target | null> {
  return db.prepare("SELECT slug, title, owner_email FROM translations WHERE slug = ? AND published = 1").bind(slug).first<Target>();
}

async function letterAllowed(db: D1Database, target: Target): Promise<Letter> {
  if (!target.owner_email) return "no_email";
  const sends = await db
    .prepare("SELECT COALESCE(SUM(sent), 0) AS total, COALESCE(SUM(CASE WHEN slug = ? THEN sent END), 0) AS mine FROM feedback_sends WHERE day = ?")
    .bind(target.slug, today())
    .first<{ total: number; mine: number }>();
  const over = (sends?.mine ?? 0) >= MAX_LETTERS_PER_SLUG_DAY || (sends?.total ?? 0) >= MAX_LETTERS_PER_DAY;
  return over ? "limit" : "sent";
}

// The text, then the screenshots as a reply to it. false only when the text did not get through.
async function notify(env: Env, out: Outbound, f: Feedback, target: Target | null, letter: Letter, origin: string): Promise<boolean> {
  const text = moderatorText(f, target, letter, origin);
  if (!env.TG_BOT_TOKEN || !env.ADMIN_TG_ID) {
    console.log(`feedback (no Telegram bot):\n${text}`); // local dev
    return true;
  }
  const sent = (await out.telegram("sendMessage", {
    chat_id: env.ADMIN_TG_ID,
    text,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
  })) as { message_id?: number } | null;
  if (!sent) return false;
  if (f.shots.length === 0) return true;

  const photos = new FormData();
  photos.append("chat_id", env.ADMIN_TG_ID);
  if (typeof sent.message_id === "number") photos.append("reply_parameters", JSON.stringify({ message_id: sent.message_id }));
  const name = (i: number) => `shot${i + 1}`;
  f.shots.forEach((bytes, i) => photos.append(name(i), new Blob([bytes], { type: "image/jpeg" }), `${name(i)}.jpg`));
  if (f.shots.length === 1) {
    photos.append("photo", "attach://shot1");
    await out.telegram("sendPhoto", photos);
  } else {
    photos.append("media", JSON.stringify(f.shots.map((_, i) => ({ type: "photo", media: `attach://${name(i)}` }))));
    await out.telegram("sendMediaGroup", photos);
  }
  return true;
}

const LETTER_STATUS: Record<Exclude<Letter, null>, string> = {
  sent: "✉️ Автору надіслано лист",
  no_email: "Автор не залишив пошту: лист не надіслано",
  limit: "⚠️ Ліміт листів на сьогодні: автору не надіслано",
};

// Telegram takes 4096 characters; the text is at most MAX_TEXT, the rest is short.
export function moderatorText(f: Feedback, target: Target | null, letter: Letter, origin: string): string {
  const about = target ? `${FEEDBACK_KINDS[f.kind]}: <a href="${origin}/t/${target.slug}">${escape(cut(target.title, 80))}</a>` : FEEDBACK_KINDS[f.kind];
  return [
    `📣 <b>Зворотний зв'язок</b> · ${about}`,
    "",
    escape(f.text),
    "",
    f.email ? `Пошта: ${escape(f.email)}` : "Пошту не залишили",
    ...(f.appId ? [`ID установки: <code>${f.appId}</code>`] : []),
    ...(f.page ? [`Звідки: ${escape(f.page)}`] : []),
    ...(f.shots.length > 0 ? [`Скріншотів: ${f.shots.length}`] : []),
    ...(letter ? [LETTER_STATUS[letter]] : []),
  ].join("\n");
}

function authorLetter(f: Feedback, target: Target, origin: string): string {
  return [
    `Хтось із гравців повідомив про проблему у вашому перекладі «${target.title}»:`,
    "",
    f.text,
    "",
    ...(f.appId ? [`ID установки 3DS UA Hub: ${f.appId}`] : []),
    ...(f.shots.length > 0 ? [`Скріншоти у вкладеннях: ${f.shots.length}`] : []),
    `Сторінка перекладу: ${origin}/t/${target.slug}`,
    "",
    f.email
      ? "Щоб відповісти, просто відповідайте на цей лист: відповідь піде людині, яка написала."
      : "Людина не залишила пошту, тож відповісти їй напряму не вийде.",
    "",
    "Лист надіслано з форми зворотного зв'язку UA HUB, бо ця пошта вказана як пошта власника перекладу. Копію отримав модератор.",
  ].join("\n");
}
