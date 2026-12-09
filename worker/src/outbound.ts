// The two services a submission talks to: Turnstile (is it a person?) and Brevo (status letters).
// src/submissions.ts takes them as arguments, so the tests replace both without the network.

export interface Outbound {
  verifyTurnstile(token: string, ip: string | null): Promise<boolean>;
  sendEmail(to: string, subject: string, text: string): Promise<void>;
}

const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const BREVO = "https://api.brevo.com/v3/smtp/email";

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
  };
}
