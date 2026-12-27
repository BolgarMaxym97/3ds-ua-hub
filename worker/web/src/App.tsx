import { useCallback, useEffect, useState } from "react";
import { ContactLinks, ContactModal, type ContactReason } from "./components/ContactModal";
import { Header } from "./components/Header";
import { Catalog } from "./pages/Catalog";
import { ApiDocs } from "./pages/ApiDocs";
import { Feedback } from "./pages/Feedback";
import { Mcp } from "./pages/Mcp";
import { MySubmissions, SubmissionPage } from "./pages/MySubmissions";
import { Translation } from "./pages/Translation";
import { GAMES_PATH, GAMES_TITLE } from "./games";
import { Games } from "./pages/Games";
import { Install } from "./pages/Install";
import { Support } from "./pages/Support";
import { Translators } from "./pages/Translators";
import { Upload } from "./pages/Upload";
import { PLATFORMS } from "./platforms";
import { CONTACTS } from "./contacts";
import { Link, navigate, usePath } from "./router";

const API = PLATFORMS.find((p) => p.id === "3ds")!.api!;

const DEFAULT_TITLE = "Українські переклади ігор для Nintendo 3DS — 3DS UA Hub";
const TITLES: Record<string, string> = {
  "/install": "Як встановити 3DS UA Hub на Nintendo 3DS",
  [GAMES_PATH]: GAMES_TITLE,
  "/translators": "Як зробити український переклад гри для Nintendo 3DS — для перекладачів",
  "/mcp": "MCP для ШІ-агентів: надіслати переклад у 3DS UA Hub",
  "/api-docs": "API для сайтів і ботів: українські переклади ігор для Nintendo 3DS",
  "/upload": "Додати свій український переклад гри для Nintendo 3DS",
  "/my": "Мої заявки — 3DS UA Hub",
  "/support": "Підтримати проєкт — 3DS UA Hub",
  "/feedback": "Повідомити про проблему — 3DS UA Hub",
};

export function App() {
  const path = usePath();
  const [contact, setContact] = useState<ContactReason | null>(null);
  const closeContact = useCallback(() => setContact(null), []);

  // One address per page, as the Worker does for a page loaded directly (worker/src/seo.ts):
  // the old /3ds addresses and a trailing slash move to the canonical one.
  useEffect(() => {
    const to = (path === "/3ds" || path.startsWith("/3ds/") ? path.slice(4) : path).replace(/\/+$/, "") || "/";
    if (to !== path) navigate(to + location.search, { replace: true });
  }, [path]);

  // The tab title when moving between pages without a reload; the Worker puts the same ones in the
  // HTML of a page loaded directly (worker/src/seo.ts). A translation's page sets its own.
  useEffect(() => {
    if (!path.startsWith("/t/")) document.title = TITLES[path] ?? DEFAULT_TITLE;
  }, [path]);

  return (
    <>
      <Header path={path} />
      <Page path={path} onContact={setContact} />
      <footer className="footer">
        <div className="footer__inner">
          <div className="footer__feedback">
            <p className="small muted">Щось не працює або є питання?</p>
            <Link href="/feedback" className="button button--small">
              Повідомити про проблему
            </Link>
          </div>
          <p className="small muted">Або напишіть мені напряму:</p>
          <ContactLinks />
          <div className="footer__bottom small muted">
            <span>© {new Date().getFullYear()} Max Bolhar</span>
            <a href={CONTACTS.sideQuest} target="_blank" rel="noreferrer">
              Telegram-канал Side Quest
            </a>
            <Link href={GAMES_PATH}>Ігри українською: список</Link>
            <a href="/feed/">RSS нових перекладів</a>
            <Link href="/api-docs">API</Link>
            <Link href="/support">Підтримати проєкт</Link>
            <a href="https://uagamehub.com/">UA Game Hub</a>
          </div>
        </div>
      </footer>
      {contact && <ContactModal reason={contact} onClose={closeContact} />}
    </>
  );
}

function Page({ path, onContact }: { path: string; onContact: (reason: ContactReason) => void }) {
  if (path === "/") return <Catalog api={API} onContact={onContact} />;

  const translation = /^\/t\/([a-z0-9-]+)$/.exec(path);
  if (translation) return <Translation api={API} slug={translation[1]} />;

  // keyed by the query: "Додати переклад" from an update form starts a new one.
  if (path === "/upload") return <Upload key={location.search} api={API} onContact={onContact} />;
  if (path === "/install") return <Install />;
  if (path === GAMES_PATH) return <Games api={API} />;
  if (path === "/translators") return <Translators />;
  if (path === "/mcp") return <Mcp />;
  if (path === "/api-docs") return <ApiDocs />;
  if (path === "/support") return <Support />;
  // keyed by the query: a link from the error dialog or a translation's page starts a fresh form.
  if (path === "/feedback") return <Feedback key={location.search} api={API} />;
  if (path === "/my") return <MySubmissions api={API} onContact={onContact} />;
  const submission = /^\/submission\/([0-9a-f]{16})$/.exec(path);
  if (submission) return <SubmissionPage api={API} id={submission[1]} onContact={onContact} />;

  return (
    <main className="page">
      <h1>Сторінку не знайдено</h1>
      <p className="muted">
        Перейдіть до <Link href="/">каталогу перекладів</Link>.
      </p>
    </main>
  );
}
