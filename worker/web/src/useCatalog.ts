import { useEffect, useState } from "react";
import { fetchCatalog, type CatalogItem } from "./api";

type State = { status: "loading" } | { status: "ready"; items: CatalogItem[] } | { status: "error"; code: string };

// One request per page load: the list and a translation's page share it, so going back and forth
// costs the Worker nothing.
const loaded = new Map<string, Promise<CatalogItem[]>>();

export function useCatalog(api: string): State {
  const [state, setState] = useState<State>({ status: "loading" });

  useEffect(() => {
    let alive = true;
    let request = loaded.get(api);
    if (!request) {
      request = fetchCatalog(api);
      loaded.set(api, request);
      request.catch(() => loaded.delete(api)); // a failed load is tried again next time
    }
    request.then(
      (items) => alive && setState({ status: "ready", items }),
      (error: unknown) => alive && setState({ status: "error", code: error instanceof Error ? error.message : "CATALOG" }),
    );
    return () => {
      alive = false;
    };
  }, [api]);

  return state;
}
