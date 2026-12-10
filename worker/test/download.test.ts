import { SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { latestCiaUrl, REPO, resetDownloadCache, serveLatestCia, versionFromLocation } from "../src/download";

// GitHub answers /releases/latest with a redirect to the release's tag page.
function github(location: string | null, calls: string[] = []): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return new Response(null, { status: 302, headers: location ? { Location: location } : {} });
  }) as typeof fetch;
}

describe("latest CIA", () => {
  beforeEach(() => resetDownloadCache());

  it("reads the version from the tag the redirect names", () => {
    expect(versionFromLocation(`${REPO}/releases/tag/v1.2.1`)).toBe("1.2.1");
    expect(versionFromLocation(`${REPO}/releases`)).toBeNull();
    expect(versionFromLocation(null)).toBeNull();
  });

  it("points at the CIA the Makefile names", async () => {
    expect(await latestCiaUrl(github(`${REPO}/releases/tag/v1.2.1`))).toBe(`${REPO}/releases/download/v1.2.1/3ds-ua-hub-1.2.1.cia`);
  });

  it("asks GitHub once an hour, not per download", async () => {
    const calls: string[] = [];
    const fetcher = github(`${REPO}/releases/tag/v1.2.1`, calls);
    await latestCiaUrl(fetcher, 0);
    await latestCiaUrl(fetcher, 30 * 60 * 1000);
    expect(calls).toHaveLength(1);
    await latestCiaUrl(fetcher, 61 * 60 * 1000);
    expect(calls).toHaveLength(2);
  });

  it("keeps the last known CIA when GitHub does not answer as expected", async () => {
    await latestCiaUrl(github(`${REPO}/releases/tag/v1.2.1`), 0);
    expect(await latestCiaUrl(github(null), 2 * 60 * 60 * 1000)).toBe(`${REPO}/releases/download/v1.2.1/3ds-ua-hub-1.2.1.cia`);
  });

  it("sends people to the release page when nothing is known", async () => {
    const failing = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    const response = await serveLatestCia(failing);
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(`${REPO}/releases/latest`);
  });

  it("answers only GET and HEAD at /dl/3ds-ua-hub.cia", async () => {
    const response = await SELF.fetch("https://hub.example/dl/3ds-ua-hub.cia", { method: "POST" });
    expect(response.status).toBe(405);
  });
});
