import { ContactLinks } from "../components/ContactModal";
import { Snippet } from "../components/Snippet";

const SITE = "https://3ds.uagamehub.com";
const DOCS = "https://github.com/BolgarMaxym97/3ds-ua-hub/blob/main/docs";

// The APIs for other websites and bots, in short; docs/FEED.md and docs/PARTNER_API.md have every field.
export function ApiDocs() {
  return (
    <main className="page page--narrow page--stack">
      <h1>API для сайтів і ботів</h1>
      <p className="lead">Показуйте українські переклади для Nintendo 3DS на своєму сайті або повідомляйте про нові. Новини відкриті для всіх, каталог з архівами — за токеном.</p>

      <section className="box">
        <h2>Нові переклади: без токена</h2>
        <p>Публічні адреси лише для читання. Підходять для ботів, каналів і новин на сайті.</p>
        <ul className="plain-list">
          <li>
            <a href="/feed/" className="mono">
              /feed/
            </a>{" "}
            — RSS, останні 30 подій. <span className="mono">?type=new</span> лишає тільки нові переклади, <span className="mono">?type=update</span> — тільки
            оновлення.
          </li>
          <li>
            <a href="/api/v1/updates" className="mono">
              /api/v1/updates
            </a>{" "}
            — ті самі події в JSON. Параметри: <span className="mono">since</span>, <span className="mono">until</span>, <span className="mono">type</span>,{" "}
            <span className="mono">limit</span> (до 100), <span className="mono">page</span>.
          </li>
        </ul>
        <Snippet text={`curl "${SITE}/api/v1/updates?type=new&limit=5"`} />
        <p>
          У кожній події є назва гри, Title ID, автори, версія, список змін, обкладинка й посилання на сторінку перекладу. Опитуйте не частіше ніж раз на 15
          хвилин і надсилайте <span className="mono">If-None-Match</span>: якщо нового немає, прийде <span className="mono">304</span>.
        </p>
        <p className="small muted">
          Усі поля, приклад відповіді й коди помилок:{" "}
          <a href={`${DOCS}/FEED.md`} target="_blank" rel="noreferrer">
            FEED.md на GitHub
          </a>
          .
        </p>
      </section>

      <section className="box">
        <h2>Як отримати токен</h2>
        <p>
          Токен потрібен, щоб забирати весь каталог разом з архівами перекладів. Його видаю особисто: напишіть мені, що у вас за сайт і як плануєте показувати
          переклади.
        </p>
        <ContactLinks />
      </section>

      <section className="box">
        <h2>Каталог і архіви: з токеном</h2>
        <ul className="plain-list">
          <li>
            <span className="mono">GET /v1/partner/catalog</span> — усі переклади, які автори дозволили розміщувати в партнерів: описи, автори, картинки, версії
            й посилання на архіви з sha256.
          </li>
          <li>
            <span className="mono">GET /v1/partner/f/&lt;key&gt;</span> — файл: архів або картинка. Готові посилання вже є в каталозі. Підтримує{" "}
            <span className="mono">Range</span>.
          </li>
        </ul>
        <p>Токен передавайте в заголовку кожного запиту:</p>
        <Snippet text={`curl -H "Authorization: Bearer $HUB_TOKEN" ${SITE}/v1/partner/catalog`} />
        <p className="small muted">
          Формат каталогу й приклади:{" "}
          <a href={`${DOCS}/PARTNER_API.md`} target="_blank" rel="noreferrer">
            PARTNER_API.md на GitHub
          </a>
          .
        </p>
      </section>

      <section className="box">
        <h2>Правила</h2>
        <ul className="plain-list">
          <li>Біля кожного перекладу показуйте його авторів і посилання на сторінку перекладу в 3DS UA Hub.</li>
          <li>Архів завантажуйте один раз на версію, звіряйте sha256 і роздавайте зі свого сервера.</li>
          <li>Токен тримайте на сервері: у коді сторінки його побачать усі, а запити з браузера не працюватимуть.</li>
          <li>Якщо переклад зник з каталогу, приберіть його й у себе: автор міг відкликати дозвіл.</li>
        </ul>
      </section>

      <section className="box">
        <h2>Ліміти</h2>
        <p>На один токен, якщо не домовилися про інші:</p>
        <ul className="plain-list">
          <li>30 запитів за хвилину;</li>
          <li>
            100 запитів каталогу за добу. Відповідь <span className="mono">304</span> не рахується, тож надсилайте <span className="mono">If-None-Match</span>;
          </li>
          <li>300 завантажень архівів за добу. Картинки не рахуються.</li>
        </ul>
        <p className="small muted">
          Понад ліміт прийде <span className="mono">429</span> із <span className="mono">Retry-After</span>: через скільки секунд повторити. Доба — за UTC.
        </p>
      </section>
    </main>
  );
}
