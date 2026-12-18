import { useEffect, useRef, useState, type ClipboardEvent as ReactClipboardEvent, type DragEvent } from "react";
import { compressImage, FEEDBACK_KINDS, feedbackKey, MAX_SHOTS, MAX_TEXT, MIN_TEXT, sendFeedback, type FeedbackKind } from "../feedback";
import { ApiError } from "../submissions";
import { useCatalog } from "../useCatalog";
import { Turnstile } from "./Turnstile";

export interface FeedbackStart {
  kind: FeedbackKind;
  slug: string;
  page: string; // where the person came from, or the error code they saw
}

interface Shot {
  key: number;
  blob: Blob;
  url: string;
}

const PLACEHOLDERS: Record<FeedbackKind, string> = {
  translation: "Що не так і де саме: напр. «У меню налаштувань текст виходить за рамку» або «Друкарська помилка в діалозі з Пічем, глава 2».",
  app: "Що ви робили і що сталося: напр. «Після вибору гри застосунок завис на 40%».",
  site: "Що не працює на сайті і на якій сторінці.",
  other: "Ваше питання чи пропозиція.",
};

let nextKey = 0;

// One short form: what it is about, what happened, screenshots, an optional email.
export function FeedbackForm({ api, start }: { api: string; start: FeedbackStart }) {
  const catalog = useCatalog(api);
  const [kind, setKind] = useState<FeedbackKind>(start.kind);
  const [slug, setSlug] = useState(start.slug);
  const [text, setText] = useState("");
  const [email, setEmail] = useState("");
  const [appId, setAppId] = useState("");
  const [shots, setShots] = useState<Shot[]>([]);
  const [adding, setAdding] = useState(0); // screenshots being shrunk
  const [over, setOver] = useState(false);
  const [siteKey, setSiteKey] = useState<string | null>(null);
  const [token, setToken] = useState("");
  const turnstileKey = useRef(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const shotsRef = useRef(shots);
  shotsRef.current = shots;

  useEffect(() => {
    feedbackKey(api).then(setSiteKey, (e: unknown) => setError(e instanceof Error ? e.message : "Не вдалося відкрити форму."));
  }, [api]);
  // The preview URLs live as long as the form.
  useEffect(() => () => shotsRef.current.forEach((s) => URL.revokeObjectURL(s.url)), []);

  const items = catalog.status === "ready" ? catalog.items : [];
  const translation = kind === "translation";
  const textOk = text.trim().length >= MIN_TEXT;
  const ready = textOk && (!translation || slug !== "") && token !== "" && adding === 0 && !busy;

  const addFiles = async (files: File[]) => {
    const pictures = files.filter((f) => f.type.startsWith("image/")).slice(0, MAX_SHOTS - shotsRef.current.length - adding);
    if (files.length > 0 && pictures.length === 0) setError(shotsRef.current.length >= MAX_SHOTS ? `Не більше ${MAX_SHOTS} скріншотів.` : "Додати можна лише картинки.");
    if (pictures.length === 0) return;
    setError(null);
    setAdding((n) => n + pictures.length);
    for (const file of pictures) {
      try {
        const blob = await compressImage(file);
        setShots((old) => [...old, { key: nextKey++, blob, url: URL.createObjectURL(blob) }]);
      } catch (e) {
        setError(e instanceof Error ? e.message : "Не вдалося обробити картинку.");
      } finally {
        setAdding((n) => n - 1);
      }
    }
  };

  const removeShot = (key: number) =>
    setShots((old) => {
      old.filter((s) => s.key === key).forEach((s) => URL.revokeObjectURL(s.url));
      return old.filter((s) => s.key !== key);
    });

  const onPaste = (e: ReactClipboardEvent) => {
    const files = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
    if (files.length === 0) return; // text goes into the field as usual
    e.preventDefault();
    void addFiles(files);
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    void addFiles([...e.dataTransfer.files]);
  };

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await sendFeedback(api, { kind, slug, text: text.trim(), email: email.trim(), appId: appId.trim(), page: start.page, turnstile: token, shots: shots.map((s) => s.blob) });
      setDone(true);
      window.scrollTo(0, 0);
    } catch (e) {
      setError(e instanceof ApiError || e instanceof Error ? e.message : "Не вдалося надіслати заявку.");
      // A Turnstile token works once: a new try needs a new widget.
      turnstileKey.current++;
      setToken("");
    } finally {
      setBusy(false);
    }
  };

  const again = () => {
    shots.forEach((s) => URL.revokeObjectURL(s.url));
    setShots([]);
    setText("");
    setDone(false);
    turnstileKey.current++;
    setToken("");
  };

  if (done) {
    return (
      <section className="box">
        <div className="success">
          <div className="strong">Дякуємо! Заявку надіслано.</div>
          <p className="muted">
            {translation
              ? "Я отримав її в Telegram, а якщо пошту автора перекладу вказано, лист пішов і туди."
              : "Я отримав її в Telegram і подивлюся найближчим часом."}
            {email ? " Відповідь прийде на вказану пошту." : ""}
          </p>
        </div>
        <button type="button" className="button button--ghost button--start" onClick={again}>
          Надіслати ще одну
        </button>
      </section>
    );
  }

  return (
    <section className="box feedback" onPaste={onPaste}>
      <fieldset className="feedback__group">
        <legend className="field">Чого стосується</legend>
        <div className="segmented" role="group">
          {FEEDBACK_KINDS.map((k) => (
            <button key={k.id} type="button" aria-pressed={kind === k.id} onClick={() => setKind(k.id)}>
              {k.label}
            </button>
          ))}
        </div>
      </fieldset>

      {translation && (
        <label className="field">
          Переклад
          <select value={slug} onChange={(e) => setSlug(e.target.value)} disabled={catalog.status !== "ready"}>
            <option value="">{catalog.status === "loading" ? "Завантажуємо…" : catalog.status === "error" ? "Не вдалося завантажити каталог" : "Оберіть гру"}</option>
            {items.map((i) => (
              <option key={i.slug} value={i.slug}>
                {i.title}
              </option>
            ))}
          </select>
          <span className="small muted">Заявка прийде мені, а також на пошту автора перекладу, якщо її вказано.</span>
        </label>
      )}

      <label className="field">
        Що сталося
        <textarea rows={6} value={text} maxLength={MAX_TEXT} placeholder={PLACEHOLDERS[kind]} onChange={(e) => setText(e.target.value)} />
        <span className="small muted feedback__count">
          {text.trim().length < MIN_TEXT && text.length > 0 ? `Ще трохи: хоча б ${MIN_TEXT} символів · ` : ""}
          {text.length}/{MAX_TEXT}
        </span>
      </label>

      <div className="field">
        <span>
          Скріншоти <span className="muted">· необов'язково, до {MAX_SHOTS}</span>
        </span>
        {shots.length + adding > 0 && (
          <ul className="feedback__shots">
            {shots.map((s, i) => (
              <li key={s.key} className="feedback__shot">
                <img src={s.url} alt={`Скріншот ${i + 1}`} />
                <button type="button" className="feedback__remove" aria-label={`Прибрати скріншот ${i + 1}`} onClick={() => removeShot(s.key)}>
                  ×
                </button>
              </li>
            ))}
            {Array.from({ length: adding }, (_, i) => (
              <li key={`adding-${i}`} className="feedback__shot feedback__shot--busy small muted">
                Стискаємо…
              </li>
            ))}
          </ul>
        )}
        {shots.length + adding < MAX_SHOTS && (
          <label
            className={over ? "drop drop--wide drop--picked" : "drop drop--wide"}
            onDragOver={(e) => {
              e.preventDefault();
              setOver(true);
            }}
            onDragLeave={() => setOver(false)}
            onDrop={onDrop}
          >
            <span className="drop__label">Додати скріншоти</span>
            <span className="small muted">Натисніть, перетягніть сюди або вставте з буфера (Ctrl+V). Фото екрана консолі теж підійде.</span>
            <input
              type="file"
              accept="image/*"
              multiple
              className="visually-hidden"
              onChange={(e) => {
                void addFiles([...(e.target.files ?? [])]);
                e.target.value = "";
              }}
            />
          </label>
        )}
      </div>

      <div className={kind === "app" || translation ? "form__pair" : undefined}>
        {(kind === "app" || translation) && (
          <label className="field">
            <span>
              ID установки <span className="muted">· необов'язково</span>
            </span>
            <input value={appId} maxLength={9} placeholder="XXXX-XXXX" autoComplete="off" spellCheck={false} onChange={(e) => setAppId(e.target.value.toUpperCase())} />
            <span className="small muted">У додатку на консолі: «Довідка» → «ID установки». За ним я знайду звіт консолі.</span>
          </label>
        )}
        <label className="field">
          <span>
            Пошта для відповіді <span className="muted">· необов'язково</span>
          </span>
          <input type="email" value={email} maxLength={254} placeholder="you@example.com" autoComplete="email" onChange={(e) => setEmail(e.target.value)} />
          <span className="small muted">Побачу її я{translation ? " і автор перекладу, якщо відповідатиме" : ""}. Більше нікому не передається.</span>
        </label>
      </div>

      {siteKey && <Turnstile key={turnstileKey.current} siteKey={siteKey} onToken={setToken} />}

      {error && (
        <div className="notice notice--error" role="alert">
          <p>{error}</p>
        </div>
      )}

      <div className="box__actions box__actions--end">
        <button type="button" className="button" disabled={!ready} onClick={submit}>
          {busy ? "Надсилаємо…" : "Надіслати"}
        </button>
      </div>
    </section>
  );
}
