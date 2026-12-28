import { ANY_REGION, byTitle } from "./api";

// The list of games in the article /games-in-ukrainian, the same for the page (pages/Games.tsx) and
// for the HTML the Worker serves (worker/src/seo.ts).
export const GAMES_PATH = "/games-in-ukrainian";
export const GAMES_TITLE = "Українізатори для Nintendo 3DS: список ігор українською і як встановити";

interface Listed {
  slug: string;
  title: string;
  kind: "patch" | "cia";
  pinned: boolean;
  authors: string | null;
  text: number | null;
  variants: { region: string }[];
}

export interface GameRow {
  slug: string;
  title: string;
  note: string; // under the title: who made it, and whether it is a program of its own
  text: string;
  regions: string;
}

// By title. Without the pinned one: it translates the console's own menus, not a game.
export function gameRows(items: Listed[]): GameRow[] {
  return items
    .filter((i) => !i.pinned)
    .sort((a, b) => byTitle.compare(a.title, b.title))
    .map((i) => ({
      slug: i.slug,
      title: i.title,
      note: [i.authors, i.kind === "cia" ? "окрема програма" : null].filter(Boolean).join(" · "),
      text: i.text === null ? "—" : `${i.text}%`,
      regions: [...new Set(i.variants.map((v) => (v.region === ANY_REGION ? "будь-який" : v.region)))].join(", "),
    }));
}
