// GET|HEAD /dl/3ds-ua-hub.cia - the app's CIA from the latest GitHub release, for the website's
// download button and the QR code that FBI scans. The CIA's name carries the version (Makefile:
// build/3ds-ua-hub-<version>.cia, released under tag v<version>), so GitHub's
// /releases/latest/download/<name> cannot name it; this address stays the same across releases.
//
// The tag comes from where github.com/<repo>/releases/latest redirects to, not from the REST API:
// the API allows 60 unauthenticated requests an hour per IP, and Workers share their IPs.

export const REPO = "https://github.com/BolgarMaxym97/3ds-ua-hub";
const CACHE_MS = 60 * 60 * 1000;

let cached: { url: string; at: number } | null = null;

export function resetDownloadCache(): void {
  cached = null;
}

// The release page a /releases/latest redirect names: ".../releases/tag/v1.2.1" -> "1.2.1".
export function versionFromLocation(location: string | null): string | null {
  const match = /\/releases\/tag\/v(\d+\.\d+\.\d+)\/?$/.exec(location ?? "");
  return match ? match[1] : null;
}

export function ciaUrl(version: string): string {
  return `${REPO}/releases/download/v${version}/3ds-ua-hub-${version}.cia`;
}

export async function latestCiaUrl(fetcher: typeof fetch = fetch, now = Date.now()): Promise<string | null> {
  if (cached && now - cached.at < CACHE_MS) return cached.url;
  const response = await fetcher(`${REPO}/releases/latest`, {
    method: "HEAD",
    redirect: "manual",
    headers: { "User-Agent": "3ds-ua-hub-worker" },
  });
  const version = versionFromLocation(response.headers.get("Location"));
  if (version === null) return cached?.url ?? null; // GitHub hiccup: an older answer beats none
  cached = { url: ciaUrl(version), at: now };
  return cached.url;
}

export async function serveLatestCia(fetcher: typeof fetch = fetch): Promise<Response> {
  let url: string | null = null;
  try {
    url = await latestCiaUrl(fetcher);
  } catch {
    url = cached?.url ?? null;
  }
  // Without a version, the release page still lets a person download it by hand.
  return new Response(null, {
    status: 302,
    headers: { Location: url ?? `${REPO}/releases/latest`, "Cache-Control": "no-store" },
  });
}
