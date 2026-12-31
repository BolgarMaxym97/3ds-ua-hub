// The moderator's decision on a checked submission (src/telegram.ts calls these).
// Publishing copies what the GitHub Action built in incoming/<id>/out/ to the keys the catalog
// uses (docs/FILLING.md) and adds the rows; the catalog signs itself, the app needs no change.
// A CIA by link copies only the pictures: its variant keeps the link (variants.file_url), and
// /v1/f/<slug>/cia/<version>/all.cia streams it from there (files.ts).

import { outKey } from "./action";
import type { Outbound } from "./outbound";
import type { SubmissionMeta, SubmissionVariant } from "./submission-form";
import { declaredShots, keepsPictures, removeIncoming, type Report, type SubmissionRow } from "./submissions";

export const REJECT_REASONS = {
  piracy: "В архіві файли гри, а не лише змінені ресурси, або це чужий переклад без дозволу автора.",
  broken: "Під час перевірки переклад не запустився або зламав гру.",
  duplicate: "Цей переклад уже є в каталозі або чекає на розгляд.",
  other: "Модератор відхилив заявку. Напишіть мені, щоб дізнатися подробиці.",
} as const;
export type RejectReason = keyof typeof REJECT_REASONS;

export type Decision = { ok: true; slug: string } | { ok: false; message: string };

// The catalog's file key for each game: <slug>/patch/<version>/<region>.zip, a letter added when
// two games share a region (files.ts allows [a-z]+ there).
export function webImageKey(slug: string, type: "jpg" | "png"): string {
  return `${slug}/web.${type}`;
}

// Where the catalog keeps a translation's screenshot (docs/FILLING.md, migrations/0005).
export function shotKey(slug: string, position: number): string {
  return `${slug}/shots/${position}.png`;
}

export function variantKeys(slug: string, version: string, variants: SubmissionVariant[], format: "patch" | "cia" = "patch"): string[] {
  if (format === "cia") return variants.map((v) => `${slug}/cia/${version}/${v.region.toLowerCase()}.cia`);
  const used = new Map<string, number>();
  return variants.map((v) => {
    const n = used.get(v.region) ?? 0;
    used.set(v.region, n + 1);
    const name = v.region.toLowerCase() + (n === 0 ? "" : String.fromCharCode(97 + n));
    return `${slug}/patch/${version}/${name}.zip`;
  });
}

export async function publishSubmission(env: Env, out: Outbound, row: SubmissionRow, origin: string): Promise<Decision> {
  if (row.status !== "review") return { ok: false, message: `Заявка вже в статусі ${row.status}.` };
  const report = JSON.parse(row.report_json ?? "{}") as Report;
  if (!report.outputs) return { ok: false, message: "Немає результатів перевірки." };
  const existing = await env.DB.prepare("SELECT owner_email, owner_token_hash, web_image_type FROM translations WHERE slug = ?")
    .bind(row.slug)
    .first<{ owner_email: string | null; owner_token_hash: string | null; web_image_type: "jpg" | "png" | null }>();
  if (row.kind === "new" && existing) return { ok: false, message: `Переклад ${row.slug} уже є в каталозі.` };
  // The owner from now on: whoever sent this submission. Game Shelf's imports have no email, and no owner.
  const ownerEmail = row.email;
  // The moderator acts on the translation as it is now: still the same owner as when the update was sent.
  if (row.kind === "update" && !sameOwner(existing, row, ownerEmail)) {
    return { ok: false, message: `Переклад ${row.slug} зник або змінив власника.` };
  }
  if (row.kind === "update" && row.source === "gameshelf") {
    const tids = (JSON.parse(row.variants_json) as SubmissionVariant[]).map((v) => v.tid);
    const problem = await gameShelfUpdateProblem(env.DB, row.gs_id ?? 0, row.slug, tids);
    if (problem) return { ok: false, message: problem };
  }
  const old =
    row.kind === "update"
      ? (await env.DB.prepare("SELECT id, title_id, file_key FROM variants WHERE slug = ?").bind(row.slug).all<{ id: number; title_id: string; file_key: string }>()).results
      : [];

  const meta = JSON.parse(row.meta_json) as SubmissionMeta;
  // An update decides again: the author may change their mind. Older submissions lack the field: allowed.
  const partnersAllowed = meta.partners === false ? 0 : 1;
  const variants = JSON.parse(row.variants_json) as SubmissionVariant[];
  const cia = row.format === "cia";
  if (cia && !row.cia_url) return { ok: false, message: "У заявці немає посилання на CIA." };
  const keys = variantKeys(row.slug, meta.version, variants, row.format);
  const fileUrl = cia ? row.cia_url : null;
  const built = new Map(report.outputs.variants.map((v) => [v.tid, v]));
  // Screenshots, when the submission brought any, replace all the old ones; an update without them
  // keeps what the translation had.
  const shots = keepsPictures(row) ? [] : (report.outputs.shots ?? []);
  // The website's picture, like the screenshots: a new one replaces the old, none keeps it.
  const web = keepsPictures(row) ? null : (report.outputs.web ?? null);
  const captions = declaredShots(row).map((s) => s.caption);
  const oldShots =
    shots.length > 0 && row.kind === "update"
      ? (await env.DB.prepare("SELECT position FROM screenshots WHERE slug = ?").bind(row.slug).all<{ position: number }>()).results.map((r) => r.position)
      : [];

  const copies = [
    ...(cia ? [] : variants.map((v, i) => ({ from: outKey(row.id, `${v.tid}.zip`), to: keys[i], file: built.get(v.tid)!, type: "application/zip" }))),
    ...(keepsPictures(row)
      ? []
      : [
          { from: outKey(row.id, "icon.png"), to: `${row.slug}/icon.png`, file: report.outputs.icon, type: "image/png" },
          { from: outKey(row.id, "banner.png"), to: `${row.slug}/banner.png`, file: report.outputs.banner, type: "image/png" },
        ]),
    ...shots.map((s, i) => ({ from: outKey(row.id, `shot${i + 1}.png`), to: shotKey(row.slug, i + 1), file: s, type: "image/png" })),
    ...(web ? [{ from: outKey(row.id, `web.${web.type}`), to: webImageKey(row.slug, web.type), file: web, type: web.type === "jpg" ? "image/jpeg" : "image/png" }] : []),
  ];
  for (const c of copies) {
    if (!c.file) return { ok: false, message: `Немає ${c.from}.` };
    if (!(await copy(env.FILES, c.from, c.to, c.file.sha256, c.type))) return { ok: false, message: `Не вдалося скопіювати ${c.from}.` };
  }

  const translation =
    row.kind === "update"
      ? env.DB.prepare(
          `UPDATE translations SET title = ?, version = ?, released_at = ?, description = ?, changelog = ?, authors = ?,
                  authors_url = ?, text_pct = ?, textures_pct = ?, banner_sha256 = COALESCE(?, banner_sha256), icon_sha256 = COALESCE(?, icon_sha256), published = 1,
                  partners_allowed = ?, owner_email = ?, owner_token_hash = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
           WHERE slug = ?`,
        ).bind(
          meta.title, meta.version, new Date().toISOString().slice(0, 10), meta.description, meta.changelog, meta.authors,
          meta.authors_url, meta.text_pct, meta.textures_pct,
          keepsPictures(row) ? null : report.outputs.banner.sha256, keepsPictures(row) ? null : report.outputs.icon.sha256, partnersAllowed, ownerEmail,
          row.slug,
        )
      : null;
  // A game already in the catalog keeps its row, so what was set by hand (product code, QR, a
  // fallback) stays; games the update no longer has go.
  const byTid = new Map(old.map((v) => [v.title_id, v]));
  const variantRows = variants.map((v, i) => {
    const file = built.get(v.tid)!;
    const same = byTid.get(v.tid);
    return same
      ? // an update without a QR link keeps the one the game had; the version's name stays with its version
        env.DB.prepare(
          `UPDATE variants SET region = ?1, game_version_name = COALESCE(?2, CASE WHEN game_version IS ?3 THEN game_version_name END), game_version = ?3, file_key = ?4, file_size = ?5, file_sha256 = ?6, qr_url = COALESCE(?7, qr_url),
                  file_url = ?8, link_broken_at = NULL WHERE id = ?9`,
        ).bind(v.region, v.game_version_name ?? null, v.game_version ?? null, keys[i], file.size, file.sha256, v.qr_url ?? null, fileUrl, same.id)
      : env.DB.prepare(
          "INSERT INTO variants (slug, region, title_id, game_version, game_version_name, file_key, file_size, file_sha256, qr_url, file_url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ).bind(row.slug, v.region, v.tid, v.game_version ?? null, v.game_version_name ?? null, keys[i], file.size, file.sha256, v.qr_url ?? null, fileUrl);
  });
  const gone = old.filter((v) => !variants.some((n) => n.tid === v.title_id));

  await env.DB.batch([
    translation ?? env.DB.prepare(
      `INSERT INTO translations (slug, title, kind, version, released_at, description, changelog, authors, authors_url,
                                 text_pct, textures_pct, banner_sha256, icon_sha256, published, partners_allowed, owner_email)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    ).bind(
      row.slug, meta.title, cia ? "cia" : "patch", meta.version, new Date().toISOString().slice(0, 10), meta.description, meta.changelog,
      meta.authors, meta.authors_url, meta.text_pct, meta.textures_pct,
      report.outputs.banner.sha256, report.outputs.icon.sha256, partnersAllowed, ownerEmail,
    ),
    ...(web ? [env.DB.prepare("UPDATE translations SET web_image_sha256 = ?, web_image_type = ? WHERE slug = ?").bind(web.sha256, web.type, row.slug)] : []),
    ...gone.map((v) => env.DB.prepare("DELETE FROM variants WHERE id = ?").bind(v.id)),
    ...variantRows,
    ...(shots.length > 0
      ? [
          env.DB.prepare("DELETE FROM screenshots WHERE slug = ?").bind(row.slug),
          ...shots.map((s, i) =>
            env.DB.prepare("INSERT INTO screenshots (slug, position, sha256, caption) VALUES (?, ?, ?, ?)").bind(row.slug, i + 1, s.sha256, captions[i] ?? null),
          ),
        ]
      : []),
    env.DB.prepare(
      `UPDATE submissions SET status = 'published', email = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
       WHERE id = ?`,
    ).bind(row.id),
    // Until the next hourly measure, count what moved into the catalog.
    env.DB.prepare("UPDATE storage_usage SET bytes = bytes + ? WHERE id = 1").bind(
      copies.reduce((n, c) => n + c.file.size, 0),
    ),
  ]);
  await removeIncoming(env.FILES, row.id);
  // The previous version's zips, now that the catalog no longer names them.
  const stale = [
    ...old.map((v) => v.file_key).filter((key) => !keys.includes(key)),
    ...oldShots.filter((p) => p > shots.length).map((p) => shotKey(row.slug, p)),
    // a JPEG that became a PNG, or back
    ...(web && existing?.web_image_type && existing.web_image_type !== web.type ? [webImageKey(row.slug, existing.web_image_type)] : []),
  ];
  if (stale.length > 0) await env.FILES.delete(stale);

  if (row.email) {
    await out.sendEmail(row.email, `«${meta.title}» ${row.kind === "update" ? "оновлено" : "опубліковано"} — UA HUB`, publishedLetter(row.id, `${origin}/t/${row.slug}`));
  }
  return { ok: true, slug: row.slug };
}

export async function rejectSubmission(env: Env, out: Outbound, row: SubmissionRow, reason: RejectReason, origin: string): Promise<Decision> {
  if (row.status !== "review") return { ok: false, message: `Заявка вже в статусі ${row.status}.` };
  await env.DB.prepare(
    `UPDATE submissions SET status = 'rejected', reject_reason = ?, email = NULL,
            updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ? AND status = 'review'`,
  ).bind(REJECT_REASONS[reason], row.id).run();
  await removeIncoming(env.FILES, row.id);
  if (row.email) {
    await out.sendEmail(row.email, `Заявку #${row.id} відхилено — UA HUB`, rejectedLetter(row.id, REJECT_REASONS[reason], `${origin}/my`));
  }
  return { ok: true, slug: row.slug };
}

// An update by email: the same email as the owner's. One by the owner's token (published before the
// email was kept): the same token; publishing it moves the translation over to the email. One from
// Game Shelf: a translation that still has no owner (src/gameshelf.ts checked it came from there).
function sameOwner(
  existing: { owner_email: string | null; owner_token_hash: string | null } | null,
  row: SubmissionRow,
  ownerEmail: string | null,
): boolean {
  if (!existing) return false;
  if (row.source === "gameshelf") return existing.owner_email === null && existing.owner_token_hash === null;
  if (ownerEmail === null) return false;
  return existing.owner_email !== null ? existing.owner_email === ownerEmail : existing.owner_token_hash === row.token_hash;
}

// Why files from Game Shelf cannot become an update of this translation, or null. Asked when the
// submission is made and again when it is published: the catalog may change in between.
export async function gameShelfUpdateProblem(db: D1Database, gsId: number, slug: string, tids: string[]): Promise<string | null> {
  const [ours, item, games] = await Promise.all([
    db.prepare("SELECT kind, owner_email, owner_token_hash FROM translations WHERE slug = ?").bind(slug)
      .first<{ kind: string; owner_email: string | null; owner_token_hash: string | null }>(),
    db.prepare("SELECT status, linked_slug FROM gameshelf_items WHERE gs_id = ?").bind(gsId).first<{ status: string; linked_slug: string | null }>(),
    db.prepare("SELECT slug, title_id FROM variants").all<{ slug: string; title_id: string }>(),
  ]);
  if (!ours) return `Оновлення: перекладу ${slug} уже немає в каталозі.`;
  if (ours.kind !== "patch") return `Оновлення: ${slug} у каталозі як CIA.`;
  if (ours.owner_email !== null || ours.owner_token_hash !== null) return `Оновлення: у перекладу ${slug} є власник, він оновлює його через сайт.`;
  if (item && (item.linked_slug === null ? item.status === "skipped" : item.linked_slug !== slug)) return `Оновлення: ${slug} більше не прив'язано до Game Shelf #${gsId}.`;

  const own = games.results.filter((v) => v.slug === slug).map((v) => v.title_id);
  const lost = own.filter((tid) => !tids.includes(tid));
  if (lost.length > 0) return `Оновлення прибрало б ігри, які є в каталозі: ${lost.join(", ")}.`;
  const taken = games.results.find((v) => v.slug !== slug && !own.includes(v.title_id) && tids.includes(v.title_id));
  return taken ? `Оновлення: гра ${taken.title_id} уже є в перекладі ${taken.slug}.` : null;
}

// R2 has no copy in the Workers binding: the bytes stream through, and R2 checks the sha256 again.
async function copy(bucket: R2Bucket, from: string, to: string, sha256: string, contentType: string): Promise<boolean> {
  const object = await bucket.get(from);
  if (!object) return false;
  const { readable, writable } = new FixedLengthStream(object.size);
  const [, put] = await Promise.all([
    object.body.pipeTo(writable),
    bucket.put(to, readable, { sha256, httpMetadata: { contentType } }),
  ]);
  return put !== null;
}

function publishedLetter(id: string, link: string): string {
  return [
    `Ваш переклад (заявка #${id}) опубліковано в каталозі 3DS UA Hub. Дякуємо!`,
    "",
    `Сторінка перекладу: ${link}`,
    "",
    "У застосунку він з'явиться за кілька хвилин. Оновлення надсилайте з цієї ж пошти: на неї прийде код підтвердження.",
    "",
    "UA HUB — українські переклади ігор",
  ].join("\n");
}

function rejectedLetter(id: string, reason: string, link: string): string {
  return [
    `Заявку #${id} відхилено.`,
    "",
    `Причина: ${reason}`,
    "",
    `Подробиці — у «Моїх заявках»: ${link}`,
    "Якщо не згодні або щось незрозуміло, просто відповідайте на цей лист.",
    "",
    "UA HUB — українські переклади ігор",
  ].join("\n");
}
