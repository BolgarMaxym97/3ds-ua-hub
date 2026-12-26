// "Other translations" on a translation's page: the next ones in the catalog's order, round to the
// start, so that every page is linked from as many others. The Worker (src/seo.ts) lists the same.
export function others<T extends { slug: string }>(items: T[], slug: string, count = 6): T[] {
  const at = items.findIndex((i) => i.slug === slug);
  return [...items.slice(at + 1), ...items.slice(0, Math.max(at, 0))].slice(0, count);
}
