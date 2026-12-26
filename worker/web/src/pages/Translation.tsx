import { useEffect, useState, type ReactNode } from "react";
import { fileUrl, formatDate, regionLabel, type CatalogItem } from "../api";
import { Cover, GameIcon } from "../components/GameIcon";
import { Lightbox } from "../components/Lightbox";
import { others } from "../others";
import { Link } from "../router";
import { useCatalog } from "../useCatalog";
import { Progress } from "./Catalog";

export function Translation({ api, slug }: { api: string; slug: string }) {
  const catalog = useCatalog(api);
  const [shot, setShot] = useState<number | null>(null); // the screenshot shown full size
  const title = catalog.status === "ready" ? catalog.items.find((i) => i.slug === slug)?.title : undefined;
  // the same title the Worker gives this page (worker/src/seo.ts)
  useEffect(() => {
    if (title) document.title = `${title} українською — переклад для Nintendo 3DS | 3DS UA Hub`;
  }, [title]);

  if (catalog.status === "loading") return <main className="page"><p className="muted center">Завантажуємо…</p></main>;
  if (catalog.status === "error") {
    return (
      <main className="page">
        <BackLink />
        <p className="notice notice--error">Не вдалося завантажити каталог. Спробуйте оновити сторінку.</p>
      </main>
    );
  }
  const item = catalog.items.find((i) => i.slug === slug);
  if (!item) {
    return (
      <main className="page">
        <BackLink />
        <h1>Переклад не знайдено</h1>
        <p className="muted">Можливо, його прибрали з каталогу або посилання неправильне.</p>
      </main>
    );
  }

  return (
    <main className="page">
      <BackLink />
      <div className="detail">
        <section className="detail__main">
          {!item.web_image && item.banner && (
            <img className="banner" src={fileUrl(api, item.banner)} width={800} height={240} alt="" onError={(e) => (e.currentTarget.hidden = true)} />
          )}

          <div className="detail__title">
            <GameIcon api={api} item={item} size={64} />
            <div>
              <h1>{item.title} українською</h1>
              {item.authors && (
                <p className="muted">
                  Переклад: <Authors item={item} />
                </p>
              )}
            </div>
          </div>

          {item.description && (
            <section>
              <h2>Опис</h2>
              <p className="prose">{item.description}</p>
            </section>
          )}

          {item.changelog && (
            <section>
              <h2>Що нового у {item.version}</h2>
              <ul className="prose">
                {item.changelog.split("\n").map((line) => line.replace(/^[-*•]\s*/, "").trim()).filter(Boolean).map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ul>
            </section>
          )}

          {item.screenshots.length > 0 && (
            <section>
              <h2>Скріншоти</h2>
              <div className="shots">
                {item.screenshots.map((s, i) => (
                  <figure key={s.key}>
                    <button type="button" className="shots__open" aria-label={`Збільшити скріншот ${i + 1}`} onClick={() => setShot(i)}>
                      <img src={fileUrl(api, s)} width={400} height={480} alt={s.caption ?? `${item.title} українською, скріншот ${i + 1}`} loading="lazy" />
                    </button>
                    {s.caption && <figcaption className="small muted">{s.caption}</figcaption>}
                  </figure>
                ))}
              </div>
              {shot !== null && (
                <Lightbox
                  images={item.screenshots.map((s) => ({ src: fileUrl(api, s), alt: s.caption ?? "", caption: s.caption }))}
                  index={shot}
                  onIndex={setShot}
                  onClose={() => setShot(null)}
                />
              )}
            </section>
          )}

          <section>
            <h2>Інші переклади для Nintendo 3DS</h2>
            <ul className="others">
              {others(catalog.items, slug).map((other) => (
                <li key={other.slug}>
                  <Link href={`/t/${other.slug}`}>
                    <GameIcon api={api} item={other} />
                    {other.title}
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        </section>

        <aside className="detail__side">
          {item.web_image && <Cover api={api} item={item} className="detail__cover" />}
          <div className="panel">
            <h2>Як встановити</h2>
            <ol className="prose">
              <li>Встановіть застосунок 3DS UA Hub.</li>
              <li>Відкрийте його на консолі й знайдіть цю гру.</li>
              <li>Натисніть «Встановити».</li>
            </ol>
            <Link className="button" href="/install">
              Встановити 3DS UA Hub
            </Link>
          </div>

          <dl className="panel facts">
            <Fact label="Що це" value={item.kind === "cia" ? "Програма (CIA)" : "Luma-патч"} />
            <Fact label="Версія" value={<span className="mono">{item.version}</span>} />
            <Fact label="Оновлено" value={formatDate(item.updated)} />
            {item.installs > 0 && <Fact label="Встановлень" value={item.installs.toLocaleString("uk-UA")} />}
          </dl>

          {(item.text !== null || item.textures !== null) && (
            <div className="panel">
              {item.text !== null && <Progress label="Текст" value={item.text} />}
              {item.textures !== null && <Progress label="Текстури" value={item.textures} />}
            </div>
          )}

          <div className="panel">
            <h2>Регіони</h2>
            {item.variants.map((v) => (
              <div key={v.tid} className="fact">
                <span>{regionLabel(v.region)}</span>
                <span className="mono small muted">{v.tid}</span>
              </div>
            ))}
          </div>

          <div className="panel">
            <h2>Щось не так?</h2>
            <p className="small muted">Помилка в тексті, гра зависає чи переклад не встановлюється — напишіть, заявка прийде і автору перекладу.</p>
            <Link className="button button--ghost" href={`/feedback?k=translation&t=${item.slug}`}>
              Повідомити про проблему
            </Link>
          </div>
        </aside>
      </div>
    </main>
  );
}

function BackLink() {
  return (
    <Link href="/" className="back">
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <path d="M10 3L5 8l5 5" />
      </svg>
      Усі переклади
    </Link>
  );
}

// authors_url comes from the catalog, which people other than the maintainer will fill:
// only an https link becomes a link.
function Authors({ item }: { item: CatalogItem }) {
  if (item.authors_url?.startsWith("https://")) {
    return (
      <a href={item.authors_url} target="_blank" rel="noreferrer nofollow">
        {item.authors}
      </a>
    );
  }
  return <>{item.authors}</>;
}

function Fact({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="fact">
      <dt className="muted">{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}
