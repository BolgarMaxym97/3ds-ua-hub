// A file on someone else's server, passed to the console through this Worker: the console cannot
// reach most servers itself (its TLS is too old for today's HTTPS, and it does not follow
// redirects). Used for a patch's game (fallback.ts) and for a CIA kept on its author's server
// (files.ts). Range goes through for resuming; nothing is kept. The app checks the sha256 itself.

export type Upstream = (url: string, init: RequestInit) => Promise<Response>;

export const defaultUpstream: Upstream = (url, init) => fetch(url, init);

const TIMEOUT_MS = 15_000;

// What `probeLink` and a broken proxy answer can say: the reasons the app (X-Fallback-Error), the
// moderator and the daily check show.
export type LinkProblem = "unreachable" | "html" | "no-size" | `status-${number}` | `size-${number}`;

// The link's file: its size, or what is wrong. One byte of a GET, not a HEAD: many servers answer
// HEAD differently from GET, or not at all. `size`: the size it must have (null: any).
export async function probeLink(url: string, size: number | null, upstream: Upstream = defaultUpstream): Promise<{ size: number } | { problem: LinkProblem }> {
  let response: Response;
  try {
    response = await upstream(url, { headers: { Range: "bytes=0-0" }, redirect: "follow", signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    return { problem: "unreachable" };
  }
  await response.body?.cancel();
  const problem = check(response, size);
  if (problem) return { problem };
  const total = totalSize(response);
  return total === null ? { problem: "no-size" } : { size: total };
}

// GET or HEAD of the link's file of `size` bytes, as /v1/f and /v1/fallback answer the console.
// Anything wrong is a 502 whose X-Fallback-Error says what.
export async function proxyLink(request: Request, url: string, size: number, upstream: Upstream = defaultUpstream): Promise<Response> {
  const head = request.method === "HEAD";
  const range = head ? "bytes=0-0" : request.headers.get("Range");
  let response: Response;
  try {
    response = await upstream(url, {
      headers: range ? { Range: range } : {},
      redirect: "follow",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return broken("unreachable");
  }

  if (response.status === 416 && !head) {
    await response.body?.cancel();
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  }
  const problem = check(response, size);
  if (problem) {
    await response.body?.cancel();
    return broken(problem);
  }

  const headers = new Headers({
    "Content-Type": "application/octet-stream",
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
  });
  if (head) {
    await response.body?.cancel();
    headers.set("Content-Length", String(size));
    return new Response(null, { headers });
  }
  // A server that ignored the Range sends the whole file with 200: so does this, and the app
  // starts its .part over (or refuses to append, for a CIA streamed into the system).
  const length = response.headers.get("Content-Length");
  if (length !== null) headers.set("Content-Length", length);
  const span = response.headers.get("Content-Range");
  if (response.status === 206 && span !== null) headers.set("Content-Range", span);
  // the body passes through untouched: no TransformStream, so the Worker's CPU time does not grow
  return new Response(response.body, { status: response.status, headers });
}

// What is wrong with the server's answer for a file of `size` bytes (null: any size), or null.
function check(response: Response, size: number | null): LinkProblem | null {
  if (response.status !== 200 && response.status !== 206) return `status-${response.status}`;
  // a "file not found" or a captcha page sent with 200
  if ((response.headers.get("Content-Type") ?? "").toLowerCase().includes("text/html")) return "html";
  const total = totalSize(response);
  if (size !== null && total !== null && total !== size) return `size-${total}`;
  return null;
}

// The whole file's size: from "bytes 0-0/1234" of a 206, or Content-Length of a 200.
function totalSize(response: Response): number | null {
  if (response.status === 206) {
    const match = /\/(\d+)\s*$/.exec(response.headers.get("Content-Range") ?? "");
    return match ? Number(match[1]) : null;
  }
  const length = response.headers.get("Content-Length");
  return length === null ? null : Number(length);
}

function broken(reason: LinkProblem): Response {
  return new Response(reason, {
    status: 502,
    headers: { "X-Fallback-Error": reason, "Content-Type": "text/plain", "Cache-Control": "no-store" },
  });
}

// A link an author may give: http(s), a host name with a dot, no credentials, not this machine or
// a private network (the Worker would fetch it). null when it will do, else why not.
export function linkProblem(value: string): string | null {
  if (value.length > 1000) return "Посилання до 1000 символів.";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "Це не посилання.";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "Посилання має починатися з https:// або http://.";
  if (url.username || url.password) return "Посилання без логіна й пароля.";
  const host = url.hostname.toLowerCase();
  if (!host.includes(".") || host.endsWith(".local") || host.endsWith(".internal") || host === "localhost") {
    return "Потрібна адреса сервера в інтернеті.";
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.startsWith("[")) return "Потрібна адреса сервера за іменем, не IP.";
  return null;
}
