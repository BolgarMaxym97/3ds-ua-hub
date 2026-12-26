import { useEffect, useState } from "react";
import { formatDate } from "../api";
import { ContactLinks, type ContactReason } from "../components/ContactModal";
import { Link } from "../router";
import { getSubmission, mySubmissions, type SubmissionView } from "../submissions";
import { failure } from "./Upload";

const STAGES = ["Завантажено", "Перевіряється", "На модерації", "Рішення"];

const STATUS: Record<SubmissionView["status"], { label: string; stage: number; tone: "blue" | "ok" | "bad"; note?: string }> = {
  reserved: { label: "Очікує файли", stage: 0, tone: "blue", note: "Файли ще не надійшли. Якщо вікно відправки закрилося, почніть заявку заново." },
  validating: { label: "Перевіряється", stage: 2, tone: "blue", note: "Автоматична перевірка займає до 10 хвилин." },
  review: { label: "На модерації", stage: 3, tone: "blue", note: "Перевірку пройдено. Модератор перегляне заявку, зазвичай протягом доби." },
  published: { label: "Опубліковано", stage: 4, tone: "ok" },
  rejected: { label: "Відхилено", stage: 4, tone: "bad" },
  failed: { label: "Не пройшло перевірку", stage: 4, tone: "bad" },
  expired: { label: "Скасовано", stage: 4, tone: "bad" },
};

// Submissions sent before the site moved: their cookie belongs to that address, which still answers.
const OLD_SITE = "https://3ds-ua-hub.bolgar-maxym.workers.dev";

// /my: every submission the cookie lists.
export function MySubmissions({ api, onContact }: { api: string; onContact: (reason: ContactReason) => void }) {
  const [items, setItems] = useState<SubmissionView[] | null>(null);

  useEffect(() => {
    mySubmissions(api)
      .then(setItems)
      .catch((e: unknown) => {
        setItems([]);
        onContact(failure(e));
      });
  }, [api, onContact]);

  return (
    <main className="page page--narrow stack">
      <div>
        <h1>Мої заявки</h1>
        <p className="lead">Збережені в цьому браузері на рік. З іншого пристрою відкрийте посилання з листа.</p>
      </div>
      {items === null && <p className="muted center">Завантажуємо…</p>}
      {items?.length === 0 && (
        <div className="box">
          <p className="muted">У цьому браузері заявок немає.</p>
          <Link href="/upload" className="button button--start">
            Додати переклад
          </Link>
        </div>
      )}
      {items?.map((s) => <SubmissionCard key={s.id} item={s} />)}
      {location.origin !== OLD_SITE && (
        <p className="small muted">
          Надсилали заявку до переїзду сайту на нову адресу? Вона <a href={`${OLD_SITE}/my`}>на попередній</a>.
        </p>
      )}
      <p className="small muted">Не бачите заявку або щось незрозуміло? Напишіть мені:</p>
      <ContactLinks />
    </main>
  );
}

// /submission/<id>?t=<token>: the page the letter links to.
export function SubmissionPage({ api, id, onContact }: { api: string; id: string; onContact: (reason: ContactReason) => void }) {
  const [item, setItem] = useState<SubmissionView | null>(null);
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    const token = new URLSearchParams(location.search).get("t");
    let timer = 0;
    const load = () =>
      getSubmission(api, id, token)
        .then((s) => {
          setItem(s);
          // Keep the token out of the address bar and history once the cookie holds it.
          if (token) history.replaceState(null, "", `/submission/${id}`);
          if (s.status === "validating" || s.status === "reserved") timer = window.setTimeout(load, 15_000);
        })
        .catch((e: unknown) => {
          if ((e as { status?: number }).status === 404) setMissing(true);
          else onContact(failure(e));
        });
    void load();
    return () => window.clearTimeout(timer);
  }, [api, id, onContact]);

  return (
    <main className="page page--narrow stack">
      <Link href="/my" className="back">
        ← Мої заявки
      </Link>
      {missing && (
        <div className="notice notice--error">
          <p>Заявку не знайдено. Відкрийте повне посилання з листа або перевірте «Мої заявки» в тому браузері, де її надсилали.</p>
        </div>
      )}
      {!missing && !item && <p className="muted center">Завантажуємо…</p>}
      {item && <SubmissionCard item={item} />}
    </main>
  );
}

function SubmissionCard({ item }: { item: SubmissionView }) {
  const status = STATUS[item.status];
  const errors = item.issues.filter((i) => i.level === "error");
  const note = item.reason ? `Причина: ${item.reason}` : errors.length > 0 ? errors.map((e) => e.message).join(" ") : status.note;
  return (
    <article className="box submission">
      <div className="submission__head">
        <div className="submission__title">
          <div className="strong">
            {item.title} <span className="mono small muted">v{item.version}</span>
          </div>
          <div className="small muted">
            {item.kind === "new" ? "Новий переклад" : "Оновлення"}
            {item.format === "cia" ? " · CIA" : ""} · {formatDate(item.created)} · <span className="mono">#{item.id}</span>
          </div>
          {item.cia_url && <div className="small muted mono submission__link">{item.cia_url}</div>}
        </div>
        <span className={`badge badge--${status.tone}`}>{status.label}</span>
      </div>
      <ol className="steps steps--small" aria-label="Етапи">
        {STAGES.map((name, i) => (
          <li key={name} className={`steps__item${i < status.stage ? " steps__item--done" : ""}${i === 3 && status.tone === "bad" ? " steps__item--bad" : ""}`}>
            <span className="steps__bar" />
            <span>{i === 3 && status.stage === 4 ? status.label : name}</span>
          </li>
        ))}
      </ol>
      {note && <div className={status.tone === "bad" ? "note note--bad" : "note"}>{note}</div>}
      <div className="submission__actions">
        {item.status === "published" && (
          <Link href={`/t/${item.slug}`} className="button button--ghost">
            Відкрити в каталозі
          </Link>
        )}
        {item.status === "published" && (
          <Link href={`/upload?update=${item.slug}`} className="button button--ghost">
            Надіслати оновлення
          </Link>
        )}
        {(item.status === "rejected" || item.status === "failed" || item.status === "expired") && (
          <Link href="/upload" className="button button--ghost">
            Виправити й надіслати знову
          </Link>
        )}
      </div>
    </article>
  );
}
