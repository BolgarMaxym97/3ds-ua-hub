// The moderator's side: a Telegram bot.
//
// notifyModerator - once the GitHub Action passed a submission: the banner and the icon, what the
//                   form says, the warnings, download links for trying it in Azahar, the archive's
//                   folders and filelist.txt; buttons ✅ / ❌ under it.
// notifyFailure   - one line, no buttons: a submission (or a Game Shelf import) did not pass.
// notifyBackup    - the same message to the backup moderator (BACKUP_TG_ID), once the moderator
//                   left a submission undecided for BACKUP_AFTER_HOURS; either may decide then.
// POST /v1/tg/webhook - the buttons. Only with setWebhook's secret_token, and only ADMIN_TG_ID's, or
//                   BACKUP_TG_ID's on a submission handed over.
// GET  /v1/mod/<id>/<name>?e=&s= - a built file for the moderator, by a link that expires.

import { outKey } from "./action";
import type { Outbound } from "./outbound";
import { publishSubmission, REJECT_REASONS, rejectSubmission, type RejectReason } from "./publish";
import { formatGameVersion, gameVersionWarning, type SubmissionMeta, type SubmissionVariant } from "./submission-form";
import { declaredShots, keepsPictures, fail, isoIn, json, type Report, type SubmissionRow } from "./submissions";

const LINK_DAYS = 7;
const BACKUP_PER_RUN = 2; // each is a few messages with pictures
const MOD_FILE = /^\/v1\/mod\/([0-9a-f]{16})\/([0-9A-F]{16}\.zip|filelist\.txt)$/;
const REASON_LABELS: Record<RejectReason, string> = {
  piracy: "Піратство / чужий",
  broken: "Зламаний",
  duplicate: "Дубль",
  other: "Інше",
};

export async function handleTelegram(request: Request, env: Env, out: Outbound): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (pathname === "/v1/tg/webhook") return request.method === "POST" ? webhook(request, env, out) : new Response(null, { status: 405 });
  const file = MOD_FILE.exec(pathname);
  if (file) return request.method === "GET" ? modFile(request, env, file[1], file[2]) : new Response(null, { status: 405 });
  return null;
}

// --- the messages

export interface Failure {
  title: string;
  id: string | null; // the submission's; null when an import failed before it made one
  gsId: number | null; // set for what came from Game Shelf
  reason: string;
}

export function failureOf(row: SubmissionRow, reason: string): Failure {
  const meta = JSON.parse(row.meta_json) as SubmissionMeta;
  return { title: meta.title, id: row.id, gsId: row.source === "gameshelf" ? (row.gs_id ?? null) : null, reason };
}

export async function notifyFailure(env: Env, out: Outbound, f: Failure): Promise<void> {
  if (!env.TG_BOT_TOKEN || !env.ADMIN_TG_ID) return;
  const from = f.gsId !== null ? `Game Shelf #${f.gsId}` : "сайт";
  await out.telegram("sendMessage", {
    chat_id: env.ADMIN_TG_ID,
    text: `⚠️ Не пройшла перевірку: <b>${escape(cut(f.title, 80))}</b>${f.id ? ` · #${f.id}` : ""} · ${from}\n${escape(cut(f.reason, 300))}`,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
  });
}

export async function notifyModerator(env: Env, out: Outbound, row: SubmissionRow, origin: string): Promise<boolean> {
  if (!env.TG_BOT_TOKEN || !env.ADMIN_TG_ID) return false;
  if (!(await sendReview(env, out, row, origin, env.ADMIN_TG_ID))) return false;
  await env.DB.prepare("UPDATE submissions SET notified_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?").bind(row.id).run();
  return true;
}

// The hourly Cron: what the moderator got BACKUP_AFTER_HOURS ago and has not decided. One that did
// not reach the backup moderator is tried again in an hour.
export async function notifyBackup(env: Env, out: Outbound, origin: string): Promise<void> {
  const hours = Number(env.BACKUP_AFTER_HOURS);
  if (!env.TG_BOT_TOKEN || !env.ADMIN_TG_ID || !env.BACKUP_TG_ID || env.BACKUP_TG_ID === env.ADMIN_TG_ID || !(hours > 0)) return;
  const { results } = await env.DB.prepare(
    "SELECT * FROM submissions WHERE status = 'review' AND backup_notified_at IS NULL AND notified_at < ? ORDER BY notified_at LIMIT ?",
  ).bind(isoIn(-hours * 60), BACKUP_PER_RUN).all<SubmissionRow>();
  for (const row of results) {
    // the author's email stays with the moderator
    if (!(await sendReview(env, out, { ...row, email: null }, origin, env.BACKUP_TG_ID))) continue;
    await env.DB.prepare("UPDATE submissions SET backup_notified_at = ? WHERE id = ?").bind(isoIn(0), row.id).run();
    await out.telegram("sendMessage", { chat_id: env.ADMIN_TG_ID, text: `⏰ #${row.id} чекає понад ${hours} год: передано резервному модератору.` });
  }
}

// Everything a decision needs, to one chat; false when the message with the buttons did not get there.
async function sendReview(env: Env, out: Outbound, row: SubmissionRow, origin: string, chat: string): Promise<boolean> {
  const meta = JSON.parse(row.meta_json) as SubmissionMeta;
  const variants = JSON.parse(row.variants_json) as SubmissionVariant[];
  const report = JSON.parse(row.report_json ?? "{}") as Report;

  if (!keepsPictures(row)) await sendAlbum(env, out, row, meta, report, chat);

  const sent = await out.telegram("sendMessage", {
    chat_id: chat,
    text: await summary(env, row, meta, variants, report, origin),
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: decisionButtons(row.id) },
  });
  if (!sent) return false;

  if (report.tree) {
    await out.telegram("sendMessage", { chat_id: chat, text: `<pre>${escape(report.tree)}</pre>`, parse_mode: "HTML" });
  }
  const list = await env.FILES.get(outKey(row.id, "filelist.txt"));
  if (list) {
    const doc = new FormData();
    doc.append("chat_id", chat);
    doc.append("document", new Blob([await list.arrayBuffer()], { type: "text/plain" }), `filelist-${row.id}.txt`);
    await out.telegram("sendDocument", doc);
  }
  return true;
}

async function sendAlbum(env: Env, out: Outbound, row: SubmissionRow, meta: SubmissionMeta, report: Report, chat: string): Promise<void> {
  // One album: banner, icon, then the screenshots with their captions (Telegram takes up to 10).
  const shots = report.outputs?.shots ?? [];
  const captions = declaredShots(row).map((c) => c.caption);
  const web = report.outputs?.web ?? null;
  const names = [...(web ? ["web"] : []), "banner", "icon", ...shots.map((_, i) => `shot${i + 1}`)];
  const fileOf = (name: string) => (name === "web" && web ? `web.${web.type}` : `${name}.png`);
  const pictures = new FormData();
  pictures.append("chat_id", chat);
  pictures.append(
    "media",
    JSON.stringify(
      names.map((name, i) => ({
        type: "photo",
        media: `attach://${name}`,
        ...(i === 0 ? { caption: `#${row.id} · ${meta.title}`.slice(0, 1000) } : {}),
        ...(name.startsWith("shot") ? { caption: `Скріншот ${name.slice(4)}${captions[Number(name.slice(4)) - 1] ? `: ${captions[Number(name.slice(4)) - 1]}` : ""}` } : {}),
      })),
    ),
  );
  for (const name of names) {
    const object = await env.FILES.get(outKey(row.id, fileOf(name)));
    const type = fileOf(name).endsWith(".jpg") ? "image/jpeg" : "image/png";
    if (object) pictures.append(name, new Blob([await object.arrayBuffer()], { type }), fileOf(name));
  }
  await out.telegram("sendMediaGroup", pictures);
}

// Telegram takes 4096 characters: without the description when the rest is long.
async function summary(env: Env, row: SubmissionRow, meta: SubmissionMeta, variants: SubmissionVariant[], report: Report, origin: string): Promise<string> {
  const full = await summaryText(env, row, meta, variants, report, origin, true);
  return full.length <= 4000 ? full : summaryText(env, row, meta, variants, report, origin, false);
}

async function summaryText(env: Env, row: SubmissionRow, meta: SubmissionMeta, variants: SubmissionVariant[], report: Report, origin: string, texts: boolean): Promise<string> {
  const s = report.stats;
  const cia = row.format === "cia";
  const lines = [
    `${row.kind === "update" ? "🔄 Оновлення" : "🆕"}${cia ? " 📦 CIA" : ""} <b>${escape(meta.title)}</b> v${escape(meta.version)} · #${row.id}`,
    `Автори: ${escape(meta.authors)}${meta.authors_url ? ` · ${escape(meta.authors_url)}` : ""}`,
    `Каталог: <code>${row.slug}</code>`,
    ...(row.email ? [`Пошта: ${escape(row.email)}`] : []),
    ...(row.source === "gameshelf" ? [`Джерело: Game Shelf #${row.gs_id}`] : []),
    ...(keepsPictures(row) ? ["Назва, опис, картинки й версії гри лишаються як у каталозі."] : []),
    ...(meta.older_version ? [`⚠️ На Game Shelf версія ${escape(meta.older_version)}, менша за нашу: можливо, файл старіший.`] : []),
    `Текст ${pct(meta.text_pct)} · текстури ${pct(meta.textures_pct)}`,
    ...(meta.partners === false ? ["🚫 Партнерам: ні"] : []),
    s && !cia ? `Файлів ${s.entries}, ${mb(s.unpacked)} розпаковано · romfs: ${s.romfsFiles} · code.ips записів: ${s.ipsRecords}` : "",
    "",
    ...(cia ? ciaLines(row, variants) : ["<b>Ігри:</b>", ...(await Promise.all(
      variants.map(async (v) => `${v.region} <code>${v.tid}</code> · гра ${formatGameVersion(v.game_version ?? null, v.game_version_name ?? null)} · <a href="${await modLink(env, origin, row.id, `${v.tid}.zip`)}">zip для Azahar</a>` +
        (v.qr_url ? `\n   QR гри: <code>${escape(v.qr_url)}</code>` : "")),
    ))]),
  ];
  if (texts) lines.push("", "<b>Опис:</b>", escape(cut(meta.description, 500)));
  if (texts && meta.changelog) lines.push("", "<b>Що нового:</b>", escape(cut(meta.changelog, 300)));
  const warnings = [
    ...variants.flatMap((v) => gameVersionWarning(v.game_version ?? null, v.game_version_name ?? null) ?? []),
    ...report.issues.filter((i) => i.level === "warning").map((i) => i.message),
  ];
  if (warnings.length > 0) lines.push("", "⚠️ <b>Подивись уважно:</b>", ...warnings.slice(0, 8).map((w) => `• ${escape(cut(w, 160))}`));
  lines.push("", cia
    ? "CIA лишається на сервері автора; консоль отримає його через Hub. Перевір його в Azahar за посиланням вище."
    : "Zip ставиться в Azahar у <code>sdmc/luma/titles/&lt;TID&gt;/</code>. Посилання діють 7 днів.");
  return lines.filter((l, i, all) => l !== "" || all[i - 1] !== "").join("\n");
}

// A CIA by link: where it lives and what the Action read from it.
function ciaLines(row: SubmissionRow, variants: SubmissionVariant[]): string[] {
  const url = row.cia_url ?? "";
  const host = (() => {
    try {
      return new URL(url).hostname;
    } catch {
      return "?";
    }
  })();
  return [
    `<b>CIA:</b> ${escape(host)} · ${mb(row.patch_size)}`,
    `<a href="${escape(url).replace(/"/g, "&quot;")}">${escape(cut(url, 200))}</a>`,
    ...variants.map((v) => `Title ID <code>${v.tid}</code> · усі регіони`),
    `sha256 <code>${row.patch_sha256}</code>`,
  ];
}

function decisionButtons(id: string) {
  return [[{ text: "✅ Опублікувати", callback_data: `pub:${id}` }, { text: "❌ Відхилити", callback_data: `rej:${id}` }]];
}

function reasonButtons(id: string) {
  return [
    ...(Object.keys(REJECT_REASONS) as RejectReason[]).map((r) => [{ text: REASON_LABELS[r], callback_data: `rej:${id}:${r}` }]),
    [{ text: "↩ Назад", callback_data: `back:${id}` }],
  ];
}

// --- the buttons

interface CallbackQuery {
  id: string;
  from: { id: number };
  data?: string;
  message?: { message_id: number; chat: { id: number }; text?: string };
}

async function webhook(request: Request, env: Env, out: Outbound): Promise<Response> {
  const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  if (!env.TG_WEBHOOK_SECRET || secret !== env.TG_WEBHOOK_SECRET) return new Response(null, { status: 401 });
  const update = (await request.json().catch(() => null)) as { callback_query?: CallbackQuery } | null;
  const query = update?.callback_query;
  // Anything else (messages, other people's taps) is answered 200 and ignored, so Telegram does not retry it.
  const from = String(query?.from.id);
  const backup = from !== env.ADMIN_TG_ID && from === env.BACKUP_TG_ID;
  if (!query?.data || !query.message || (from !== env.ADMIN_TG_ID && !backup)) return new Response(null, { status: 200 });

  const match = /^(pub|rej|back):([0-9a-f]{16})(?::(\w+))?$/.exec(query.data);
  if (!match) return answer(out, query, "Невідома кнопка");
  const [, action, id, reason] = match;
  const where = { chat_id: query.message.chat.id, message_id: query.message.message_id };

  const row = await env.DB.prepare("SELECT * FROM submissions WHERE id = ?").bind(id).first<SubmissionRow>();
  // The backup moderator decides only what was handed over to them.
  if (!row || (backup && !row.backup_notified_at)) return answer(out, query, "Заявку не знайдено");
  if (row.status !== "review") {
    // decided meanwhile, by the other moderator or by an earlier tap
    await out.telegram("editMessageReplyMarkup", { ...where, reply_markup: { inline_keyboard: [] } });
    return answer(out, query, `Заявка вже в статусі ${row.status}.`);
  }

  if (action === "rej" && !reason) {
    await out.telegram("editMessageReplyMarkup", { ...where, reply_markup: { inline_keyboard: reasonButtons(id) } });
    return answer(out, query, "Чому відхилити?");
  }
  if (action === "back") {
    await out.telegram("editMessageReplyMarkup", { ...where, reply_markup: { inline_keyboard: decisionButtons(id) } });
    return answer(out, query, "");
  }

  const origin = env.SITE_URL;
  const decision =
    action === "pub"
      ? await publishSubmission(env, out, row, origin)
      : reason in REJECT_REASONS
        ? await rejectSubmission(env, out, row, reason as RejectReason, origin)
        : { ok: false as const, message: "Невідома причина" };
  if (!decision.ok) return answer(out, query, decision.message);

  const result = action === "pub" ? `✅ Опубліковано: ${origin}/t/${decision.slug}` : `❌ Відхилено: ${REASON_LABELS[reason as RejectReason]}`;
  await out.telegram("editMessageReplyMarkup", { ...where, reply_markup: { inline_keyboard: [] } });
  await out.telegram("sendMessage", { chat_id: where.chat_id, text: `#${id} ${result}`, reply_parameters: { message_id: where.message_id } });
  const other = backup ? env.ADMIN_TG_ID : row.backup_notified_at ? env.BACKUP_TG_ID : undefined;
  if (other) await out.telegram("sendMessage", { chat_id: other, text: `#${id} ${result}\nРішення: ${backup ? "резервний" : "основний"} модератор.` });
  return answer(out, query, action === "pub" ? "Опубліковано" : "Відхилено");
}

async function answer(out: Outbound, query: CallbackQuery, text: string): Promise<Response> {
  await out.telegram("answerCallbackQuery", { callback_query_id: query.id, text: text.slice(0, 190) });
  return json({ ok: true });
}

// --- files for the moderator

async function linkSignature(env: Env, id: string, name: string, expires: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.VERDICT_HMAC ?? ""), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`mod\n${id}\n${name}\n${expires}`));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function modLink(env: Env, origin: string, id: string, name: string): Promise<string> {
  const expires = Math.floor(Date.now() / 1000) + LINK_DAYS * 86400;
  return `${origin}/v1/mod/${id}/${name}?e=${expires}&s=${await linkSignature(env, id, name, expires)}`;
}

async function modFile(request: Request, env: Env, id: string, name: string): Promise<Response> {
  const url = new URL(request.url);
  const expires = Number(url.searchParams.get("e"));
  if (!env.VERDICT_HMAC || !Number.isInteger(expires) || expires < Date.now() / 1000) return fail(403, "EXPIRED", "Посилання недійсне.");
  if (url.searchParams.get("s") !== (await linkSignature(env, id, name, expires))) return fail(403, "EXPIRED", "Посилання недійсне.");
  const object = await env.FILES.get(outKey(id, name));
  if (!object) return fail(404, "NOT_FOUND", "Файлу вже немає: заявку вирішено.");
  return new Response(object.body, {
    headers: {
      "Content-Type": name.endsWith(".zip") ? "application/zip" : "text/plain; charset=utf-8",
      "Content-Disposition": `attachment; filename="${id}-${name}"`,
      "Content-Length": String(object.size),
    },
  });
}

// --- text

export function escape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function pct(value: number | null): string {
  return value === null ? "не вказано" : `${value}%`;
}

function mb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} МБ`;
}
