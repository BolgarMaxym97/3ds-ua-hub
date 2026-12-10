// Space in R2. The free plan gives 10 GB; the form closes while less than 1 GB would stay free.
// `used` is what the catalog holds (everything outside incoming/), measured by the hourly Cron;
// `reserved` is what open submissions declared, whether or not their files have arrived yet; the
// patch twice, since the GitHub Action stores its rebuilt zips next to it.

export const R2_LIMIT_BYTES = 10 * 1024 ** 3;
export const R2_KEEP_FREE_BYTES = 1024 ** 3;
// How many submissions may wait for files, checks or the moderator at once.
export const MAX_ACTIVE = 5;
// How many submissions one address may start in a day.
export const MAX_PER_IP_DAY = 2;

export const ACTIVE = ["reserved", "validating", "review"] as const;
const ACTIVE_SQL = ACTIVE.map((s) => `'${s}'`).join(", ");

export interface Usage {
  used: number;
  reserved: number;
  active: number;
}

// Sums every object outside incoming/: about one list call per thousand files.
export async function measureUsage(bucket: R2Bucket): Promise<number> {
  let bytes = 0;
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ cursor, limit: 1000 });
    for (const object of page.objects) if (!object.key.startsWith("incoming/")) bytes += object.size;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return bytes;
}

export async function recordUsage(env: Env): Promise<number> {
  const bytes = await measureUsage(env.FILES);
  await env.DB.prepare(
    `INSERT INTO storage_usage (id, bytes, measured_at) VALUES (1, ?, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
     ON CONFLICT (id) DO UPDATE SET bytes = excluded.bytes, measured_at = excluded.measured_at`,
  ).bind(bytes).run();
  return bytes;
}

export async function readUsage(env: Env): Promise<Usage> {
  const [stored, open] = await env.DB.batch([
    env.DB.prepare("SELECT bytes FROM storage_usage WHERE id = 1"),
    env.DB.prepare(
      `SELECT COUNT(*) AS active, COALESCE(SUM(patch_size * 2 + icon_size + banner_size + shots_size + COALESCE(web_size, 0)), 0) AS reserved
       FROM submissions WHERE status IN (${ACTIVE_SQL})`,
    ),
  ]);
  const row = stored.results[0] as { bytes: number } | undefined;
  // Never measured (a fresh deploy before the first Cron): measure now rather than guess.
  const used = row ? row.bytes : await recordUsage(env);
  const { active, reserved } = open.results[0] as { active: number; reserved: number };
  return { used, reserved, active };
}

export type Closed = "disabled" | "full" | "busy";

// Why the form is closed for a submission of `bytes`, or null when it is open.
export function closedReason(env: Env, usage: Usage, bytes: number): Closed | null {
  if (env.UPLOADS_ENABLED !== "true") return "disabled";
  if (usage.used + usage.reserved + bytes > R2_LIMIT_BYTES - R2_KEEP_FREE_BYTES) return "full";
  if (usage.active >= MAX_ACTIVE) return "busy";
  return null;
}
