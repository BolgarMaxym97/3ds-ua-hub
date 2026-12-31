// The Hub's API (worker/src/submissions.ts, email-code.ts), as this server uses it.

import type { UploadPart } from "../../worker/src/submission-form";
import type { Issue } from "../../worker/src/validate/rules";

export interface CatalogItem {
  slug: string;
  title: string;
  kind: "patch" | "cia";
  version: string;
  authors: string | null;
  updated: string;
  variants: { region: string; tid: string; game_version: number | null; game_version_name?: string }[];
}

export interface SubmissionView {
  slug: string;
  status: string;
  reason: string | null;
  issues: Issue[];
}

export class HubError extends Error {
  constructor(readonly code: string, message: string, readonly status = 0, readonly issues: Issue[] = []) {
    super(message);
  }
}

export class Hub {
  readonly url: string;

  constructor(url: string, private readonly version: string, private readonly fetcher: typeof fetch = (...a) => fetch(...a), private readonly retryMs = 2000) {
    const parsed = URL.canParse(url) ? new URL(url) : null;
    const local = parsed?.protocol === "http:" && ["localhost", "127.0.0.1"].includes(parsed.hostname);
    if (!parsed || (parsed.protocol !== "https:" && !local)) throw new Error("HUB_URL: потрібна адреса https:// (або http://localhost для розробки).");
    this.url = parsed.origin;
  }

  async catalog(): Promise<CatalogItem[]> {
    return (await this.call<{ items: CatalogItem[] }>("GET", "/v1/catalog")).items;
  }

  // Why the Hub takes no submissions now, or null when it does.
  async closed(): Promise<string | null> {
    const { open, reason } = await this.call<{ open: boolean; reason: string | null }>("GET", "/v1/upload/status");
    if (open) return null;
    return reason === "busy" ? "зараз забагато заявок на перевірці, спробуйте пізніше" : reason === "full" ? "сховище майже заповнене" : "завантаження вимкнено";
  }

  requestCode(email: string): Promise<unknown> {
    return this.call("POST", "/v1/submissions/code", { json: { email } });
  }

  create(form: object): Promise<{ id: string; token: string; slug: string; kind: "new" | "update" }> {
    return this.call("POST", "/v1/submissions", { json: form });
  }

  // A broken connection is tried again; the Hub's own refusal is not.
  async upload(id: string, token: string, part: UploadPart, bytes: Uint8Array): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.call("PUT", `/v1/submissions/${id}/${part}`, { token, bytes });
        return;
      } catch (e) {
        if (attempt === 3 || !(e instanceof HubError) || !(e.code === "NETWORK" || e.code === "CHECKSUM" || e.status >= 500)) throw e;
        await new Promise((resolve) => setTimeout(resolve, this.retryMs * attempt));
      }
    }
  }

  finalize(id: string, token: string): Promise<{ status: string }> {
    return this.call("POST", `/v1/submissions/${id}/finalize`, { token });
  }

  submission(id: string, token: string): Promise<SubmissionView> {
    return this.call("GET", `/v1/submissions/${id}`, { token });
  }

  // For the moderator: what the Hub did not see itself (as the website's reportProblem does).
  async problem(id: string, token: string, step: UploadPart | "finalize", error: unknown): Promise<void> {
    const code = error instanceof HubError ? error.code : "UNKNOWN";
    if (error instanceof HubError && error.status > 0 && !code.startsWith("HTTP_")) return;
    await this.call("POST", `/v1/submissions/${id}/problem`, { token, json: { code, step, sent: 0 } }).catch(() => {});
  }

  private async call<T>(method: string, path: string, { token, json, bytes }: { token?: string; json?: object; bytes?: Uint8Array } = {}): Promise<T> {
    const headers: Record<string, string> = { "User-Agent": `3ds-ua-hub-mcp/${this.version}` };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (json) headers["Content-Type"] = "application/json";
    let response: Response;
    try {
      response = await this.fetcher(this.url + path, { method, headers, body: json ? JSON.stringify(json) : (bytes as BodyInit | undefined) });
    } catch {
      throw new HubError("NETWORK", "Немає зв'язку з 3DS UA Hub. Перевірте інтернет і спробуйте ще раз.");
    }
    const body = (await response.json().catch(() => null)) as (T & { error?: string; message?: string; issues?: Issue[]; errors?: { message: string }[] }) | null;
    if (!response.ok) {
      const message = body?.errors?.map((e) => e.message).join(" ") || body?.message || `Hub відповів помилкою ${response.status}.`;
      throw new HubError(body?.error ?? `HTTP_${response.status}`, message, response.status, body?.issues);
    }
    return body as T;
  }
}
