import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { handleFeedback, MAX_LETTERS_PER_SLUG_DAY, sweepFeedbackSends } from "../src/feedback";
import type { EmailOptions, Outbound } from "../src/outbound";

const BASE = "https://hub.example";
const SLUG = "kozak";
const OWNER = "author@example.com";
const TEXT = "У меню налаштувань текст виходить за рамку.";
const JPEG = () => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

const mails: { to: string; subject: string; text: string; options?: EmailOptions }[] = [];
const calls: { method: string; body: Record<string, unknown> | FormData }[] = [];
let human = true;
let telegramUp = true;

const out: Outbound = {
  link: async () => new Response(null, { status: 404 }),
  verifyTurnstile: async () => human,
  sendEmail: async (to, subject, text, options) => void mails.push({ to, subject, text, options }),
  dispatchValidation: async () => "skipped",
  dispatchImport: async () => "skipped",
  gameshelf: async () => null,
  telegram: async (method, body) => {
    calls.push({ method, body });
    return telegramUp ? { message_id: 7 } : null;
  },
};

async function send(fields: Record<string, string>, shots: Uint8Array[] = []) {
  const form = new FormData();
  for (const [k, v] of Object.entries({ turnstile: "ok", ...fields })) form.append(k, v);
  shots.forEach((bytes, i) => form.append(`shot${i + 1}`, new Blob([bytes], { type: "image/jpeg" }), `s${i}.jpg`));
  const headers = { "CF-Connecting-IP": `10.4.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` };
  const response = (await handleFeedback(new Request(`${BASE}/v1/feedback`, { method: "POST", body: form, headers }), env, out))!;
  const text = await response.text();
  return { status: response.status, error: text ? (JSON.parse(text) as { error: string }).error : null };
}

const messages = () => calls.filter((c) => c.method === "sendMessage").map((c) => (c.body as { text: string }).text);

beforeEach(async () => {
  mails.length = 0;
  calls.length = 0;
  human = true;
  telegramUp = true;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM feedback_sends"),
    env.DB.prepare("DELETE FROM translations"),
    env.DB.prepare("INSERT INTO translations (slug, title, kind, version, published, owner_email) VALUES (?, 'Kozak <3', 'cia', '1.0', 1, ?)").bind(SLUG, OWNER),
    env.DB.prepare("INSERT INTO translations (slug, title, kind, version, published) VALUES ('manual', 'Manual', 'cia', '1.0', 1)"),
    env.DB.prepare("INSERT INTO translations (slug, title, kind, version, published, owner_email) VALUES ('draft', 'Draft', 'cia', '1.0', 0, ?)").bind(OWNER),
  ]);
});

describe("feedback form", () => {
  it("gives the form its Turnstile key", async () => {
    const response = (await handleFeedback(new Request(`${BASE}/v1/feedback`), env, out))!;
    expect(response.status).toBe(200);
    expect(await response.json()).toHaveProperty("turnstile");
  });

  it("refuses without Turnstile", async () => {
    human = false;
    expect(await send({ kind: "site", text: TEXT })).toEqual({ status: 403, error: "TURNSTILE" });
    expect(calls).toHaveLength(0);
  });

  it.each([
    [{ kind: "nope", text: TEXT }, "BAD_KIND"],
    [{ kind: "site", text: "  коротко " }, "TEXT_SHORT"],
    [{ kind: "site", text: "x".repeat(3001) }, "TEXT_LONG"],
    [{ kind: "translation", text: TEXT }, "NO_TRANSLATION"],
    [{ kind: "translation", slug: "draft", text: TEXT }, "NO_TRANSLATION"],
    [{ kind: "translation", slug: "missing", text: TEXT }, "NO_TRANSLATION"],
    [{ kind: "site", text: TEXT, email: "not-an-email" }, "BAD_EMAIL"],
    [{ kind: "app", text: TEXT, app_id: "ILOU-1234" }, "BAD_APP_ID"],
  ])("refuses %o", async (fields, error) => {
    expect(await send(fields as Record<string, string>)).toEqual({ status: 400, error });
    expect(calls).toHaveLength(0);
  });

  it("refuses a sixth screenshot and one that is not a JPEG", async () => {
    expect((await send({ kind: "site", text: TEXT }, Array.from({ length: 6 }, JPEG))).error).toBe("TOO_MANY_SHOTS");
    expect((await send({ kind: "site", text: TEXT }, [new Uint8Array([0x89, 0x50, 0x4e, 0x47])])).error).toBe("BAD_SHOT");
  });

  it("sends a report about the site to Telegram only", async () => {
    expect(await send({ kind: "app", text: TEXT, email: " Me@Example.com ", app_id: "k7qm29xd", page: "/install" })).toEqual({ status: 204, error: null });
    const [text] = messages();
    expect(text).toContain("Додаток 3DS UA Hub");
    expect(text).toContain(TEXT);
    expect(text).toContain("Пошта: me@example.com");
    expect(text).toContain("<code>K7QM-29XD</code>");
    expect(text).toContain("Звідки: /install");
    expect(mails).toHaveLength(0);
  });

  it("sends screenshots as a reply: one photo or an album", async () => {
    await send({ kind: "site", text: TEXT }, [JPEG()]);
    expect(calls.map((c) => c.method)).toEqual(["sendMessage", "sendPhoto"]);
    expect((calls[1].body as FormData).get("reply_parameters")).toBe(JSON.stringify({ message_id: 7 }));

    calls.length = 0;
    await send({ kind: "site", text: TEXT }, [JPEG(), JPEG(), JPEG()]);
    expect(calls.map((c) => c.method)).toEqual(["sendMessage", "sendMediaGroup"]);
    expect(JSON.parse((calls[1].body as FormData).get("media") as string)).toHaveLength(3);
  });

  it("writes to the translation's owner, Reply-To the sender, screenshots attached", async () => {
    expect((await send({ kind: "translation", slug: SLUG, text: TEXT, email: "me@example.com" }, [JPEG(), JPEG()])).status).toBe(204);
    expect(messages()[0]).toContain(`<a href="${env.SITE_URL}/t/${SLUG}">Kozak &lt;3</a>`);
    expect(messages()[0]).toContain("Автору надіслано лист");
    expect(mails).toHaveLength(1);
    expect(mails[0].to).toBe(OWNER);
    expect(mails[0].subject).toContain("Kozak <3");
    expect(mails[0].text).toContain(TEXT);
    expect(mails[0].text).not.toContain("me@example.com");
    expect(mails[0].options?.replyTo).toBe("me@example.com");
    expect(mails[0].options?.attachments?.map((a) => a.name)).toEqual(["screenshot-1.jpg", "screenshot-2.jpg"]);
  });

  it("leaves Reply-To out when the sender gave no email", async () => {
    await send({ kind: "translation", slug: SLUG, text: TEXT });
    expect(mails[0].options?.replyTo).toBeUndefined();
    expect(mails[0].text).toContain("не залишила пошту");
  });

  it("only tells Telegram when the owner left no email", async () => {
    await send({ kind: "translation", slug: "manual", text: TEXT });
    expect(messages()[0]).toContain("Автор не залишив пошту");
    expect(mails).toHaveLength(0);
  });

  it("stops letters past the daily limit, Telegram still gets the report", async () => {
    for (let i = 0; i < MAX_LETTERS_PER_SLUG_DAY; i++) await send({ kind: "translation", slug: SLUG, text: TEXT });
    expect(mails).toHaveLength(MAX_LETTERS_PER_SLUG_DAY);
    await send({ kind: "translation", slug: SLUG, text: TEXT });
    expect(mails).toHaveLength(MAX_LETTERS_PER_SLUG_DAY);
    expect(messages().at(-1)).toContain("Ліміт листів");
  });

  it("forgets the counts of days gone by", async () => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO feedback_sends (day, slug, sent) VALUES ('2000-01-01', ?, 9)").bind(SLUG),
      env.DB.prepare("INSERT INTO feedback_sends (day, slug, sent) VALUES (?, ?, 1)").bind(new Date().toISOString().slice(0, 10), SLUG),
    ]);
    await sweepFeedbackSends(env.DB);
    const { results } = await env.DB.prepare("SELECT day FROM feedback_sends").all<{ day: string }>();
    expect(results.map((r) => r.day)).toEqual([new Date().toISOString().slice(0, 10)]);
  });

  it("answers 502 and writes no letter when Telegram is down", async () => {
    telegramUp = false;
    expect(await send({ kind: "translation", slug: SLUG, text: TEXT })).toEqual({ status: 502, error: "SEND_FAILED" });
    expect(mails).toHaveLength(0);
  });
});
