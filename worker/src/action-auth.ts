// How the GitHub Action and the Worker trust each other: every request the Action sends carries
// an HMAC of its method, path, time and body hash with the secret both sides hold (VERDICT_HMAC).
// A request older or newer than five minutes is refused, so a copied one cannot be replayed later.
// The Action imports this file too (scripts/validate-submission.ts).

export const MAX_SKEW_SECONDS = 300;
export const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

async function mac(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function signRequest(secret: string, method: string, path: string, bodySha256: string, time = Math.floor(Date.now() / 1000)): Promise<Record<string, string>> {
  return {
    "X-Hub-Time": String(time),
    "X-Content-Sha256": bodySha256,
    "X-Hub-Signature": await mac(secret, `${method}\n${path}\n${time}\n${bodySha256}`),
  };
}

// The body hash is the one the request states: the Worker checks it against the body itself
// (POST) or lets R2 do so while storing it (PUT).
export async function verifyRequest(secret: string | undefined, request: Request, now = Math.floor(Date.now() / 1000)): Promise<boolean> {
  if (!secret) return false;
  const time = Number(request.headers.get("X-Hub-Time"));
  const bodySha = request.headers.get("X-Content-Sha256") ?? "";
  const given = request.headers.get("X-Hub-Signature") ?? "";
  if (!Number.isInteger(time) || Math.abs(now - time) > MAX_SKEW_SECONDS || !/^[0-9a-f]{64}$/.test(bodySha)) return false;
  const expected = await mac(secret, `${request.method}\n${new URL(request.url).pathname}\n${time}\n${bodySha}`);
  if (given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}
