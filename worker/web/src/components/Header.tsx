import { PLATFORMS } from "../platforms";
import { Link } from "../router";

export function Header({ path }: { path: string }) {
  return (
    <header className="header">
      <div className="header__inner">
        <Link href="/3ds" className="logo">
          <svg width="28" height="28" viewBox="0 0 28 28" aria-hidden="true">
            <rect x="2" y="2" width="24" height="12" rx="3" fill="#3b82f6" />
            <rect x="2" y="14" width="24" height="12" rx="3" fill="#facc15" />
          </svg>
          UA HUB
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
                href={p.path}
                className={path.startsWith(p.path) ? "tab tab--active" : "tab"}
                aria-current={path.startsWith(p.path) ? "page" : undefined}
              >
                {p.title}
              </Link>
            ),
          )}
        </nav>
      </div>
    </header>
  );
}
