// GET /v1/catalog as the website reads it: the same JSON the app gets (worker/src/catalog.ts).
// The site only shows it, so the signature is not checked here.

export interface FileRef {
  key: string;
  sha256: string;
}

export interface Variant {
  region: string;
  tid: string;
  product: string | null;
}

export interface CatalogItem {
  slug: string;
  title: string;
  kind: "patch" | "cia";
  version: string;
  released: string | null;
  added?: string; // when it first appeared in the catalog; older catalogs lack it
  updated: string;
  description: string | null;
  changelog: string | null;
  authors: string | null;
  authors_url: string | null;
  text: number | null;
  textures: number | null;
  pinned: boolean;
  installs: number;
  partners?: boolean; // the author lets partner websites have it; older catalogs lack it
  banner: FileRef | null;
  icon: FileRef | null;
  web_image: FileRef | null; // box art for the website; older catalogs lack it
  screenshots: (FileRef & { caption: string | null })[];
  variants: Variant[];
}

export const byTitle = new Intl.Collator("uk", { sensitivity: "base", numeric: true });

export async function fetchCatalog(api: string, signal?: AbortSignal): Promise<CatalogItem[]> {
  const response = await fetch(`${api}/catalog`, { signal });
  if (!response.ok) throw new Error(`CATALOG_HTTP_${response.status}`);
  const body = (await response.json()) as { items: CatalogItem[] };
  // Alphabetical by title: what a visitor looks a game up by.
  return [...body.items].sort((a, b) => byTitle.compare(a.title, b.title));
}

// The sha256 in the query only busts the browser cache when the picture changes;
// the Worker ignores it.
export function fileUrl(api: string, file: FileRef): string {
  return `${api}/f/${file.key}?v=${file.sha256.slice(0, 12)}`;
}

// Regions in the order the app lists them. ALL: a CIA that runs on any console.
export const ANY_REGION = "ALL";
const REGION_ORDER = [ANY_REGION, "EUR", "USA", "JPN", "KOR", "CHN", "TWN"];

export function regionLabel(region: string): string {
  return region === ANY_REGION ? "Усі регіони" : region;
}

export function regionsOf(item: CatalogItem): string[] {
  const regions = new Set(item.variants.map((v) => v.region));
  return REGION_ORDER.filter((r) => regions.has(r));
}

export function formatDate(iso: string | null): string {
  if (!iso) return "";
  const [date] = iso.split(/[T ]/);
  const [y, m, d] = date.split("-");
  return d && m && y ? `${d}.${m}.${y}` : iso;
}
