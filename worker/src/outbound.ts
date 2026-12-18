// The services a submission talks to: Turnstile (is it a person?), Brevo (status letters), GitHub
// (starts the full check, or an import), the Telegram bot (the moderator), Game Shelf (src/gameshelf.ts)
// and the servers CIA links point to.
// src/submissions.ts takes them as arguments, so the tests replace both without the network.

import { defaultUpstream, type Upstream } from "./link";

export interface Outbound {
  // A GET to an author's server: the CIA a submission links to (src/link.ts).
  link: Upstream;
  verifyTurnstile(token: string, ip: string | null): Promise<boolean>;
  sendEmail(to: string, subject: string, text: string, options?: EmailOptions): Promise<void>;
  // Starts the GitHub Action on a submission; "skipped" without a token (local dev).
  dispatchValidation(id: string): Promise<"ok" | "skipped" | "failed">;
  // Starts the GitHub Action that makes a submission from a Game Shelf translation.
  dispatchImport(gsId: number): Promise<"ok" | "skipped" | "failed">;
  // GET from Game Shelf's hub API with the key (GAMESHELF_KEY); null without a key.
  gameshelf(path: string, headers?: Record<string, string>): Promise<Response | null>;
  // One Bot API call; null without a token (local dev) or when Telegram says no.
  telegram(method: string, body: Record<string, unknown> | FormData): Promise<unknown>;
}

export interface EmailOptions {
  replyTo?: string; // where the recipient's reply goes; without it, to EMAIL_FROM
  attachments?: { name: string; content: Uint8Array }[];
}

const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const BREVO = "https://api.brevo.com/v3/smtp/email";
const GITHUB = "https://api.github.com";

export function outbound(env: Env): Outbound {
  return {
    link: defaultUpstream,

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
    async sendEmail(to, subject, text, options = {}) {
      if (!env.BREVO_API_KEY) return;
      const response = await fetch(BREVO, {
        method: "POST",
        headers: { "api-key": env.BREVO_API_KEY, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          sender: { email: env.EMAIL_FROM, name: "UA HUB" },
          to: [{ email: to }],
          subject,
          textContent: text,
          ...(options.replyTo ? { replyTo: { email: options.replyTo } } : {}),
          ...(options.attachments?.length ? { attachment: options.attachments.map((a) => ({ name: a.name, content: base64(a.content) })) } : {}),
        }),
      });
      if (!response.ok) console.error(`brevo ${response.status}`); // the status code only: no address in the log
    },

    dispatchValidation: (id) => dispatch(env, "validate-submission", { id }),
    dispatchImport: (gsId) => dispatch(env, "import-gameshelf", { gs_id: gsId }),

    async gameshelf(path, headers = {}) {
      if (!env.GAMESHELF_KEY) return null;
      return fetch(env.GAMESHELF_URL + path, { headers: { ...headers, Authorization: `Bearer ${env.GAMESHELF_KEY}`, "User-Agent": "3ds-ua-hub-worker" } });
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

async function dispatch(env: Env, event: string, payload: Record<string, unknown>): Promise<"ok" | "skipped" | "failed"> {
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
    body: JSON.stringify({ event_type: event, client_payload: payload }),
  });
  if (response.status !== 204) console.error(`github dispatch ${event} ${response.status}`);
  return response.status === 204 ? "ok" : "failed";
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
