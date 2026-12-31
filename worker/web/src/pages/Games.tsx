import type { ReactNode } from "react";
import { GAMES_TITLE, gameRows, type GameRow } from "../games";
import { plural } from "../plural";
import { Link } from "../router";
import { useCatalog } from "../useCatalog";

// The article for those who search "games in Ukrainian on the 3DS": the whole catalog as one table,
// and in short how a translation gets onto a console.
export function Games({ api }: { api: string }) {
  const catalog = useCatalog(api);
  return (
    <GamesArticle
      list={
        catalog.status === "ready" ? (
          <GamesTable rows={gameRows(catalog.items)} />
        ) : (
          <p className="muted">{catalog.status === "loading" ? "Завантажуємо список…" : "Не вдалося завантажити список. Спробуйте оновити сторінку."}</p>
        )
      }
    />
  );
}

export function GamesTable({ rows }: { rows: GameRow[] }) {
  return (
    <>
      <p>
        Зараз у каталозі {rows.length} {plural(rows.length, "переклад", "переклади", "перекладів")}. Натисніть на назву, щоб побачити опис, скріншоти й зміни.
      </p>
      <table className="games">
        <thead>
          <tr>
            <th scope="col">Гра</th>
            <th scope="col">Текст</th>
            <th scope="col">Регіон</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.slug}>
              <td>
                <Link href={`/t/${r.slug}`}>{r.title}</Link>
                {r.note && <div className="small muted">{r.note}</div>}
              </td>
              <td>{r.text}</td>
              <td>{r.regions}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

export function GamesArticle({ list }: { list: ReactNode }) {
  return (
    <main className="page page--narrow page--stack">
      <h1>{GAMES_TITLE}</h1>
      <p className="lead">
        Української немає серед мов Nintendo 3DS, тому ігри для неї перекладають самі гравці. Такий переклад називають українізатором. Нижче всі
        переклади з нашого каталогу і те, як поставити їх на консоль. Вони безкоштовні.
      </p>

      <section className="box">
        <h2>Які ігри є українською</h2>
        {list}
        <p className="small muted">
          «Текст» — скільки тексту гри перекладено, за словами авторів; тире — автор не вказав. «Регіон» — для якого видання гри зроблено переклад: EUR —
          європейське, USA — американське, JPN — японське.
        </p>
      </section>

      <section className="box">
        <h2>Українською можна зробити й меню консолі</h2>
        <p>
          Окремий <Link href="/t/3ds-ua">українізатор системи 3DS/2DS</Link> перекладає меню самої консолі. У застосунку 3DS UA Hub він завжди перший у
          списку.
        </p>
      </section>

      <section className="box">
        <h2>Як працює українізатор</h2>
        <ul className="plain-list">
          <li>
            <b>Патч</b> — так зроблено більшість перекладів. На SD-карту лягають лише файли з українським текстом, шрифтами й текстурами, а Luma3DS підставляє
            їх під час запуску гри. Сама гра не змінюється.
          </li>
          <li>
            <b>Окрема програма</b> — ставиться як нова іконка в меню HOME. У таблиці такі переклади позначено.
          </li>
        </ul>
      </section>

      <section className="box">
        <h2>Як встановити переклад</h2>
        <p>
          Потрібні будь-яка консоль родини 3DS або 2DS з <b>Luma3DS</b>, Wi-Fi і ваша копія гри: встановлена на консоль або на картриджі. Якщо Luma3DS ще немає,
          почніть з інструкції{" "}
          <a href="https://3ds.hacks.guide/" target="_blank" rel="noreferrer">
            3ds.hacks.guide
          </a>
          .
        </p>
        <ol className="install__steps">
          <li>
            Встановіть на консоль безкоштовний застосунок <b>3DS UA Hub</b>: через Universal-Updater або QR-код у FBI.
          </li>
          <li>Відкрийте його і виберіть гру зі списку. Застосунок сам знайде її на консолі й перевірить регіон і версію.</li>
          <li>
            Натисніть «Встановити». Якщо в Luma вимкнено патчі ігор, застосунок увімкне їх і запропонує перезавантажити консоль.
          </li>
          <li>Запустіть гру.</li>
        </ol>
        <div className="box__actions">
          <Link href="/install" className="button">
            Докладна інструкція
          </Link>
        </div>
      </section>

      <section className="box">
        <h2>Часті питання</h2>
        <dl className="faq">
          <dt>Чи працює переклад з картриджем?</dt>
          <dd>Так. Переклад лежить на SD-карті, тож підходить і картридж, і гра, встановлена на консоль.</dd>
          <dt>У мене гра іншого регіону. Чи підійде переклад?</dt>
          <dd>Зазвичай ні: файли гри в різних регіонах відрізняються. Звірте регіон у таблиці. Якщо він не збігається, застосунок попередить.</dd>
          <dt>Чи треба оновлювати гру?</dt>
          <dd>
            Деякі переклади зроблено для певної версії гри. Застосунок покаже, яка потрібна. З іншою версією частина тексту може лишитися англійською або гра
            може зависнути. Те саме оновлення може мати два номери: у самій грі 1.4, а в FBI й системі 7.7.0. Застосунок показує обидва.
          </dd>
          <dt>Чи не зникнуть мої збереження?</dt>
          <dd>
            Патч не чіпає ні гру, ні збереження: ні коли ставиться, ні коли видаляється. Окрема програма видаляється разом зі своїми збереженнями, і застосунок
            про це попереджає.
          </dd>
          <dt>Як видалити переклад?</dt>
          <dd>Відкрийте його сторінку в 3DS UA Hub, натисніть «Видалити» і підтвердьте, утримуючи X. Гра знову буде такою, як до встановлення.</dd>
          <dt>Чи можна поставити переклад без Luma3DS?</dt>
          <dd>Патч — ні: саме Luma3DS підставляє перекладені файли.</dd>
          <dt>Моєї гри немає у списку. Що робити?</dt>
          <dd>
            Стежте за новими перекладами через <a href="/feed/">RSS</a> або зробіть свій: на сторінці <Link href="/translators">для перекладачів</Link> є
            інструкції та інструменти.
          </dd>
        </dl>
      </section>
    </main>
  );
}
