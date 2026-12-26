import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { announceChanges } from "../src/indexnow";

function recorder(answer: () => Response) {
  const sent: { url: string; body: any }[] = [];
  const send = (async (url: string, init: RequestInit) => {
    sent.push({ url, body: JSON.parse(init.body as string) });
    return answer();
  }) as unknown as typeof fetch;
  return { sent, send };
}

const add = (slug: string, published: number, age: string) =>
  env.DB.prepare(
    "INSERT INTO translations (slug, title, kind, version, published, updated_at) VALUES (?, ?, 'patch', '1.0.0', ?, strftime('%Y-%m-%dT%H:%M:%SZ', 'now', ?))",
  ).bind(slug, slug, published, age).run();

describe("IndexNow", () => {
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM screenshots; DELETE FROM variants; DELETE FROM translations;");
  });

  it("names the translations published or changed in the last hour, and the front page", async () => {
    await add("fresh", 1, "-10 minutes");
    await add("old", 1, "-2 days");
    await add("hidden", 0, "-10 minutes");
    const { sent, send } = recorder(() => new Response(null, { status: 202 }));
    await announceChanges(env, send);
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toEqual({
      host: new URL(env.SITE_URL).host,
      key: env.INDEXNOW_KEY,
      keyLocation: `${env.SITE_URL}/${env.INDEXNOW_KEY}.txt`,
      urlList: [`${env.SITE_URL}/`, `${env.SITE_URL}/t/fresh`],
    });
  });

  it("says nothing when nothing changed", async () => {
    await add("old", 1, "-2 days");
    const { sent, send } = recorder(() => new Response());
    await announceChanges(env, send);
    expect(sent).toHaveLength(0);
  });

  it("does not stop the hourly work when IndexNow fails", async () => {
    await add("fresh", 1, "-10 minutes");
    await announceChanges(env, recorder(() => new Response(null, { status: 500 })).send);
    await announceChanges(env, recorder(() => { throw new Error("offline"); }).send);
  });

  it("has its key file on the website", async () => {
    const response = await env.ASSETS.fetch(new Request(`${env.SITE_URL}/${env.INDEXNOW_KEY}.txt`));
    expect(await response.text()).toBe(env.INDEXNOW_KEY);
  });
});
