import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { Outbound } from "../src/outbound";
import { handleOwners, MAX_CODES_PER_DAY, MAX_CODES_PER_SLUG_DAY, ownerConfirmed, sweepOwnerCodes } from "../src/owner";

const BASE = "https://hub.example";
const SLUG = "kozak";
const EMAIL = "author@example.com";

const mails: { to: string; subject: string; text: string }[] = [];
const out: Outbound = {
  link: async () => new Response(null, { status: 404 }),
  verifyTurnstile: async () => true,
  sendEmail: async (to, subject, text) => void mails.push({ to, subject, text }),
  dispatchValidation: async () => "skipped",
  dispatchImport: async () => "skipped",
  gameshelf: async () => null,
  telegram: async () => null,
};

async function post(path: string, body: Record<string, unknown>) {
  const headers = { "CF-Connecting-IP": `10.3.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` };
  const response = (await handleOwners(new Request(BASE + path, { method: "POST", body: JSON.stringify(body), headers }), env, out))!;
  const text = await response.text();
  return { status: response.status, error: text ? (JSON.parse(text) as { error: string }).error : null };
}

const sendCode = (email = EMAIL, slug = SLUG) => post("/v1/owners/code", { slug, email });
const verify = (code: string, email = EMAIL) => post("/v1/owners/verify", { slug: SLUG, email, code });
const lastCode = () => /Код (\d{6})/.exec(mails.at(-1)!.subject)![1];
const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");

beforeEach(async () => {
  mails.length = 0;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM owner_codes"),
    env.DB.prepare("DELETE FROM owner_code_sends"),
    env.DB.prepare("DELETE FROM translations"),
    env.DB.prepare(
      "INSERT INTO translations (slug, title, kind, version, published, owner_email) VALUES (?, 'Kozak', 'cia', '1.0', 1, ?)",
    ).bind(SLUG, EMAIL),
  ]);
});

describe("the owner's code", () => {
  it("goes only to the owner's email, whatever case it is typed in", async () => {
    expect(await sendCode("someone@example.com")).toEqual({ status: 403, error: "EMAIL_MISMATCH" });
    expect(await sendCode(EMAIL, "no-such-game")).toEqual({ status: 404, error: "NO_TRANSLATION" });
    expect(mails).toEqual([]);

    expect((await sendCode(" Author@Example.com ")).status).toBe(204);
    expect(mails[0].to).toBe(EMAIL);
    expect(mails[0].text).toContain(lastCode());
  });

  it("is not sent again within a minute", async () => {
    await sendCode();
    expect(await sendCode()).toEqual({ status: 429, error: "TOO_SOON" });
    await env.DB.prepare("UPDATE owner_codes SET sent_at = '2026-01-01T00:00:00Z'").run();
    expect((await sendCode()).status).toBe(204);
    expect(mails).toHaveLength(2);
  });

  it("is sent at most 5 times a day per translation and 100 a day in all", async () => {
    const day = new Date().toISOString().slice(0, 10);
    await env.DB.prepare("INSERT INTO owner_code_sends (day, slug, sent) VALUES (?, ?, ?)").bind(day, SLUG, MAX_CODES_PER_SLUG_DAY).run();
    expect(await sendCode()).toEqual({ status: 429, error: "CODE_DAILY_LIMIT" });

    await env.DB.prepare("DELETE FROM owner_code_sends").run();
    await env.DB.prepare("INSERT INTO owner_code_sends (day, slug, sent) VALUES (?, 'other', ?)").bind(day, MAX_CODES_PER_DAY).run();
    expect(await sendCode()).toEqual({ status: 429, error: "CODE_DAILY_LIMIT" });

    await env.DB.prepare("UPDATE owner_code_sends SET day = '2026-01-01'").run(); // yesterday's count does not matter
    expect((await sendCode()).status).toBe(204);
    expect(await env.DB.prepare("SELECT sent FROM owner_code_sends WHERE day = ? AND slug = ?").bind(day, SLUG).first("sent")).toBe(1);
    await sweepOwnerCodes(env.DB);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM owner_code_sends").first("n")).toBe(1);
    expect(mails).toHaveLength(1);
  });

  it("confirms the owner with the right code", async () => {
    await sendCode();
    expect(await ownerConfirmed(env.DB, SLUG)).toBe(false);
    expect(await verify(wrong(lastCode()))).toEqual({ status: 403, error: "BAD_CODE" });
    expect((await verify(lastCode())).status).toBe(204);
    expect(await ownerConfirmed(env.DB, SLUG)).toBe(true);
  });

  it("is gone after 5 wrong tries", async () => {
    await sendCode();
    const code = lastCode();
    for (let i = 0; i < 4; i++) expect((await verify(wrong(code))).error).toBe("BAD_CODE");
    expect(await verify(wrong(code))).toEqual({ status: 410, error: "CODE_EXPIRED" });
    expect(await verify(code)).toEqual({ status: 410, error: "CODE_EXPIRED" });
  });

  it("runs out, and the hourly Cron removes it", async () => {
    await sendCode();
    await env.DB.prepare("UPDATE owner_codes SET expires_at = '2026-01-01T00:00:00Z'").run();
    expect(await verify(lastCode())).toEqual({ status: 410, error: "CODE_EXPIRED" });
    await sweepOwnerCodes(env.DB);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM owner_codes").first("n")).toBe(0);
  });

  it("is not for translations without an owner's email", async () => {
    await env.DB.prepare("UPDATE translations SET owner_email = NULL, owner_token_hash = ?").bind("a".repeat(64)).run();
    expect(await sendCode()).toEqual({ status: 409, error: "NO_OWNER_EMAIL" });
    await env.DB.prepare("UPDATE translations SET owner_token_hash = NULL").run();
    expect(await sendCode()).toEqual({ status: 403, error: "NO_OWNER" });
  });
});
