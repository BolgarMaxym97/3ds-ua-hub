// Which translations the catalog page shows and in what order. The choice lives in the address
// (/?kind=cia&sort=popular), so it survives going back from a translation's page and can be shared.

import { ANY_REGION, byTitle, regionsOf, type CatalogItem } from "./api";

export const ALL = "all";

export const SORTS = { name: "За назвою", new: "Нові", updated: "Нещодавно оновлені", popular: "Популярні" } as const;
export const KINDS = { all: "Усі", patch: "Патч", cia: "CIA" } as const;
export const READINESS = { all: "Усі", text: "Текст 100%", textures: "Є перекладені текстури" } as const;

export interface CatalogView {
  query: string;
  region: string;
  kind: keyof typeof KINDS;
  ready: keyof typeof READINESS;
  sort: keyof typeof SORTS;
}

export const DEFAULT_VIEW: CatalogView = { query: "", region: ALL, kind: "all", ready: "all", sort: "name" };

const PARAMS: Record<keyof CatalogView, string> = { query: "q", region: "region", kind: "kind", ready: "ready", sort: "sort" };

export function readView(search: string): CatalogView {
  const params = new URLSearchParams(search);
  return {
    query: params.get(PARAMS.query) ?? DEFAULT_VIEW.query,
    region: params.get(PARAMS.region) ?? DEFAULT_VIEW.region,
    kind: oneOf(KINDS, params.get(PARAMS.kind), DEFAULT_VIEW.kind),
    ready: oneOf(READINESS, params.get(PARAMS.ready), DEFAULT_VIEW.ready),
    sort: oneOf(SORTS, params.get(PARAMS.sort), DEFAULT_VIEW.sort),
  };
}

// The address for a view: defaults are left out, parameters that are not ours stay.
export function writeView(search: string, view: CatalogView): string {
  const params = new URLSearchParams(search);
  for (const key of Object.keys(PARAMS) as (keyof CatalogView)[]) {
    if (view[key] === DEFAULT_VIEW[key]) params.delete(PARAMS[key]);
    else params.set(PARAMS[key], view[key]);
  }
  const text = params.toString();
  return text === "" ? "" : `?${text}`;
}

// Sorting hides nothing, so it does not count.
export function isFiltered(view: CatalogView): boolean {
  return view.query.trim() !== "" || view.region !== ALL || view.kind !== "all" || view.ready !== "all";
}

export function applyView(items: CatalogItem[], view: CatalogView): CatalogItem[] {
  const query = view.query.trim().toLowerCase();
  return items
    .filter(
      (item) =>
        inRegion(item, view.region) &&
        (view.kind === "all" || item.kind === view.kind) &&
        isReady(item, view.ready) &&
        `${item.title} ${item.authors ?? ""}`.toLowerCase().includes(query),
    )
    .sort((a, b) => compare(a, b, view.sort) || byTitle.compare(a.title, b.title));
}

// When it first appeared here; a catalog cached before the field existed lacks it.
export function addedAt(item: CatalogItem): string {
  return item.added ?? item.updated;
}

function inRegion(item: CatalogItem, region: string): boolean {
  const regions = regionsOf(item);
  return region === ALL || regions.includes(region) || regions.includes(ANY_REGION);
}

function isReady(item: CatalogItem, ready: CatalogView["ready"]): boolean {
  if (ready === "text") return (item.text ?? 0) >= 100;
  if (ready === "textures") return (item.textures ?? 0) > 0;
  return true;
}

function compare(a: CatalogItem, b: CatalogItem, sort: CatalogView["sort"]): number {
  if (sort === "popular") return b.installs - a.installs;
  if (sort === "new") return newestFirst(addedAt(a), addedAt(b));
  if (sort === "updated") return newestFirst(a.updated, b.updated);
  return 0;
}

// ISO dates in UTC: they compare as text.
function newestFirst(a: string, b: string): number {
  return a === b ? 0 : a < b ? 1 : -1;
}

function oneOf<T extends string>(options: Record<T, string>, value: string | null, fallback: T): T {
  return value !== null && Object.hasOwn(options, value) ? (value as T) : fallback;
}
