// The tabs in the header. This site is the 3DS hub, at the root; PS Vita has a site of its own (url).
// A hub not open yet has api null and is shown as "скоро".
export interface Platform {
  id: string;
  title: string;
  url: string;
  api: string | null; // null: not open yet, the tab is shown as "скоро"
}

export const PLATFORMS: readonly Platform[] = [
  { id: "3ds", title: "3DS UA HUB", url: "/", api: "/v1" },
  { id: "vita", title: "PS Vita UA HUB", url: "https://psvita-ua-hub.bolgar-maxym.workers.dev", api: "/v1" },
];
