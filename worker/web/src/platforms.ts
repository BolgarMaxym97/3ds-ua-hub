// The tabs in the header. A future hub (PS Vita) is one more entry: its own path prefix and API.
export interface Platform {
  id: string;
  title: string;
  path: string;
  api: string | null; // null: not open yet, the tab is shown as "скоро"
}

export const PLATFORMS: readonly Platform[] = [
  { id: "3ds", title: "3DS UA HUB", path: "/3ds", api: "/v1" },
  { id: "vita", title: "PS Vita UA HUB", path: "/vita", api: null },
];
