import { useCallback, useEffect, useState } from "react";
import { ContactLinks, ContactModal, type ContactReason } from "./components/ContactModal";
import { Header } from "./components/Header";
import { Catalog } from "./pages/Catalog";
import { MySubmissions, SubmissionPage } from "./pages/MySubmissions";
import { Translation } from "./pages/Translation";
import { Install } from "./pages/Install";
import { Translators } from "./pages/Translators";
import { Upload } from "./pages/Upload";
import { PLATFORMS } from "./platforms";
import { Link, navigate, usePath } from "./router";

const API = PLATFORMS.find((p) => p.id === "3ds")!.api!;

export function App() {
  const path = usePath();
  const [contact, setContact] = useState<ContactReason | null>(null);
  const closeContact = useCallback(() => setContact(null), []);

  // "/" and a trailing slash land on the one open hub.
  useEffect(() => {
    if (path === "/" || path === "/3ds/") navigate("/3ds");
  }, [path]);

  return (
    <>
      <Header path={path} />
      <Page path={path} onContact={setContact} />
      <footer className="footer">
        <div className="footer__inner">
          <p className="small muted">Щось не працює або є питання? Напишіть мені:</p>
          <ContactLinks />
        </div>
      </footer>
      {contact && <ContactModal reason={contact} onClose={closeContact} />}
    </>
  );
}

function Page({ path, onContact }: { path: string; onContact: (reason: ContactReason) => void }) {
  if (path === "/3ds" || path === "/" || path === "/3ds/") return <Catalog api={API} onContact={onContact} />;

  const translation = /^\/3ds\/t\/([a-z0-9-]+)\/?$/.exec(path);
  if (translation) return <Translation api={API} slug={translation[1]} />;

  // keyed by the query: "Додати переклад" from an update form starts a new one.
  if (path === "/3ds/upload") return <Upload key={location.search} api={API} onContact={onContact} />;
  if (path === "/3ds/install") return <Install />;
  if (path === "/3ds/translators") return <Translators />;
  if (path === "/3ds/my") return <MySubmissions api={API} onContact={onContact} />;
  const submission = /^\/3ds\/submission\/([0-9a-f]{16})\/?$/.exec(path);
  if (submission) return <SubmissionPage api={API} id={submission[1]} onContact={onContact} />;

  return (
    <main className="page">
      <h1>Сторінку не знайдено</h1>
      <p className="muted">
        Перейдіть до <Link href="/3ds">каталогу перекладів</Link>.
      </p>
    </main>
  );
}
