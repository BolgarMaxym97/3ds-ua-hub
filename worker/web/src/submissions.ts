// The website's side of worker/src/submissions.ts. Tokens of earlier submissions live in an
// HttpOnly cookie the Worker sets; this code only sees the token of the one just made.

import type { Issue } from "../../src/validate/rules";
import type { Part, SubmissionFormat, SubmissionMeta, SubmissionVariant, UploadPart } from "../../src/submission-form";

export interface SubmissionView {
  id: string;
  kind: "new" | "update";
  format: SubmissionFormat;
  cia_url: string | null;
  slug: string;
  status: "reserved" | "validating" | "review" | "published" | "rejected" | "failed" | "expired";
  title: string;
  version: string;
  authors: string;
  variants: SubmissionVariant[];
  created: string;
  updated: string;
  reason: string | null;
  issues: Issue[];
}

export class ApiError extends Error {
  constructor(readonly code: string, message: string, readonly status = 0) {
    super(message);
  }
}

async function request<T>(url: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, { credentials: "same-origin", ...init });
  } catch {
    throw new ApiError("NETWORK", "Немає зв'язку з сервером. Перевірте інтернет і спробуйте ще раз.");
  }
  const body = (await response.json().catch(() => null)) as (T & { error?: string; message?: string }) | null;
  if (!response.ok) {
    throw new ApiError(body?.error ?? `HTTP_${response.status}`, body?.message ?? "Сервер відповів помилкою.", response.status);
  }
  return body as T;
}

export function uploadStatus(api: string) {
  return request<{ open: boolean; reason: "disabled" | "full" | "busy" | null; turnstile: string }>(`${api}/upload/status`);
}

export interface NewSubmission {
  kind?: "update";
  slug?: string;
  owner_token?: string; // only a translation published before owners' emails were kept
  turnstile: string;
  agree: boolean;
  email: string;
  meta: SubmissionMeta;
  format: SubmissionFormat;
  cia_url: string | null; // a CIA: the link instead of an uploaded archive
  variants: SubmissionVariant[];
  files: Partial<Record<Part, { size: number; sha256: string }>>; // a CIA: no patch
  shots: { size: number; sha256: string; caption: string | null }[];
  web: { size: number; sha256: string } | null;
}

// The owner of a translation proves it before an update: a code goes to their email (worker/src/owner.ts).
export async function requestOwnerCode(api: string, slug: string, email: string): Promise<void> {
  await request<null>(`${api}/owners/code`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ slug, email }) });
}

export async function verifyOwnerCode(api: string, slug: string, email: string, code: string): Promise<void> {
  await request<null>(`${api}/owners/verify`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ slug, email, code }) });
}

export function createSubmission(api: string, body: NewSubmission) {
  return request<{ id: string; token: string; slug: string }>(`${api}/submissions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

// XMLHttpRequest, not fetch: only it reports upload progress.
export function uploadPart(api: string, id: string, token: string, part: UploadPart, file: Blob, onProgress: (sent: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", `${api}/submissions/${id}/${part}`);
    xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onload = () => {
      if (xhr.status === 204) return resolve();
      let body: { error?: string; message?: string } = {};
      try {
        body = JSON.parse(xhr.responseText) as typeof body;
      } catch {
        /* not JSON */
      }
      reject(new ApiError(body.error ?? `HTTP_${xhr.status}`, body.message ?? "Не вдалося завантажити файл.", xhr.status));
    };
    xhr.onerror = () => reject(new ApiError("UPLOAD_NETWORK", "Завантаження обірвалося. Перевірте інтернет і спробуйте ще раз."));
    xhr.send(file);
  });
}

// Tells the Worker about a failure it did not see itself, for the moderator to find later. The
// connection may still be down, so it tries a few times; nobody waits for it.
export async function reportProblem(api: string, id: string, token: string, step: UploadPart | "finalize", sent: number, error: unknown): Promise<void> {
  const code = error instanceof ApiError ? error.code : "UNKNOWN";
  if (error instanceof ApiError && error.status > 0 && !code.startsWith("HTTP_")) return; // the Worker's own answer
  for (const seconds of [0, 5, 30]) {
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    try {
      await request<null>(`${api}/submissions/${id}/problem`, {
        method: "POST",
        keepalive: true, // the page may be closed right after the error
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ code, step, sent }),
      });
      return;
    } catch (e) {
      if (e instanceof ApiError && e.status >= 400 && e.status < 500) return;
    }
  }
}

export function finalizeSubmission(api: string, id: string, token: string) {
  return request<{ status: string; issues?: Issue[] }>(`${api}/submissions/${id}/finalize`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
}

export function getSubmission(api: string, id: string, token: string | null) {
  return request<SubmissionView>(`${api}/submissions/${id}`, token ? { headers: { Authorization: `Bearer ${token}` } } : {});
}

export async function mySubmissions(api: string) {
  return (await request<{ items: SubmissionView[] }>(`${api}/submissions/mine`)).items;
}

export async function sha256(data: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
