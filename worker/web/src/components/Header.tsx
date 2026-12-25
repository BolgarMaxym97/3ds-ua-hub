import { useEffect, useState } from "react";
import { PLATFORMS, type Platform } from "../platforms";
import { Link } from "../router";

const SECTIONS = [
  { href: "/install", label: "Встановити Hub" },
  { href: "/translators", label: "Перекладачам" },
  { href: "/mcp", label: "MCP" },
  { href: "/my", label: "Мої заявки" },
];

// The other hubs (PS Vita): separate websites, so they are not tabs of this one.
const OTHERS = PLATFORMS.filter((p) => p.url !== "/");

// One row on a computer: the logo, the other hubs, the sections, a feedback icon, «Додати переклад».
// On a phone (styles.css, max-width 980px): the logo, «Додати переклад» and ☰, which opens the rest.
export function Header({ path }: { path: string }) {
  const [open, setOpen] = useState(false);

  useEffect(() => setOpen(false), [path]); // a link in the menu was followed
  useEffect(() => {
    if (!open) return;
    const close = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [open]);

  const sectionClass = (href: string) => (path === href ? "header__link header__link--active" : "header__link");

  return (
    <header className="header">
      <div className="header__inner">
        <div className="header__brand">
          <Link href="/" className="logo">
            <svg width="28" height="28" viewBox="0 0 28 28" aria-hidden="true">
              <rect x="2" y="2" width="24" height="12" rx="3" fill="#3b82f6" />
              <rect x="2" y="14" width="24" height="12" rx="3" fill="#facc15" />
            </svg>
            3DS UA HUB
          </Link>
          {OTHERS.length > 0 && <span className="header__divider" aria-hidden="true" />}
          {OTHERS.map((p) => (
            <OtherHub key={p.id} platform={p} />
          ))}
        </div>

        <nav aria-label="Розділи" className="header__links">
          {SECTIONS.map((s) => (
            <Link key={s.href} href={s.href} className={sectionClass(s.href)} aria-current={path === s.href ? "page" : undefined}>
              {s.label}
            </Link>
          ))}
        </nav>

        <div className="header__actions">
          <span className="has-hint">
            <Link href="/feedback" className="header__icon" aria-label="Повідомити про проблему" aria-current={path === "/feedback" ? "page" : undefined}>
              <FeedbackIcon />
            </Link>
            <span className="hint hint--end" aria-hidden="true">
              Повідомити про проблему
            </span>
          </span>
          <Link href="/upload" className="button header__cta">
            Додати переклад
          </Link>
          <button type="button" className="header__burger" aria-label={open ? "Закрити меню" : "Відкрити меню"} aria-expanded={open} aria-controls="site-menu" onClick={() => setOpen(!open)}>
            <svg width="22" height="22" viewBox="0 0 22 22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <path d={open ? "M5 5l12 12M17 5L5 17" : "M3 6h16M3 11h16M3 16h16"} />
            </svg>
          </button>
        </div>
      </div>

      {open && (
        <>
          <div className="menu-backdrop" onClick={() => setOpen(false)} />
          <nav id="site-menu" aria-label="Меню" className="menu">
            <Link href="/" className={path === "/" ? "menu__link menu__link--active" : "menu__link"}>
              Каталог перекладів
            </Link>
            {SECTIONS.map((s) => (
              <Link key={s.href} href={s.href} className={path === s.href ? "menu__link menu__link--active" : "menu__link"}>
                {s.label}
              </Link>
            ))}
            <Link href="/feedback" className={path === "/feedback" ? "menu__link menu__link--active" : "menu__link"}>
              <FeedbackIcon accent />
              Повідомити про проблему
            </Link>
            <div className="menu__divider" />
            <div className="menu__label">Платформа</div>
            <div className="menu__platforms">
              {PLATFORMS.map((p) =>
                p.url === "/" ? (
                  <Link key={p.id} href="/" className="menu__platform menu__platform--current">
                    {p.title}
                  </Link>
                ) : p.api === null ? (
                  <span key={p.id} className="menu__platform menu__platform--soon">
                    {shortTitle(p)} <span className="pill">скоро</span>
                  </span>
                ) : (
                  <a key={p.id} href={p.url} target="_blank" rel="noreferrer" className="menu__platform">
                    {shortTitle(p)} <ExternalIcon />
                  </a>
                ),
              )}
            </div>
          </nav>
        </>
      )}
    </header>
  );
}

// "PS Vita UA HUB": a website of its own. Until it opens (api null) it is shown, not linked.
function OtherHub({ platform: p }: { platform: Platform }) {
  const soon = p.api === null;
  const body = (
    <>
      <span className="other-hub__full">{p.title}</span>
      <span className="other-hub__short">{shortTitle(p)}</span>
      {soon && <span className="other-hub__soon">скоро</span>}
      <ExternalIcon />
    </>
  );
  return (
    <span className="has-hint">
      {soon ? (
        <span className="other-hub" tabIndex={0} aria-label={`${p.title} — окремий сайт, скоро відкриється`}>
          {body}
        </span>
      ) : (
        <a className="other-hub" href={p.url} target="_blank" rel="noreferrer">
          {body}
        </a>
      )}
      <span className="hint hint--wide" aria-hidden="true">
        {soon ? `Окремий сайт з перекладами для ${shortTitle(p)}. Скоро відкриється.` : `Окремий сайт з перекладами для ${shortTitle(p)}. Відкриється в новій вкладці.`}
      </span>
    </span>
  );
}

function shortTitle(p: Platform): string {
  return p.title.replace(/\s*UA HUB$/, "");
}

function FeedbackIcon({ accent = false }: { accent?: boolean }) {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke={accent ? "#facc15" : "currentColor"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {/* a round speech bubble centred on 12,12 (its tail out to the corner), the "!" on the same axis */}
      <path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" />
      <path d="M12 8v4" />
      <path d="M12 16h.01" />
    </svg>
  );
}

function ExternalIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 3h6v6" />
      <path d="M11 3L3 11" />
    </svg>
  );
}
