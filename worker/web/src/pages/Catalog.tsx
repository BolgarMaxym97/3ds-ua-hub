import { useMemo, useState } from "react";
import { ANY_REGION, formatDate, regionLabel, regionsOf, type CatalogItem } from "../api";
import { Cover, GameIcon } from "../components/GameIcon";
import type { ContactReason } from "../components/ContactModal";
import { plural } from "../plural";
import { Link } from "../router";
import { useCatalog } from "../useCatalog";

const ALL = "all";

export function Catalog({ api, onContact }: { api: string; onContact: (reason: ContactReason) => void }) {
  const catalog = useCatalog(api);
  const [query, setQuery] = useState("");
  const [region, setRegion] = useState(ALL);

  const items = catalog.status === "ready" ? catalog.items : [];
  // a CIA for every region shows under each of them, not as a button of its own
  const regions = useMemo(() => [...new Set(items.flatMap(regionsOf))].filter((r) => r !== ANY_REGION), [items]);
  const shown = useMemo(() => filter(items, query, region), [items, query, region]);

  return (
    <main className="page">
      <div className="page-head">
        <div>
          <h1>Українські переклади для Nintendo 3DS</h1>
          <p className="lead">
            Усе з цього списку встановлюється на консоль через застосунок 3DS UA Hub. <Link href="/install">Як встановити Hub →</Link>
          </p>
        </div>
        {catalog.status === "ready" && (
          <div className="page-head__side">
            <p className="muted">
              <strong className="strong">{items.length}</strong> {plural(items.length, "переклад", "переклади", "перекладів")} у каталозі
            </p>
            <a href="/feed/" className="button button--ghost button--small rss" title="Стрічка нових перекладів і оновлень">
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                <path d="M2 2a10 10 0 0 1 10 10M2 6.5A5.5 5.5 0 0 1 7.5 12" />
                <circle cx="3" cy="11" r="1" fill="currentColor" />
              </svg>
              RSS
            </a>
          </div>
        )}
      </div>

      <div className="toolbar">
        <label className="search">
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <circle cx="7" cy="7" r="5" />
            <path d="M11 11l3 3" />
          </svg>
          <span className="visually-hidden">Пошук</span>
          <input type="search" placeholder="Пошук гри або автора" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
        {regions.length > 1 && (
          <div role="group" aria-label="Регіон" className="segmented">
            {[ALL, ...regions].map((r) => (
              <button key={r} type="button" aria-pressed={region === r} onClick={() => setRegion(r)}>
                {r === ALL ? "Усі регіони" : r}
              </button>
            ))}
          </div>
        )}
      </div>

      {catalog.status === "loading" && <p className="muted center">Завантажуємо каталог…</p>}
      {catalog.status === "error" && (
        <div className="notice notice--error">
          <p>Не вдалося завантажити каталог. Спробуйте оновити сторінку.</p>
          <button
            type="button"
            className="link-button"
            onClick={() =>
              onContact({
                title: "Каталог не завантажився",
                text: "Схоже, сервер зараз недоступний. Якщо це повторюється, напишіть мені.",
                code: catalog.code,
              })
            }
          >
            Повідомити про проблему
          </button>
        </div>
      )}

      {catalog.status === "ready" && (
        <>
          <div className="grid">
            {shown.map((item) => (
              <Card key={item.slug} api={api} item={item} />
            ))}
          </div>
          {shown.length === 0 && <p className="muted center">Нічого не знайдено.</p>}
        </>
      )}
    </main>
  );
}

function Card({ api, item }: { api: string; item: CatalogItem }) {
  return (
    <Link href={`/t/${encodeURIComponent(item.slug)}`} className="card">
      <Cover api={api} item={item} className="card__cover" />
      <div className="card__top">
        <GameIcon api={api} item={item} />
        <div className="card__title">
          <div className="strong">{item.title}</div>
          {item.authors && <div className="small muted">{item.authors}</div>}
        </div>
      </div>
      <div className="chips">
        <span className="chip chip--mono">v{item.version}</span>
        {item.kind === "cia" && <span className="chip">CIA</span>}
        {regionsOf(item).map((r) => (
          <span key={r} className="chip">
            {regionLabel(r)}
          </span>
        ))}
      </div>
      {item.text !== null && <Progress label="Текст" value={item.text} />}
      <div className="card__foot small muted">
        <span>{item.installs > 0 ? `${item.installs.toLocaleString("uk-UA")} ${plural(item.installs, "встановлення", "встановлення", "встановлень")}` : "Новий"}</span>
        <span>{formatDate(item.updated)}</span>
      </div>
    </Link>
  );
}

export function Progress({ label, value }: { label: string; value: number }) {
  return (
    <div className="progress">
      <div className="progress__label small">
        <span className="muted">{label}</span>
        <span>{value}%</span>
      </div>
      <div className="progress__track">
        <div className={value >= 100 ? "progress__bar" : "progress__bar progress__bar--partial"} style={{ width: `${Math.min(100, Math.max(0, value))}%` }} />
      </div>
    </div>
  );
}

function filter(items: CatalogItem[], query: string, region: string): CatalogItem[] {
  const q = query.trim().toLowerCase();
  return items.filter(
    (item) =>
      (region === ALL || regionsOf(item).includes(region) || regionsOf(item).includes(ANY_REGION)) &&
      (q === "" || `${item.title} ${item.authors ?? ""}`.toLowerCase().includes(q)),
  );
}
