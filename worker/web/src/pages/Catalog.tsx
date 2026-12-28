import { useEffect, useMemo, useState } from "react";
import { ANY_REGION, formatDate, regionLabel, regionsOf, type CatalogItem } from "../api";
import { addedAt, ALL, applyView, DEFAULT_VIEW, isFiltered, KINDS, READINESS, readView, SORTS, writeView, type CatalogView } from "../catalogView";
import { Cover, GameIcon } from "../components/GameIcon";
import type { ContactReason } from "../components/ContactModal";
import { GAMES_PATH } from "../games";
import { plural } from "../plural";
import { Link } from "../router";
import { useCatalog } from "../useCatalog";

export function Catalog({ api, onContact }: { api: string; onContact: (reason: ContactReason) => void }) {
  const catalog = useCatalog(api);
  const [saved, setSaved] = useState(() => readView(location.search));

  // Back and forward, and a link to the plain catalog from the catalog itself.
  useEffect(() => {
    const update = () => setSaved(readView(location.search));
    window.addEventListener("popstate", update);
    return () => window.removeEventListener("popstate", update);
  }, []);

  const items = catalog.status === "ready" ? catalog.items : [];
  // a CIA for every region shows under each of them, not as a button of its own
  const regions = useMemo(() => [...new Set(items.flatMap(regionsOf))].filter((r) => r !== ANY_REGION), [items]);
  // a region from the address that the catalog does not have (any more) filters nothing
  const view = useMemo(() => (regions.includes(saved.region) ? saved : { ...saved, region: ALL }), [saved, regions]);
  const shown = useMemo(() => applyView(items, view), [items, view]);

  // Replaces the address: the Back button leaves the catalog, not one filter at a time.
  const change = (part: Partial<CatalogView>) => {
    const next = { ...saved, ...part };
    setSaved(next);
    history.replaceState(null, "", location.pathname + writeView(location.search, next) + location.hash);
  };

  return (
    <main className="page">
      <div className="page-head">
        <div>
          <h1>Українізатори й українські переклади ігор для Nintendo 3DS</h1>
          <p className="lead">
            Усе з цього списку встановлюється на консоль через застосунок 3DS&nbsp;UA&nbsp;Hub.
          </p>
          <p className="lead-links">
            <Link href="/install">Як встановити Hub →</Link>
            <Link href={GAMES_PATH}>Що треба знати про переклади →</Link>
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
          <input type="search" placeholder="Пошук гри або автора" value={view.query} onChange={(e) => change({ query: e.target.value })} />
        </label>
        <Select label="Сортування" options={SORTS} value={view.sort} onChange={(sort) => change({ sort })} />
      </div>
      <div className="toolbar">
        {regions.length > 1 && (
          <Segmented
            label="Регіон"
            options={Object.fromEntries([ALL, ...regions].map((r) => [r, r === ALL ? "Усі регіони" : r]))}
            value={view.region}
            onChange={(region) => change({ region })}
          />
        )}
        <Segmented label="Тип" options={KINDS} value={view.kind} onChange={(kind) => change({ kind })} />
        <Select label="Готовність" options={READINESS} value={view.ready} onChange={(ready) => change({ ready })} />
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
          {isFiltered(view) && (
            <p className="found small muted">
              <span role="status">
                Знайдено {shown.length} з {items.length}
              </span>
              <button type="button" className="link-button" onClick={() => change({ ...DEFAULT_VIEW, sort: view.sort })}>
                Скинути фільтри
              </button>
            </p>
          )}
          <div className="grid">
            {shown.map((item) => (
              <Card key={item.slug} api={api} item={item} date={view.sort === "new" ? `Додано ${formatDate(addedAt(item))}` : formatDate(item.updated)} />
            ))}
          </div>
          {shown.length === 0 && <p className="muted center">Нічого не знайдено.</p>}
        </>
      )}
    </main>
  );
}

interface ChoiceProps<T extends string> {
  label: string;
  options: Record<T, string>;
  value: T;
  onChange: (value: T) => void;
}

function Segmented<T extends string>({ label, options, value, onChange }: ChoiceProps<T>) {
  return (
    <div role="group" aria-label={label} className="segmented">
      {(Object.keys(options) as T[]).map((key) => (
        <button key={key} type="button" aria-pressed={value === key} onClick={() => onChange(key)}>
          {options[key]}
        </button>
      ))}
    </div>
  );
}

function Select<T extends string>({ label, options, value, onChange }: ChoiceProps<T>) {
  return (
    <label className="select">
      <span className="muted">{label}:</span>
      <select value={value} onChange={(e) => onChange(e.target.value as T)}>
        {(Object.keys(options) as T[]).map((key) => (
          <option key={key} value={key}>
            {options[key]}
          </option>
        ))}
      </select>
    </label>
  );
}

function Card({ api, item, date }: { api: string; item: CatalogItem; date: string }) {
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
        <span>{date}</span>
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
