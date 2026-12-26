// IndexNow: tells Bing (and through it Copilot and other search engines) which translations are new
// or changed, so it does not wait to find them in the sitemap. Google does not take part.
// Asked hourly by the Cron (index.ts), not when a translation is published: by then its page is up,
// and rows changed by hand are announced too.

const ENDPOINT = "https://api.indexnow.org/indexnow";

export async function announceChanges(env: Env, send: typeof fetch = fetch): Promise<void> {
  // Five minutes more than the hour: a late run misses nothing, and a page named twice does no harm.
  const { results } = await env.DB.prepare(
    "SELECT slug FROM translations WHERE published = 1 AND updated_at >= strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-65 minutes') ORDER BY slug",
  ).all<{ slug: string }>();
  if (results.length === 0) return;

  const key = env.INDEXNOW_KEY;
  try {
    const response = await send(ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        host: new URL(env.SITE_URL).host,
        key,
        keyLocation: `${env.SITE_URL}/${key}.txt`,
        urlList: [`${env.SITE_URL}/`, ...results.map((r) => `${env.SITE_URL}/t/${r.slug}`)],
      }),
    });
    if (!response.ok) console.error(`indexnow ${response.status}`);
  } catch (error) {
    console.error(`indexnow ${error}`); // the search engines still have the sitemap
  }
}
