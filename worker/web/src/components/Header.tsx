import { PLATFORMS } from "../platforms";
import { Link } from "../router";

export function Header({ path }: { path: string }) {
  return (
    <header className="header">
      <div className="header__inner">
        <Link href="/" className="logo">
          <svg width="28" height="28" viewBox="0 0 28 28" aria-hidden="true">
            <rect x="2" y="2" width="24" height="12" rx="3" fill="#3b82f6" />
            <rect x="2" y="14" width="24" height="12" rx="3" fill="#facc15" />
          </svg>
          3DS UA HUB
        </Link>
        <nav aria-label="Платформи" className="tabs">
          {PLATFORMS.map((p) =>
            p.api === null ? (
              <span key={p.id} className="tab tab--soon">
                {p.title} <span className="pill">скоро</span>
              </span>
            ) : (
              <Link
                key={p.id}
                href={p.url}
                className="tab tab--active"
                aria-current={path === p.url ? "page" : undefined}
              >
                {p.title}
              </Link>
            ),
          )}
        </nav>
        <nav aria-label="Заявки" className="header__links">
          <Link href="/install" className={path === "/install" ? "header__link header__link--active" : "header__link"}>
            Встановити Hub
          </Link>
          <Link href="/translators" className={path === "/translators" ? "header__link header__link--active" : "header__link"}>
            Перекладачам
          </Link>
          <Link href="/my" className={path === "/my" ? "header__link header__link--active" : "header__link"}>
            Мої заявки
          </Link>
          <Link href="/upload" className="button button--small">
            Додати переклад
          </Link>
        </nav>
      </div>
    </header>
  );
}
