// The daily check of CIA links (variants.file_url): the hourly Cron tries the links not tried for a
// day, a few at a time. One that stopped working - no answer, a page instead of the file, another
// size - leaves the catalog (link_broken_at) and the moderator hears of it; one that works again
// comes back. A file swapped for another of the same size is not seen here: the console refuses it
// by its sha256 and installs nothing.

import { probeLink } from "./link";
import type { Outbound } from "./outbound";

export const LINKS_PER_RUN = 20;
const DAY_MS = 24 * 60 * 60 * 1000;

interface LinkRow {
  id: number;
  slug: string;
  title: string;
  file_url: string;
  file_size: number;
  link_broken_at: string | null;
}

export async function checkLinks(env: Env, out: Outbound, now = new Date()): Promise<void> {
  const stamp = iso(now);
  const { results } = await env.DB.prepare(
    `SELECT v.id, v.slug, t.title, v.file_url, v.file_size, v.link_broken_at
     FROM variants v JOIN translations t ON t.slug = v.slug
     WHERE v.file_url IS NOT NULL AND t.published = 1 AND (v.link_checked_at IS NULL OR v.link_checked_at < ?)
     ORDER BY v.link_checked_at IS NOT NULL, v.link_checked_at LIMIT ?`,
  ).bind(iso(new Date(now.getTime() - DAY_MS)), LINKS_PER_RUN).all<LinkRow>();

  for (const row of results) {
    const probe = await probeLink(row.file_url, row.file_size, out.link);
    const problem = "problem" in probe ? probe.problem : null;
    await env.DB.prepare(
      // a link already broken keeps the time it broke
      "UPDATE variants SET link_checked_at = ?, link_broken_at = CASE WHEN ? THEN COALESCE(link_broken_at, ?) ELSE NULL END WHERE id = ?",
    ).bind(stamp, problem ? 1 : 0, stamp, row.id).run();

    const was = row.link_broken_at !== null;
    if (problem && !was) await tell(env, out, `🔗 Посилання на CIA не працює (${problem}), переклад прибрано з каталогу: <b>${escape(row.title)}</b> · <code>${row.slug}</code>\n${escape(row.file_url)}`);
    if (!problem && was) await tell(env, out, `✅ Посилання на CIA знову працює, переклад повернувся в каталог: <b>${escape(row.title)}</b> · <code>${row.slug}</code>`);
  }
}

async function tell(env: Env, out: Outbound, text: string): Promise<void> {
  if (!env.TG_BOT_TOKEN || !env.ADMIN_TG_ID) return;
  await out.telegram("sendMessage", { chat_id: env.ADMIN_TG_ID, text, parse_mode: "HTML", link_preview_options: { is_disabled: true } });
}

function iso(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function escape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
