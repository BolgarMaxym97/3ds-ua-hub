import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { MAX_PER_DAY, MAX_PER_EMAIL_DAY, MAX_PER_IP_DAY } from "../src/email-code";
import type { Outbound } from "../src/outbound";
import { handleSubmissions, sweep } from "../src/submissions";

const EMAIL = "author@example.com";
const mails: { to: string; subject: string }[] = [];
const out: Outbound = {
  link: async () => new Response("nope", { status: 404 }),
  verifyTurnstile: async () => false, // no browser here
  sendEmail: async (to, subject) => void mails.push({ to, subject }),
  dispatchValidation: async () => "skipped",
  dispatchImport: async () => "skipped",
  gameshelf: async () => null,
  telegram: async () => null,
};

let n = 0;
const freshIp = () => `10.${Math.floor(++n / 65536)}.${Math.floor(n / 256) % 256}.${n % 256}`;

async function post(path: string, body: unknown, ip = freshIp()) {
  const ctx = createExecutionContext();
  const request = new Request(`https://hub.example${path}`, { method: "POST", body: JSON.stringify(body), headers: { "CF-Connecting-IP": ip } });
  const response = (await handleSubmissions(request, env, ctx, out))!;
  await waitOnExecutionContext(ctx);
  return { status: response.status, body: (response.status === 204 ? {} : await response.json()) as { error?: string; id?: string; slug?: string; kind?: string } };
}

const file = (size: number) => ({ size, sha256: "a".repeat(64) });
function form(overrides: Record<string, unknown> = {}, meta: Record<string, unknown> = {}) {
  return {
    agree: true,
    email: EMAIL,
    meta: { title: "Super Mario 3D Land", version: "1.0.0", authors: "Side Quest", description: "Перекладено всю гру, меню і сюжет.", ...meta },
    variants: [{ tid: "0004000000053F00", region: "EUR" }],
    files: { patch: file(1000), icon: file(100), banner: file(100) },
    ...overrides,
  };
}

async function code(email = EMAIL, ip?: string): Promise<string> {
  expect((await post("/v1/submissions/code", { email }, ip)).status).toBe(204);
  return /Код (\d{6})/.exec(mails.at(-1)!.subject)![1];
}
const other = (c: string) => String((Number(c) + 1) % 1_000_000).padStart(6, "0");
const anotherMinute = () => env.DB.prepare("UPDATE email_codes SET sent_at = '2026-01-01T00:00:00Z'").run();

async function translation(owner: { email?: string; token?: string }) {
  await env.DB.prepare(
    "INSERT INTO translations (slug, title, kind, version, published, owner_email, owner_token_hash) VALUES ('super-mario-3d-land', 'Super Mario 3D Land', 'patch', '1.0.0', 1, ?, ?)",
  ).bind(owner.email ?? null, owner.token ?? null).run();
}

beforeEach(async () => {
  mails.length = 0;
  await env.DB.exec("DELETE FROM submissions; DELETE FROM translations; DELETE FROM email_codes; DELETE FROM email_code_sends;");
  await env.DB.prepare("INSERT OR REPLACE INTO storage_usage (id, bytes, measured_at) VALUES (1, 0, '2026-12-09T00:00:00Z')").run();
});

describe("a submission with a code from a letter", () => {
  it("goes without Turnstile, once per code", async () => {
    const email_code = await code(" Author@Example.com ");
    expect(mails[0].to).toBe(EMAIL);
    expect(await post("/v1/submissions", form({ email_code }))).toMatchObject({ status: 201, body: { slug: "super-mario-3d-land", kind: "new" } });
    expect(await post("/v1/submissions", form({ email_code }, { title: "Another Game" }))).toMatchObject({ status: 410, body: { error: "CODE_EXPIRED" } });
  });

  it("still needs one or the other", async () => {
    expect((await post("/v1/submissions", form())).body.error).toBe("TURNSTILE");
    expect((await post("/v1/submissions", form({ email_code: "" }))).body.error).toBe("CODE_EXPIRED");
  });

  it("keeps the code when the form or the catalog says no", async () => {
    await translation({ email: "someone@example.com" });
    const email_code = await code();
    expect((await post("/v1/submissions", form({ email_code }, { version: "x" }))).body.error).toBe("BAD_FORM");
    expect((await post("/v1/submissions", form({ email_code }))).body.error).toBe("SLUG_TAKEN");
    expect((await post("/v1/submissions", form({ email_code }, { title: "Another Game" }))).status).toBe(201);
  });

  it("refuses another email's code, and any code after five wrong ones", async () => {
    const email_code = await code();
    expect((await post("/v1/submissions", form({ email_code, email: "other@example.com" }))).body.error).toBe("CODE_EXPIRED");
    for (let i = 0; i < 5; i++) expect((await post("/v1/submissions", form({ email_code: other(email_code) }))).body.error).toBe("BAD_CODE");
    expect((await post("/v1/submissions", form({ email_code }))).body.error).toBe("CODE_EXPIRED");
  });

  it("refuses an old code", async () => {
    const email_code = await code();
    await env.DB.prepare("UPDATE email_codes SET expires_at = '2026-01-01T00:00:00Z'").run();
    expect((await post("/v1/submissions", form({ email_code }))).body.error).toBe("CODE_EXPIRED");
  });

  it("makes one submission when the code is sent twice at once", async () => {
    const email_code = await code();
    const both = await Promise.all(["First Game", "Second Game"].map((title) => post("/v1/submissions", form({ email_code }, { title }))));
    expect(both.map((r) => r.status).sort()).toEqual([201, 410]);
  });
});

describe("an update with a code from a letter", () => {
  const update = (email_code: string, extra: Record<string, unknown> = {}) => form({ kind: "update", slug: "super-mario-3d-land", email_code, ...extra }, { version: "1.1.0" });

  it("is the owner's when the email is", async () => {
    await translation({ email: EMAIL });
    expect(await post("/v1/submissions", update(await code()))).toMatchObject({ status: 201, body: { kind: "update" } });
  });

  it("is refused from anyone else", async () => {
    await translation({ email: EMAIL });
    const email_code = await code("thief@example.com");
    expect((await post("/v1/submissions", update(email_code, { email: "thief@example.com" }))).body.error).toBe("EMAIL_MISMATCH");
  });

  it("still needs the owner's token where the catalog has no email", async () => {
    await translation({ token: "b".repeat(64) });
    expect((await post("/v1/submissions", update(await code()))).body.error).toBe("BAD_OWNER_TOKEN");
  });
});

describe("the letters", () => {
  it("refuses what is no email", async () => {
    for (const email of ["", "no", "a@b", 5]) expect((await post("/v1/submissions/code", { email })).body.error).toBe("BAD_EMAIL");
    expect(mails).toEqual([]);
  });

  it("go once a minute and a few times a day per address", async () => {
    await code();
    expect((await post("/v1/submissions/code", { email: EMAIL })).body.error).toBe("TOO_SOON");
    for (let i = 1; i < MAX_PER_EMAIL_DAY; i++) {
      await anotherMinute();
      await code();
    }
    await anotherMinute();
    expect((await post("/v1/submissions/code", { email: EMAIL })).body.error).toBe("CODE_DAILY_LIMIT");
  });

  it("are limited per IP and in all", async () => {
    // counted from the table: the per-minute limiter would answer first
    await code("first@example.com", "10.200.0.1");
    await env.DB.prepare("UPDATE email_code_sends SET sent = ? WHERE key LIKE 'ip:%'").bind(MAX_PER_IP_DAY).run();
    expect((await post("/v1/submissions/code", { email: "second@example.com" }, "10.200.0.1")).body.error).toBe("CODE_DAILY_LIMIT");
    await code("second@example.com");
    await env.DB.prepare("UPDATE email_code_sends SET sent = ? WHERE key = 'all'").bind(MAX_PER_DAY).run();
    expect((await post("/v1/submissions/code", { email: "third@example.com" })).body.error).toBe("CODE_DAILY_LIMIT");
  });

  it("leave no address in the database, and nothing after the Cron", async () => {
    await code();
    const rows = JSON.stringify([(await env.DB.prepare("SELECT * FROM email_codes").all()).results, (await env.DB.prepare("SELECT * FROM email_code_sends").all()).results]);
    expect(rows).not.toContain("example.com");
    await env.DB.exec("UPDATE email_codes SET expires_at = '2026-01-01T00:00:00Z'; UPDATE email_code_sends SET day = '2026-01-01';");
    await sweep(env, out);
    expect(await env.DB.prepare("SELECT (SELECT COUNT(*) FROM email_codes) + (SELECT COUNT(*) FROM email_code_sends) AS n").first()).toEqual({ n: 0 });
  });
});
