// The services a submission talks to: Turnstile (is it a person?), Brevo (status letters), GitHub
// (starts the full check) and the Telegram bot (the moderator).
// src/submissions.ts takes them as arguments, so the tests replace both without the network.

export interface Outbound {
  verifyTurnstile(token: string, ip: string | null): Promise<boolean>;
  sendEmail(to: string, subject: string, text: string): Promise<void>;
  // Starts the GitHub Action on a submission; "skipped" without a token (local dev).
  dispatchValidation(id: string): Promise<"ok" | "skipped" | "failed">;
  // One Bot API call; null without a token (local dev) or when Telegram says no.
  telegram(method: string, body: Record<string, unknown> | FormData): Promise<unknown>;
}

const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const BREVO = "https://api.brevo.com/v3/smtp/email";
const GITHUB = "https://api.github.com";

export function outbound(env: Env): Outbound {
  return {
    async verifyTurnstile(token, ip) {
      if (!env.TURNSTILE_SECRET || token.length === 0 || token.length > 2048) return false;
      const form = new FormData();
      form.append("secret", env.TURNSTILE_SECRET);
      form.append("response", token);
      if (ip) form.append("remoteip", ip);
      const response = await fetch(SITEVERIFY, { method: "POST", body: form });
      if (!response.ok) return false;
      const result = (await response.json()) as { success?: boolean; action?: string };
      return result.success === true && (result.action === undefined || result.action === "submit");
    },

    // Without a key (local dev) letters are skipped: the cookie and the status page still work.
    async sendEmail(to, subject, text) {
      if (!env.BREVO_API_KEY) return;
      const response = await fetch(BREVO, {
        method: "POST",
        headers: { "api-key": env.BREVO_API_KEY, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          sender: { email: env.EMAIL_FROM, name: "UA HUB" },
          to: [{ email: to }],
          subject,
          textContent: text,
        }),
      });
      if (!response.ok) console.error(`brevo ${response.status}`); // the status code only: no address in the log
    },

    async dispatchValidation(id) {
      if (!env.GH_DISPATCH_TOKEN) return "skipped";
      const response = await fetch(`${GITHUB}/repos/${env.GITHUB_REPO}/dispatches`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.GH_DISPATCH_TOKEN}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "3ds-ua-hub-worker",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ event_type: "validate-submission", client_payload: { id } }),
      });
      if (response.status !== 204) console.error(`github dispatch ${response.status}`);
      return response.status === 204 ? "ok" : "failed";
    },

    async telegram(method, body) {
      if (!env.TG_BOT_TOKEN) return null;
      const form = body instanceof FormData;
      const response = await fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/${method}`, {
        method: "POST",
        headers: form ? {} : { "Content-Type": "application/json" },
        body: form ? body : JSON.stringify(body),
      });
      const result = (await response.json().catch(() => null)) as { ok?: boolean; result?: unknown; description?: string } | null;
      if (!result?.ok) {
        console.error(`telegram ${method} ${response.status} ${result?.description ?? ""}`);
        return null;
      }
      return result.result ?? true;
    },
  };
}
